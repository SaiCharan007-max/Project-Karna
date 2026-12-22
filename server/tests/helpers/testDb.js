// Gives each test file its own throwaway PostgreSQL schema in the database from
// .env, so tests never touch the application's tables in "public".
//
// The repositories use the shared pool from src/config/db.js. node-postgres reads
// PGOPTIONS from the environment, so setting search_path there before that module
// is first imported points every pooled connection at the test schema.
import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const schemaFile = path.join(serverRoot, "src", "database", "schema.sql");
export const migration001File = path.join(
    serverRoot,
    "src",
    "database",
    "migrations",
    "001_chunk_upload_integrity.sql",
);
export const migration002File = path.join(
    serverRoot,
    "src",
    "database",
    "migrations",
    "002_chunk_verification_attempts.sql",
);
export const migration003File = path.join(
    serverRoot,
    "src",
    "database",
    "migrations",
    "003_upload_owner_id.sql",
);
export const migration004File = path.join(
    serverRoot,
    "src",
    "database",
    "migrations",
    "004_s3_multipart_uploads.sql",
);
export const preMigrationSchemaFile = path.join(
    serverRoot,
    "tests",
    "fixtures",
    "schema.before-001.sql",
);

export const connectionConfig = (searchPath) => ({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
    ...(searchPath ? { options: `-c search_path=${searchPath}` } : {}),
});

export const newSchemaName = () =>
    `karna_test_${crypto.randomUUID().replaceAll("-", "")}`;

export const createSchema = async (schema) => {
    const admin = new pg.Client(connectionConfig());
    await admin.connect();

    try {
        await admin.query(`CREATE SCHEMA ${schema}`);
    } finally {
        await admin.end();
    }
};

export const dropSchema = async (schema) => {
    const admin = new pg.Client(connectionConfig());
    await admin.connect();

    try {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
        await admin.end();
    }
};

// Creates a schema from schema.sql and points the shared pool at it.
// Call once per test file, before importing any repository.
export const setUpSharedPoolSchema = async () => {
    const schema = newSchemaName();
    await createSchema(schema);

    process.env.PGOPTIONS = `-c search_path=${schema}`;
    // Isolate test suites from developer .env STORAGE_PROVIDER so local tests
    // never attempt real S3 calls; S3 tests explicitly set STORAGE_PROVIDER='s3' with mocks.
    process.env.STORAGE_PROVIDER = "local";

    const { default: pool } = await import("../../src/config/db.js");
    await pool.query(await fs.readFile(schemaFile, "utf8"));

    return {
        schema,
        pool,
        tearDown: async () => {
            await pool.end();
            await dropSchema(schema);
        },
    };
};
