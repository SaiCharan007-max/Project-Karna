import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";

import { setUpSharedPoolSchema } from "./helpers/testDb.js";

let pool;
let tearDown;
let repo;
let createS3UploadsService;
let createS3VerificationService;

const USER_ID = "11111111-1111-4111-8111-111111111111";

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function makeMockS3() {
    const state = {
        multiparts: new Map(), // uploadId -> { bucket, key, parts: Map }
        objects: new Map(), // `${bucket}/${key}` -> { body: Buffer, contentType }
        seq: 0,
        failComplete: false,
        failAbort: false,
    };

    const adapter = {
        async createMultipartUpload({ bucket, key }) {
            state.seq += 1;
            const uploadId = `s3-up-${state.seq}`;
            state.multiparts.set(uploadId, { bucket, key, parts: new Map() });
            return { uploadId, bucket, key };
        },
        async getUploadPartPresignedUrl({ partNumber }) {
            return `https://s3.mock/put/${partNumber}`;
        },
        async listAllParts({ uploadId }) {
            const mp = state.multiparts.get(uploadId);
            if (!mp) {
                const err = new Error("NoSuchUpload");
                err.name = "NoSuchUpload";
                throw err;
            }
            return Array.from(mp.parts.values()).sort((a, b) => a.partNumber - b.partNumber);
        },
        async completeMultipartUpload({ bucket, key, uploadId, parts }) {
            if (state.failComplete) {
                throw new Error("Simulated S3 complete error");
            }
            const mp = state.multiparts.get(uploadId);
            if (!mp) {
                const err = new Error("NoSuchUpload");
                err.name = "NoSuchUpload";
                throw err;
            }
            const buffers = parts.map((p) => mp.parts.get(p.partNumber).body);
            const full = Buffer.concat(buffers);
            state.objects.set(`${bucket}/${key}`, { body: full });
            state.multiparts.delete(uploadId);
            return { bucket, key, eTag: `"final-${parts.length}"` };
        },
        async abortMultipartUpload({ uploadId }) {
            if (state.failAbort) {
                throw new Error("Transient S3 abort failure");
            }
            const existed = state.multiparts.delete(uploadId);
            return { aborted: true, alreadyGone: !existed };
        },
        async getDownloadPresignedUrl({ bucket, key }) {
            return `https://s3.mock/get/${bucket}/${key}`;
        },
        async headObject({ bucket, key }) {
            const obj = state.objects.get(`${bucket}/${key}`);
            if (!obj) return { exists: false };
            return { exists: true, contentLength: obj.body.length, eTag: '"head"' };
        },
        async getObjectStream({ bucket, key }) {
            const obj = state.objects.get(`${bucket}/${key}`);
            if (!obj) {
                const err = new Error("NoSuchKey");
                err.name = "NoSuchKey";
                err.$metadata = { httpStatusCode: 404 };
                throw err;
            }
            // Emit small slices to confirm streaming verification never assumes single buffer.
            const mid = Math.floor(obj.body.length / 2);
            return Readable.from([obj.body.subarray(0, mid), obj.body.subarray(mid)]);
        },
        async deleteObject({ bucket, key }) {
            state.objects.delete(`${bucket}/${key}`);
            return { deleted: true };
        },
    };

    const putPart = (uploadId, partNumber, buf) => {
        const mp = state.multiparts.get(uploadId);
        mp.parts.set(partNumber, {
            partNumber,
            size: buf.length,
            eTag: `"part-${partNumber}-${sha256(buf).slice(0, 8)}"`,
            body: buf,
        });
    };

    return { state, adapter, putPart };
}

before(async () => {
    const db = await setUpSharedPoolSchema();
    pool = db.pool;
    tearDown = db.tearDown;

    repo = await import("../src/repositories/s3Uploads.repository.js");
    ({ createS3UploadsService } = await import("../src/service/s3Uploads.service.js"));
    ({ createS3VerificationService } = await import("../src/service/s3Verification.service.js"));
});

after(async () => {
    await tearDown();
});

beforeEach(async () => {
    await pool.query("TRUNCATE uploads CASCADE");
});

const testConfig = () => ({
    provider: "s3",
    chunkSize: 10,
    maxFileSizeBytes: 10000,
    userQuotaBytes: 50000,
    s3: {
        bucket: "karna-user-storage-412807292894",
        region: "ap-south-1",
        uploadPartUrlTtlSeconds: 900,
        downloadUrlTtlSeconds: 300,
        maxPartUrlBatchSize: 100,
        maxParts: 10000,
        initiatingStaleTimeoutSeconds: 1,
        completingStaleTimeoutSeconds: 1,
        verificationStaleTimeoutSeconds: 1,
        maxVerificationAttempts: 2,
    },
});

test("worker streams S3 object, verifies SHA-256 incrementally, and marks AVAILABLE", async () => {
    const mock = makeMockS3();
    const payload = Buffer.from("karna-s3-streaming-verification-payload");
    const service = createS3UploadsService({
        repo,
        s3Adapter: mock.adapter,
        getConfig: testConfig,
        enqueueVerification: async () => ({ enqueued: true }),
    });
    const verifier = createS3VerificationService({
        repo,
        s3Adapter: mock.adapter,
        getConfig: testConfig,
    });

    const { session } = await service.initializeS3Upload(
        crypto.randomUUID(),
        {
            fileName: "verify.bin",
            mimeType: "application/octet-stream",
            expectedSize: payload.length,
            expectedHash: sha256(payload),
        },
        USER_ID,
    );

    const row = await repo.getS3UploadById(session.uploadId, USER_ID);
    for (let i = 0; i < session.totalParts; i++) {
        mock.putPart(row.s3_upload_id, i + 1, payload.subarray(i * 10, (i + 1) * 10));
    }

    const completeRes = await service.completeS3Upload(session.uploadId, USER_ID);
    assert.equal(completeRes.uploadStatus, "PENDING_VERIFICATION");

    const summary = await verifier.verifyPendingS3Uploads();
    assert.deepEqual(summary, { verified: 1, rejected: 0, lost_claim: 0, failed: 0 });

    const finalRow = await repo.getS3UploadById(session.uploadId, USER_ID);
    assert.equal(finalRow.status, "completed");
    assert.equal(finalRow.upload_status, "AVAILABLE");
    assert.equal(Number(finalRow.total_size), payload.length);
    assert.equal(finalRow.actual_hash, sha256(payload));
    assert.ok(finalRow.verified_at);
});

test("worker deletes S3 object and marks FAILED when SHA-256 mismatches", async () => {
    const mock = makeMockS3();
    const actualData = Buffer.from("tampered-bytes-12345");
    const wrongHash = sha256(Buffer.from("expected-bytes-12345"));

    const service = createS3UploadsService({
        repo,
        s3Adapter: mock.adapter,
        getConfig: testConfig,
        enqueueVerification: async () => ({ enqueued: true }),
    });
    const verifier = createS3VerificationService({
        repo,
        s3Adapter: mock.adapter,
        getConfig: testConfig,
    });

    const { session } = await service.initializeS3Upload(
        crypto.randomUUID(),
        {
            fileName: "badhash.bin",
            mimeType: "application/octet-stream",
            expectedSize: actualData.length,
            expectedHash: wrongHash,
        },
        USER_ID,
    );

    const row = await repo.getS3UploadById(session.uploadId, USER_ID);
    mock.putPart(row.s3_upload_id, 1, actualData.subarray(0, 10));
    mock.putPart(row.s3_upload_id, 2, actualData.subarray(10));

    await service.completeS3Upload(session.uploadId, USER_ID);
    const summary = await verifier.verifyPendingS3Uploads();
    assert.deepEqual(summary, { verified: 0, rejected: 1, lost_claim: 0, failed: 0 });

    const finalRow = await repo.getS3UploadById(session.uploadId, USER_ID);
    assert.equal(finalRow.status, "failed");
    assert.equal(finalRow.upload_status, "FAILED");
    assert.equal(mock.state.objects.size, 0);
});

test("worker crash during verification reclaims stale lease and recovers cleanly", async () => {
    const mock = makeMockS3();
    const data = Buffer.from("crash-recovery-test-data");

    const service = createS3UploadsService({
        repo,
        s3Adapter: mock.adapter,
        getConfig: testConfig,
        enqueueVerification: async () => ({ enqueued: true }),
    });
    const verifier = createS3VerificationService({
        repo,
        s3Adapter: mock.adapter,
        getConfig: testConfig,
    });

    const { session } = await service.initializeS3Upload(
        crypto.randomUUID(),
        {
            fileName: "crash.bin",
            mimeType: "application/octet-stream",
            expectedSize: data.length,
            expectedHash: sha256(data),
        },
        USER_ID,
    );

    const row = await repo.getS3UploadById(session.uploadId, USER_ID);
    mock.putPart(row.s3_upload_id, 1, data.subarray(0, 10));
    mock.putPart(row.s3_upload_id, 2, data.subarray(10, 20));
    mock.putPart(row.s3_upload_id, 3, data.subarray(20));

    await service.completeS3Upload(session.uploadId, USER_ID);

    // Simulate a crashed worker that claimed the row and died 10s ago.
    await pool.query(
        `UPDATE uploads
        SET assembly_token = gen_random_uuid(),
            verification_attempts = 1,
            updated_at = NOW() - INTERVAL '10 seconds'
        WHERE id = $1`,
        [session.uploadId],
    );

    const summary = await verifier.verifyPendingS3Uploads();
    assert.equal(summary.verified, 1);

    const finalRow = await repo.getS3UploadById(session.uploadId, USER_ID);
    assert.equal(finalRow.upload_status, "AVAILABLE");
});

test("recoverS3Uploads reconciles stale INITIATING, COMPLETING, expired UPLOADING, and pending ABORTED cleanup", async () => {
    const mock = makeMockS3();
    const data = Buffer.from("reconcile-completing-bytes");

    const verifier = createS3VerificationService({
        repo,
        s3Adapter: mock.adapter,
        getConfig: testConfig,
    });

    // 1. Stale INITIATING upload
    const staleInitId = crypto.randomUUID();
    await pool.query(
        `INSERT INTO uploads (
            id, owner_id, original_name, mime_type, extension,
            expected_size, expected_hash, storage_provider, bucket, storage_key,
            attempt_id, chunk_size, total_parts, status, upload_status, idempotency_key, updated_at
        ) VALUES (
            $1, $2, 'stale-init.bin', 'application/octet-stream', '.bin',
            20, $3, 's3', 'karna-user-storage-412807292894', $4,
            gen_random_uuid(), 10, 2, 'initiated', 'INITIATING', gen_random_uuid(),
            NOW() - INTERVAL '10 seconds'
        )`,
        [staleInitId, USER_ID, sha256(data), `users/${USER_ID}/files/${staleInitId}/attempts/a1`],
    );

    // 2. Stale COMPLETING upload where S3 already finished CompleteMultipartUpload before DB crash
    const completingId = crypto.randomUUID();
    const completingKey = `users/${USER_ID}/files/${completingId}/attempts/a2`;
    mock.state.objects.set(`karna-user-storage-412807292894/${completingKey}`, { body: data });
    await pool.query(
        `INSERT INTO uploads (
            id, owner_id, original_name, mime_type, extension,
            expected_size, expected_hash, storage_provider, bucket, storage_key,
            s3_upload_id, attempt_id, chunk_size, total_parts, status, upload_status, idempotency_key, updated_at
        ) VALUES (
            $1, $2, 'stale-complete.bin', 'application/octet-stream', '.bin',
            $3, $4, 's3', 'karna-user-storage-412807292894', $5,
            'gone-s3-id', gen_random_uuid(), 10, 3, 'assembling', 'COMPLETING', gen_random_uuid(),
            NOW() - INTERVAL '10 seconds'
        )`,
        [completingId, USER_ID, data.length, sha256(data), completingKey],
    );

    // 3. Expired UPLOADING session past TTL
    const mpExpired = await mock.adapter.createMultipartUpload({
        bucket: "karna-user-storage-412807292894",
        key: `users/${USER_ID}/files/exp/attempts/a3`,
    });
    const expiredId = crypto.randomUUID();
    await pool.query(
        `INSERT INTO uploads (
            id, owner_id, original_name, mime_type, extension,
            expected_size, expected_hash, storage_provider, bucket, storage_key,
            s3_upload_id, attempt_id, chunk_size, total_parts, status, upload_status, idempotency_key, updated_at
        ) VALUES (
            $1, $2, 'expired.bin', 'application/octet-stream', '.bin',
            20, $3, 's3', 'karna-user-storage-412807292894', $4,
            $5, gen_random_uuid(), 10, 2, 'in_progress', 'UPLOADING', gen_random_uuid(),
            NOW() - INTERVAL '120 seconds'
        )`,
        [expiredId, USER_ID, sha256(data), `users/${USER_ID}/files/exp/attempts/a3`, mpExpired.uploadId],
    );

    // 4. ABORTED upload whose S3 abort failed earlier and still has s3_upload_id
    const mpAborted = await mock.adapter.createMultipartUpload({
        bucket: "karna-user-storage-412807292894",
        key: `users/${USER_ID}/files/abt/attempts/a4`,
    });
    const abortedId = crypto.randomUUID();
    await pool.query(
        `INSERT INTO uploads (
            id, owner_id, original_name, mime_type, extension,
            expected_size, expected_hash, storage_provider, bucket, storage_key,
            s3_upload_id, attempt_id, chunk_size, total_parts, status, upload_status, idempotency_key, aborted_at
        ) VALUES (
            $1, $2, 'aborted-retry.bin', 'application/octet-stream', '.bin',
            20, $3, 's3', 'karna-user-storage-412807292894', $4,
            $5, gen_random_uuid(), 10, 2, 'aborted', 'ABORTED', gen_random_uuid(), NOW()
        )`,
        [abortedId, USER_ID, sha256(data), `users/${USER_ID}/files/abt/attempts/a4`, mpAborted.uploadId],
    );

    const summary = await verifier.recoverS3Uploads({ staleUploadTtlSeconds: 60 });
    assert.equal(summary.staleInitiatingFailed, 1);
    assert.equal(summary.completingReconciled, 1);
    assert.equal(summary.verification.verified, 1);
    assert.equal(summary.expiredAborted, 1);
    assert.equal(summary.abortRetriesCleared, 1);

    assert.equal((await repo.getS3UploadById(staleInitId)).upload_status, "FAILED");
    assert.equal((await repo.getS3UploadById(completingId)).upload_status, "AVAILABLE");
    assert.equal((await repo.getS3UploadById(expiredId)).upload_status, "ABORTED");
    assert.equal((await repo.getS3UploadById(abortedId)).s3_upload_id, null);
    assert.equal(mock.state.multiparts.size, 0);
});

test("verification lease loss increments lost_claim instead of failed, and concurrent recoverS3Uploads claims stale COMPLETING once", async () => {
    const mock = makeMockS3();
    const data = Buffer.from("lease-loss-and-concurrent-reconcile");
    let streamWaitResolve;
    const streamEntered = new Promise((resolve) => {
        const origGetStream = mock.adapter.getObjectStream;
        mock.adapter.getObjectStream = async (args) => {
            const inner = await origGetStream(args);
            async function* slowGen() {
                resolve();
                await new Promise((r) => {
                    streamWaitResolve = r;
                });
                for await (const chunk of inner) yield chunk;
            }
            return Readable.from(slowGen());
        };
    });

    const service = createS3UploadsService({
        repo,
        s3Adapter: mock.adapter,
        getConfig: testConfig,
        enqueueVerification: async () => ({ enqueued: true }),
    });

    const { session } = await service.initializeS3Upload(
        crypto.randomUUID(),
        {
            fileName: "lease.bin",
            mimeType: "application/octet-stream",
            expectedSize: data.length,
            expectedHash: sha256(data),
        },
        USER_ID,
    );
    const row = await repo.getS3UploadById(session.uploadId, USER_ID);
    for (let i = 0; i < session.totalParts; i++) {
        mock.putPart(row.s3_upload_id, i + 1, data.subarray(i * 10, (i + 1) * 10));
    }
    await service.completeS3Upload(session.uploadId, USER_ID);

    const verifier = createS3VerificationService({
        repo,
        s3Adapter: mock.adapter,
        getConfig: testConfig,
        leaseRenewIntervalMs: 15,
    });

    const verifyPromise = verifier.verifyPendingS3Uploads();
    await streamEntered;
    // Steal assembly_token in DB while stream is reading -> heartbeat fails and triggers leaseLost
    await pool.query(`UPDATE uploads SET assembly_token = gen_random_uuid() WHERE id = $1`, [
        session.uploadId,
    ]);
    await new Promise((r) => setTimeout(r, 40));
    streamWaitResolve();

    const summary = await verifyPromise;
    assert.deepEqual(summary, { verified: 0, rejected: 0, lost_claim: 1, failed: 0 });

    // Concurrent recoverS3Uploads on a stale COMPLETING row claims it once
    const completingId = crypto.randomUUID();
    const key = `users/${USER_ID}/files/${completingId}/attempts/c1`;
    mock.state.objects.set(`karna-user-storage-412807292894/${key}`, { body: data });
    await pool.query(
        `INSERT INTO uploads (
            id, owner_id, original_name, mime_type, extension,
            expected_size, expected_hash, storage_provider, bucket, storage_key,
            s3_upload_id, attempt_id, chunk_size, total_parts, status, upload_status, idempotency_key, updated_at
        ) VALUES (
            $1, $2, 'concurrent-complete.bin', 'application/octet-stream', '.bin',
            $3, $4, 's3', 'karna-user-storage-412807292894', $5,
            'gone-id', gen_random_uuid(), 10, 4, 'assembling', 'COMPLETING', gen_random_uuid(),
            NOW() - INTERVAL '10 seconds'
        )`,
        [completingId, USER_ID, data.length, sha256(data), key],
    );

    // Clear the previous upload so recovery only claims completingId
    await pool.query(`DELETE FROM uploads WHERE id = $1`, [session.uploadId]);
    const origGetStreamRestore = async ({ bucket, key: objKey }) => {
        const obj = mock.state.objects.get(`${bucket}/${objKey}`);
        return Readable.from([obj.body]);
    };
    const concurrentVerifier = createS3VerificationService({
        repo,
        s3Adapter: { ...mock.adapter, getObjectStream: origGetStreamRestore },
        getConfig: testConfig,
    });

    const [r1, r2] = await Promise.all([
        concurrentVerifier.recoverS3Uploads({ staleUploadTtlSeconds: 60 }),
        concurrentVerifier.recoverS3Uploads({ staleUploadTtlSeconds: 60 }),
    ]);
    assert.equal(r1.completingReconciled + r2.completingReconciled, 1);
    assert.equal((await repo.getS3UploadById(completingId)).upload_status, "AVAILABLE");
});
