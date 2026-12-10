import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { setUpSharedPoolSchema } from "./helpers/testDb.js";

let db;
let pool;
let repo;

before(async () => {
    db = await setUpSharedPoolSchema();
    pool = db.pool;
    repo = await import("../src/repositories/chunks.repository.js");
});

after(async () => {
    await db?.tearDown();
});

const HASH = "a".repeat(64);

const newUpload = async ({ totalChunks = 4 } = {}) => {
    const upload = await repo.createResumableUpload(
        "movie.mkv",
        "video/x-matroska",
        totalChunks * 10,
        HASH,
        crypto.randomUUID(),
        ".mkv",
        10,
        totalChunks,
    );

    return upload.id;
};

// Registers an attempt the way uploadChunk does: under the upload lock.
const registerAttempt = async (uploadId, chunkNumber) => {
    const client = await repo.beginTransaction();

    try {
        await repo.lockUpload(client, uploadId);
        const attemptId = crypto.randomUUID();
        const row = await repo.createChunkAttempt(
            client,
            attemptId,
            uploadId,
            chunkNumber,
            10,
            HASH,
            `/tmp/${chunkNumber}.${attemptId}.uploading`,
        );
        await repo.commitTransaction(client);
        return row ? row.id : null;
    } catch (error) {
        await repo.rollbackTransaction(client);
        throw error;
    }
};

const expireLease = (attemptId) =>
    pool.query(
        `UPDATE chunk_upload_attempts
        SET lease_expires_at = NOW() - INTERVAL '1 second'
        WHERE id = $1`,
        [attemptId],
    );

const attemptRow = async (attemptId) =>
    (await pool.query(`SELECT * FROM chunk_upload_attempts WHERE id = $1`, [attemptId]))
        .rows[0] || null;

const uploadRow = async (uploadId) =>
    (await pool.query(`SELECT * FROM uploads WHERE id = $1`, [uploadId])).rows[0];

const recordChunk = async (uploadId, chunkNumber) => {
    const client = await repo.beginTransaction();
    await repo.insertVerifiedChunk(client, uploadId, chunkNumber, 10, HASH, `/tmp/${chunkNumber}.part`);
    await repo.commitTransaction(client);
};

// ------------------------------------------------------------
// Idempotent creation
// ------------------------------------------------------------

test("createResumableUpload is idempotent per key", async () => {
    const key = crypto.randomUUID();
    const args = ["a.bin", null, 25, HASH, key, ".bin", 10, 3];

    const first = await repo.createResumableUpload(...args);
    assert.equal(first.status, "initiated");
    assert.equal(first.total_chunks, 3);

    const second = await repo.createResumableUpload(...args);
    assert.equal(second, null, "a reused key inserts nothing");

    const existing = await repo.getResumableUploadByIdempotencyKey(key);
    assert.equal(existing.id, first.id);
});

test("concurrent creates with the same key produce exactly one upload", async () => {
    const key = crypto.randomUUID();
    const args = ["a.bin", null, 25, HASH, key, ".bin", 10, 3];

    const results = await Promise.all([
        repo.createResumableUpload(...args),
        repo.createResumableUpload(...args),
        repo.createResumableUpload(...args),
    ]);

    assert.equal(results.filter(Boolean).length, 1);
});

// ------------------------------------------------------------
// Constraints
// ------------------------------------------------------------

test("constraints reject invalid rows", async () => {
    const uploadId = await newUpload();

    await assert.rejects(
        pool.query(`UPDATE uploads SET status = 'bogus' WHERE id = $1`, [uploadId]),
        { code: "23514", constraint: "uploads_status_check" },
    );

    await assert.rejects(
        pool.query(`UPDATE uploads SET total_chunks = NULL WHERE id = $1`, [uploadId]),
        { code: "23514", constraint: "uploads_chunk_layout_check" },
    );

    await assert.rejects(
        pool.query(
            `UPDATE uploads SET assembly_token = gen_random_uuid() WHERE id = $1`,
            [uploadId],
        ),
        { code: "23514", constraint: "uploads_assembly_token_check" },
    );

    await assert.rejects(
        pool.query(
            `INSERT INTO chunk_upload_attempts
                (id, upload_id, chunk_number, expected_size, expected_hash, temp_path, status)
            VALUES (gen_random_uuid(), $1, 0, 10, $2, '/tmp/x', 'streaming')`,
            [uploadId, HASH],
        ),
        { code: "23514", constraint: "chunk_upload_attempts_status_check" },
    );

    const client = await repo.beginTransaction();
    await assert.rejects(
        repo.insertVerifiedChunk(client, uploadId, -1, 10, HASH, "/tmp/x"),
        { code: "23514", constraint: "upload_chunks_values_check" },
    );
    await repo.rollbackTransaction(client);
});

// ------------------------------------------------------------
// Attempts and streaming leases
// ------------------------------------------------------------

test("only one live attempt per chunk", async () => {
    const uploadId = await newUpload();

    assert.ok(await registerAttempt(uploadId, 0));
    assert.equal(await registerAttempt(uploadId, 0), null);
    assert.ok(await registerAttempt(uploadId, 1), "other chunks are unaffected");
});

test("an expired streaming attempt is replaced by a new registration", async () => {
    const uploadId = await newUpload();
    const oldId = await registerAttempt(uploadId, 0);
    await expireLease(oldId);

    const newId = await registerAttempt(uploadId, 0);

    assert.ok(newId);
    assert.notEqual(newId, oldId);
    assert.equal(await attemptRow(oldId), null);

    // The request that owned the old attempt can no longer renew or publish it.
    assert.equal(await repo.renewStreamingLease(oldId), false);
    assert.equal(await repo.markAttemptPendingVerification(oldId), null);
});

test("an attempt pending verification is never replaced, even with an expired claim", async () => {
    const uploadId = await newUpload();
    const attemptId = await registerAttempt(uploadId, 0);
    await repo.markAttemptPendingVerification(attemptId);
    await expireLease(attemptId);

    assert.equal(await registerAttempt(uploadId, 0), null);
    assert.equal((await attemptRow(attemptId)).status, "pending_verification");
});

test("streaming lease renews only while unexpired", async () => {
    const uploadId = await newUpload();
    const attemptId = await registerAttempt(uploadId, 0);

    assert.equal(await repo.renewStreamingLease(attemptId), true);

    await expireLease(attemptId);
    assert.equal(await repo.renewStreamingLease(attemptId), false);
    assert.equal(await repo.markAttemptPendingVerification(attemptId), null);
});

test("markAttemptPendingVerification succeeds once and clears the lease", async () => {
    const uploadId = await newUpload();
    const attemptId = await registerAttempt(uploadId, 0);

    assert.ok(await repo.markAttemptPendingVerification(attemptId));

    const row = await attemptRow(attemptId);
    assert.equal(row.status, "pending_verification");
    assert.equal(row.lease_expires_at, null);

    assert.equal(await repo.markAttemptPendingVerification(attemptId), null);
    assert.equal(await repo.renewStreamingLease(attemptId), false);
});

test("deleteExpiredStreamingAttempts removes only expired streaming attempts", async () => {
    const uploadId = await newUpload();
    const live = await registerAttempt(uploadId, 0);
    const expired = await registerAttempt(uploadId, 1);
    const pending = await registerAttempt(uploadId, 2);
    await expireLease(expired);
    await repo.markAttemptPendingVerification(pending);

    const deleted = await repo.deleteExpiredStreamingAttempts();
    const deletedPaths = deleted.map((row) => row.temp_path);

    assert.ok(deletedPaths.some((p) => p.includes(expired)));
    assert.ok(await attemptRow(live));
    assert.ok(await attemptRow(pending));
    assert.equal(await attemptRow(expired), null);
});

// ------------------------------------------------------------
// Worker claims
// ------------------------------------------------------------

test("concurrent claims never return the same attempt", async () => {
    // Drain anything left by earlier tests.
    while (await repo.claimPendingAttempt()) {}

    const uploadId = await newUpload();
    const a = await registerAttempt(uploadId, 0);
    const b = await registerAttempt(uploadId, 1);
    await repo.markAttemptPendingVerification(a);
    await repo.markAttemptPendingVerification(b);

    const claims = await Promise.all([
        repo.claimPendingAttempt(),
        repo.claimPendingAttempt(),
        repo.claimPendingAttempt(),
    ]);
    const ids = claims.filter(Boolean).map((row) => row.id).sort();

    assert.deepEqual(ids, [a, b].sort());
    assert.equal(await repo.claimPendingAttempt(), null, "claimed attempts are not reclaimed");
});

test("an expired claim is reclaimed with a new token and fences the old worker", async () => {
    while (await repo.claimPendingAttempt()) {}

    const uploadId = await newUpload();
    const attemptId = await registerAttempt(uploadId, 0);
    await repo.markAttemptPendingVerification(attemptId);

    const first = await repo.claimPendingAttempt();
    await expireLease(attemptId);
    const second = await repo.claimPendingAttempt();

    assert.equal(second.id, attemptId);
    assert.notEqual(second.claim_token, first.claim_token);

    const client = await repo.beginTransaction();
    assert.equal(await repo.lockClaimedAttempt(client, attemptId, first.claim_token), null);
    assert.ok(await repo.lockClaimedAttempt(client, attemptId, second.claim_token));
    await repo.rollbackTransaction(client);
});

test("insertVerifiedChunk fails loudly on a duplicate chunk", async () => {
    const uploadId = await newUpload();
    await recordChunk(uploadId, 0);

    const client = await repo.beginTransaction();
    await assert.rejects(
        repo.insertVerifiedChunk(client, uploadId, 0, 10, HASH, "/tmp/0.part"),
        { code: "23505" },
    );
    await repo.rollbackTransaction(client);
});

// ------------------------------------------------------------
// Row locking
// ------------------------------------------------------------

test("lockUpload blocks a second lock and a chunk insert for the same upload", async () => {
    const uploadId = await newUpload();

    const holder = await repo.beginTransaction();
    await repo.lockUpload(holder, uploadId);

    const waiter = await repo.beginTransaction();
    await waiter.query(`SET LOCAL lock_timeout = '300ms'`);
    await assert.rejects(repo.lockUpload(waiter, uploadId), { code: "55P03" });
    await repo.rollbackTransaction(waiter);

    // Inserts take FOR KEY SHARE on the upload through the foreign key, which
    // FOR UPDATE blocks. This is what stops a chunk being recorded mid-check.
    const inserter = await repo.beginTransaction();
    await inserter.query(`SET LOCAL lock_timeout = '300ms'`);
    await assert.rejects(
        repo.insertVerifiedChunk(inserter, uploadId, 0, 10, HASH, "/tmp/0.part"),
        { code: "55P03" },
    );
    await repo.rollbackTransaction(inserter);

    await repo.rollbackTransaction(holder);

    // Other uploads are not blocked.
    const otherId = await newUpload();
    const other = await repo.beginTransaction();
    assert.ok(await repo.lockUpload(other, otherId));
    await repo.rollbackTransaction(other);
});

// ------------------------------------------------------------
// Status snapshot
// ------------------------------------------------------------

test("getChunkStates returns recorded, streaming and pending chunks together", async () => {
    const uploadId = await newUpload();
    await recordChunk(uploadId, 0);
    await registerAttempt(uploadId, 1);
    const pending = await registerAttempt(uploadId, 3);
    await repo.markAttemptPendingVerification(pending);

    const rows = await repo.getChunkStates(uploadId);

    assert.deepEqual(rows, [
        { chunk_number: 0, status: "uploaded" },
        { chunk_number: 1, status: "streaming" },
        { chunk_number: 3, status: "pending_verification" },
    ]);
});

// ------------------------------------------------------------
// Assembly fencing
// ------------------------------------------------------------

const beginAssembly = async (uploadId) => {
    const client = await repo.beginTransaction();
    await repo.lockUpload(client, uploadId);
    const token = await repo.beginAssembly(client, uploadId);
    await repo.commitTransaction(client);
    return token;
};

const makeAssemblyStale = (uploadId) =>
    pool.query(
        `UPDATE uploads SET updated_at = NOW() - INTERVAL '3 minutes' WHERE id = $1`,
        [uploadId],
    );

test("assembly token fences an assembler after recovery takes over", async () => {
    const uploadId = await newUpload();
    const token = await beginAssembly(uploadId);

    assert.ok(token);
    assert.equal(await repo.touchAssemblingUpload(uploadId, token), true);
    assert.equal(await repo.touchAssemblingUpload(uploadId, crypto.randomUUID()), false);

    await makeAssemblyStale(uploadId);
    const claimed = await repo.claimStaleAssemblingUpload();

    assert.equal(claimed.id, uploadId);
    assert.equal(claimed.previous_assembly_token, token);
    assert.notEqual(claimed.assembly_token, token);

    // The original assembler has lost ownership.
    assert.equal(await repo.touchAssemblingUpload(uploadId, token), false);
    assert.equal(await repo.completeAssembledUpload(uploadId, token, "/x", 40, HASH), null);
    await repo.revertAssemblingUpload(uploadId, token);
    assert.equal((await uploadRow(uploadId)).status, "assembling", "stale revert is a no-op");

    // The recovery owner can finish it, which clears the token.
    const done = await repo.completeAssembledUpload(
        uploadId,
        claimed.assembly_token,
        "/x",
        40,
        HASH,
    );
    assert.equal(done.status, "completed");
    assert.equal((await uploadRow(uploadId)).assembly_token, null);
});

test("revertAssemblingUpload by the owner returns to in_progress and clears the token", async () => {
    const uploadId = await newUpload();
    const token = await beginAssembly(uploadId);

    await repo.revertAssemblingUpload(uploadId, token);

    const row = await uploadRow(uploadId);
    assert.equal(row.status, "in_progress");
    assert.equal(row.assembly_token, null);
});

test("a live assembly is not claimed, and a stale one is claimed by exactly one worker", async () => {
    while (await repo.claimStaleAssemblingUpload()) {}

    const uploadId = await newUpload();
    await beginAssembly(uploadId);
    assert.equal(await repo.claimStaleAssemblingUpload(), null);

    await makeAssemblyStale(uploadId);
    const claims = await Promise.all([
        repo.claimStaleAssemblingUpload(),
        repo.claimStaleAssemblingUpload(),
    ]);

    assert.equal(claims.filter(Boolean).length, 1);
});

// ------------------------------------------------------------
// Transaction helpers
// ------------------------------------------------------------

test("rollbackTransaction does not throw on a dead connection and the pool recovers", async () => {
    const client = await repo.beginTransaction();
    client.on("error", () => {});

    const { rows } = await client.query(`SELECT pg_backend_pid() AS pid`);
    await pool.query(`SELECT pg_terminate_backend($1)`, [rows[0].pid]);

    await assert.doesNotReject(repo.rollbackTransaction(client));

    const check = await pool.query(`SELECT 1 AS ok`);
    assert.equal(check.rows[0].ok, 1);
});
