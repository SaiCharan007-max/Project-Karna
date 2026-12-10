// Chunk verification worker against a real PostgreSQL schema and real files:
// size and SHA-256 checks, claim fencing, concurrent processing, retries,
// job routing, and stalled assembly recovery.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { setUpSharedPoolSchema } from "./helpers/testDb.js";

let db;
let pool;
let repo;
let worker;
let workDir;

before(async () => {
    db = await setUpSharedPoolSchema();
    pool = db.pool;
    repo = await import("../src/repositories/chunks.repository.js");
    worker = await import("../src/service/chunkVerification.service.js");

    // Recovery builds paths from process.cwd(); keep them out of the real storage/.
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "karna-test-"));
    await fs.mkdir(path.join(workDir, "storage", "temp"), { recursive: true });
    await fs.mkdir(path.join(workDir, "storage", "finished"), { recursive: true });
    process.chdir(workDir);
});

after(async () => {
    await db?.tearDown();
    if (workDir) {
        process.chdir(os.tmpdir());
        await fs.rm(workDir, { recursive: true, force: true });
    }
});

// Each test starts with no attempts, so verifyPendingChunks only sees its own.
beforeEach(async () => {
    await pool.query(`DELETE FROM chunk_upload_attempts`);
});

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

const exists = (filePath) =>
    fs.stat(filePath).then(
        () => true,
        () => false,
    );

const newUpload = async (content) => {
    const upload = await repo.createResumableUpload(
        "file.bin",
        null,
        content.length,
        sha256(content),
        crypto.randomUUID(),
        ".bin",
        content.length,
        1,
    );

    return upload.id;
};

// Registers an attempt for chunk 0 the way uploadChunk does, writes `data` to
// its temp file and marks it pending verification. `expected` is what the
// client declared (size and hash).
const pendingAttempt = async (uploadId, data, expected = data) => {
    const attemptId = crypto.randomUUID();
    const directory = path.join(workDir, "storage", "chunks", uploadId);
    const tempPath = path.join(directory, `0.${attemptId}.uploading`);

    await fs.mkdir(directory, { recursive: true });

    const client = await repo.beginTransaction();
    await repo.lockUpload(client, uploadId);
    await repo.createChunkAttempt(
        client,
        attemptId,
        uploadId,
        0,
        expected.length,
        sha256(expected),
        tempPath,
    );
    await repo.updateUploadStatus(client, uploadId, "in_progress");
    await repo.commitTransaction(client);

    await fs.writeFile(tempPath, data);
    assert.ok(await repo.markAttemptPendingVerification(attemptId));

    return { attemptId, tempPath, partPath: path.join(directory, "0.part") };
};

const claim = async (attemptId) => {
    const claimed = await repo.claimPendingAttempt();
    assert.equal(claimed?.id, attemptId);
    return claimed;
};

const chunkRows = async (uploadId) =>
    (await pool.query(`SELECT * FROM upload_chunks WHERE upload_id = $1`, [uploadId])).rows;

const attemptRow = async (attemptId) =>
    (await pool.query(`SELECT * FROM chunk_upload_attempts WHERE id = $1`, [attemptId]))
        .rows[0] || null;

const expireClaim = (attemptId) =>
    pool.query(
        `UPDATE chunk_upload_attempts
        SET lease_expires_at = NOW() - INTERVAL '1 second'
        WHERE id = $1`,
        [attemptId],
    );

// ------------------------------------------------------------
// Verdicts
// ------------------------------------------------------------

test("success: chunk is recorded, renamed to .part and its attempt removed", async () => {
    const content = Buffer.from("hello chunk");
    const uploadId = await newUpload(content);
    const { attemptId, tempPath, partPath } = await pendingAttempt(uploadId, content);

    assert.equal(await worker.verifyChunkAttempt(await claim(attemptId)), "verified");

    const rows = await chunkRows(uploadId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hash, sha256(content));
    assert.equal(Number(rows[0].size), content.length);
    assert.equal(rows[0].storage_path, partPath);
    assert.equal(await fs.readFile(partPath, "utf8"), "hello chunk");
    assert.equal(await exists(tempPath), false);
    assert.equal(await attemptRow(attemptId), null);
});

test("invalid size: shorter and longer files are rejected and removed", async () => {
    for (const data of [Buffer.from("short"), Buffer.from("much longer than declared")]) {
        const expected = Buffer.from("exactly 16 bytes");
        const uploadId = await newUpload(expected);
        const { attemptId, tempPath, partPath } = await pendingAttempt(uploadId, data, expected);

        assert.equal(await worker.verifyChunkAttempt(await claim(attemptId)), "rejected");

        assert.equal((await chunkRows(uploadId)).length, 0);
        assert.equal(await exists(tempPath), false);
        assert.equal(await exists(partPath), false);
        assert.equal(await attemptRow(attemptId), null);
    }
});

test("invalid hash: same size, different bytes is rejected and removed", async () => {
    const expected = Buffer.from("expected bytes");
    const uploadId = await newUpload(expected);
    const { attemptId, tempPath } = await pendingAttempt(
        uploadId,
        Buffer.from("tampered bytes"),
        expected,
    );

    assert.equal(await worker.verifyChunkAttempt(await claim(attemptId)), "rejected");

    assert.equal((await chunkRows(uploadId)).length, 0);
    assert.equal(await exists(tempPath), false);
    assert.equal(await attemptRow(attemptId), null);
});

test("missing file: attempt is rejected so the client re-sends the chunk", async () => {
    const content = Buffer.from("will vanish");
    const uploadId = await newUpload(content);
    const { attemptId, tempPath } = await pendingAttempt(uploadId, content);
    await fs.rm(tempPath);

    assert.equal(await worker.verifyChunkAttempt(await claim(attemptId)), "rejected");
    assert.equal(await attemptRow(attemptId), null);
});

test("a valid chunk for an upload that no longer accepts chunks is rejected", async () => {
    const content = Buffer.from("too late");
    const uploadId = await newUpload(content);
    const { attemptId, tempPath } = await pendingAttempt(uploadId, content);
    await pool.query(`UPDATE uploads SET status = 'failed' WHERE id = $1`, [uploadId]);

    assert.equal(await worker.verifyChunkAttempt(await claim(attemptId)), "rejected");

    assert.equal((await chunkRows(uploadId)).length, 0);
    assert.equal(await exists(tempPath), false);
});

// ------------------------------------------------------------
// Stale, replaced and duplicate processing
// ------------------------------------------------------------

test("stale claim: a worker whose claim was taken over changes nothing", async () => {
    const content = Buffer.from("contended chunk");
    const uploadId = await newUpload(content);
    const { attemptId, tempPath } = await pendingAttempt(uploadId, content);
    const stale = await claim(attemptId);

    // Our lease expired and another worker reclaimed the attempt.
    await expireClaim(attemptId);
    const current = await claim(attemptId);

    assert.equal(await worker.verifyChunkAttempt(stale), "lost_claim");
    assert.equal((await chunkRows(uploadId)).length, 0);
    assert.equal(await exists(tempPath), true, "the file is left for the new owner");

    assert.equal(await worker.verifyChunkAttempt(current), "verified");
    assert.equal((await chunkRows(uploadId)).length, 1);
});

test("stale claim on an invalid chunk does not delete the new owner's file", async () => {
    const expected = Buffer.from("expected bytes");
    const uploadId = await newUpload(expected);
    const { attemptId, tempPath } = await pendingAttempt(
        uploadId,
        Buffer.from("tampered bytes"),
        expected,
    );
    const stale = await claim(attemptId);
    await expireClaim(attemptId);
    await claim(attemptId);

    assert.equal(await worker.verifyChunkAttempt(stale), "lost_claim");
    assert.equal(await exists(tempPath), true);
    assert.ok(await attemptRow(attemptId));
});

test("expired streaming attempts are never verified, only pending ones", async () => {
    const content = Buffer.from("still streaming");
    const uploadId = await newUpload(content);
    const attemptId = crypto.randomUUID();

    const client = await repo.beginTransaction();
    await repo.lockUpload(client, uploadId);
    await repo.createChunkAttempt(client, attemptId, uploadId, 0, 15, sha256(content), "/nope");
    await repo.commitTransaction(client);
    await expireClaim(attemptId);

    const outcomes = await worker.verifyPendingChunks();

    assert.deepEqual(outcomes, { verified: 0, rejected: 0, lost_claim: 0, failed: 0 });
    assert.equal((await attemptRow(attemptId)).status, "streaming");
});

test("duplicate processing: the same claim processed twice records the chunk once", async () => {
    const content = Buffer.from("process me twice");
    const uploadId = await newUpload(content);
    const { attemptId } = await pendingAttempt(uploadId, content);
    const claimed = await claim(attemptId);

    const results = await Promise.all([
        worker.verifyChunkAttempt(claimed),
        worker.verifyChunkAttempt(claimed),
    ]);

    assert.deepEqual(results.sort(), ["lost_claim", "verified"]);
    assert.equal((await chunkRows(uploadId)).length, 1);
});

test("duplicate jobs: concurrent sweeps verify every attempt exactly once", async () => {
    const uploads = [];

    for (let i = 0; i < 6; i++) {
        const content = Buffer.from(`chunk number ${i}`);
        const uploadId = await newUpload(content);
        await pendingAttempt(uploadId, content);
        uploads.push(uploadId);
    }

    const runs = await Promise.all([
        worker.verifyPendingChunks(),
        worker.verifyPendingChunks(),
        worker.verifyPendingChunks(),
    ]);

    const verified = runs.reduce((sum, run) => sum + run.verified, 0);
    assert.equal(verified, 6);
    assert.equal(runs.reduce((sum, run) => sum + run.failed, 0), 0);

    for (const uploadId of uploads) {
        assert.equal((await chunkRows(uploadId)).length, 1);
    }
});

test("crash after the rename: the next claim finishes from the .part file", async () => {
    const content = Buffer.from("renamed before crash");
    const uploadId = await newUpload(content);
    const { attemptId, tempPath, partPath } = await pendingAttempt(uploadId, content);
    const claimed = await claim(attemptId);

    // The previous worker renamed the file, then died before COMMIT.
    await fs.rename(tempPath, partPath);

    assert.equal(await worker.verifyChunkAttempt(claimed), "verified");
    assert.equal((await chunkRows(uploadId)).length, 1);
    assert.equal(await exists(partPath), true);
});

test("finalization waits for a request holding the upload lock", async () => {
    const content = Buffer.from("lock order");
    const uploadId = await newUpload(content);
    const { attemptId } = await pendingAttempt(uploadId, content);
    const claimed = await claim(attemptId);

    const holder = await repo.beginTransaction();
    await repo.lockUpload(holder, uploadId);

    let finished = false;
    const verifying = worker.verifyChunkAttempt(claimed).then(() => {
        finished = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(finished, false, "finalization must wait for the upload lock");

    await repo.rollbackTransaction(holder);
    await verifying;

    assert.equal((await chunkRows(uploadId)).length, 1);
});

// ------------------------------------------------------------
// Failure handling and retries
// ------------------------------------------------------------

test("a processing error rolls back, releases the claim for a retry and gives up eventually", async () => {
    const content = Buffer.from("rename will fail");
    const uploadId = await newUpload(content);
    const { attemptId, tempPath, partPath } = await pendingAttempt(uploadId, content);

    // A non-empty directory where the .part file goes makes the rename fail.
    await fs.mkdir(path.join(partPath, "blocker"), { recursive: true });

    const first = await worker.verifyPendingChunks();
    assert.equal(first.failed, 1);

    const row = await attemptRow(attemptId);
    assert.equal(row.status, "pending_verification");
    assert.equal(row.verification_attempts, 1);
    assert.equal((await chunkRows(uploadId)).length, 0, "the insert was rolled back");
    assert.equal(await exists(tempPath), true, "the chunk file is kept for the retry");

    const { rows } = await pool.query(
        `SELECT EXTRACT(EPOCH FROM lease_expires_at - NOW()) AS seconds
        FROM chunk_upload_attempts WHERE id = $1`,
        [attemptId],
    );
    assert.ok(
        rows[0].seconds > 0 && rows[0].seconds <= worker.VERIFICATION_RETRY_DELAY_SECONDS,
        "retry after the short delay, not the 5-minute claim lease",
    );

    // Not claimable again until the retry delay has passed.
    assert.equal((await worker.verifyPendingChunks()).failed, 0);

    // Simulate the remaining failed retries, then the next claim gives up.
    await pool.query(
        `UPDATE chunk_upload_attempts
        SET verification_attempts = $2, lease_expires_at = NOW() - INTERVAL '1 second'
        WHERE id = $1`,
        [attemptId, worker.MAX_VERIFICATION_ATTEMPTS],
    );

    const last = await worker.verifyPendingChunks();
    assert.equal(last.rejected, 1);
    assert.equal(await attemptRow(attemptId), null);
    assert.equal(await exists(tempPath), false);
    assert.equal((await chunkRows(uploadId)).length, 0);
});

test("a chunk recovers once the failure goes away", async () => {
    const content = Buffer.from("transient failure");
    const uploadId = await newUpload(content);
    const { attemptId, partPath } = await pendingAttempt(uploadId, content);
    await fs.mkdir(path.join(partPath, "blocker"), { recursive: true });

    assert.equal((await worker.verifyPendingChunks()).failed, 1);

    await fs.rm(partPath, { recursive: true });
    await expireClaim(attemptId);

    assert.equal((await worker.verifyPendingChunks()).verified, 1);
    assert.equal((await chunkRows(uploadId)).length, 1);
});

// ------------------------------------------------------------
// Job routing
// ------------------------------------------------------------

const stalledAssembly = async (content) => {
    const uploadId = await newUpload(content);

    const client = await repo.beginTransaction();
    await repo.lockUpload(client, uploadId);
    const token = await repo.beginAssembly(client, uploadId);
    await repo.commitTransaction(client);

    await pool.query(
        `UPDATE uploads SET updated_at = NOW() - INTERVAL '3 minutes' WHERE id = $1`,
        [uploadId],
    );

    return { uploadId, token };
};

const uploadStatus = async (uploadId) =>
    (await pool.query(`SELECT status FROM uploads WHERE id = $1`, [uploadId])).rows[0].status;

test("verify-chunks jobs only verify; the scheduled sweep also recovers", async () => {
    const { VERIFY_CHUNKS_JOB, CHUNK_MAINTENANCE_JOB } = await import(
        "../src/constants/chunkVerificationJobs.js"
    );

    const content = Buffer.from("routed chunk");
    const uploadId = await newUpload(content);
    await pendingAttempt(uploadId, content);
    const stalled = await stalledAssembly(Buffer.from("stalled"));

    const verifyResult = await worker.processChunkVerificationJob({ name: VERIFY_CHUNKS_JOB });
    assert.equal(verifyResult.verified, 1);
    assert.equal(await uploadStatus(stalled.uploadId), "assembling", "no recovery in a verify job");

    await worker.processChunkVerificationJob({ name: CHUNK_MAINTENANCE_JOB });
    assert.equal(await uploadStatus(stalled.uploadId), "in_progress");
});

// ------------------------------------------------------------
// Stalled assembly recovery
// ------------------------------------------------------------

test("recovery reverts a stalled assembly and removes the stalled assembler's temp file", async () => {
    const content = Buffer.from("partial assembly");
    const { uploadId, token } = await stalledAssembly(content);
    const tempPath = path.join(workDir, "storage", "temp", `${uploadId}.${token}.tmp`);
    await fs.writeFile(tempPath, "partial");

    await worker.recoverStaleAssemblies();

    const row = (await pool.query(`SELECT * FROM uploads WHERE id = $1`, [uploadId])).rows[0];
    assert.equal(row.status, "in_progress");
    assert.equal(row.assembly_token, null);
    assert.equal(await exists(tempPath), false);
    assert.equal(await repo.touchAssemblingUpload(uploadId, token), false);
});

test("recovery completes a stalled assembly whose final file is valid", async () => {
    const content = Buffer.from("fully assembled");
    const { uploadId } = await stalledAssembly(content);
    const finalPath = path.join(workDir, "storage", "finished", `${uploadId}.bin`);
    await fs.writeFile(finalPath, content);

    await worker.recoverStaleAssemblies();

    const row = (await pool.query(`SELECT * FROM uploads WHERE id = $1`, [uploadId])).rows[0];
    assert.equal(row.status, "completed");
    assert.equal(row.storage_path, finalPath);
    assert.equal(row.assembly_token, null);
});
