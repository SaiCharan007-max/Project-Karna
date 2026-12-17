import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { setUpSharedPoolSchema } from "./helpers/testDb.js";

const USER_A_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const TOKENS = {
    "token-user-a": { id: USER_A_ID, email: "alice@example.com" },
    "token-user-b": { id: USER_B_ID, email: "bob@example.com" },
};

const fakeSupabase = {
    auth: {
        async getUser(token) {
            const user = TOKENS[token];
            if (!user) {
                return { data: { user: null }, error: { message: "Invalid JWT" } };
            }
            return { data: { user }, error: null };
        },
    },
};

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

let db;
let pool;
let chunkRepo;
let verifier;
let createRequireAuth;
let createApp;
let server;
let baseUrl;
let workDir;

before(async () => {
    process.env.REDIS_URL = "redis://localhost:6379/15";

    db = await setUpSharedPoolSchema();
    pool = db.pool;
    chunkRepo = await import("../src/repositories/chunks.repository.js");
    verifier = await import("../src/service/chunkVerification.service.js");
    ({ createRequireAuth } = await import("../src/middleware/auth.middleware.js"));
    ({ createApp } = await import("../src/app.js"));

    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "karna-auth-test-"));
    await fs.mkdir(path.join(workDir, "storage", "finished"), { recursive: true });
    await fs.mkdir(path.join(workDir, "storage", "chunks"), { recursive: true });
    await fs.mkdir(path.join(workDir, "storage", "temp"), { recursive: true });
    process.chdir(workDir);

    const app = createApp({
        authenticate: createRequireAuth(() => fakeSupabase),
    });
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    const { chunkVerificationQueue } = await import("../src/queues/chunkVerification.queue.js");
    await chunkVerificationQueue.obliterate({ force: true }).catch(() => {});
    await chunkVerificationQueue.close().catch(() => {});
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

const runMiddleware = (middleware, authHeader) =>
    new Promise((resolve) => {
        const req = {
            headers: authHeader === undefined ? {} : { authorization: authHeader },
        };
        const res = {
            statusCode: 200,
            body: null,
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(payload) {
                this.body = payload;
                resolve({ nextCalled: false, req, statusCode: this.statusCode, body: this.body });
                return this;
            },
        };
        middleware(req, res, () => {
            resolve({ nextCalled: true, req, statusCode: 200, body: null });
        });
    });

test("createRequireAuth rejects missing, malformed, invalid, and expired tokens with 401 and returns 500 on unexpected errors", async () => {
    const middleware = createRequireAuth(() => fakeSupabase);

    for (const badHeader of [
        undefined,
        "",
        "Basic abc",
        "Bearer",
        "Bearer ",
        "Bearer part1 part2",
        "Bearer invalid-jwt",
    ]) {
        const result = await runMiddleware(middleware, badHeader);
        assert.equal(result.nextCalled, false);
        assert.equal(result.statusCode, 401);
        assert.equal(result.body.success, false);
    }

    const expiredMiddleware = createRequireAuth(() => ({
        auth: {
            async getUser() {
                return {
                    data: { user: null },
                    error: { name: "AuthApiError", status: 401, message: "JWT expired" },
                };
            },
        },
    }));
    const expiredResult = await runMiddleware(expiredMiddleware, "Bearer expired-jwt");
    assert.equal(expiredResult.nextCalled, false);
    assert.equal(expiredResult.statusCode, 401);

    const throwingMiddleware = createRequireAuth(() => ({
        auth: {
            async getUser() {
                throw new Error("network down");
            },
        },
    }));
    const thrownResult = await runMiddleware(throwingMiddleware, "Bearer token-user-a");
    assert.equal(thrownResult.nextCalled, false);
    assert.equal(thrownResult.statusCode, 500);

    const nonUuidMiddleware = createRequireAuth(() => ({
        auth: {
            async getUser() {
                return { data: { user: { id: "not-a-uuid", email: "x@example.com" } }, error: null };
            },
        },
    }));
    const nonUuidResult = await runMiddleware(nonUuidMiddleware, "Bearer anything");
    assert.equal(nonUuidResult.nextCalled, false);
    assert.equal(nonUuidResult.statusCode, 401);

    const okResult = await runMiddleware(middleware, "Bearer token-user-a");
    assert.equal(okResult.nextCalled, true);
    assert.deepEqual(okResult.req.user, { id: USER_A_ID, email: "alice@example.com" });
});

test("HTTP routes require authentication while /health stays public", async () => {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);

    const sampleId = crypto.randomUUID();
    for (const [method, url] of [
        ["GET", `${baseUrl}/files`],
        ["GET", `${baseUrl}/files/usage`],
        ["GET", `${baseUrl}/files/${sampleId}`],
        ["GET", `${baseUrl}/files/${sampleId}/meta`],
        ["PATCH", `${baseUrl}/files/${sampleId}`],
        ["DELETE", `${baseUrl}/files/${sampleId}`],
        ["POST", `${baseUrl}/files/uploads`],
        ["PUT", `${baseUrl}/files/uploads/${sampleId}/chunks/0`],
        ["GET", `${baseUrl}/files/uploads/${sampleId}/status`],
        ["POST", `${baseUrl}/files/uploads/${sampleId}/complete`],
        ["POST", `${baseUrl}/files/upload`],
    ]) {
        const missing = await fetch(url, { method });
        assert.equal(missing.status, 401, `${method} ${url} without token`);

        const invalid = await fetch(url, {
            method,
            headers: { Authorization: "Bearer bad-token" },
        });
        assert.equal(invalid.status, 401, `${method} ${url} with invalid token`);
    }
});

test("normal upload sets owner_id from req.user.id and isolates User B from User A files", async () => {
    const payload = Buffer.from("alice private file payload");
    const idempotencyKey = crypto.randomUUID();
    const form = new FormData();
    form.append("ownerId", USER_B_ID);
    form.append("file", new Blob([payload], { type: "text/plain" }), "alice-secret.txt");

    const uploadRes = await fetch(`${baseUrl}/files/upload`, {
        method: "POST",
        headers: {
            Authorization: "Bearer token-user-a",
            "Idempotency-Key": idempotencyKey,
            "expected-size": String(payload.length),
            "expected-hash": sha256(payload),
        },
        body: form,
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = await uploadRes.json();

    const dbRow = await pool.query(`SELECT owner_id FROM uploads WHERE id = $1`, [uploaded.id]);
    assert.equal(dbRow.rows[0].owner_id, USER_A_ID);

    // User A sees their file and can download it.
    const listA = await fetch(`${baseUrl}/files`, {
        headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(listA.status, 200);
    const listABody = await listA.json();
    assert.equal(listABody.total, 1);
    assert.equal(listABody.files[0].id, uploaded.id);

    const downloadA = await fetch(`${baseUrl}/files/${uploaded.id}`, {
        headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(downloadA.status, 200);
    assert.equal(await downloadA.text(), payload.toString());

    // User B cannot see, reuse Idempotency-Key, download, rename, or delete User A's file.
    const listB = await fetch(`${baseUrl}/files`, {
        headers: { Authorization: "Bearer token-user-b" },
    });
    assert.equal(listB.status, 200);
    const listBBody = await listB.json();
    assert.equal(listBBody.total, 0);
    assert.equal(listBBody.storageUsage.usedBytes, 0);

    const usageB = await fetch(`${baseUrl}/files/usage`, {
        headers: { Authorization: "Bearer token-user-b" },
    });
    assert.equal((await usageB.json()).completedFiles, 0);

    const replayFormB = new FormData();
    replayFormB.append("file", new Blob([payload], { type: "text/plain" }), "alice-secret.txt");
    const replayB = await fetch(`${baseUrl}/files/upload`, {
        method: "POST",
        headers: {
            Authorization: "Bearer token-user-b",
            "Idempotency-Key": idempotencyKey,
            "expected-size": String(payload.length),
            "expected-hash": sha256(payload),
        },
        body: replayFormB,
    });
    assert.equal(replayB.status, 409);

    for (const [method, endpoint, body] of [
        ["GET", `/files/${uploaded.id}/meta`],
        ["GET", `/files/${uploaded.id}`],
        ["PATCH", `/files/${uploaded.id}`, JSON.stringify({ name: "stolen.txt" })],
        ["DELETE", `/files/${uploaded.id}`],
    ]) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
            method,
            headers: {
                Authorization: "Bearer token-user-b",
                ...(body ? { "Content-Type": "application/json" } : {}),
            },
            ...(body ? { body } : {}),
        });
        assert.equal(res.status, 404, `User B ${method} ${endpoint}`);
    }
});

test("resumable upload enforces ownership across init, chunk upload, status, and completion", async () => {
    const content = crypto.randomBytes(1024);
    const idempotencyKey = crypto.randomUUID();
    const metadata = {
        fileName: "resumable-secret.bin",
        mimeType: "application/octet-stream",
        expectedSize: content.length,
        expectedHash: sha256(content),
        ownerId: USER_B_ID, // spoofed body field must be ignored
        userId: USER_B_ID,
    };

    const initA = await fetch(`${baseUrl}/files/uploads`, {
        method: "POST",
        headers: {
            Authorization: "Bearer token-user-a",
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(metadata),
    });
    assert.equal(initA.status, 201);
    const { uploadId } = await initA.json();

    const row = await pool.query(`SELECT owner_id FROM uploads WHERE id = $1`, [uploadId]);
    assert.equal(row.rows[0].owner_id, USER_A_ID);

    // User B cannot collide with User A's Idempotency-Key.
    const initB = await fetch(`${baseUrl}/files/uploads`, {
        method: "POST",
        headers: {
            Authorization: "Bearer token-user-b",
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(metadata),
    });
    assert.equal(initB.status, 409);

    // User B cannot read status, upload chunks, or complete User A's upload.
    const statusB = await fetch(`${baseUrl}/files/uploads/${uploadId}/status`, {
        headers: { Authorization: "Bearer token-user-b" },
    });
    assert.equal(statusB.status, 404);

    const chunkB = await fetch(`${baseUrl}/files/uploads/${uploadId}/chunks/0`, {
        method: "PUT",
        headers: {
            Authorization: "Bearer token-user-b",
            "Content-Type": "application/octet-stream",
            "X-Chunk-Hash": sha256(content),
        },
        body: content,
    });
    assert.equal(chunkB.status, 404);

    const completeB = await fetch(`${baseUrl}/files/uploads/${uploadId}/complete`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-b" },
    });
    assert.equal(completeB.status, 404);

    // User A uploads chunk, verifies, completes, and deletes.
    const chunkA = await fetch(`${baseUrl}/files/uploads/${uploadId}/chunks/0`, {
        method: "PUT",
        headers: {
            Authorization: "Bearer token-user-a",
            "Content-Type": "application/octet-stream",
            "X-Chunk-Hash": sha256(content),
        },
        body: content,
    });
    assert.equal(chunkA.status, 202);

    const verifySummary = await verifier.verifyPendingChunks();
    assert.equal(verifySummary.verified, 1);

    const statusA = await fetch(`${baseUrl}/files/uploads/${uploadId}/status`, {
        headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(statusA.status, 200);
    assert.deepEqual((await statusA.json()).uploadedChunks, [0]);

    const completeA = await fetch(`${baseUrl}/files/uploads/${uploadId}/complete`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(completeA.status, 200);
    assert.equal((await completeA.json()).status, "completed");

    // Legacy unowned upload (owner_id = NULL) cannot be accessed by any authenticated user.
    const legacy = await chunkRepo.createResumableUpload(
        "legacy.bin",
        "application/octet-stream",
        10,
        sha256(Buffer.alloc(10)),
        crypto.randomUUID(),
        ".bin",
        10,
        1,
    );
    const legacyRes = await fetch(`${baseUrl}/files/${legacy.id}/meta`, {
        headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(legacyRes.status, 404);
});
