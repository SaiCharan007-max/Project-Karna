import pg from "pg";
import dotenv from "dotenv";

dotenv.config();

const { Pool } = pg;

const useConnectionString = Boolean(process.env.DATABASE_URL);
const useSsl =
    process.env.DB_SSL === "true" ||
    (useConnectionString && process.env.DB_SSL !== "false");

const pool = new Pool(
    useConnectionString
        ? {
              connectionString: process.env.DATABASE_URL,
              ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
          }
        : {
              user: process.env.DB_USER,
              host: process.env.DB_HOST,
              database: process.env.DB_NAME,
              password: process.env.DB_PASSWORD,
              port: process.env.DB_PORT,
              ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
          },
);

export const beginTransaction = async () => {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");
    } catch (error) {
        // Passing the error destroys the connection instead of reusing it.
        client.release(error);
        throw error;
    }

    return client;
};

// If COMMIT throws, the client is not released here: every caller handles the
// error with rollbackTransaction, which releases it.
export const commitTransaction = async (client) => {
    await client.query("COMMIT");
    client.release();
};

// Never throws. Callers run this inside a catch block and then rethrow their
// own error, which a rollback failure must not replace. A connection whose
// ROLLBACK fails is broken, so it is destroyed instead of returned to the pool.
export const rollbackTransaction = async (client) => {
    try {
        await client.query("ROLLBACK");
        client.release();
    } catch (error) {
        console.error("Failed to roll back transaction:", error);
        client.release(error);
    }
};

export default pool;
