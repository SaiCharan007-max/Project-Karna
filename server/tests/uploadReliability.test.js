import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import FormData from "form-data";

import { setUpSharedPoolSchema } from "./helpers/testDb.js";

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

let db;
let pool;
let workDir;
let appServer;
let baseUrl;
let chunkRepo;
let chunksService;
let chunkRecoveryService;
let chunkVerificationService;
let filesService;
let fileUploadRecoveryService;
let chunkQueueMod;

before(async () => {
    process.env.REDIS_URL = "redis://127.0.0.1:6379/13";

    db = await setUpSharedPoolSchema();
    pool = db.pool;

    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "karna-upload-reliability-"));
    process.chdir(workDir);

    chunkRepo = await import("../src/repositories/chunks.repository.js");
    chunksService = await import("../src/service/chunks.service.js");
    chunkRecoveryService = await import("../src/service/chunkRecovery.service.js");
    chunkVerificationService = await import("../src/service/chunkVerification.service.js");
    filesService = await import("../src/service/files.service.js");
    fileUploadRecoveryService = await import("../src/service/fileUploadRecovery.service.js");
    chunkQueueMod = await import("../src/queues/chunkVerification.queue.js");

    const { createApp } = await import("../src/app.js");
    const app = createApp({
        authenticate: (req, _res, next) => {
            req.user = { id: "11111111-1111-4111-8111-111111111111", email: "test@example.com" };
            next();
        },
    });
    appServer = app.listen(0);
    await new Promise((resolve) => appServer.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
    await chunkQueueMod?.chunkVerificationQueue?.obliterate({ force: true }).catch(() => {});
    await chunkQueueMod?.chunkVerificationQueue?.close().catch(() => {});
    appServer?.closeAllConnections?.();
    await new Promise((resolve) => (appServer ? appServer.close(resolve) : resolve()));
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
});

const createVerifiedSingleChunkUpload = async (content) => {
    const upload = await chunkRepo.createResumableUpload(
        "fenced.bin",
        "application/octet-stream",
        content.length,
        sha256(content),
        crypto.randomUUID(),
        ".bin",
        content.length,
        1,
        "11111111-1111-4111-8111-111111111111",
    );
    const dir = path.join(workDir, "storage", "chunks", upload.id);
    await fs.mkdir(dir, { recursive: true });
    const partPath = path.join(dir, "0.part");
    await fs.writeFile(partPath, content);

    const client = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(client, upload.id);
    await chunkRepo.updateUploadStatus(client, upload.id, "in_progress");
    await chunkRepo.insertVerifiedChunk(client, upload.id, 0, content.length, sha256(content), partPath);
    await chunkRepo.commitTransaction(client);

    return { uploadId: upload.id, partPath };
};

test("10: active slow normal upload (> stale threshold) survives reconcileUploadsPending via heartbeat, while abandoned upload is failed", async () => {
    const payload = Buffer.from("slow-normal-upload-payload-bytes");
    const idempotencyKey = crypto.randomUUID();

    // Stream payload slowly over ~1.8s while staleSeconds is 1s and heartbeat is 250ms.
    const slowStream = new Readable({
        read() {},
    });
    const form = new FormData();
    form.append("file", slowStream, { filename: "slow.bin", contentType: "application/octet-stream" });

    const fakeReq = form;
    fakeReq.headers = {
        ...form.getHeaders(),
        "idempotency-key": idempotencyKey,
        "expected-size": String(payload.length),
        "expected-hash": sha256(payload),
    };

    // Also create a genuinely abandoned normal upload aged >1s with a corrupt partial temp file.
    const abandonedRes = await pool.query(
        `INSERT INTO uploads (original_name, mime_type, expected_size, expected_hash, status, idempotency_key, extension, updated_at)
         VALUES ('abandoned.bin', 'application/octet-stream', 100, $1, 'in_progress', gen_random_uuid(), '.bin', NOW() - INTERVAL '10 seconds')
         RETURNING id`,
        [sha256(Buffer.alloc(100))],
    );
    const abandonedId = abandonedRes.rows[0].id;
    const abandonedTemp = path.join(workDir, "storage", "temp", `${abandonedId}.tmp`);
    await fs.mkdir(path.dirname(abandonedTemp), { recursive: true });
    await fs.writeFile(abandonedTemp, "partial");

    const uploadPromise = filesService.uploadFile(fakeReq, {
        heartbeatIntervalMs: 250,
    });

    // Feed first half, wait >1.2s (past staleSeconds = 1) while running reconcileUploadsPending.
    slowStream.push(payload.subarray(0, 10));
    await new Promise((r) => setTimeout(r, 600));
    const rec1 = await fileUploadRecoveryService.reconcileUploadsPending({ staleSeconds: 1 });
    assert.equal(rec1.failed, 1, "only abandoned upload should be failed");

    await new Promise((r) => setTimeout(r, 650));
    const rec2 = await fileUploadRecoveryService.reconcileUploadsPending({ staleSeconds: 1 });
    assert.equal(rec2.failed, 0, "live upload heartbeat keeps it out of stale recovery");
    assert.equal(rec2.completed, 0);

    slowStream.push(payload.subarray(10));
    slowStream.push(null);

    const result = await uploadPromise;
    assert.equal(result.success, true);
    assert.equal(result.size, payload.length);

    const stored = await fs.readFile(result.path);
    assert.equal(sha256(stored), sha256(payload));

    const abandonedRow = (await pool.query(`SELECT status FROM uploads WHERE id = $1`, [abandonedId])).rows[0];
    assert.equal(abandonedRow.status, "failed");
});

test("11: assembly ownership change before final rename prevents overwriting or resurrecting final file", async () => {
    // Pause completeUpload right after pipeline() finishes writing/hashing and
    // before lockUpload/rename runs (simulating slow post-hash pause > stale timeout).
    const content = Buffer.from("fenced-post-pipeline-content");
    const { uploadId } = await createVerifiedSingleChunkUpload(content);
    const finalPath = path.join(workDir, "storage", "finished", `${uploadId}.bin`);

    const nodeFs = await import("node:fs");

    let hashDoneResolve;
    const hashDone = new Promise((r) => { hashDoneResolve = r; });
    let resumeAfterTakeover;
    const takeoverDone = new Promise((r) => { resumeAfterTakeover = r; });

    const origWriteStream = nodeFs.default.createWriteStream;
    let pausedOnce = false;
    nodeFs.default.createWriteStream = (target, opts) => {
        const ws = origWriteStream(target, opts);
        if (!pausedOnce && String(target).includes(`${uploadId}.`) && String(target).endsWith(".tmp")) {
            pausedOnce = true;
            const origEnd = ws.end.bind(ws);
            ws.end = (...args) => {
                hashDoneResolve();
                takeoverDone.then(() => origEnd(...args));
                return ws;
            };
        }
        return ws;
    };

    try {
        const stalledCall = chunksService.completeUpload(uploadId);
        await hashDone;

        // Age assembly and run recovery takeover + complete + DELETE /files/:id!
        await pool.query(`UPDATE uploads SET updated_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [uploadId]);
        const rec = await chunkRecoveryService.recoverIncompleteAssemblies({
            assemblyTimeoutSeconds: 60,
            readyIdleSeconds: 60,
        });
        assert.equal(rec.completed, 1);

        const delRes = await fetch(`${baseUrl}/files/${uploadId}`, { method: "DELETE" });
        assert.equal(delRes.status, 200);

        resumeAfterTakeover();
        await assert.rejects(stalledCall, { statusCode: 409 });

        // The deleted file must NOT be resurrected in storage/finished!
        const existsAfter = await fs.stat(finalPath).then(() => true, () => false);
        assert.equal(existsAfter, false);
    } finally {
        nodeFs.default.createWriteStream = origWriteStream;
    }
});

test("12: concurrent POST /complete requests serialize via row lock; exactly one assembles", async () => {
    const content = Buffer.alloc(1024 * 1024, 0xab);
    const { uploadId } = await createVerifiedSingleChunkUpload(content);

    const [resA, resB] = await Promise.all([
        fetch(`${baseUrl}/files/uploads/${uploadId}/complete`, { method: "POST" }),
        fetch(`${baseUrl}/files/uploads/${uploadId}/complete`, { method: "POST" }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    // Either one wins (200) and the second sees assembling (409) or completed (200).
    assert.equal(statuses[0], 200);
    assert.ok(statuses[1] === 409 || statuses[1] === 200);

    const row = (await pool.query(`SELECT * FROM uploads WHERE id = $1`, [uploadId])).rows[0];
    assert.equal(row.status, "completed");
    assert.equal(row.actual_hash, sha256(content));
    assert.equal(sha256(await fs.readFile(row.storage_path)), sha256(content));
});

test("13: assembly heartbeat tolerates transient DB errors, aborts on persistent errors or definite ownership loss", async () => {
    // 13a: Transient DB error on heartbeat recovers and completes assembly.
    const content = Buffer.from("transient-heartbeat-assembly");
    const { uploadId } = await createVerifiedSingleChunkUpload(content);
    const origQuery = pool.query.bind(pool);
    let injectedTouchError = false;
    pool.query = async (sql, params) => {
        if (!injectedTouchError && typeof sql === "string" && sql.includes("SET updated_at = NOW()")) {
            injectedTouchError = true;
            throw new Error("transient PG connection reset");
        }
        return origQuery(sql, params);
    };

    try {
        const result = await chunksService.completeUpload(uploadId, {
            heartbeatIntervalMs: 5,
            maxHeartbeatErrors: 2,
        });
        assert.equal(result.status, "completed");
    } finally {
        pool.query = origQuery;
    }

    // 13b & 13c: Slow assembly aborts when DB errors persist past limit or ownership is lost.
    const slowContent = Buffer.from("slow-assembly-heartbeat-abort");
    const { uploadId: slowId } = await createVerifiedSingleChunkUpload(slowContent);
    const nodeFs = await import("node:fs");
    const origCreateReadStream = nodeFs.default.createReadStream;
    nodeFs.default.createReadStream = (p, opts) => {
        if (String(p).includes(slowId)) {
            return new Readable({
                async read() {
                    await new Promise((r) => setTimeout(r, 120));
                    this.push(slowContent);
                    this.push(null);
                },
            });
        }
        return origCreateReadStream(p, opts);
    };

    pool.query = async (sql, params) => {
        if (typeof sql === "string" && sql.includes("SET updated_at = NOW()") && sql.includes("assembly_token")) {
            throw new Error("DB down during assembly");
        }
        return origQuery(sql, params);
    };

    try {
        await assert.rejects(
            chunksService.completeUpload(slowId, {
                heartbeatIntervalMs: 10,
                maxHeartbeatErrors: 1,
            }),
            { statusCode: 409 },
        );
    } finally {
        pool.query = origQuery;
        nodeFs.default.createReadStream = origCreateReadStream;
    }
});

test("Objective 6: concurrent recoverUploads calls remain idempotent and verification tolerates releaseClaimedAttempt error", async () => {
    const content = Buffer.from("concurrent-recovery-idempotency");
    const { uploadId } = await createVerifiedSingleChunkUpload(content);
    await pool.query(`UPDATE uploads SET updated_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [uploadId]);

    const [r1, r2] = await Promise.all([
        chunkRecoveryService.recoverUploads(),
        chunkRecoveryService.recoverUploads(),
    ]);
    assert.equal(r1.assemblies.completed + r2.assemblies.completed, 1);
    assert.equal((await pool.query(`SELECT status FROM uploads WHERE id = $1`, [uploadId])).rows[0].status, "completed");

    // Verify verifyPendingChunks continues processing attempt #2 even if releaseClaimedAttempt fails on #1.
    const u1 = await chunkRepo.createResumableUpload(
        "fail-release.bin",
        null,
        5,
        sha256(Buffer.from("12345")),
        crypto.randomUUID(),
        ".bin",
        5,
        1,
    );
    const u2 = await chunkRepo.createResumableUpload(
        "ok-after.bin",
        null,
        5,
        sha256(Buffer.from("67890")),
        crypto.randomUUID(),
        ".bin",
        5,
        1,
    );

    const a1 = crypto.randomUUID();
    const d1 = path.join(workDir, "storage", "chunks", u1.id);
    await fs.mkdir(d1, { recursive: true });
    const t1 = path.join(d1, `0.${a1}.uploading`);
    await fs.writeFile(t1, "12345");
    // Blocker directory makes rename fail on attempt 1.
    await fs.mkdir(path.join(d1, "0.part", "blocker"), { recursive: true });

    const a2 = crypto.randomUUID();
    const d2 = path.join(workDir, "storage", "chunks", u2.id);
    await fs.mkdir(d2, { recursive: true });
    const t2 = path.join(d2, `0.${a2}.uploading`);
    await fs.writeFile(t2, "67890");

    for (const [uid, aid, tp, data] of [
        [u1.id, a1, t1, "12345"],
        [u2.id, a2, t2, "67890"],
    ]) {
        const c = await chunkRepo.beginTransaction();
        await chunkRepo.lockUpload(c, uid);
        await chunkRepo.createChunkAttempt(c, aid, uid, 0, 5, sha256(Buffer.from(data)), tp);
        await chunkRepo.commitTransaction(c);
        await chunkRepo.markAttemptPendingVerification(aid);
    }

    const origQuery = pool.query.bind(pool);
    pool.query = async (sql, params) => {
        if (typeof sql === "string" && sql.includes("make_interval(secs => $3)")) {
            throw new Error("transient release failure");
        }
        return origQuery(sql, params);
    };

    try {
        const res = await chunkVerificationService.verifyPendingChunks();
        assert.equal(res.failed, 1);
        assert.equal(res.verified, 1);
    } finally {
        pool.query = origQuery;
    }
});
