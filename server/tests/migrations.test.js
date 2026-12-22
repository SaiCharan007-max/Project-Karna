// Migrations against the schema that existed before migration 001.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import pg from "pg";

import {
    connectionConfig,
    createSchema,
    dropSchema,
    newSchemaName,
    migration001File,
    preMigrationSchemaFile,
} from "./helpers/testDb.js";

const withPreMigrationSchema = async (fn) => {
    const schema = newSchemaName();
    await createSchema(schema);

    const client = new pg.Client(connectionConfig(schema));
    await client.connect();

    try {
        await client.query(await fs.readFile(preMigrationSchemaFile, "utf8"));
        await fn(client, schema);
    } finally {
        await client.end();
        await dropSchema(schema);
    }
};

const insertUpload = (client, status) =>
    client.query(
        `INSERT INTO uploads (original_name, status, idempotency_key, chunk_size, total_chunks)
        VALUES ('a.bin', $1, gen_random_uuid(), 10, 2)
        RETURNING id`,
        [status],
    );

test("migration 001 upgrades the old schema, keeps data and can be re-run", async () => {
    const migration = await fs.readFile(migration001File, "utf8");

    await withPreMigrationSchema(async (client, schema) => {
        const { rows } = await insertUpload(client, "in_progress");

        await client.query(migration);
        await client.query(migration);

        const kept = await client.query(`SELECT status FROM uploads WHERE id = $1`, [rows[0].id]);
        assert.equal(kept.rows[0].status, "in_progress");

        const legacyTable = await client.query(
            `SELECT 1 FROM information_schema.tables
            WHERE table_schema = $1 AND table_name = 'active_chunk_uploads'`,
            [schema],
        );
        assert.equal(legacyTable.rowCount, 0);

        const leaseType = await client.query(
            `SELECT data_type FROM information_schema.columns
            WHERE table_schema = $1
                AND table_name = 'chunk_upload_attempts'
                AND column_name = 'lease_expires_at'`,
            [schema],
        );
        assert.equal(leaseType.rows[0].data_type, "timestamp with time zone");

        const constraints = await client.query(
            `SELECT conname FROM pg_constraint
            WHERE connamespace = $1::regnamespace AND contype = 'c'
            ORDER BY conname`,
            [schema],
        );
        assert.deepEqual(
            constraints.rows.map((row) => row.conname),
            [
                "chunk_upload_attempts_status_check",
                "chunk_upload_attempts_values_check",
                "upload_chunks_values_check",
                "uploads_assembly_token_check",
                "uploads_chunk_layout_check",
                "uploads_status_check",
            ],
        );

        const indexes = await client.query(
            `SELECT indexname FROM pg_indexes
            WHERE schemaname = $1 AND indexname LIKE '%\\_idx'
            ORDER BY indexname`,
            [schema],
        );
        assert.deepEqual(
            indexes.rows.map((row) => row.indexname),
            ["chunk_upload_attempts_status_lease_idx", "uploads_status_updated_at_idx"],
        );
    });
});

test("migration 001 changes nothing if existing rows violate a new constraint", async () => {
    const migration = await fs.readFile(migration001File, "utf8");

    await withPreMigrationSchema(async (client, schema) => {
        await insertUpload(client, "not_a_status");

        await assert.rejects(client.query(migration), { code: "23514" });
        await client.query("ROLLBACK");

        const column = await client.query(
            `SELECT 1 FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = 'uploads' AND column_name = 'assembly_token'`,
            [schema],
        );
        assert.equal(column.rowCount, 0, "the migration rolled back as a whole");
    });
});

test("schema.sql can be run twice", async () => {
    const { schemaFile } = await import("./helpers/testDb.js");
    const sql = await fs.readFile(schemaFile, "utf8");
    const schema = newSchemaName();
    await createSchema(schema);

    const client = new pg.Client(connectionConfig(schema));
    await client.connect();

    try {
        await client.query(sql);
        await client.query(sql);
    } finally {
        await client.end();
        await dropSchema(schema);
    }
});

test("migration 002 adds verification_attempts on top of 001 and can be re-run", async () => {
    const { migration002File } = await import("./helpers/testDb.js");
    const migration001 = await fs.readFile(migration001File, "utf8");
    const migration002 = await fs.readFile(migration002File, "utf8");

    await withPreMigrationSchema(async (client, schema) => {
        const { rows } = await insertUpload(client, "in_progress");
        await client.query(
            `INSERT INTO chunk_upload_attempts
                (id, upload_id, chunk_number, expected_size, expected_hash, temp_path, status)
            VALUES (gen_random_uuid(), $1, 0, 10, 'h', '/tmp/x', 'pending_verification')`,
            [rows[0].id],
        );

        await client.query(migration001);
        await client.query(migration002);
        await client.query(migration002);

        const attempts = await client.query(
            `SELECT verification_attempts FROM chunk_upload_attempts`,
        );
        assert.equal(attempts.rows[0].verification_attempts, 0);

        await assert.rejects(
            client.query(`UPDATE chunk_upload_attempts SET verification_attempts = -1`),
            { code: "23514" },
        );
    });
});

test("migration 003 adds nullable owner_id column and index idempotently", async () => {
    const { migration002File, migration003File } = await import("./helpers/testDb.js");
    const migration001 = await fs.readFile(migration001File, "utf8");
    const migration002 = await fs.readFile(migration002File, "utf8");
    const migration003 = await fs.readFile(migration003File, "utf8");

    await withPreMigrationSchema(async (client, schema) => {
        await insertUpload(client, "completed");

        await client.query(migration001);
        await client.query(migration002);
        await client.query(migration003);
        await client.query(migration003);

        const cols = await client.query(
            `SELECT data_type, is_nullable
             FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = 'uploads' AND column_name = 'owner_id'`,
            [schema],
        );
        assert.equal(cols.rowCount, 1);
        assert.equal(cols.rows[0].data_type, "uuid");
        assert.equal(cols.rows[0].is_nullable, "YES");

        const idx = await client.query(
            `SELECT indexname
             FROM pg_indexes
             WHERE schemaname = $1 AND tablename = 'uploads' AND indexname = 'uploads_owner_id_created_at_idx'`,
            [schema],
        );
        assert.equal(idx.rowCount, 1);
    });
});

test("migration 004 adds S3 multipart metadata, preserves local rows, and is idempotent", async () => {
    const { migration002File, migration003File, migration004File } = await import("./helpers/testDb.js");
    const migration001 = await fs.readFile(migration001File, "utf8");
    const migration002 = await fs.readFile(migration002File, "utf8");
    const migration003 = await fs.readFile(migration003File, "utf8");
    const migration004 = await fs.readFile(migration004File, "utf8");

    await withPreMigrationSchema(async (client, schema) => {
        const { rows } = await insertUpload(client, "completed");

        await client.query(migration001);
        await client.query(migration002);
        await client.query(migration003);
        await client.query(migration004);
        await client.query(migration004);

        const kept = await client.query(
            `SELECT storage_provider, status FROM uploads WHERE id = $1`,
            [rows[0].id],
        );
        assert.equal(kept.rows[0].storage_provider, "local");
        assert.equal(kept.rows[0].status, "completed");

        // Valid S3 row passes constraints.
        await client.query(
            `INSERT INTO uploads (
                original_name, owner_id, expected_size, expected_hash,
                storage_provider, bucket, storage_key, attempt_id,
                chunk_size, total_parts, status, upload_status, idempotency_key
            ) VALUES (
                'video.mp4', gen_random_uuid(), 100, $1,
                's3', 'karna-user-storage-412807292894', 'users/u/files/f/attempts/a', gen_random_uuid(),
                67108864, 1, 'initiated', 'INITIATING', gen_random_uuid()
            )`,
            ["a".repeat(64)],
        );

        // S3 row missing required metadata fails constraint.
        await assert.rejects(
            client.query(
                `INSERT INTO uploads (
                    original_name, storage_provider, status, idempotency_key
                ) VALUES ('bad.bin', 's3', 'initiated', gen_random_uuid())`,
            ),
            { code: "23514" },
        );

        const idx = await client.query(
            `SELECT indexname
             FROM pg_indexes
             WHERE schemaname = $1 AND tablename = 'uploads' AND indexname = 'uploads_s3_bucket_storage_key_uidx'`,
            [schema],
        );
        assert.equal(idx.rowCount, 1);
    });
});
