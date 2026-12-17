// End-to-end: the real Express app over HTTP, a real PostgreSQL schema, real
// files, and the BullMQ queue on an isolated Redis database (15). The worker's
// processor is called directly instead of starting a BullMQ Worker, so each
// test decides exactly when verification runs.
//
// Requires PostgreSQL (from .env) and Redis on localhost:6379.
import { test, before, after } from "node:test";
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
let queue;
let server;
let baseUrl;
let workDir;
let CHUNK_SIZE;
let FILE;
let METADATA;

before(async () => {
    // Must be set before the queue module is imported.
    process.env.REDIS_URL = "redis://localhost:6379/15";

    db = await setUpSharedPoolSchema();
    pool = db.pool;

    // A fresh directory with no storage/ at all, like a fresh checkout.
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "karna-e2e-"));
    process.chdir(workDir);

    repo = await import("../src/repositories/chunks.repository.js");
    verifier = await import("../src/service/chunkVerification.service.js");
    recovery = await import("../src/service/chunkRecovery.service.js");
    ({ chunkVerificationQueue: queue } = await import("../src/queues/chunkVerification.queue.js"));
    ({ default: CHUNK_SIZE } = await import("../src/constants/chunkSize.js"));
    const { createApp } = await import("../src/app.js");
    const app = createApp({
        authenticate: (req, _res, next) => {
            req.user = { id: "11111111-1111-4111-8111-111111111111", email: "test@example.com" };
            next();
        },
    });

    // 2 full 64 MiB chunks + a short trailing chunk so multi-chunk behavior matches production CHUNK_SIZE.
    FILE = crypto.randomBytes(2 * CHUNK_SIZE + 123_457);
    METADATA = {
        fileName: "holiday.mkv",
        mimeType: "video/x-matroska",
        expectedSize: FILE.length,
        expectedHash: sha256(FILE),
    };

    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    await queue?.obliterate({ force: true }).catch(() => {});
    await queue?.close();
    await db?.tearDown();
    if (workDir) {
        process.chdir(os.tmpdir());
        await fs.rm(workDir, { recursive: true, force: true });
    }
});

// ------------------------------------------------------------
// Client helpers
// ------------------------------------------------------------

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

const api = (urlPath, options) => fetch(baseUrl + urlPath, options);

const init = (key, metadata) =>
    api("/files/uploads", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(metadata),
    });

const putChunk = (uploadId, chunkNumber, body, hash = sha256(body), extra = {}) =>
    api(`/files/uploads/${uploadId}/chunks/${chunkNumber}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream", "x-chunk-hash": hash },
        body,
        ...extra,
    });

const getStatus = async (uploadId) => {
    const response = await api(`/files/uploads/${uploadId}/status`);
    assert.equal(response.status, 200);
    return response.json();
};

const complete = (uploadId) =>
    api(`/files/uploads/${uploadId}/complete`, { method: "POST" });

// What the BullMQ worker does for "verify-chunks" and "recover-uploads"/"cleanup-temp-files" jobs.
const runVerification = () => verifier.verifyPendingChunks();

const runMaintenance = async () => {
    const result = await recovery.recoverUploads();
    await recovery.cleanupTempFiles({ minAgeMs: 0 });
    return result;
};

const chunkOf = (file, chunkNumber) =>
    file.subarray(chunkNumber * CHUNK_SIZE, (chunkNumber + 1) * CHUNK_SIZE);

const exists = (filePath) =>
    fs.stat(filePath).then(
        () => true,
        () => false,
    );

const waitFor = async (check, message, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        if (await check()) {
            return;
        }

        await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.fail(`Timed out waiting for: ${message}`);
};

// A request body that sends `first`, then waits until release() before
// sending `second` (or erroring, to simulate a dropped connection).
const gatedBody = (first, second) => {
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });

    const body = new ReadableStream({
        async start(controller) {
            controller.enqueue(first);
            const action = await gate;

            if (action === "fail") {
                controller.error(new Error("client went away"));
                return;
            }

            controller.enqueue(second);
            controller.close();
        },
    });

    return { body, release };
};

const newSession = async (file, { expectedHash = sha256(file), fileName = "video.mkv" } = {}) => {
    const response = await init(crypto.randomUUID(), {
        fileName,
        mimeType: "video/x-matroska",
        expectedSize: file.length,
        expectedHash,
    });
    assert.equal(response.status, 201);
    return response.json();
};

// ------------------------------------------------------------
// Main workflow (tests share this state and run in order)
// ------------------------------------------------------------

const KEY = crypto.randomUUID();
let uploadId;

test("initialize: creates a session, is idempotent, rejects key reuse and bad input", async () => {
    const created = await init(KEY, METADATA);
    assert.equal(created.status, 201);
    const session = await created.json();
    assert.equal(session.totalChunks, 3);
    assert.equal(session.chunkSize, CHUNK_SIZE);
    assert.equal(session.status, "initiated");
    uploadId = session.uploadId;

    const repeated = await init(KEY, METADATA);
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json()).uploadId, uploadId);

    const reused = await init(KEY, { ...METADATA, fileName: "other.mkv" });
    assert.equal(reused.status, 409);

    const invalid = await init(crypto.randomUUID(), { ...METADATA, expectedHash: "nope" });
    assert.equal(invalid.status, 400);

    const noKey = await api("/files/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(METADATA),
    });
    assert.equal(noKey.status, 400);
});

test("upload a chunk: accepted as pending verification; completion refuses to start", async () => {
    const response = await putChunk(uploadId, 0, chunkOf(FILE, 0));
    assert.equal(response.status, 202);
    assert.equal((await response.json()).status, "pending_verification");

    const status = await getStatus(uploadId);
    assert.equal(status.status, "in_progress");
    assert.deepEqual(status.pendingVerificationChunks, [0]);
    assert.deepEqual(status.missingChunks, [1, 2]);

    const early = await complete(uploadId);
    assert.equal(early.status, 409);
    const body = await early.json();
    assert.deepEqual(body.pendingVerificationChunks, [0]);
    assert.deepEqual(body.missingChunks, [1, 2]);
});

test("asynchronous verification records the chunk; a duplicate request is refused", async () => {
    assert.equal((await runVerification()).verified, 1);

    const status = await getStatus(uploadId);
    assert.deepEqual(status.uploadedChunks, [0]);
    assert.deepEqual(status.pendingVerificationChunks, []);

    const duplicate = await putChunk(uploadId, 0, chunkOf(FILE, 0));
    assert.equal(duplicate.status, 409);
});

test("concurrent requests for the same chunk: the second is refused while the first streams", async () => {
    const data = chunkOf(FILE, 1);
    const { body, release } = gatedBody(data.subarray(0, 1024), data.subarray(1024));
    const first = putChunk(uploadId, 1, body, sha256(data), { duplex: "half" });

    await waitFor(
        async () => (await getStatus(uploadId)).uploadingChunks.includes(1),
        "chunk 1 to be streaming",
    );

    const second = await putChunk(uploadId, 1, Buffer.from("x"), sha256(data));
    assert.equal(second.status, 409);
    assert.match((await second.json()).message, /already being uploaded/);

    release("send");
    assert.equal((await first).status, 202);
    assert.equal((await runVerification()).verified, 1);
    assert.deepEqual((await getStatus(uploadId)).uploadedChunks, [0, 1]);
});

const lastChunkNumber = 2;
const chunkDirectory = () => path.join(workDir, "storage", "chunks", uploadId);
const tempFilesFor = async (chunkNumber) =>
    (await fs.readdir(chunkDirectory())).filter(
        (name) => name.startsWith(`${chunkNumber}.`) && name.endsWith(".uploading"),
    );

test("failed streaming: a dropped connection leaves no attempt and no temp file", async () => {
    const data = chunkOf(FILE, lastChunkNumber);
    const { body, release } = gatedBody(data.subarray(0, 1000), null);
    const request = putChunk(uploadId, lastChunkNumber, body, sha256(data), { duplex: "half" });

    await waitFor(
        async () => (await getStatus(uploadId)).uploadingChunks.includes(lastChunkNumber),
        "the last chunk to be streaming",
    );

    release("fail");
    await assert.rejects(request);

    await waitFor(
        async () => (await getStatus(uploadId)).missingChunks.includes(lastChunkNumber),
        "the server to clean up the dropped attempt",
    );
    await waitFor(
        async () => (await tempFilesFor(lastChunkNumber)).length === 0,
        "the temp file to be removed",
    );
});

test("invalid size: an oversized body is refused while streaming", async () => {
    const data = Buffer.concat([chunkOf(FILE, lastChunkNumber), Buffer.alloc(10)]);
    const response = await putChunk(uploadId, lastChunkNumber, data);

    assert.equal(response.status, 400);
    assert.deepEqual((await getStatus(uploadId)).missingChunks, [lastChunkNumber]);
    assert.equal((await tempFilesFor(lastChunkNumber)).length, 0);
});

test("invalid size: a short body is accepted, then rejected by verification", async () => {
    const data = chunkOf(FILE, lastChunkNumber).subarray(0, 100);
    assert.equal((await putChunk(uploadId, lastChunkNumber, data)).status, 202);

    assert.equal((await runVerification()).rejected, 1);
    assert.deepEqual((await getStatus(uploadId)).missingChunks, [lastChunkNumber]);
});

test("invalid hash: right size, wrong declared hash is rejected by verification", async () => {
    const data = chunkOf(FILE, lastChunkNumber);
    const response = await putChunk(uploadId, lastChunkNumber, data, sha256(Buffer.from("other")));
    assert.equal(response.status, 202);

    assert.equal((await runVerification()).rejected, 1);
    assert.deepEqual((await getStatus(uploadId)).missingChunks, [lastChunkNumber]);
});

test("missing chunks: completion reports exactly which chunks are missing", async () => {
    const response = await complete(uploadId);
    assert.equal(response.status, 409);
    assert.deepEqual((await response.json()).missingChunks, [lastChunkNumber]);
});

test("resume: upload whatever status reports missing, then everything is verified", async () => {
    const { missingChunks } = await getStatus(uploadId);

    for (const chunkNumber of missingChunks) {
        assert.equal((await putChunk(uploadId, chunkNumber, chunkOf(FILE, chunkNumber))).status, 202);
    }

    await runVerification();

    const status = await getStatus(uploadId);
    assert.deepEqual(status.uploadedChunks, [0, 1, 2]);
    assert.deepEqual(status.missingChunks, []);
});

test("complete: assembles, verifies final size and hash, removes parts, file downloads intact", async () => {
    const response = await complete(uploadId);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { uploadId, status: "completed" });

    const row = (await pool.query(`SELECT * FROM uploads WHERE id = $1`, [uploadId])).rows[0];
    assert.equal(row.status, "completed");
    assert.equal(Number(row.total_size), FILE.length);
    assert.equal(row.actual_hash, sha256(FILE));
    assert.equal(row.assembly_token, null);

    const stored = await fs.readFile(row.storage_path);
    assert.equal(stored.length, FILE.length);
    assert.equal(sha256(stored), sha256(FILE));
    assert.equal(await exists(chunkDirectory()), false);

    const download = await api(`/files/${uploadId}`);
    assert.equal(download.status, 200);
    assert.equal(sha256(Buffer.from(await download.arrayBuffer())), sha256(FILE));
});

test("repeated completion is idempotent; chunks are refused after completion", async () => {
    for (let i = 0; i < 2; i++) {
        const response = await complete(uploadId);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).status, "completed");
    }

    const late = await putChunk(uploadId, 0, chunkOf(FILE, 0));
    assert.equal(late.status, 409);
});

// ------------------------------------------------------------
// Failed assembly
// ------------------------------------------------------------

const uploadSmallFile = async (file, options) => {
    const session = await newSession(file, options);
    assert.equal((await putChunk(session.uploadId, 0, file)).status, 202);
    assert.equal((await runVerification()).verified, 1);

    const partPath = path.join(workDir, "storage", "chunks", session.uploadId, "0.part");
    return { uploadId: session.uploadId, partPath };
};

test("failed assembly: a part damaged on disk is un-recorded so the client can re-send it", async () => {
    const file = crypto.randomBytes(4096);
    const { uploadId: id, partPath } = await uploadSmallFile(file);
    await fs.writeFile(partPath, crypto.randomBytes(4096));

    const failed = await complete(id);
    assert.equal(failed.status, 409);
    assert.deepEqual((await failed.json()).missingChunks, [0]);

    const status = await getStatus(id);
    assert.equal(status.status, "in_progress");
    assert.deepEqual(status.missingChunks, [0]);

    assert.equal((await putChunk(id, 0, file)).status, 202);
    await runVerification();
    assert.equal((await complete(id)).status, 200);
});

test("failed assembly: a missing part is reported and can be re-sent", async () => {
    const file = crypto.randomBytes(2048);
    const { uploadId: id, partPath } = await uploadSmallFile(file);
    await fs.rm(partPath);

    const failed = await complete(id);
    assert.equal(failed.status, 409);
    assert.deepEqual((await failed.json()).missingChunks, [0]);

    assert.equal((await putChunk(id, 0, file)).status, 202);
    await runVerification();
    assert.equal((await complete(id)).status, 200);
});

test("failed assembly: a wrong whole-file hash fails the upload for good", async () => {
    const file = crypto.randomBytes(1024);
    const { uploadId: id } = await uploadSmallFile(file, {
        expectedHash: sha256(Buffer.from("not this file")),
    });

    const failed = await complete(id);
    assert.equal(failed.status, 422);
    assert.equal((await getStatus(id)).status, "failed");
    assert.equal(await exists(path.join(workDir, "storage", "chunks", id)), false);

    assert.equal((await complete(id)).status, 410);
    assert.equal((await putChunk(id, 0, file)).status, 410);
});

// ------------------------------------------------------------
// Recovery after interruption
// ------------------------------------------------------------

test("recovery: a retry takes over a chunk whose previous request died mid-stream", async () => {
    const file = crypto.randomBytes(1500);
    const session = await newSession(file);

    // A streaming attempt left behind by a crashed process, lease already expired.
    const client = await repo.beginTransaction();
    await repo.lockUpload(client, session.uploadId);
    await repo.createChunkAttempt(
        client,
        crypto.randomUUID(),
        session.uploadId,
        0,
        file.length,
        sha256(file),
        "/crashed/0.x.uploading",
    );
    await repo.commitTransaction(client);
    await pool.query(
        `UPDATE chunk_upload_attempts SET lease_expires_at = NOW() - INTERVAL '1 second'`,
    );

    assert.equal((await putChunk(session.uploadId, 0, file)).status, 202);
    await runVerification();
    assert.equal((await complete(session.uploadId)).status, 200);
});

test("recovery: an assembly interrupted by a crash is recovered by the sweep and idempotent on retry", async () => {
    const file = crypto.randomBytes(3000);
    const { uploadId: id } = await uploadSmallFile(file);

    // The process died while assembling: status stuck, heartbeat stopped.
    const client = await repo.beginTransaction();
    await repo.lockUpload(client, id);
    const token = await repo.beginAssembly(client, id);
    await repo.commitTransaction(client);
    await fs.mkdir(path.join(workDir, "storage", "temp"), { recursive: true });
    const staleTmpPath = path.join(workDir, "storage", "temp", `${id}.${token}.tmp`);
    await fs.writeFile(staleTmpPath, "partial");
    await pool.query(
        `UPDATE uploads SET updated_at = NOW() - INTERVAL '3 minutes' WHERE id = $1`,
        [id],
    );

    const stuck = await complete(id);
    assert.equal(stuck.status, 409, "completion refuses while assembling");

    await runMaintenance();
    assert.equal((await getStatus(id)).status, "completed");
    assert.equal(await exists(staleTmpPath), false, "crashed assembler temp file is removed");

    const retried = await complete(id);
    assert.equal(retried.status, 200);
    assert.equal(
        sha256(await fs.readFile(path.join(workDir, "storage", "finished", `${id}.mkv`))),
        sha256(file),
    );
});

test("a chunk-verification job was enqueued on the real queue for each accepted chunk", async () => {
    const counts = await queue.getJobCounts("waiting", "delayed", "completed", "failed");
    assert.ok(counts.waiting > 0, "uploadChunk added verify-chunks jobs to Redis");
    assert.equal(counts.completed, 0);
});
