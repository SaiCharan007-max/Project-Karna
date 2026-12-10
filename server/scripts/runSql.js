// Runs one SQL file against the database configured in .env.
// Usage: node scripts/runSql.js <path-to-sql-file>
import fs from "node:fs/promises";

import pool from "../src/config/db.js";

const filePath = process.argv[2];

if (!filePath) {
    console.error("Usage: node scripts/runSql.js <path-to-sql-file>");
    process.exit(1);
}

try {
    await pool.query(await fs.readFile(filePath, "utf8"));
    console.log("Applied", filePath);
} finally {
    await pool.end();
}
