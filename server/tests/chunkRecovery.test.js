import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { setUpSharedPoolSchema } from "./helpers/testDb.js";

let db;
let pool;
let chunkRepo;
let verificationService;
let recoveryService;
let workDir;
let chunksRoot;
let tempRoot;
let finishedRoot;

before(async () => {
    process.env.REDIS_URL = "redis://localhost:6379/15";

    db = await setUpSharedPoolSchema();
    pool = db.pool;

    chunkRepo = await import("../src/repositories/chunks.repository.js");
    verificationService = await import("../src/service/chunkVerification.service.js");
    recoveryService = await import("../src/service/chunkRecovery.service.js");

    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "karna-chunk-recovery-"));
    chunksRoot = path.join(workDir, "storage", "chunks");
    tempRoot = path.join(workDir, "storage", "temp");
    finishedRoot = path.join(workDir, "storage", "finished");
    await fs.mkdir(chunksRoot, { recursive: true });
    await fs.mkdir(tempRoot, { recursive: true });
    await fs.mkdir(finishedRoot, { recursive: true });
    process.chdir(workDir);
});

after(async () => {
    await db?.tearDown();
    if (workDir) {
        process.chdir(os.tmpdir());
        await fs.rm(workDir, { recursive: true, force: true });
    }
});

beforeEach(async () => {
    await pool.query(`DELETE FROM chunk_upload_attempts`);
    await pool.query(`DELETE FROM upload_chunks`);
    await pool.query(`DELETE FROM uploads`);

    for (const dir of [chunksRoot, tempRoot, finishedRoot]) {
        await fs.rm(dir, { recursive: true, force: true });
        await fs.mkdir(dir, { recursive: true });
    }
});

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

const exists = (targetPath) =>
    fs.stat(targetPath).then(
        () => true,
        () => false,
    );

const agePath = async (targetPath, ageMs) => {
    const past = new Date(Date.now() - ageMs);
    await fs.utimes(targetPath, past, past);
};

const newUpload = async ({
    name = "video.mkv",
    chunks = [Buffer.from("chunk-zero"), Buffer.from("chunk-one")],
    chunkSize = null,
} = {}) => {
    const full = Buffer.concat(chunks);
    const sizePerChunk = chunkSize ?? chunks[0].length;
    const upload = await chunkRepo.createResumableUpload(
        name,
        "application/octet-stream",
        full.length,
        sha256(full),
        crypto.randomUUID(),
        path.extname(name),
        sizePerChunk,
        chunks.length,
    );
    return { uploadId: upload.id, full, chunks, chunkSize: sizePerChunk };
};

const addAttempt = async (
    uploadId,
    chunkNumber,
    data,
    { expected = data, pending = false, expiredStream = false } = {},
) => {
    const attemptId = crypto.randomUUID();
    const dir = path.join(chunksRoot, uploadId);
    await fs.mkdir(dir, { recursive: true });
    const tempPath = path.join(dir, `${chunkNumber}.${attemptId}.uploading`);
    await fs.writeFile(tempPath, data);

    const client = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(client, uploadId);
    await chunkRepo.updateUploadStatus(client, uploadId, "in_progress");
    await chunkRepo.createChunkAttempt(
        client,
        attemptId,
        uploadId,
        chunkNumber,
        expected.length,
        sha256(expected),
        tempPath,
    );
    await chunkRepo.commitTransaction(client);

    if (pending) {
        await chunkRepo.markAttemptPendingVerification(attemptId);
    } else if (expiredStream) {
        await pool.query(
            `UPDATE chunk_upload_attempts SET lease_expires_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`,
            [attemptId],
        );
    }

    return { attemptId, tempPath, partPath: path.join(dir, `${chunkNumber}.part`) };
};

const addVerifiedChunk = async (uploadId, chunkNumber, data) => {
    const dir = path.join(chunksRoot, uploadId);
    await fs.mkdir(dir, { recursive: true });
    const partPath = path.join(dir, `${chunkNumber}.part`);
    await fs.writeFile(partPath, data);

    const client = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(client, uploadId);
    await chunkRepo.updateUploadStatus(client, uploadId, "in_progress");
    await chunkRepo.insertVerifiedChunk(
        client,
        uploadId,
        chunkNumber,
        data.length,
        sha256(data),
        partPath,
    );
    await chunkRepo.commitTransaction(client);
    return partPath;
};

const uploadRow = async (uploadId) =>
    (await pool.query(`SELECT * FROM uploads WHERE id = $1`, [uploadId])).rows[0] || null;

// ------------------------------------------------------------------
// 1. Successful chunk verification
// ------------------------------------------------------------------
test("1. successful chunk verification records chunk, renames .uploading to .part, and removes attempt", async () => {
    const content = Buffer.from("hello-verified-chunk");
    const { uploadId } = await newUpload({ chunks: [content] });
    const { attemptId, tempPath, partPath } = await addAttempt(uploadId, 0, content, { pending: true });

    const outcome = await verificationService.verifyPendingChunks();
    assert.equal(outcome.verified, 1);
    assert.equal(await exists(tempPath), false);
    assert.equal(await exists(partPath), true);
    assert.equal(
        (await pool.query(`SELECT 1 FROM chunk_upload_attempts WHERE id = $1`, [attemptId])).rowCount,
        0,
    );
    assert.deepEqual(await chunkRepo.getChunkStates(uploadId), [
        { chunk_number: 0, status: "uploaded" },
    ]);
});

// ------------------------------------------------------------------
// 2. Invalid chunk size or hash
// ------------------------------------------------------------------
test("2. invalid chunk size or hash is rejected and its temporary file is cleaned up", async () => {
    const expected = Buffer.from("expected-payload-16");
    const { uploadId } = await newUpload({ chunks: [expected] });

    // Wrong size
    const short = await addAttempt(uploadId, 0, Buffer.from("short"), { expected, pending: true });
    assert.equal((await verificationService.verifyPendingChunks()).rejected, 1);
    assert.equal(await exists(short.tempPath), false);
    assert.equal((await chunkRepo.getChunkStates(uploadId)).length, 0);

    // Same size, wrong SHA-256 hash
    const tampered = await addAttempt(uploadId, 0, Buffer.from("tampered-payload!"), {
        expected,
        pending: true,
    });
    assert.equal((await verificationService.verifyPendingChunks()).rejected, 1);
    assert.equal(await exists(tampered.tempPath), false);
    assert.equal((await chunkRepo.getChunkStates(uploadId)).length, 0);
});

// ------------------------------------------------------------------
// 3. Verification job retry and max-attempt limit
// ------------------------------------------------------------------
test("3. verification failure releases claim for retry and rejects after max attempts", async () => {
    const content = Buffer.from("retryable-chunk");
    const { uploadId } = await newUpload({ chunks: [content] });
    const { attemptId, tempPath, partPath } = await addAttempt(uploadId, 0, content, { pending: true });

    // Non-empty directory at 0.part causes rename to fail transiently.
    await fs.mkdir(path.join(partPath, "blocker"), { recursive: true });
    const firstRun = await verificationService.verifyPendingChunks();
    assert.equal(firstRun.failed, 1);

    const afterFail = (await pool.query(`SELECT * FROM chunk_upload_attempts WHERE id = $1`, [attemptId])).rows[0];
    assert.equal(afterFail.verification_attempts, 1);
    assert.equal(await exists(tempPath), true);

    // Remove blocker and expire retry delay -> succeeds on retry.
    await fs.rm(partPath, { recursive: true });
    await pool.query(
        `UPDATE chunk_upload_attempts SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`,
        [attemptId],
    );
    const secondRun = await verificationService.verifyPendingChunks();
    assert.equal(secondRun.verified, 1);
    assert.equal(await exists(partPath), true);

    // Separate upload hitting MAX_VERIFICATION_ATTEMPTS gives up and cleans up.
    const secondUpload = await newUpload({ chunks: [content] });
    const maxAttempt = await addAttempt(secondUpload.uploadId, 0, content, { pending: true });
    await pool.query(
        `UPDATE chunk_upload_attempts SET verification_attempts = $2 WHERE id = $1`,
        [maxAttempt.attemptId, verificationService.MAX_VERIFICATION_ATTEMPTS],
    );
    const exhausted = await verificationService.verifyPendingChunks();
    assert.equal(exhausted.rejected, 1);
    assert.equal(await exists(maxAttempt.tempPath), false);
});

// ------------------------------------------------------------------
// 4. Successful file assembly (including auto-assembly when /complete wasn't called)
// ------------------------------------------------------------------
test("4. upload with all verified chunks in in_progress is assembled, verified, and completed", async () => {
    const chunks = [Buffer.from("part-zero-"), Buffer.from("part-one")];
    const { uploadId, full } = await newUpload({ name: "movie.mkv", chunks });
    await addVerifiedChunk(uploadId, 0, chunks[0]);
    await addVerifiedChunk(uploadId, 1, chunks[1]);

    // Idle past readyIdleSeconds (client disconnected before calling POST /complete).
    await pool.query(
        `UPDATE uploads SET updated_at = NOW() - INTERVAL '3 minutes' WHERE id = $1`,
        [uploadId],
    );

    const summary = await recoveryService.recoverUploads();
    assert.equal(summary.assemblies.completed, 1);
    assert.equal(summary.assemblies.reassembled, 1);

    const row = await uploadRow(uploadId);
    assert.equal(row.status, "completed");
    assert.equal(row.assembly_token, null);
    assert.equal(Number(row.total_size), full.length);
    assert.equal(row.actual_hash, sha256(full));
    assert.equal(sha256(await fs.readFile(row.storage_path)), sha256(full));
    assert.equal(await exists(path.join(chunksRoot, uploadId)), false);
});

// ------------------------------------------------------------------
// 5. Interrupted assembly recovery
// ------------------------------------------------------------------
test("5. interrupted assembly recovers from verified parts, reverts on missing parts, or completes from finished/", async () => {
    // 5a: Crashed mid-stream during assembly with all verified parts intact -> re-assembled & completed.
    const chunks = [Buffer.from("alpha-"), Buffer.from("beta")];
    const a = await newUpload({ name: "a.bin", chunks });
    await addVerifiedChunk(a.uploadId, 0, chunks[0]);
    await addVerifiedChunk(a.uploadId, 1, chunks[1]);
    let client = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(client, a.uploadId);
    const tokenA = await chunkRepo.beginAssembly(client, a.uploadId);
    await chunkRepo.commitTransaction(client);
    const oldTempA = path.join(tempRoot, `${a.uploadId}.${tokenA}.tmp`);
    await fs.writeFile(oldTempA, "partial");
    await pool.query(`UPDATE uploads SET updated_at = NOW() - INTERVAL '3 minutes' WHERE id = $1`, [a.uploadId]);

    // 5b: Crashed with missing .part file -> un-records missing chunk and reverts to in_progress.
    const b = await newUpload({ name: "b.bin", chunks });
    const partB0 = await addVerifiedChunk(b.uploadId, 0, chunks[0]);
    await addVerifiedChunk(b.uploadId, 1, chunks[1]);
    await fs.rm(partB0);
    client = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(client, b.uploadId);
    await chunkRepo.beginAssembly(client, b.uploadId);
    await chunkRepo.commitTransaction(client);
    await pool.query(`UPDATE uploads SET updated_at = NOW() - INTERVAL '3 minutes' WHERE id = $1`, [b.uploadId]);

    // 5c: Crashed after rename(temp, final) before COMMIT -> completed from finished/.
    const c = await newUpload({ name: "c.bin", chunks });
    client = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(client, c.uploadId);
    await chunkRepo.beginAssembly(client, c.uploadId);
    await chunkRepo.commitTransaction(client);
    await fs.writeFile(path.join(finishedRoot, `${c.uploadId}.bin`), c.full);
    await pool.query(`UPDATE uploads SET updated_at = NOW() - INTERVAL '3 minutes' WHERE id = $1`, [c.uploadId]);

    const res = await recoveryService.recoverIncompleteAssemblies();
    assert.equal(res.completed, 2);
    assert.equal(res.reassembled, 1);
    assert.equal(res.reverted, 1);

    assert.equal((await uploadRow(a.uploadId)).status, "completed");
    assert.equal(await exists(oldTempA), false);

    assert.equal((await uploadRow(b.uploadId)).status, "in_progress");
    assert.deepEqual(await chunkRepo.getChunkStates(b.uploadId), [
        { chunk_number: 1, status: "uploaded" },
    ]);

    assert.equal((await uploadRow(c.uploadId)).status, "completed");
});

// ------------------------------------------------------------------
// 6. Recovery of pending verification jobs after worker restart
// ------------------------------------------------------------------
test("6. worker restart reclaims expired verification claims and processes un-enqueued pending attempts", async () => {
    const content = Buffer.from("pending-after-restart");
    const { uploadId } = await newUpload({ chunks: [content] });
    const { attemptId, partPath } = await addAttempt(uploadId, 0, content, { pending: true });

    // Simulate worker 1 claiming the job and crashing before completion.
    const crashedClaim = await chunkRepo.claimPendingAttempt();
    assert.equal(crashedClaim.id, attemptId);
    await pool.query(
        `UPDATE chunk_upload_attempts SET lease_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
        [attemptId],
    );

    // Restarted worker runs verifyPendingChunks().
    const verified = await verificationService.verifyPendingChunks();
    assert.equal(verified.verified, 1);
    assert.equal(await exists(partPath), true);

    // If old worker finishes late, its stale claim is fenced.
    assert.equal(await verificationService.verifyChunkAttempt(crashedClaim), "lost_claim");
});

// ------------------------------------------------------------------
// 7. Cleanup of genuinely abandoned temporary files
// ------------------------------------------------------------------
test("7. temp cleanup honors safe age threshold and deletes only aged abandoned temp files", async () => {
    const { uploadId, chunks } = await newUpload();
    const orphanUploading = path.join(chunksRoot, uploadId, `0.${crypto.randomUUID()}.uploading`);
    const orphanPart = path.join(chunksRoot, uploadId, "9.part");
    const orphanTemp = path.join(tempRoot, `${uploadId}.${crypto.randomUUID()}.tmp`);

    await fs.mkdir(path.dirname(orphanUploading), { recursive: true });
    await fs.writeFile(orphanUploading, "stray-uploading");
    await fs.writeFile(orphanPart, "stray-part");
    await fs.writeFile(orphanTemp, "stray-tmp");

    // Recent files (< 5 min) must be skipped.
    const freshPass = await recoveryService.cleanupTempFiles({ minAgeMs: 5 * 60 * 1000 });
    assert.equal(freshPass.deletedUploading, 0);
    assert.equal(freshPass.deletedParts, 0);
    assert.equal(freshPass.deletedTemp, 0);
    assert.equal(freshPass.skippedRecent, 3);

    // Aged files (> 5 min) are cleaned up.
    for (const p of [orphanUploading, orphanPart, orphanTemp]) {
        await agePath(p, 10 * 60 * 1000);
    }
    const agedPass = await recoveryService.cleanupTempFiles({ minAgeMs: 5 * 60 * 1000 });
    assert.equal(agedPass.deletedUploading, 1);
    assert.equal(agedPass.deletedParts, 1);
    assert.equal(agedPass.deletedTemp, 1);
    assert.equal(await exists(orphanUploading), false);
    assert.equal(await exists(orphanPart), false);
    assert.equal(await exists(orphanTemp), false);
});

// ------------------------------------------------------------------
// 8. Protection of active uploads and completed files
// ------------------------------------------------------------------
test("8. active streams, pending verifications, live assemblies, and completed files are never deleted", async () => {
    // Active chunked upload with live stream + verified part + pending rename.
    const active = await newUpload({ chunks: [Buffer.from("p0"), Buffer.from("p1"), Buffer.from("p2")] });
    const part0 = await addVerifiedChunk(active.uploadId, 0, active.chunks[0]);
    const liveStream = await addAttempt(active.uploadId, 1, active.chunks[1]);
    const pendingAttempt = await addAttempt(active.uploadId, 2, active.chunks[2], { pending: true });
    const pendingPart = path.join(chunksRoot, active.uploadId, "2.part");
    await fs.rename(pendingAttempt.tempPath, pendingPart);

    // Live assembly.
    const assembling = await newUpload({ chunks: [Buffer.from("live-assembly")] });
    const c = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(c, assembling.uploadId);
    const liveToken = await chunkRepo.beginAssembly(c, assembling.uploadId);
    await chunkRepo.commitTransaction(c);
    const liveAssemblyTmp = path.join(tempRoot, `${assembling.uploadId}.${liveToken}.tmp`);
    await fs.writeFile(liveAssemblyTmp, "assembling");

    // Completed upload with valid final file.
    const completed = await newUpload({ name: "final.bin", chunks: [Buffer.from("completed-bytes")] });
    const c2 = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(c2, completed.uploadId);
    const doneToken = await chunkRepo.beginAssembly(c2, completed.uploadId);
    await chunkRepo.commitTransaction(c2);
    const completedPath = path.join(finishedRoot, `${completed.uploadId}.bin`);
    await fs.writeFile(completedPath, completed.full);
    await chunkRepo.completeAssembledUpload(
        completed.uploadId,
        doneToken,
        completedPath,
        completed.full.length,
        sha256(completed.full),
    );

    for (const p of [part0, liveStream.tempPath, pendingPart, liveAssemblyTmp, completedPath]) {
        await agePath(p, 10 * 60 * 1000);
    }

    await recoveryService.recoverUploads();
    await recoveryService.cleanupTempFiles({ minAgeMs: 5 * 60 * 1000 });

    assert.equal(await exists(part0), true);
    assert.equal(await exists(liveStream.tempPath), true);
    assert.equal(await exists(pendingPart), true);
    assert.equal(await exists(liveAssemblyTmp), true);
    assert.equal(await exists(completedPath), true);
    assert.equal((await uploadRow(completed.uploadId)).status, "completed");
});

// ------------------------------------------------------------------
// 9. Repeated recovery runs without duplicate or destructive effects
// ------------------------------------------------------------------
test("9. repeated recovery and scheduler registration runs are idempotent", async () => {
    const chunks = [Buffer.from("idempotent-0"), Buffer.from("idempotent-1")];
    const { uploadId, full } = await newUpload({ name: "idem.bin", chunks });
    await addVerifiedChunk(uploadId, 0, chunks[0]);
    await addVerifiedChunk(uploadId, 1, chunks[1]);
    await pool.query(`UPDATE uploads SET updated_at = NOW() - INTERVAL '3 minutes' WHERE id = $1`, [uploadId]);

    const first = await recoveryService.recoverUploads();
    const second = await recoveryService.recoverUploads();
    const third = await recoveryService.recoverUploads();

    assert.equal(first.assemblies.completed, 1);
    assert.equal(second.assemblies.claimed, 0);
    assert.equal(third.assemblies.claimed, 0);
    assert.equal((await uploadRow(uploadId)).status, "completed");
    assert.equal(sha256(await fs.readFile((await uploadRow(uploadId)).storage_path)), sha256(full));

    // Also verify missing completed file transitions cleanly once and stays stable.
    const missing = await newUpload({ name: "gone.bin", chunks: [Buffer.from("gone")] });
    const c = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(c, missing.uploadId);
    const t = await chunkRepo.beginAssembly(c, missing.uploadId);
    await chunkRepo.commitTransaction(c);
    await chunkRepo.completeAssembledUpload(
        missing.uploadId,
        t,
        path.join(finishedRoot, `${missing.uploadId}.bin`),
        missing.full.length,
        sha256(missing.full),
    );
    await recoveryService.recoverUploads();
    await recoveryService.recoverUploads();
    assert.equal((await uploadRow(missing.uploadId)).status, "storage_missing");

    // Verify BullMQ scheduler setup is idempotent when called multiple times.
    const { default: initialiseFileUploadSchedulers } = await import(
        "../src/schedulers/fileUpload.schedulers.js"
    );
    const { chunkVerificationQueue } = await import("../src/queues/chunkVerification.queue.js");
    const {
        fileUploadUnfinishedRecoveryQueue,
        fileUploadCompletedRecoveryQueue,
    } = await import("../src/queues/fileUploadRecovery.queue.js");

    try {
        await initialiseFileUploadSchedulers();
        await initialiseFileUploadSchedulers();
        const schedulers = await chunkVerificationQueue.getJobSchedulers();
        assert.deepEqual(
            schedulers.map((s) => s.id || s.key).sort(),
            ["chunk-recovery-scheduler", "chunk-verification-scheduler", "temp-cleanup-scheduler"],
        );
    } finally {
        await chunkVerificationQueue.obliterate({ force: true }).catch(() => {});
        await fileUploadUnfinishedRecoveryQueue.obliterate({ force: true }).catch(() => {});
        await fileUploadCompletedRecoveryQueue.obliterate({ force: true }).catch(() => {});
        await chunkVerificationQueue.close();
        await fileUploadUnfinishedRecoveryQueue.close();
        await fileUploadCompletedRecoveryQueue.close();
    }
});
