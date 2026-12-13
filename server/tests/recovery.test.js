// Recovery behavior of the chunk-verification maintenance sweep: abandoned
// streams, lost jobs, stalled assemblies, and files left behind when a
// filesystem step and its database step did not both happen.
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
let verifier;
let recovery;
let workDir;
let chunksRoot;
let tempRoot;
let finishedRoot;

before(async () => {
    db = await setUpSharedPoolSchema();
    pool = db.pool;
    repo = await import("../src/repositories/chunks.repository.js");
    verifier = await import("../src/service/chunkVerification.service.js");
    recovery = await import("../src/service/chunkRecovery.service.js");

    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "karna-recovery-"));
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

// Stalled assemblies from one test must not be recovered by another.
beforeEach(async () => {
    await pool.query(`UPDATE uploads SET status = 'failed', assembly_token = NULL WHERE status = 'assembling'`);
    await pool.query(`DELETE FROM chunk_upload_attempts`);
});

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

const exists = (filePath) =>
    fs.stat(filePath).then(
        () => true,
        () => false,
    );

const runRecoverySweep = () => recovery.recoverUploads();
const runCleanupSweep = (opts = { minAgeMs: 0 }) => recovery.cleanupTempFiles(opts);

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

const uploadRow = async (uploadId) =>
    (await pool.query(`SELECT * FROM uploads WHERE id = $1`, [uploadId])).rows[0] || null;

const attemptRow = async (attemptId) =>
    (await pool.query(`SELECT * FROM chunk_upload_attempts WHERE id = $1`, [attemptId]))
        .rows[0] || null;

// A streaming attempt with its temp file, as uploadChunk leaves it mid-stream.
const streamingAttempt = async (uploadId, data) => {
    const attemptId = crypto.randomUUID();
    const directory = path.join(chunksRoot, uploadId);
    const tempPath = path.join(directory, `0.${attemptId}.uploading`);

    const client = await repo.beginTransaction();
    await repo.lockUpload(client, uploadId);
    await repo.createChunkAttempt(client, attemptId, uploadId, 0, data.length, sha256(data), tempPath);
    await repo.updateUploadStatus(client, uploadId, "in_progress");
    await repo.commitTransaction(client);

    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(tempPath, data);

    return { attemptId, tempPath };
};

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

// ------------------------------------------------------------
// Streaming
// ------------------------------------------------------------

test("abandoned stream: expired attempt and its temp file are removed by the sweep", async () => {
    const content = Buffer.from("abandoned");
    const uploadId = await newUpload(content);
    const { attemptId, tempPath } = await streamingAttempt(uploadId, content);
    await pool.query(
        `UPDATE chunk_upload_attempts SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`,
        [attemptId],
    );

    await runRecoverySweep();

    assert.equal(await attemptRow(attemptId), null);
    assert.equal(await exists(tempPath), false);
    assert.equal((await repo.getChunkStates(uploadId)).length, 0, "chunk shows as missing");
});

test("a live stream is left alone by the sweep", async () => {
    const content = Buffer.from("still arriving");
    const uploadId = await newUpload(content);
    const { attemptId, tempPath } = await streamingAttempt(uploadId, content);

    await runRecoverySweep();
    await runCleanupSweep();

    assert.equal((await attemptRow(attemptId)).status, "streaming");
    assert.equal(await exists(tempPath), true);
});

test("orphaned temp file (row already deleted) is removed; a file with a row is kept", async () => {
    const content = Buffer.from("orphan");
    const uploadId = await newUpload(content);
    const kept = await streamingAttempt(uploadId, content);
    const orphan = path.join(chunksRoot, uploadId, `0.${crypto.randomUUID()}.uploading`);
    await fs.writeFile(orphan, "left behind");

    await runCleanupSweep();

    assert.equal(await exists(orphan), false);
    assert.equal(await exists(kept.tempPath), true);
});

// ------------------------------------------------------------
// Lost verification job
// ------------------------------------------------------------

test("lost job: a pending attempt with no job is verified by the next sweep", async () => {
    const content = Buffer.from("never enqueued");
    const uploadId = await newUpload(content);
    const { attemptId } = await streamingAttempt(uploadId, content);
    await repo.markAttemptPendingVerification(attemptId);

    const outcomes = await verifier.verifyPendingChunks();

    assert.equal(outcomes.verified, 1);
    assert.deepEqual(await repo.getChunkStates(uploadId), [
        { chunk_number: 0, status: "uploaded" },
    ]);
});

// ------------------------------------------------------------
// Stalled assemblies
// ------------------------------------------------------------

test("one stalled assembly that cannot be recovered does not block the others", async () => {
    const broken = await stalledAssembly(Buffer.from("broken"));
    const healthy = await stalledAssembly(Buffer.from("healthy"));

    // A directory where the final file should be makes verifyFile fail with EISDIR.
    await fs.mkdir(path.join(finishedRoot, `${broken.uploadId}.bin`, "x"), { recursive: true });

    await recovery.recoverIncompleteAssemblies();

    assert.equal((await uploadRow(healthy.uploadId)).status, "in_progress");

    const brokenRow = await uploadRow(broken.uploadId);
    assert.equal(brokenRow.status, "assembling", "left for a later retry");
    assert.notEqual(brokenRow.assembly_token, broken.token, "but the stalled assembler is fenced");
    assert.equal(await repo.touchAssemblingUpload(broken.uploadId, broken.token), false);
});

test("recovery is idempotent: a second sweep finds nothing to do", async () => {
    const content = Buffer.from("assembled once");
    const { uploadId } = await stalledAssembly(content);
    const finalPath = path.join(finishedRoot, `${uploadId}.bin`);
    await fs.writeFile(finalPath, content);

    await recovery.recoverIncompleteAssemblies();
    const first = await uploadRow(uploadId);
    await recovery.recoverIncompleteAssemblies();
    const second = await uploadRow(uploadId);

    assert.equal(first.status, "completed");
    assert.equal(first.actual_hash, sha256(content));
    assert.equal(sha256(await fs.readFile(finalPath)), sha256(content));
    assert.deepEqual(second, first);
});

test("a stalled assembly whose final file is corrupt is reverted and the file removed", async () => {
    const content = Buffer.from("expected content");
    const { uploadId } = await stalledAssembly(content);
    const finalPath = path.join(finishedRoot, `${uploadId}.bin`);
    await fs.writeFile(finalPath, "something else");

    await recovery.recoverIncompleteAssemblies();

    assert.equal((await uploadRow(uploadId)).status, "in_progress");
    assert.equal(await exists(finalPath), false);
});

// ------------------------------------------------------------
// Files left behind by a failed cleanup step
// ------------------------------------------------------------

test("chunk directories of completed or deleted uploads are removed; active ones are kept", async () => {
    const completed = await stalledAssembly(Buffer.from("done"));
    const completedFile = path.join(finishedRoot, `${completed.uploadId}.bin`);
    await fs.writeFile(completedFile, "done");
    await recovery.recoverIncompleteAssemblies();
    assert.equal((await uploadRow(completed.uploadId)).status, "completed");

    const activeId = await newUpload(Buffer.from("active"));
    const activePart = path.join(chunksRoot, activeId, "0.part");
    await fs.mkdir(path.dirname(activePart), { recursive: true });
    await fs.writeFile(activePart, "part");
    const c = await repo.beginTransaction();
    await repo.lockUpload(c, activeId);
    await repo.insertVerifiedChunk(c, activeId, 0, 4, sha256(Buffer.from("part")), activePart);
    await repo.updateUploadStatus(c, activeId, "in_progress");
    await repo.commitTransaction(c);

    const deletedId = crypto.randomUUID();

    for (const id of [completed.uploadId, deletedId]) {
        await fs.mkdir(path.join(chunksRoot, id), { recursive: true });
        await fs.writeFile(path.join(chunksRoot, id, "0.part"), "part");
    }

    await fs.mkdir(path.join(chunksRoot, "not-an-upload"), { recursive: true });

    await runCleanupSweep();

    assert.equal(await exists(path.join(chunksRoot, completed.uploadId)), false);
    assert.equal(await exists(path.join(chunksRoot, deletedId)), false);
    assert.equal(await exists(path.join(chunksRoot, activeId, "0.part")), true);
    assert.equal(await exists(path.join(chunksRoot, "not-an-upload")), true);
    assert.equal(sha256(await fs.readFile(completedFile)), sha256(Buffer.from("done")));
});

test("assembly and normal temp files of fenced or finished uploads are removed; active ones are kept", async () => {
    const live = await stalledAssembly(Buffer.from("live"));
    await pool.query(`UPDATE uploads SET updated_at = NOW() WHERE id = $1`, [live.uploadId]);

    const filesRepo = await import("../src/repositories/files.repository.js");
    const activeNormal = await filesRepo.uploadFile(
        "active-normal.bin",
        "application/octet-stream",
        10,
        sha256(Buffer.from("0123456789")),
        crypto.randomUUID(),
        ".bin",
    );

    const liveFile = path.join(tempRoot, `${live.uploadId}.${live.token}.tmp`);
    const fencedFile = path.join(tempRoot, `${live.uploadId}.${crypto.randomUUID()}.tmp`);
    const finishedFile = path.join(
        tempRoot,
        `${await newUpload(Buffer.from("x"))}.${crypto.randomUUID()}.tmp`,
    );
    const activeNormalFile = path.join(tempRoot, `${activeNormal.id}.tmp`);
    const orphanNormalFile = path.join(tempRoot, `${crypto.randomUUID()}.tmp`);

    for (const file of [liveFile, fencedFile, finishedFile, activeNormalFile, orphanNormalFile]) {
        await fs.writeFile(file, "data");
    }

    await runCleanupSweep();

    assert.equal(await exists(liveFile), true);
    assert.equal(await exists(fencedFile), false);
    assert.equal(await exists(finishedFile), false);
    assert.equal(await exists(activeNormalFile), true, "active normal uploads are protected");
    assert.equal(await exists(orphanNormalFile), false, "orphaned normal temp files are cleaned");
});
