import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";

import { setUpSharedPoolSchema } from "./helpers/testDb.js";

let pool;
let tearDown;
let repo;
let createS3UploadsService;
let createS3VerificationService;
let defaultS3Adapter;
let createApp;
let baseUrl;
let server;
let activeUserId;

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function makeMockS3Client() {
    const state = {
        multiparts: new Map(),
        objects: new Map(),
        seq: 0,
        failCreateMultipart: false,
        failCompleteMultipart: false,
        failAbortMultipart: false,
        listPagesMax: 1000,
    };

    const client = {
        async send(command) {
            const name = command.constructor.name;
            const input = command.input;

            if (name === "CreateMultipartUploadCommand") {
                if (state.failCreateMultipart) {
                    throw new Error("Simulated S3 CreateMultipartUpload failure");
                }
                state.seq += 1;
                const uploadId = `mock-up-${state.seq}`;
                state.multiparts.set(uploadId, {
                    bucket: input.Bucket,
                    key: input.Key,
                    contentType: input.ContentType,
                    sse: input.ServerSideEncryption,
                    parts: new Map(),
                });
                return { UploadId: uploadId, Bucket: input.Bucket, Key: input.Key };
            }

            if (name === "ListPartsCommand") {
                const mp = state.multiparts.get(input.UploadId);
                if (!mp) {
                    const err = new Error("NoSuchUpload");
                    err.name = "NoSuchUpload";
                    throw err;
                }
                const all = Array.from(mp.parts.values()).sort((a, b) => a.PartNumber - b.PartNumber);
                const marker = input.PartNumberMarker ? Number(input.PartNumberMarker) : 0;
                const filtered = all.filter((p) => p.PartNumber > marker);
                const page = filtered.slice(0, state.listPagesMax);
                const truncated = filtered.length > page.length;
                return {
                    Parts: page.map(({ body, ...meta }) => meta),
                    IsTruncated: truncated,
                    ...(truncated ? { NextPartNumberMarker: page[page.length - 1].PartNumber } : {}),
                };
            }

            if (name === "CompleteMultipartUploadCommand") {
                if (state.failCompleteMultipart) {
                    throw new Error("Simulated S3 CompleteMultipartUpload failure");
                }
                const mp = state.multiparts.get(input.UploadId);
                if (!mp) {
                    const err = new Error("NoSuchUpload");
                    err.name = "NoSuchUpload";
                    throw err;
                }
                const buffers = input.MultipartUpload.Parts.map((p) => {
                    const stored = mp.parts.get(p.PartNumber);
                    if (!stored || stored.ETag !== p.ETag) {
                        const err = new Error("InvalidPart");
                        err.name = "InvalidPart";
                        throw err;
                    }
                    return stored.body;
                });
                state.objects.set(`${input.Bucket}/${input.Key}`, {
                    body: Buffer.concat(buffers),
                    contentType: mp.contentType,
                });
                state.multiparts.delete(input.UploadId);
                return { Bucket: input.Bucket, Key: input.Key, ETag: `"final-${buffers.length}"` };
            }

            if (name === "AbortMultipartUploadCommand") {
                if (state.failAbortMultipart) {
                    throw new Error("Simulated S3 AbortMultipartUpload failure");
                }
                if (!state.multiparts.has(input.UploadId)) {
                    const err = new Error("NoSuchUpload");
                    err.name = "NoSuchUpload";
                    throw err;
                }
                state.multiparts.delete(input.UploadId);
                return {};
            }

            if (name === "HeadObjectCommand") {
                const obj = state.objects.get(`${input.Bucket}/${input.Key}`);
                if (!obj) {
                    const err = new Error("NotFound");
                    err.name = "NotFound";
                    err.$metadata = { httpStatusCode: 404 };
                    throw err;
                }
                return { ContentLength: obj.body.length, ETag: '"obj-etag"', ContentType: obj.contentType };
            }

            if (name === "GetObjectCommand") {
                const obj = state.objects.get(`${input.Bucket}/${input.Key}`);
                if (!obj) {
                    const err = new Error("NoSuchKey");
                    err.name = "NoSuchKey";
                    err.$metadata = { httpStatusCode: 404 };
                    throw err;
                }
                return { Body: Readable.from([obj.body]) };
            }

            if (name === "DeleteObjectCommand") {
                state.objects.delete(`${input.Bucket}/${input.Key}`);
                return {};
            }

            throw new Error(`Unexpected S3 command in test: ${name}`);
        },
    };

    const presignFn = async (_client, command, { expiresIn }) => {
        if (command.constructor.name === "UploadPartCommand") {
            return `https://s3.mock/put/${command.input.PartNumber}?exp=${expiresIn}`;
        }
        return `https://s3.mock/get/${encodeURIComponent(command.input.Key)}?exp=${expiresIn}`;
    };

    const putPart = (uploadId, partNumber, buf) => {
        const mp = state.multiparts.get(uploadId);
        mp.parts.set(partNumber, {
            PartNumber: partNumber,
            Size: buf.length,
            ETag: `"etag-${partNumber}"`,
            body: buf,
        });
    };

    return { state, client, presignFn, putPart };
}

let mock;

before(async () => {
    const db = await setUpSharedPoolSchema();
    pool = db.pool;
    tearDown = db.tearDown;

    process.env.STORAGE_PROVIDER = "s3";
    process.env.AWS_S3_BUCKET = "karna-user-storage-412807292894";
    process.env.MAX_FILE_SIZE_BYTES = String(500 * 1024 * 1024);
    process.env.USER_STORAGE_QUOTA_BYTES = String(600 * 1024 * 1024);

    repo = await import("../src/repositories/s3Uploads.repository.js");
    ({ createS3UploadsService } = await import("../src/service/s3Uploads.service.js"));
    ({ createS3VerificationService } = await import("../src/service/s3Verification.service.js"));
    defaultS3Adapter = (await import("../src/storage/s3StorageAdapter.js")).default;
    ({ createApp } = await import("../src/app.js"));

    activeUserId = USER_A;
    const app = createApp({
        authenticate: (req, _res, next) => {
            req.user = { id: activeUserId, email: "user@example.com" };
            next();
        },
    });

    await new Promise((resolve) => {
        server = app.listen(0, () => {
            baseUrl = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });
});

after(async () => {
    delete process.env.STORAGE_PROVIDER;
    delete process.env.MAX_FILE_SIZE_BYTES;
    delete process.env.USER_STORAGE_QUOTA_BYTES;
    defaultS3Adapter.setTestOverrides({});
    await new Promise((resolve) => server.close(resolve));
    const { chunkVerificationQueue } = await import("../src/queues/chunkVerification.queue.js");
    await chunkVerificationQueue.close().catch(() => {});
    await tearDown();
});

beforeEach(async () => {
    activeUserId = USER_A;
    await pool.query("TRUNCATE uploads CASCADE");
    mock = makeMockS3Client();
    defaultS3Adapter.setTestOverrides({ client: mock.client, presignFn: mock.presignFn });
});

afterEach(() => {
    defaultS3Adapter.setTestOverrides({});
});

const api = (path, init = {}) =>
    fetch(`${baseUrl}${path}`, {
        ...init,
        headers: {
            ...(init.headers || {}),
        },
    });

test("GET /files/uploads/config exposes S3 provider configuration without AWS credentials", async () => {
    const res = await api("/files/uploads/config");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.storageProvider, "s3");
    assert.equal(body.partNumberBase, 1);
    assert.equal("bucket" in body, false);
    assert.equal("accessKeyId" in body, false);
});

test("POST /files/uploads validates filename, MIME type, file size, and user quota", async () => {
    const hash = "a".repeat(64);

    // Invalid filename with slash
    const badName = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ fileName: "../secret.bin", mimeType: "application/octet-stream", expectedSize: 100, expectedHash: hash }),
    });
    assert.equal(badName.status, 400);

    // Invalid MIME type
    const badMime = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ fileName: "ok.bin", mimeType: "not-a-mime", expectedSize: 100, expectedHash: hash }),
    });
    assert.equal(badMime.status, 400);

    // Exceeds MAX_FILE_SIZE_BYTES (500 MiB)
    const tooLarge = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ fileName: "huge.bin", mimeType: "application/octet-stream", expectedSize: 550 * 1024 * 1024, expectedHash: hash }),
    });
    assert.equal(tooLarge.status, 413);

    // Reserve 400 MiB, then 250 MiB exceeds 600 MiB user quota
    const first = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ fileName: "part1.bin", mimeType: "application/octet-stream", expectedSize: 400 * 1024 * 1024, expectedHash: hash }),
    });
    assert.equal(first.status, 201);
    const firstSession = await first.json();

    const second = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ fileName: "part2.bin", mimeType: "application/octet-stream", expectedSize: 250 * 1024 * 1024, expectedHash: hash }),
    });
    assert.equal(second.status, 413);

    // Aborting first upload releases reserved quota so second now succeeds!
    const abortRes = await api(`/files/uploads/${firstSession.uploadId}/abort`, { method: "POST" });
    assert.equal(abortRes.status, 200);

    const retrySecond = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ fileName: "part2.bin", mimeType: "application/octet-stream", expectedSize: 250 * 1024 * 1024, expectedHash: hash }),
    });
    assert.equal(retrySecond.status, 201);
});

test("initialization creates INITIATING -> UPLOADING, scopes key without filename, and is idempotent", async () => {
    const key = crypto.randomUUID();
    const payload = {
        fileName: "My Sensitive Report (2026).pdf",
        mimeType: "application/pdf",
        expectedSize: 130 * 1024 * 1024,
        expectedHash: "b".repeat(64),
    };

    const res1 = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(payload),
    });
    assert.equal(res1.status, 201);
    const s1 = await res1.json();
    assert.equal(s1.storageProvider, "s3");
    assert.equal(s1.uploadStatus, "UPLOADING");
    assert.equal(s1.totalParts, 3);
    assert.equal("s3UploadId" in s1, false);
    assert.equal("storageKey" in s1, false);

    const row = await repo.getS3UploadById(s1.uploadId, USER_A);
    assert.equal(row.storage_key, `users/${USER_A}/files/${s1.uploadId}/attempts/${row.attempt_id}`);
    assert.equal(row.storage_key.includes("Report"), false);
    assert.equal(mock.state.multiparts.size, 1);

    // Retry with same Idempotency-Key must NOT create a second S3 multipart session.
    const res2 = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(payload),
    });
    assert.equal(res2.status, 200);
    const s2 = await res2.json();
    assert.equal(s2.uploadId, s1.uploadId);
    assert.equal(mock.state.multiparts.size, 1);

    // Different metadata with same Idempotency-Key is rejected with 409.
    const conflict = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ ...payload, expectedSize: 1234 }),
    });
    assert.equal(conflict.status, 409);
});

test("failure recovery during initialization: crash before S3 init & DB failure after S3 init", async () => {
    const key = crypto.randomUUID();
    const meta = {
        fileName: "init-crash.bin",
        mimeType: "application/octet-stream",
        expectedSize: 1000,
        expectedHash: "c".repeat(64),
    };

    // 1. S3 fails after DB INITIATING row was inserted -> retry with same Idempotency-Key recovers!
    mock.state.failCreateMultipart = true;
    const failRes = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(meta),
    });
    assert.equal(failRes.status, 500);

    const initiatingRow = await repo.getUploadByIdempotencyKey(key);
    assert.equal(initiatingRow.upload_status, "INITIATING");
    assert.equal(initiatingRow.s3_upload_id, null);

    mock.state.failCreateMultipart = false;
    const recoverRes = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(meta),
    });
    assert.equal(recoverRes.status, 200);
    const recoveredSession = await recoverRes.json();
    assert.equal(recoveredSession.uploadId, initiatingRow.id);
    assert.equal(recoveredSession.uploadStatus, "UPLOADING");

    // 2. S3 succeeds, DB markS3UploadUploading fails -> orphaned S3 session is aborted cleanly.
    const failingRepo = {
        ...repo,
        async markS3UploadUploading() {
            throw new Error("Simulated DB failure persisting UploadId");
        },
    };
    const svc = createS3UploadsService({
        repo: failingRepo,
        s3Adapter: defaultS3Adapter,
        enqueueVerification: async () => ({ enqueued: true }),
    });
    await assert.rejects(
        svc.initializeS3Upload(crypto.randomUUID(), meta, USER_A),
        /Simulated DB failure/,
    );
    // Only the first recovered upload remains in S3 multiparts; the orphaned one was aborted.
    assert.equal(mock.state.multiparts.size, 1);
});

test("part-urls validates partNumbers, checks S3 ListParts, skips uploaded parts, and rejects after abort", async () => {
    const res = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
            fileName: "three-parts.bin",
            mimeType: "application/octet-stream",
            expectedSize: 150 * 1024 * 1024, // 3 parts (64, 64, 22 MiB)
            expectedHash: "d".repeat(64),
        }),
    });
    const session = await res.json();
    const row = await repo.getS3UploadById(session.uploadId, USER_A);

    // Invalid part numbers (0 or > totalParts)
    const zeroPart = await api(`/files/uploads/${session.uploadId}/part-urls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ partNumbers: [0] }),
    });
    assert.equal(zeroPart.status, 400);

    const outOfRange = await api(`/files/uploads/${session.uploadId}/part-urls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ partNumbers: [4] }),
    });
    assert.equal(outOfRange.status, 400);

    // Simulate part 1 already present in S3 (with exact 64 MiB size)
    const part1Buf = Buffer.alloc(64 * 1024 * 1024, 1);
    mock.putPart(row.s3_upload_id, 1, part1Buf);

    const urlsRes = await api(`/files/uploads/${session.uploadId}/part-urls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ partNumbers: [1, 2, 3, 2] }),
    });
    assert.equal(urlsRes.status, 200);
    const urlsBody = await urlsRes.json();
    assert.deepEqual(urlsBody.alreadyUploadedParts, [1]);
    assert.deepEqual(
        urlsBody.urls.map((u) => u.partNumber),
        [2, 3],
    );
    assert.equal(urlsBody.urls[0].expectedSize, 64 * 1024 * 1024);
    assert.equal(urlsBody.urls[1].expectedSize, 22 * 1024 * 1024);

    // Abort upload -> future part-urls requests must be rejected (410).
    const abortRes = await api(`/files/uploads/${session.uploadId}/abort`, { method: "POST" });
    assert.equal(abortRes.status, 200);
    assert.equal(mock.state.multiparts.size, 0);

    const afterAbort = await api(`/files/uploads/${session.uploadId}/part-urls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ partNumbers: [2] }),
    });
    assert.equal(afterAbort.status, 410);
});

test("ownership isolation blocks User B across part-urls, status, parts, complete, abort, and download-url", async () => {
    const res = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
            fileName: "private.bin",
            mimeType: "application/octet-stream",
            expectedSize: 100,
            expectedHash: "e".repeat(64),
        }),
    });
    const session = await res.json();

    activeUserId = USER_B;
    assert.equal(
        (await api(`/files/uploads/${session.uploadId}/part-urls`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ partNumbers: [1] }),
        })).status,
        404,
    );
    assert.equal((await api(`/files/uploads/${session.uploadId}/status`)).status, 404);
    assert.equal((await api(`/files/uploads/${session.uploadId}/parts`)).status, 404);
    assert.equal((await api(`/files/uploads/${session.uploadId}/complete`, { method: "POST" })).status, 404);
    assert.equal((await api(`/files/uploads/${session.uploadId}/abort`, { method: "POST" })).status, 404);
    assert.equal((await api(`/files/${session.uploadId}/download-url`)).status, 404);
});

test("complete validates ListParts, prevents concurrent completions, blocks download until AVAILABLE, and serves presigned URL", async () => {
    const content = Buffer.from("full-s3-lifecycle-payload-content");
    const res = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
            fileName: "lifecycle.txt",
            mimeType: "text/plain",
            expectedSize: content.length,
            expectedHash: sha256(content),
        }),
    });
    const session = await res.json();
    const row = await repo.getS3UploadById(session.uploadId, USER_A);

    // Completing before part upload returns 409 and reverts COMPLETING -> UPLOADING.
    const earlyComplete = await api(`/files/uploads/${session.uploadId}/complete`, { method: "POST" });
    assert.equal(earlyComplete.status, 409);
    const earlyBody = await earlyComplete.json();
    assert.deepEqual(earlyBody.missingParts, [1]);

    // Upload part 1 to mock S3.
    mock.putPart(row.s3_upload_id, 1, content);

    // Fire two concurrent complete calls -> one transitions to PENDING_VERIFICATION (202),
    // the second gets either 409 (COMPLETING) or idempotent 202 (PENDING_VERIFICATION).
    const [c1, c2] = await Promise.all([
        api(`/files/uploads/${session.uploadId}/complete`, { method: "POST" }),
        api(`/files/uploads/${session.uploadId}/complete`, { method: "POST" }),
    ]);
    const statuses = [c1.status, c2.status].sort();
    assert.ok(statuses.includes(202));
    assert.ok(statuses.every((s) => s === 202 || s === 409));

    // While PENDING_VERIFICATION, download-url MUST be refused (409) and abort MUST be refused (409)!
    assert.equal((await api(`/files/${session.uploadId}/download-url`)).status, 409);
    assert.equal((await api(`/files/uploads/${session.uploadId}/abort`, { method: "POST" })).status, 409);

    // Run whole-file verification worker -> transitions to AVAILABLE / completed!
    const verifier = createS3VerificationService({
        repo,
        s3Adapter: defaultS3Adapter,
    });
    const verifySummary = await verifier.verifyPendingS3Uploads();
    assert.equal(verifySummary.verified, 1);

    // Presigned download URL now succeeds, while GET /files/:id refuses proxying S3 files.
    const dlUrlRes = await api(`/files/${session.uploadId}/download-url`);
    assert.equal(dlUrlRes.status, 200);
    const dlBody = await dlUrlRes.json();
    assert.ok(dlBody.url.startsWith("https://s3.mock/get/"));
    assert.equal(dlBody.storageProvider, "s3");

    const proxyRes = await api(`/files/${session.uploadId}`);
    assert.equal(proxyRes.status, 400);

    // Aborting an already AVAILABLE upload is refused with 409.
    assert.equal((await api(`/files/uploads/${session.uploadId}/abort`, { method: "POST" })).status, 409);

    // Deleting an AVAILABLE S3 file removes both S3 object and DB row.
    const delRes = await api(`/files/${session.uploadId}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    assert.equal(mock.state.objects.size, 0);
});

test("S3 CompleteMultipartUpload succeeds but DB update fails -> stuck COMPLETING reconciles safely", async () => {
    const content = Buffer.from("complete-then-db-fail");
    const init = await api("/files/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
            fileName: "stuck.bin",
            mimeType: "application/octet-stream",
            expectedSize: content.length,
            expectedHash: sha256(content),
        }),
    });
    const session = await init.json();
    const row = await repo.getS3UploadById(session.uploadId, USER_A);
    mock.putPart(row.s3_upload_id, 1, content);

    const flakyRepo = {
        ...repo,
        async markCompletingPendingVerification() {
            throw new Error("Simulated DB outage after S3 CompleteMultipartUpload");
        },
    };
    const svc = createS3UploadsService({
        repo: flakyRepo,
        s3Adapter: defaultS3Adapter,
        enqueueVerification: async () => ({ enqueued: true }),
    });

    await assert.rejects(svc.completeS3Upload(session.uploadId, USER_A), /Simulated DB outage/);

    // S3 object exists, DB row remained COMPLETING.
    const stuckRow = await repo.getS3UploadById(session.uploadId, USER_A);
    assert.equal(stuckRow.upload_status, "COMPLETING");
    assert.equal(mock.state.objects.size, 1);

    // Reconciling transitions COMPLETING -> PENDING_VERIFICATION without calling CompleteMultipartUpload again.
    const normalSvc = createS3UploadsService({
        repo,
        s3Adapter: defaultS3Adapter,
        enqueueVerification: async () => ({ enqueued: true }),
    });
    const reconciled = await normalSvc.reconcileCompletingS3Upload(stuckRow);
    assert.equal(reconciled.action, "pending_verification");

    const updated = await repo.getS3UploadById(session.uploadId, USER_A);
    assert.equal(updated.upload_status, "PENDING_VERIFICATION");
});

test("markS3UploadUploading DB commit-then-drop does not abort live S3 upload, and permanent vs transient S3 init errors behave properly", async () => {
    const meta = {
        fileName: "race-init.bin",
        mimeType: "application/octet-stream",
        expectedSize: 1000,
        expectedHash: "f".repeat(64),
    };

    // 1. markS3UploadUploading commits to DB, then throws simulated network drop:
    //    re-read finds UPLOADING with matching s3_upload_id and returns session WITHOUT aborting S3.
    const commitThenDropRepo = {
        ...repo,
        async markS3UploadUploading(uploadId, s3UploadId) {
            await repo.markS3UploadUploading(uploadId, s3UploadId);
            throw new Error("Simulated response socket drop after COMMIT");
        },
    };
    const svc1 = createS3UploadsService({
        repo: commitThenDropRepo,
        s3Adapter: defaultS3Adapter,
        enqueueVerification: async () => ({ enqueued: true }),
    });
    const recovered = await svc1.initializeS3Upload(crypto.randomUUID(), meta, USER_A);
    assert.equal(recovered.session.uploadStatus, "UPLOADING");
    assert.equal(mock.state.multiparts.size, 1);

    // 2. Permanent 403 AccessDenied on CreateMultipartUpload marks FAILED immediately and releases quota.
    const quotaConfig = () => ({
        provider: "s3",
        chunkSize: 64 * 1024 * 1024,
        maxFileSizeBytes: 5000,
        userQuotaBytes: 1500, // Only 500 remaining after first 1000-byte upload!
        s3: {
            bucket: "karna-user-storage-412807292894",
            region: "ap-south-1",
            uploadPartUrlTtlSeconds: 900,
            downloadUrlTtlSeconds: 300,
            maxPartUrlBatchSize: 100,
            maxParts: 10000,
            initiatingStaleTimeoutSeconds: 300,
            completingStaleTimeoutSeconds: 120,
            verificationStaleTimeoutSeconds: 300,
            maxVerificationAttempts: 5,
        },
    });
    const permS3 = {
        ...defaultS3Adapter,
        async createMultipartUpload() {
            const err = new Error("Access Denied");
            err.name = "AccessDenied";
            err.$metadata = { httpStatusCode: 403 };
            throw err;
        },
    };
    const svcPerm = createS3UploadsService({
        repo,
        s3Adapter: permS3,
        getConfig: quotaConfig,
        enqueueVerification: async () => ({ enqueued: true }),
    });
    const permKey = crypto.randomUUID();
    await assert.rejects(
        svcPerm.initializeS3Upload(permKey, { ...meta, expectedSize: 400 }, USER_A),
        (err) => err.statusCode === 502,
    );
    const permRow = await repo.getUploadByIdempotencyKey(permKey);
    assert.equal(permRow.upload_status, "FAILED");

    // Quota was released immediately, so a new 400-byte upload succeeds!
    const okSvc = createS3UploadsService({
        repo,
        s3Adapter: defaultS3Adapter,
        getConfig: quotaConfig,
        enqueueVerification: async () => ({ enqueued: true }),
    });
    const okRes = await okSvc.initializeS3Upload(
        crypto.randomUUID(),
        { ...meta, expectedSize: 400 },
        USER_A,
    );
    assert.equal(okRes.created, true);
});

test("abort during in-flight S3 CreateMultipartUpload cleans up returned UploadId and avoids double quota release", async () => {
    let resolveCreate;
    let createStartedResolve;
    const createStarted = new Promise((r) => {
        createStartedResolve = r;
    });
    let createdUploadId = null;

    const slowS3 = {
        ...defaultS3Adapter,
        async createMultipartUpload(args) {
            const res = await defaultS3Adapter.createMultipartUpload(args);
            createdUploadId = res.uploadId;
            createStartedResolve();
            await new Promise((r) => {
                resolveCreate = r;
            });
            return res;
        },
    };

    const svc = createS3UploadsService({
        repo,
        s3Adapter: slowS3,
        enqueueVerification: async () => ({ enqueued: true }),
    });

    const key = crypto.randomUUID();
    const initPromise = svc.initializeS3Upload(
        key,
        {
            fileName: "cancel-during-init.bin",
            mimeType: "application/octet-stream",
            expectedSize: 500,
            expectedHash: "b".repeat(64),
        },
        USER_A,
    );

    await createStarted;
    const row = await repo.getUploadByIdempotencyKey(key);
    assert.equal(row.upload_status, "INITIATING");

    // User cancels while S3 CreateMultipartUpload is still in flight
    const abortRes = await svc.abortS3Upload(row.id, USER_A);
    assert.equal(abortRes.uploadStatus, "ABORTED");

    // Now S3 CreateMultipartUpload finishes -> backend must abort the returned UploadId!
    resolveCreate();
    await assert.rejects(initPromise, (err) => err.statusCode === 409);

    assert.equal(mock.state.multiparts.has(createdUploadId), false);
    const client = await repo.beginTransaction();
    const quotaBytes = await repo.getUserQuotaUsageBytes(client, USER_A);
    await repo.rollbackTransaction(client);
    assert.equal(quotaBytes, 0);
});
