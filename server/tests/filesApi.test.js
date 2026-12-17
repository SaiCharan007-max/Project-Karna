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
let server;
let baseUrl;
let workDir;

const TEST_USER_ID = "11111111-1111-4111-8111-111111111111";

before(async () => {
    process.env.REDIS_URL = "redis://localhost:6379/15";

    db = await setUpSharedPoolSchema();
    pool = db.pool;
    chunkRepo = await import("../src/repositories/chunks.repository.js");

    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "karna-files-api-"));
    await fs.mkdir(path.join(workDir, "storage", "finished"), { recursive: true });
    await fs.mkdir(path.join(workDir, "storage", "chunks"), { recursive: true });
    await fs.mkdir(path.join(workDir, "storage", "temp"), { recursive: true });
    process.chdir(workDir);

    const { createApp } = await import("../src/app.js");
    const app = createApp({
        authenticate: (req, _res, next) => {
            req.user = { id: TEST_USER_ID, email: "test@example.com" };
            next();
        },
    });
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    const { chunkVerificationQueue } = await import("../src/queues/chunkVerification.queue.js");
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

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

const createCompletedFile = async (name, mimeType, content) => {
    const ext = path.extname(name).toLowerCase();
    const upload = await chunkRepo.createResumableUpload(
        name,
        mimeType,
        content.length,
        sha256(content),
        crypto.randomUUID(),
        ext,
        content.length,
        1,
        TEST_USER_ID,
    );
    const client = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(client, upload.id);
    const token = await chunkRepo.beginAssembly(client, upload.id);
    await chunkRepo.commitTransaction(client);

    const filePath = path.join(workDir, "storage", "finished", `${upload.id}${ext}`);
    await fs.writeFile(filePath, content);
    await chunkRepo.completeAssembledUpload(
        upload.id,
        token,
        filePath,
        content.length,
        sha256(content),
    );
    return { id: upload.id, filePath };
};

test("GET /files returns empty state and zero usage initially", async () => {
    const res = await fetch(`${baseUrl}/files`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.files, []);
    assert.equal(body.total, 0);
    assert.equal(body.storageUsage.usedBytes, 0);
    assert.equal(body.storageUsage.completedFiles, 0);
});

test("listing, search, sorting, metadata, and storage usage exclude internal paths and in-progress chunks", async () => {
    await createCompletedFile("alpha-report.pdf", "application/pdf", Buffer.from("A".repeat(100)));
    await createCompletedFile("beta-image.png", "image/png", Buffer.from("B".repeat(300)));

    // In-progress upload must NOT count toward completed storageUsage.
    const active = await chunkRepo.createResumableUpload(
        "gamma-active.bin",
        "application/octet-stream",
        999,
        sha256(Buffer.alloc(999)),
        crypto.randomUUID(),
        ".bin",
        999,
        1,
        TEST_USER_ID,
    );

    const listRes = await fetch(`${baseUrl}/files?sortBy=size&sortOrder=desc`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.total, 3);
    assert.deepEqual(
        listBody.files.map((f) => f.name),
        ["gamma-active.bin", "beta-image.png", "alpha-report.pdf"],
    );
    for (const file of listBody.files) {
        assert.equal("storage_path" in file, false);
        assert.equal("storagePath" in file, false);
    }

    assert.equal(listBody.storageUsage.completedFiles, 2);
    assert.equal(listBody.storageUsage.usedBytes, 400);
    assert.equal(listBody.storageUsage.activeUploads, 1);

    const searchRes = await fetch(`${baseUrl}/files?q=beta`);
    const searchBody = await searchRes.json();
    assert.equal(searchBody.total, 1);
    assert.equal(searchBody.files[0].name, "beta-image.png");

    const metaRes = await fetch(`${baseUrl}/files/${active.id}/meta`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.status, "initiated");
    assert.equal(meta.totalChunks, 1);
});

test("PATCH /files/:id renames metadata without breaking retrieval and validates bad names", async () => {
    const content = Buffer.from("PDF-content-stream");
    const { id } = await createCompletedFile("old.pdf", "application/pdf", content);

    const bad = await fetch(`${baseUrl}/files/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "../escape.pdf" }),
    });
    assert.equal(bad.status, 400);

    const renamed = await fetch(`${baseUrl}/files/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Q4 Financial Report.pdf" }),
    });
    assert.equal(renamed.status, 200);
    const dto = await renamed.json();
    assert.equal(dto.name, "Q4 Financial Report.pdf");
    assert.equal(dto.extension, ".pdf");

    const dl = await fetch(`${baseUrl}/files/${id}`);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get("content-disposition"), /^attachment;/);
    assert.match(dl.headers.get("content-disposition"), /Q4 Financial Report\.pdf/);
    assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), "PDF-content-stream");
});

test("GET /files/:id supports inline preview, byte ranges, path traversal protection, and storage_missing detection", async () => {
    const content = Buffer.from("0123456789abcdef");
    const { id, filePath } = await createCompletedFile("notes.txt", "text/plain", content);

    const inlineRes = await fetch(`${baseUrl}/files/${id}?inline=1`, {
        headers: { Range: "bytes=2-5" },
    });
    assert.equal(inlineRes.status, 206);
    assert.match(inlineRes.headers.get("content-disposition"), /^inline;/);
    assert.equal(inlineRes.headers.get("content-range"), "bytes 2-5/16");
    assert.equal(await inlineRes.text(), "2345");

    // Path traversal guard: simulate tampered storage_path outside storage/finished.
    await pool.query(`UPDATE uploads SET storage_path = $2 WHERE id = $1`, [
        id,
        path.join(workDir, "outside-secret.txt"),
    ]);
    const blocked = await fetch(`${baseUrl}/files/${id}`);
    assert.equal(blocked.status, 403);

    // Restore valid path, then remove physical file -> marks storage_missing and returns 404.
    await pool.query(`UPDATE uploads SET storage_path = $2 WHERE id = $1`, [id, filePath]);
    await fs.rm(filePath);
    const missing = await fetch(`${baseUrl}/files/${id}`);
    assert.equal(missing.status, 404);

    const meta = await (await fetch(`${baseUrl}/files/${id}/meta`)).json();
    assert.equal(meta.status, "storage_missing");

    const invalidId = await fetch(`${baseUrl}/files/not-a-uuid`);
    assert.equal(invalidId.status, 400);
});

test("DELETE /files/:id removes DB record and physical files atomically, and refuses assembling uploads", async () => {
    const { id, filePath } = await createCompletedFile("delete-me.bin", "application/octet-stream", Buffer.from("bye"));
    const chunkDir = path.join(workDir, "storage", "chunks", id);
    await fs.mkdir(chunkDir, { recursive: true });
    await fs.writeFile(path.join(chunkDir, "0.part"), "leftover");

    const del = await fetch(`${baseUrl}/files/${id}`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.deepEqual(await del.json(), { deleted: true, id });

    const meta = await fetch(`${baseUrl}/files/${id}/meta`);
    assert.equal(meta.status, 404);
    assert.equal(
        await fs.stat(filePath).then(() => true, () => false),
        false,
    );
    assert.equal(
        await fs.stat(chunkDir).then(() => true, () => false),
        false,
    );

    // Assembling upload cannot be deleted.
    const active = await chunkRepo.createResumableUpload(
        "assembling.bin",
        null,
        10,
        sha256(Buffer.alloc(10)),
        crypto.randomUUID(),
        ".bin",
        10,
        1,
        TEST_USER_ID,
    );
    const c = await chunkRepo.beginTransaction();
    await chunkRepo.lockUpload(c, active.id);
    await chunkRepo.beginAssembly(c, active.id);
    await chunkRepo.commitTransaction(c);

    const conflict = await fetch(`${baseUrl}/files/${active.id}`, { method: "DELETE" });
    assert.equal(conflict.status, 409);
});
