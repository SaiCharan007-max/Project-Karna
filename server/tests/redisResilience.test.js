import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { setUpSharedPoolSchema } from "./helpers/testDb.js";

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

const waitFor = async (check, message, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`Timed out waiting for: ${message}`);
};

// Controllable TCP proxy in front of local Redis (DB 14) so tests can simulate
// Redis being down at boot, dropping mid-run, and restarting empty without
// touching system services or production Redis data.
const createRedisProxy = (targetHost = "127.0.0.1", targetPort = 6379) => {
    let accepting = false;
    const activePairs = new Set();

    const server = net.createServer((clientSocket) => {
        if (!accepting) {
            clientSocket.destroy();
            return;
        }

        const upstream = net.createConnection({ host: targetHost, port: targetPort });
        const pair = { clientSocket, upstream };
        activePairs.add(pair);

        const cleanup = () => {
            activePairs.delete(pair);
            clientSocket.destroy();
            upstream.destroy();
        };

        clientSocket.on("error", cleanup);
        upstream.on("error", cleanup);
        clientSocket.on("close", cleanup);
        upstream.on("close", cleanup);

        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
    });

    return {
        listen: async () => {
            await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
            return server.address().port;
        },
        open: () => {
            accepting = true;
        },
        cut: () => {
            accepting = false;
            for (const pair of activePairs) {
                pair.clientSocket.destroy();
                pair.upstream.destroy();
            }
            activePairs.clear();
        },
        close: async () => {
            accepting = false;
            for (const pair of activePairs) {
                pair.clientSocket.destroy();
                pair.upstream.destroy();
            }
            activePairs.clear();
            await new Promise((resolve) => server.close(resolve));
        },
    };
};

let proxy;
let proxyPort;
let db;
let pool;
let workDir;
let appServer;
let baseUrl;

let chunkQueueMod;
let fileRecoveryQueueMod;
let schedulersMod;
let workerMod;
let worker;
let chunkRepo;

before(async () => {
    proxy = createRedisProxy("127.0.0.1", 6379);
    proxyPort = await proxy.listen();
    // Start with Redis UNREACHABLE (proxy closed).
    process.env.REDIS_URL = `redis://127.0.0.1:${proxyPort}/14`;

    db = await setUpSharedPoolSchema();
    pool = db.pool;

    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "karna-redis-resilience-"));
    process.chdir(workDir);

    chunkRepo = await import("../src/repositories/chunks.repository.js");
    chunkQueueMod = await import("../src/queues/chunkVerification.queue.js");
    fileRecoveryQueueMod = await import("../src/queues/fileUploadRecovery.queue.js");
    schedulersMod = await import("../src/schedulers/fileUpload.schedulers.js");
    workerMod = await import("../src/workers/chunkVerification.worker.js");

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
    schedulersMod?.stopFileUploadSchedulers();
    await worker?.close().catch(() => {});
    await workerMod?.default?.close().catch(() => {});

    proxy?.open();
    await chunkQueueMod?.chunkVerificationQueue?.obliterate({ force: true }).catch(() => {});
    await fileRecoveryQueueMod?.fileUploadUnfinishedRecoveryQueue?.obliterate({ force: true }).catch(() => {});
    await fileRecoveryQueueMod?.fileUploadCompletedRecoveryQueue?.obliterate({ force: true }).catch(() => {});
    await chunkQueueMod?.chunkVerificationQueue?.close().catch(() => {});
    await fileRecoveryQueueMod?.fileUploadUnfinishedRecoveryQueue?.close().catch(() => {});
    await fileRecoveryQueueMod?.fileUploadCompletedRecoveryQueue?.close().catch(() => {});

    appServer?.closeAllConnections?.();
    await new Promise((resolve) => (appServer ? appServer.close(resolve) : resolve()));
    await proxy?.close().catch(() => {});
    await db?.tearDown();

    if (workDir) {
        process.chdir(os.tmpdir());
        await fs.rm(workDir, { recursive: true, force: true });
    }
});

const createSessionAndPutChunk = async (chunkBytes) => {
    const initRes = await fetch(`${baseUrl}/files/uploads`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
        },
        body: JSON.stringify({
            fileName: "outage-test.bin",
            mimeType: "application/octet-stream",
            expectedSize: chunkBytes.length,
            expectedHash: sha256(chunkBytes),
        }),
    });
    assert.equal(initRes.status, 201);
    const session = await initRes.json();

    const start = Date.now();
    const putRes = await fetch(`${baseUrl}/files/uploads/${session.uploadId}/chunks/0`, {
        method: "PUT",
        headers: {
            "content-type": "application/octet-stream",
            "x-chunk-hash": sha256(chunkBytes),
        },
        body: chunkBytes,
    });
    const elapsedMs = Date.now() - start;

    return { session, putRes, elapsedMs };
};

test("1-4: Express starts & chunk upload returns 202 bounded while Redis is down; recovers immediately when Redis starts", async () => {
    // Express is already listening while proxy is closed (Redis unreachable).
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);

    // Start scheduler reconciliation while Redis is down (must not block or crash).
    await schedulersMod.startFileUploadSchedulers({
        chunkQueue: chunkQueueMod.chunkVerificationQueue,
        unfinishedQueue: fileRecoveryQueueMod.fileUploadUnfinishedRecoveryQueue,
        completedQueue: fileRecoveryQueueMod.fileUploadCompletedRecoveryQueue,
        retryDelayMs: 250,
    });

    const payload = Buffer.from("chunk-uploaded-while-redis-down");
    const { session, putRes, elapsedMs } = await createSessionAndPutChunk(payload);

    assert.equal(putRes.status, 202);
    assert.ok(elapsedMs < 2500, `enqueue failed/timed out in bounded window (${elapsedMs}ms)`);
    assert.equal((await putRes.json()).status, "pending_verification");

    // Client can inspect pending state via status endpoint.
    const statusRes = await fetch(`${baseUrl}/files/uploads/${session.uploadId}/status`);
    assert.equal(statusRes.status, 200);
    assert.deepEqual((await statusRes.json()).pendingVerificationChunks, [0]);

    // Enqueue helper directly reports bounded failure.
    const enqueueResult = await chunkQueueMod.enqueueChunkVerification({
        uploadId: session.uploadId,
        chunkNumber: 0,
    });
    assert.equal(enqueueResult.enqueued, false);

    // Now restore Redis and attach the real BullMQ worker.
    proxy.open();
    worker = workerMod.createChunkVerificationWorker({
        connection: {
            url: `redis://127.0.0.1:${proxyPort}/14`,
            maxRetriesPerRequest: null,
            enableReadyCheck: true,
        },
        concurrency: 3,
    });

    await waitFor(async () => {
        const res = await fetch(`${baseUrl}/files/uploads/${session.uploadId}/status`);
        const body = await res.json();
        return body.uploadedChunks.includes(0) && body.pendingVerificationChunks.length === 0;
    }, "pending chunk created during boot outage to be verified on Redis readiness");

    const schedulers = await chunkQueueMod.chunkVerificationQueue.getJobSchedulers();
    assert.deepEqual(
        schedulers.map((s) => s.id || s.key).sort(),
        ["chunk-recovery-scheduler", "chunk-verification-scheduler", "temp-cleanup-scheduler"],
    );
});

test("5-8: Redis disconnect/reconnect with intact data, empty Redis restart recovery, and duplicate readiness safety", async () => {
    // Cut Redis mid-run (with persisted state intact).
    proxy.cut();

    const payload1 = Buffer.from("chunk-during-runtime-outage");
    const { session: s1, putRes: put1, elapsedMs } = await createSessionAndPutChunk(payload1);
    assert.equal(put1.status, 202);
    assert.ok(elapsedMs < 2500, `bounded enqueue failure took ${elapsedMs}ms`);

    // Reconnect with intact state.
    proxy.open();

    await waitFor(async () => {
        const res = await fetch(`${baseUrl}/files/uploads/${s1.uploadId}/status`);
        return (await res.json()).uploadedChunks.includes(0);
    }, "chunk uploaded during runtime outage to be verified after reconnect");

    // Simulate Redis restart with ALL scheduler/queue data lost (clear isolated DB 14 keys).
    const { Queue } = await import("bullmq");
    const adminQueue = new Queue("chunk-verification", {
        connection: { url: "redis://127.0.0.1:6379/14" },
    });
    for (const id of [
        "chunk-verification-scheduler",
        "chunk-recovery-scheduler",
        "temp-cleanup-scheduler",
    ]) {
        await adminQueue.removeJobScheduler(id).catch(() => {});
    }
    await adminQueue.obliterate({ force: true }).catch(() => {});
    await adminQueue.close();

    // Now drop Redis again and record a new pending chunk in PostgreSQL.
    proxy.cut();
    const payload2 = Buffer.from("chunk-survives-empty-redis-restart");
    const { session: s2, putRes: put2 } = await createSessionAndPutChunk(payload2);
    assert.equal(put2.status, 202);

    // Restore Redis (empty DB 14) and trigger repeated readiness reconciliations.
    proxy.open();
    await waitFor(
        () => chunkQueueMod.isQueueRedisReady(chunkQueueMod.chunkVerificationQueue),
        "queue to reconnect to Redis",
    );

    await Promise.all([
        schedulersMod.reconcileSchedulers({
            chunkQueue: chunkQueueMod.chunkVerificationQueue,
            unfinishedQueue: fileRecoveryQueueMod.fileUploadUnfinishedRecoveryQueue,
            completedQueue: fileRecoveryQueueMod.fileUploadCompletedRecoveryQueue,
            triggerRecovery: true,
        }),
        schedulersMod.reconcileSchedulers({
            chunkQueue: chunkQueueMod.chunkVerificationQueue,
            unfinishedQueue: fileRecoveryQueueMod.fileUploadUnfinishedRecoveryQueue,
            completedQueue: fileRecoveryQueueMod.fileUploadCompletedRecoveryQueue,
            triggerRecovery: true,
        }),
        schedulersMod.reconcileSchedulers({
            chunkQueue: chunkQueueMod.chunkVerificationQueue,
            unfinishedQueue: fileRecoveryQueueMod.fileUploadUnfinishedRecoveryQueue,
            completedQueue: fileRecoveryQueueMod.fileUploadCompletedRecoveryQueue,
            triggerRecovery: true,
        }),
    ]);

    await waitFor(async () => {
        const res = await fetch(`${baseUrl}/files/uploads/${s2.uploadId}/status`);
        return (await res.json()).uploadedChunks.includes(0);
    }, "pending attempt to be rediscovered after empty Redis restart");

    const schedulers = await chunkQueueMod.chunkVerificationQueue.getJobSchedulers();
    assert.deepEqual(
        schedulers.map((s) => s.id || s.key).sort(),
        ["chunk-recovery-scheduler", "chunk-verification-scheduler", "temp-cleanup-scheduler"],
    );
});

test("9 & 14: Duplicate verify-chunks jobs and transient worker failure recover cleanly without overwriting verified chunks", async () => {
    const content = Buffer.from("duplicate-and-worker-retry-payload");
    const initRes = await fetch(`${baseUrl}/files/uploads`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
        },
        body: JSON.stringify({
            fileName: "retry.bin",
            mimeType: "application/octet-stream",
            expectedSize: content.length,
            expectedHash: sha256(content),
        }),
    });
    const session = await initRes.json();

    // Block .part path transiently with a directory so worker's first claim fails.
    const partPath = path.join(workDir, "storage", "chunks", session.uploadId, "0.part");
    await fs.mkdir(path.join(partPath, "blocker"), { recursive: true });

    const putRes = await fetch(`${baseUrl}/files/uploads/${session.uploadId}/chunks/0`, {
        method: "PUT",
        headers: {
            "content-type": "application/octet-stream",
            "x-chunk-hash": sha256(content),
        },
        body: content,
    });
    assert.equal(putRes.status, 202);

    // Wait for worker to claim and release with retry delay.
    await waitFor(async () => {
        const rows = (
            await pool.query(
                `SELECT verification_attempts FROM chunk_upload_attempts WHERE upload_id = $1`,
                [session.uploadId],
            )
        ).rows;
        return rows.length === 1 && rows[0].verification_attempts >= 1;
    }, "worker to record failed verification attempt");

    // Clear blocker, expire retry delay, and enqueue duplicate verify-chunks jobs.
    await fs.rm(partPath, { recursive: true, force: true });
    await pool.query(
        `UPDATE chunk_upload_attempts SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE upload_id = $1`,
        [session.uploadId],
    );
    await Promise.all([
        chunkQueueMod.chunkVerificationQueue.add("verify-chunks", {}),
        chunkQueueMod.chunkVerificationQueue.add("verify-chunks", {}),
        chunkQueueMod.chunkVerificationQueue.add("verify-chunks", {}),
    ]);

    await waitFor(async () => {
        const res = await fetch(`${baseUrl}/files/uploads/${session.uploadId}/status`);
        return (await res.json()).uploadedChunks.includes(0);
    }, "chunk to be verified once after transient failure clears");

    const rows = (
        await pool.query(`SELECT * FROM upload_chunks WHERE upload_id = $1`, [session.uploadId])
    ).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hash, sha256(content));
});
