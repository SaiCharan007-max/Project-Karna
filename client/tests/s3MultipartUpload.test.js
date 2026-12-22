import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  ApiError,
  classifyS3PutError,
  getFileDownloadUrl,
  getS3UploadParts,
  getUploadConfig,
  requestS3PartUrls,
  abortS3Upload,
  fetchFileForDownload,
  setAuthClientForTesting,
} from "../src/api/uploadsApi.js";
import {
  DEFAULT_CHUNK_SIZE,
  S3_PART_CONCURRENCY,
  executeResumableUpload,
  getPartByteRange,
  inspectSavedUpload,
  loadResumableSession,
  sumPartBytes,
} from "../src/lib/resumableUpload.js";

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;
const originalLocalStorage = globalThis.localStorage;
const originalCrypto = globalThis.crypto;

function setupAuth() {
  setAuthClientForTesting({
    auth: {
      async getSession() {
        return { data: { session: { access_token: "jwt-s3-test" } } };
      },
    },
  });
}

function setupLocalStorage() {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  return store;
}

beforeEach(() => {
  setupAuth();
  setupLocalStorage();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.XMLHttpRequest = originalXhr;
  globalThis.localStorage = originalLocalStorage;
  setAuthClientForTesting(null);
});

test("part byte range helpers compute 1-based S3 part slices accurately", () => {
  const fileSize = DEFAULT_CHUNK_SIZE * 2 + 500;
  assert.deepEqual(getPartByteRange(1, fileSize, DEFAULT_CHUNK_SIZE), {
    start: 0,
    end: DEFAULT_CHUNK_SIZE,
    size: DEFAULT_CHUNK_SIZE,
  });
  assert.deepEqual(getPartByteRange(3, fileSize, DEFAULT_CHUNK_SIZE), {
    start: DEFAULT_CHUNK_SIZE * 2,
    end: fileSize,
    size: 500,
  });
  assert.equal(sumPartBytes([1, 3], fileSize, DEFAULT_CHUNK_SIZE), DEFAULT_CHUNK_SIZE + 500);
});

test("S3 API helpers attach Bearer token except when downloading directly from presigned S3 URL", async () => {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", headers: init.headers || {} });
    if (url === "/files/file-1/download-url?inline=1") {
      return new Response(
        JSON.stringify({ url: "https://s3.ap-south-1.amazonaws.com/signed-get", storageProvider: "s3" }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await getUploadConfig();
  await requestS3PartUrls("up-1", [1, 2]);
  await getS3UploadParts("up-1");
  await abortS3Upload("up-1");
  await getFileDownloadUrl("file-1", { inline: true });
  await fetchFileForDownload("file-1", { inline: true, storageProvider: "s3" });

  // First 6 calls hit KARNA backend with Authorization header
  for (let i = 0; i < 6; i++) {
    assert.equal(calls[i].headers.Authorization, "Bearer jwt-s3-test");
  }
  // 7th call hits S3 presigned URL directly WITHOUT Authorization header
  assert.equal(calls[6].url, "https://s3.ap-south-1.amazonaws.com/signed-get");
  assert.equal(calls[6].headers.Authorization, undefined);
});

test("executeResumableUpload runs S3 multipart with concurrency <= 4, refreshes expired URLs, and completes verification", async () => {
  // Use a virtual 6-part file with small chunkSize (10 bytes) returned by server
  const fileBytes = new Uint8Array(55);
  for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = i;
  const fakeFile = new Blob([fileBytes], { type: "application/octet-stream" });
  fakeFile.name = "big-s3.bin";
  fakeFile.lastModified = 1700000000000;

  const expectedHash = "a".repeat(64);
  const uploadedParts = new Set();
  let uploadStatus = "UPLOADING";
  let statusPollAfterComplete = 0;
  let activePutCount = 0;
  let maxConcurrentPuts = 0;
  let expiredOnceForPart2 = false;
  let urlGenCounter = 0;

  globalThis.fetch = async (url, init = {}) => {
    if (url === "/files/uploads" && init.method === "POST") {
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-1",
          status: "in_progress",
          uploadStatus: "UPLOADING",
          storageProvider: "s3",
          chunkSize: 10,
          totalParts: 6,
          partNumberBase: 1,
        }),
        { status: 201 },
      );
    }

    if (url === "/files/uploads/up-s3-1/status") {
      if (uploadStatus === "PENDING_VERIFICATION") {
        statusPollAfterComplete += 1;
        if (statusPollAfterComplete >= 2) {
          uploadStatus = "AVAILABLE";
        }
      }
      const missingParts = [];
      for (let p = 1; p <= 6; p++) {
        if (!uploadedParts.has(p)) missingParts.push(p);
      }
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-1",
          status: uploadStatus === "AVAILABLE" ? "completed" : uploadStatus === "PENDING_VERIFICATION" ? "assembling" : "in_progress",
          uploadStatus,
          storageProvider: "s3",
          chunkSize: 10,
          totalParts: 6,
          uploadedParts: Array.from(uploadedParts).sort((a, b) => a - b),
          missingParts,
        }),
        { status: 200 },
      );
    }

    if (url === "/files/uploads/up-s3-1/part-urls" && init.method === "POST") {
      const { partNumbers } = JSON.parse(init.body);
      const alreadyUploadedParts = partNumbers.filter((p) => uploadedParts.has(p));
      const urls = partNumbers
        .filter((p) => !uploadedParts.has(p))
        .map((p) => {
          urlGenCounter += 1;
          return {
            partNumber: p,
            url: `https://s3.mock/put/${p}?v=${urlGenCounter}`,
            expectedSize: p < 6 ? 10 : 5,
          };
        });
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-1",
          uploadStatus: "UPLOADING",
          expiresIn: 900,
          urls,
          alreadyUploadedParts,
        }),
        { status: 200 },
      );
    }

    if (url === "/files/uploads/up-s3-1/complete" && init.method === "POST") {
      uploadStatus = "PENDING_VERIFICATION";
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-1",
          status: "assembling",
          uploadStatus: "PENDING_VERIFICATION",
        }),
        { status: 202 },
      );
    }

    throw new Error(`Unexpected fetch: ${url}`);
  };

  class MockXHR {
    constructor() {
      this.upload = {};
      this.headers = {};
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(k, v) {
      this.headers[k] = v;
    }
    getResponseHeader(name) {
      return name.toLowerCase() === "etag" ? `"etag-${this.partNumber}"` : null;
    }
    abort() {
      this.onabort?.();
    }
    send(body) {
      assert.equal(this.method, "PUT");
      assert.ok(body instanceof Blob, "must send raw Blob, not FormData or JSON");
      assert.equal(this.headers.Authorization, undefined, "must never send Authorization to S3");

      const match = /\/put\/(\d+)/.exec(this.url);
      this.partNumber = Number(match[1]);

      activePutCount += 1;
      maxConcurrentPuts = Math.max(maxConcurrentPuts, activePutCount);

      setTimeout(() => {
        activePutCount -= 1;
        // Simulate expired presigned URL once on part 2 with S3's actual AccessDenied + Request has expired XML!
        if (this.partNumber === 2 && !expiredOnceForPart2) {
          expiredOnceForPart2 = true;
          this.status = 403;
          this.responseText = "<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>";
          this.onload?.();
          return;
        }
        this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
        uploadedParts.add(this.partNumber);
        this.status = 200;
        this.onload?.();
      }, 5);
    }
  }
  globalThis.XMLHttpRequest = MockXHR;

  // Pre-seed savedSession with expectedHash so test focuses on S3 multipart flow without WebCrypto chunk overhead
  const savedSession = {
    uploadId: "up-s3-1",
    storageProvider: "s3",
    idempotencyKey: "11111111-1111-4111-8111-111111111111",
    fileName: fakeFile.name,
    fileSize: fakeFile.size,
    lastModified: fakeFile.lastModified,
    expectedHash,
    chunkSize: 10,
    totalParts: 6,
  };

  const phases = [];
  const result = await executeResumableUpload({
    file: fakeFile,
    savedSession,
    onProgress: (snap) => phases.push(snap.phase),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.storageProvider, "s3");
  assert.equal(uploadedParts.size, 6);
  assert.ok(maxConcurrentPuts <= S3_PART_CONCURRENCY, `concurrency ${maxConcurrentPuts} > ${S3_PART_CONCURRENCY}`);
  assert.equal(expiredOnceForPart2, true);
  assert.ok(phases.includes("uploading"));
  assert.ok(phases.includes("verifying"));
  assert.equal(loadResumableSession(), null);
});

test("inspectSavedUpload recovers remaining S3 parts after browser refresh", async () => {
  globalThis.fetch = async (url) => {
    assert.equal(url, "/files/uploads/up-s3-refresh/status");
    return new Response(
      JSON.stringify({
        uploadId: "up-s3-refresh",
        status: "in_progress",
        uploadStatus: "UPLOADING",
        storageProvider: "s3",
        chunkSize: 10,
        totalParts: 4,
        uploadedParts: [1, 2],
        missingParts: [3, 4],
      }),
      { status: 200 },
    );
  };

  const snap = await inspectSavedUpload({
    uploadId: "up-s3-refresh",
    storageProvider: "s3",
    fileName: "resume.bin",
    fileSize: 40,
    chunkSize: 10,
    totalParts: 4,
  });

  assert.equal(snap.phase, "paused");
  assert.equal(snap.storageProvider, "s3");
  assert.deepEqual(snap.uploadedParts, [1, 2]);
  assert.deepEqual(snap.missingParts, [3, 4]);
  assert.equal(snap.verifiedPercent, 50);
});

test("classifyS3PutError distinguishes expiration from AccessDenied, SignatureDoesNotMatch, InvalidAccessKeyId, and empty 403", () => {
  assert.equal(classifyS3PutError(403, "<Error><Code>ExpiredToken</Code></Error>", 1).isExpiredUrl, true);
  assert.equal(classifyS3PutError(403, "<Error><Code>RequestExpired</Code></Error>", 1).isExpiredUrl, true);
  assert.equal(
    classifyS3PutError(403, "<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>", 1)
      .isExpiredUrl,
    true,
  );

  for (const [xml, expectedCode] of [
    ["<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>", "AccessDenied"],
    ["<Error><Code>SignatureDoesNotMatch</Code><Message>Bad sig</Message></Error>", "SignatureDoesNotMatch"],
    ["<Error><Code>InvalidAccessKeyId</Code><Message>Bad key</Message></Error>", "InvalidAccessKeyId"],
    ["", null],
  ]) {
    const res = classifyS3PutError(403, xml, 1);
    assert.equal(res.isExpiredUrl, false);
    assert.equal(res.errorCode, expectedCode);
  }
});

test("non-expired 403 fails immediately without refreshing URL and aborts sibling in-flight XHRs while preserving completed parts", async () => {
  const fileBytes = new Uint8Array(50);
  const fakeFile = new Blob([fileBytes], { type: "application/octet-stream" });
  fakeFile.name = "sibling-abort.bin";
  fakeFile.lastModified = 1700000000001;

  let partUrlRequests = 0;
  let abortedSiblingCount = 0;
  const uploadedParts = new Set();

  globalThis.fetch = async (url, init = {}) => {
    if (url === "/files/uploads" && init.method === "POST") {
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-abort-sib",
          status: "in_progress",
          uploadStatus: "UPLOADING",
          storageProvider: "s3",
          chunkSize: 10,
          totalParts: 5,
          partNumberBase: 1,
        }),
        { status: 201 },
      );
    }
    if (url === "/files/uploads/up-s3-abort-sib/status") {
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-abort-sib",
          status: "in_progress",
          uploadStatus: "UPLOADING",
          storageProvider: "s3",
          chunkSize: 10,
          totalParts: 5,
          uploadedParts: Array.from(uploadedParts),
          missingParts: [1, 2, 3, 4, 5].filter((p) => !uploadedParts.has(p)),
        }),
        { status: 200 },
      );
    }
    if (url === "/files/uploads/up-s3-abort-sib/part-urls") {
      partUrlRequests += 1;
      const { partNumbers } = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-abort-sib",
          uploadStatus: "UPLOADING",
          expiresIn: 900,
          urls: partNumbers.map((p) => ({ partNumber: p, url: `https://s3.mock/put/${p}`, expectedSize: 10 })),
          alreadyUploadedParts: [],
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  class MockXHR {
    constructor() {
      this.upload = {};
      this.timers = [];
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    getResponseHeader() {
      return '"etag"';
    }
    abort() {
      abortedSiblingCount += 1;
      for (const t of this.timers) clearTimeout(t);
      this.onabort?.();
    }
    send() {
      const partNumber = Number(/\/put\/(\d+)/.exec(this.url)[1]);
      if (partNumber === 1) {
        // Part 1 succeeds quickly before part 2 fails
        this.timers.push(
          setTimeout(() => {
            uploadedParts.add(1);
            this.status = 200;
            this.onload?.();
          }, 5),
        );
      } else if (partNumber === 2) {
        // Part 2 fails fatally with IAM AccessDenied (NOT expiration)
        this.timers.push(
          setTimeout(() => {
            this.status = 403;
            this.responseText = "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>";
            this.onload?.();
          }, 20),
        );
      } else {
        // Parts 3 & 4 are slow in-flight siblings -> should be aborted!
        this.timers.push(
          setTimeout(() => {
            uploadedParts.add(partNumber);
            this.status = 200;
            this.onload?.();
          }, 500),
        );
      }
    }
  }
  globalThis.XMLHttpRequest = MockXHR;

  await assert.rejects(
    executeResumableUpload({
      file: fakeFile,
      savedSession: {
        uploadId: "up-s3-abort-sib",
        storageProvider: "s3",
        idempotencyKey: "22222222-2222-4222-8222-222222222222",
        fileName: fakeFile.name,
        fileSize: fakeFile.size,
        lastModified: fakeFile.lastModified,
        expectedHash: "b".repeat(64),
        chunkSize: 10,
        totalParts: 5,
      },
      onProgress: () => {},
    }),
    (err) => err instanceof ApiError && err.status === 403 && err.payload?.errorCode === "AccessDenied",
  );

  // Only 1 /part-urls call (no URL refresh loop on AccessDenied!), part 1 kept, slow siblings aborted!
  assert.equal(partUrlRequests, 1);
  assert.equal(uploadedParts.has(1), true);
  assert.ok(abortedSiblingCount >= 2, `expected >= 2 aborted siblings, got ${abortedSiblingCount}`);
});

test("transient network interruption retries without cancelling siblings, and pause/init-cancel behave cleanly", async () => {
  const fileBytes = new Uint8Array(20);
  const fakeFile = new Blob([fileBytes], { type: "application/octet-stream" });
  fakeFile.name = "retry-and-pause.bin";
  fakeFile.lastModified = 1700000000002;

  const uploadedParts = new Set();
  let part1Failures = 0;
  let abortedOnRetry = 0;
  let uploadStatus = "UPLOADING";

  globalThis.fetch = async (url, init = {}) => {
    if (url === "/files/uploads" && init.method === "POST") {
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-net",
          status: "in_progress",
          uploadStatus: "UPLOADING",
          storageProvider: "s3",
          chunkSize: 10,
          totalParts: 2,
          partNumberBase: 1,
        }),
        { status: 201 },
      );
    }
    if (url === "/files/uploads/up-s3-net/status") {
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-net",
          status: uploadStatus === "AVAILABLE" ? "completed" : uploadStatus === "PENDING_VERIFICATION" ? "assembling" : "in_progress",
          uploadStatus,
          storageProvider: "s3",
          chunkSize: 10,
          totalParts: 2,
          uploadedParts: Array.from(uploadedParts),
          missingParts: [1, 2].filter((p) => !uploadedParts.has(p)),
        }),
        { status: 200 },
      );
    }
    if (url === "/files/uploads/up-s3-net/part-urls") {
      return new Response(
        JSON.stringify({
          uploadId: "up-s3-net",
          uploadStatus: "UPLOADING",
          expiresIn: 900,
          urls: [
            { partNumber: 1, url: "https://s3.mock/put/1", expectedSize: 10 },
            { partNumber: 2, url: "https://s3.mock/put/2", expectedSize: 10 },
          ],
          alreadyUploadedParts: [],
        }),
        { status: 200 },
      );
    }
    if (url === "/files/uploads/up-s3-net/complete") {
      uploadStatus = "AVAILABLE";
      return new Response(
        JSON.stringify({ uploadId: "up-s3-net", status: "completed", uploadStatus: "AVAILABLE" }),
        { status: 202 },
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  class RetryXHR {
    constructor() {
      this.upload = {};
    }
    open(_m, url) {
      this.url = url;
    }
    getResponseHeader() {
      return '"etag"';
    }
    abort() {
      abortedOnRetry += 1;
      this.onabort?.();
    }
    send() {
      const p = Number(/\/put\/(\d+)/.exec(this.url)[1]);
      setTimeout(() => {
        if (p === 1 && part1Failures === 0) {
          part1Failures += 1;
          this.onerror?.(); // transient network interruption
          return;
        }
        uploadedParts.add(p);
        this.status = 200;
        this.onload?.();
      }, 5);
    }
  }
  globalThis.XMLHttpRequest = RetryXHR;

  const ok = await executeResumableUpload({
    file: fakeFile,
    savedSession: {
      uploadId: "up-s3-net",
      storageProvider: "s3",
      idempotencyKey: "33333333-3333-4333-8333-333333333333",
      fileName: fakeFile.name,
      fileSize: fakeFile.size,
      lastModified: fakeFile.lastModified,
      expectedHash: "c".repeat(64),
      chunkSize: 10,
      totalParts: 2,
    },
    onProgress: () => {},
  });
  assert.equal(ok.status, "completed");
  assert.equal(abortedOnRetry, 0);

  // User-initiated cancel during initialization receives created session via onSessionInitialized and aborts cleanly
  const cancelController = new AbortController();
  let capturedSession = null;
  await assert.rejects(
    executeResumableUpload({
      file: fakeFile,
      savedSession: {
        fileName: fakeFile.name,
        fileSize: fakeFile.size,
        lastModified: fakeFile.lastModified,
        expectedHash: "c".repeat(64),
        chunkSize: 10,
      },
      initSignal: null,
      signal: cancelController.signal,
      onSessionInitialized: (s) => {
        capturedSession = s;
        cancelController.abort();
      },
      onProgress: () => {},
    }),
    (err) => err.name === "AbortError",
  );
  assert.equal(capturedSession?.uploadId, "up-s3-net");

  // User-initiated pause mid-upload aborts active XHRs and preserves localStorage session for resume
  const pauseController = new AbortController();
  let pauseAborts = 0;
  globalThis.XMLHttpRequest = class PauseXHR {
    constructor() {
      this.upload = {};
      this.timers = [];
    }
    open() {}
    getResponseHeader() {
      return '"etag"';
    }
    abort() {
      pauseAborts += 1;
      for (const t of this.timers) clearTimeout(t);
      this.onabort?.();
    }
    send() {
      this.timers.push(
        setTimeout(() => {
          this.status = 200;
          this.onload?.();
        }, 500),
      );
    }
  };
  uploadedParts.clear();
  uploadStatus = "UPLOADING";
  setTimeout(() => pauseController.abort(), 15);
  await assert.rejects(
    executeResumableUpload({
      file: fakeFile,
      savedSession: {
        uploadId: "up-s3-net",
        storageProvider: "s3",
        idempotencyKey: "44444444-4444-4444-8444-444444444444",
        fileName: fakeFile.name,
        fileSize: fakeFile.size,
        lastModified: fakeFile.lastModified,
        expectedHash: "c".repeat(64),
        chunkSize: 10,
        totalParts: 2,
      },
      signal: pauseController.signal,
      onProgress: () => {},
    }),
    (err) => err.name === "AbortError",
  );
  assert.ok(pauseAborts >= 2);
  assert.equal(loadResumableSession()?.uploadId, "up-s3-net");
});
