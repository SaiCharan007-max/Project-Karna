import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  ApiError,
  deleteFile,
  fetchFileForDownload,
  getFileMetadata,
  getStorageUsage,
  initializeResumableUpload,
  listFiles,
  renameFile,
  setAuthClientForTesting,
  setUnauthorizedHandler,
} from "../src/api/uploadsApi.js";
import {
  DEFAULT_CHUNK_SIZE,
  calculateTotalChunks,
  clearResumableSession,
  doesFileMatchSession,
  getChunkByteRange,
  loadResumableSession,
  saveResumableSession,
  sumChunkBytes,
} from "../src/lib/resumableUpload.js";

const originalFetch = globalThis.fetch;
const originalLocalStorage = globalThis.localStorage;

beforeEach(() => {
  setUnauthorizedHandler(null);
  setAuthClientForTesting(null);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.localStorage = originalLocalStorage;
  setUnauthorizedHandler(null);
  setAuthClientForTesting(null);
});

test("uploadsApi attaches Bearer token across file and resumable endpoints", async () => {
  const calls = [];
  setAuthClientForTesting({
    auth: {
      async getSession() {
        return { data: { session: { access_token: "jwt-abc-123" } } };
      },
    },
  });

  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", headers: init.headers || {} });
    return new Response(JSON.stringify({ files: [], total: 0 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  await listFiles({ q: "notes", status: "completed" });
  await getStorageUsage();
  await getFileMetadata("file-1");
  await renameFile("file-1", "renamed.txt");
  await deleteFile("file-1");
  await initializeResumableUpload({
    idempotencyKey: "11111111-1111-4111-8111-111111111111",
    fileName: "movie.mkv",
    mimeType: "video/x-matroska",
    expectedSize: 1024,
    expectedHash: "a".repeat(64),
  });
  await fetchFileForDownload("file-1", { inline: true });

  assert.equal(calls.length, 7);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, "Bearer jwt-abc-123");
  }
  assert.ok(calls[0].url.includes("/files?"));
  assert.equal(calls[1].url, "/files/usage");
  assert.equal(calls[2].url, "/files/file-1/meta");
  assert.equal(calls[3].method, "PATCH");
  assert.equal(calls[4].method, "DELETE");
  assert.equal(calls[5].method, "POST");
  assert.equal(calls[6].url, "/files/file-1?inline=1");
});

test("uploadsApi refreshes session once on 401 and invokes unauthorized handler on persistent 401", async () => {
  let token = "expired-token";
  let refreshCount = 0;
  let unauthorizedCount = 0;

  setAuthClientForTesting({
    auth: {
      async getSession() {
        return { data: { session: { access_token: token } } };
      },
      async refreshSession() {
        refreshCount += 1;
        token = "fresh-token";
        return { data: { session: { access_token: token } }, error: null };
      },
    },
  });

  setUnauthorizedHandler(() => {
    unauthorizedCount += 1;
  });

  globalThis.fetch = async (_url, init) => {
    if (init.headers.Authorization === "Bearer fresh-token") {
      return new Response(JSON.stringify({ usedBytes: 42 }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: "Invalid or expired token" }), { status: 401 });
  };

  const usage = await getStorageUsage();
  assert.equal(usage.usedBytes, 42);
  assert.equal(refreshCount, 1);
  assert.equal(unauthorizedCount, 0);

  // Persistent 401 must notify the unauthorized handler.
  setAuthClientForTesting({
    auth: {
      async getSession() {
        return { data: { session: { access_token: "still-bad" } } };
      },
      async refreshSession() {
        return { data: { session: null }, error: new Error("refresh failed") };
      },
    },
  });

  await assert.rejects(
    getStorageUsage(),
    (err) => err instanceof ApiError && err.status === 401,
  );
  assert.equal(unauthorizedCount, 1);
});

test("uploadsApi maps 403, 404, 500, and network failures to clear ApiError messages", async () => {
  setAuthClientForTesting({
    auth: {
      async getSession() {
        return { data: { session: { access_token: "ok-token" } } };
      },
    },
  });

  globalThis.fetch = async () => new Response("", { status: 403 });
  await assert.rejects(
    getStorageUsage(),
    (err) => err instanceof ApiError && err.status === 403 && /permission/i.test(err.message),
  );

  globalThis.fetch = async () => new Response("", { status: 404 });
  await assert.rejects(
    getFileMetadata("missing"),
    (err) => err instanceof ApiError && err.status === 404 && /not be found/i.test(err.message),
  );

  globalThis.fetch = async () => new Response("", { status: 500 });
  await assert.rejects(
    getStorageUsage(),
    (err) => err instanceof ApiError && err.status === 500 && /Server error/i.test(err.message),
  );

  globalThis.fetch = async () => {
    throw new TypeError("Failed to fetch");
  };
  await assert.rejects(
    getStorageUsage(),
    (err) => err instanceof ApiError && err.status === 0 && /Unable to reach server/i.test(err.message),
  );
});

test("resumableUpload preserves 64 MiB chunking and localStorage session matching", () => {
  assert.equal(DEFAULT_CHUNK_SIZE, 64 * 1024 * 1024);
  assert.equal(calculateTotalChunks(DEFAULT_CHUNK_SIZE * 2 + 123), 3);
  assert.deepEqual(getChunkByteRange(2, DEFAULT_CHUNK_SIZE * 2 + 123, DEFAULT_CHUNK_SIZE), {
    start: DEFAULT_CHUNK_SIZE * 2,
    end: DEFAULT_CHUNK_SIZE * 2 + 123,
    size: 123,
  });
  assert.equal(
    sumChunkBytes([0, 2], DEFAULT_CHUNK_SIZE * 2 + 123, DEFAULT_CHUNK_SIZE),
    DEFAULT_CHUNK_SIZE + 123,
  );

  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  const session = {
    uploadId: "up-1",
    fileName: "archive.tar",
    fileSize: 5000,
    lastModified: 1700000000000,
  };
  saveResumableSession(session);
  assert.deepEqual(loadResumableSession(), session);
  assert.equal(
    doesFileMatchSession({ name: "archive.tar", size: 5000, lastModified: 1700000000000 }, session),
    true,
  );
  assert.equal(
    doesFileMatchSession({ name: "other.tar", size: 5000, lastModified: 1700000000000 }, session),
    false,
  );
  clearResumableSession();
  assert.equal(loadResumableSession(), null);
});
