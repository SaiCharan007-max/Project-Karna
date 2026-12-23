import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import pg from "pg";

import {
    connectionConfig,
    createSchema,
    dropSchema,
    newSchemaName,
    schemaFile,
} from "./helpers/testDb.js";

const withSchema = async (fn) => {
    const schema = newSchemaName();
    await createSchema(schema);

    const client = new pg.Client(connectionConfig(schema));
    await client.connect();

    try {
        await fn(client, schema);
    } finally {
        await client.end();
        await dropSchema(schema);
    }
};

test("schema.sql creates tables, constraints, and indexes and can be run twice", async () => {
    const sql = await fs.readFile(schemaFile, "utf8");

    await withSchema(async (client, schema) => {
        await client.query(sql);
        await client.query(sql);

        const tables = await client.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = $1 ORDER BY table_name`,
            [schema],
        );
        assert.deepEqual(
            tables.rows.map((row) => row.table_name),
            ["chunk_upload_attempts", "upload_chunks", "uploads"],
        );

        const indexes = await client.query(
            `SELECT indexname FROM pg_indexes
             WHERE schemaname = $1 AND (indexname LIKE '%\\_idx' OR indexname LIKE '%\\_uidx')
             ORDER BY indexname`,
            [schema],
        );
        assert.deepEqual(
            indexes.rows.map((row) => row.indexname),
            [
                "chunk_upload_attempts_status_lease_idx",
                "uploads_owner_id_created_at_idx",
                "uploads_owner_provider_status_idx",
                "uploads_s3_bucket_storage_key_uidx",
                "uploads_s3_status_updated_at_idx",
                "uploads_status_updated_at_idx",
            ],
        );
    });
});

test("schema.sql enforces local, S3, and chunk attempt constraints", async () => {
    const sql = await fs.readFile(schemaFile, "utf8");

    await withSchema(async (client) => {
        await client.query(sql);

        // Valid local row
        await client.query(
            `INSERT INTO uploads (original_name, status, idempotency_key, chunk_size, total_chunks)
             VALUES ('local.bin', 'in_progress', gen_random_uuid(), 1024, 2)`,
        );

        // Valid S3 row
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

        // S3 row missing metadata violates uploads_s3_metadata_check
        await assert.rejects(
            client.query(
                `INSERT INTO uploads (
                    original_name, storage_provider, chunk_size, total_parts, status, idempotency_key
                 ) VALUES ('bad.bin', 's3', 67108864, 1, 'initiated', gen_random_uuid())`,
            ),
            { code: "23514", constraint: "uploads_s3_metadata_check" },
        );

        // S3 row with non-null total_chunks violates uploads_chunk_layout_check
        await assert.rejects(
            client.query(
                `INSERT INTO uploads (
                    original_name, storage_provider, bucket, storage_key, attempt_id,
                    chunk_size, total_chunks, total_parts, status, upload_status, idempotency_key
                 ) VALUES (
                    'bad2.bin', 's3', 'b', 'k', gen_random_uuid(),
                    67108864, 1, 1, 'initiated', 'INITIATING', gen_random_uuid()
                 )`,
            ),
            { code: "23514", constraint: "uploads_chunk_layout_check" },
        );

        // Negative verification_attempts violates check
        await assert.rejects(
            client.query(
                `INSERT INTO uploads (
                    original_name, status, idempotency_key, verification_attempts
                 ) VALUES ('neg.bin', 'initiated', gen_random_uuid(), -1)`,
            ),
            { code: "23514", constraint: "uploads_verification_attempts_check" },
        );
    });
});
