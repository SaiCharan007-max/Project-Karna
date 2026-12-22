import pool from "../config/db.js";

export const beginTransaction = async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    return client;
  } catch (error) {
    client.release(error);
    throw error;
  }
};

export const commitTransaction = async (client) => {
  await client.query("COMMIT");
  client.release();
};

export const rollbackTransaction = async (client) => {
  try {
    await client.query("ROLLBACK");
    client.release();
  } catch (error) {
    console.error("Failed to roll back transaction:", error);
    client.release(error);
  }
};

export const getUnfinishedFiles = async (staleSeconds = 60) => {
  const result = await pool.query(
    `
      SELECT
        id,
        original_name,
        mime_type,
        expected_size,
        expected_hash,
        total_size,
        actual_hash,
        storage_path,
        status,
        extension,
        created_at,
        updated_at
      FROM uploads
      WHERE status = 'in_progress'
        AND storage_provider = 'local'
        -- Chunked uploads have no single temp file; they are recovered
        -- by the chunk verification worker instead.
        AND total_chunks IS NULL
        AND updated_at < NOW() - make_interval(secs => $1)
      ORDER BY updated_at ASC;
    `,
    [staleSeconds],
  );

  return result.rows;
};

export const lockUnfinishedFileForRecovery = async (client, fileId, staleSeconds = 60) => {
  const result = await client.query(
    `
      SELECT
        id,
        original_name,
        mime_type,
        expected_size,
        expected_hash,
        total_size,
        actual_hash,
        storage_path,
        status,
        extension,
        created_at,
        updated_at
      FROM uploads
      WHERE id = $1
        AND status = 'in_progress'
        AND storage_provider = 'local'
        AND total_chunks IS NULL
        AND updated_at < NOW() - make_interval(secs => $2)
      FOR UPDATE SKIP LOCKED
    `,
    [fileId, staleSeconds],
  );

  return result.rows[0] || null;
};

export const getCompletedFiles = async (staleSeconds = 60) => {
  const result = await pool.query(
    `
      SELECT
        id,
        original_name,
        mime_type,
        expected_size,
        expected_hash,
        total_size,
        actual_hash,
        storage_path,
        status,
        extension,
        created_at,
        updated_at
      FROM uploads
      WHERE status = 'completed'
        AND storage_provider = 'local'
        AND updated_at < NOW() - make_interval(secs => $1)
      ORDER BY updated_at ASC;
    `,
    [staleSeconds],
  );

  return result.rows;
};

export const lockCompletedFileForAudit = async (client, fileId) => {
  const result = await client.query(
    `
      SELECT
        id,
        original_name,
        mime_type,
        expected_size,
        expected_hash,
        total_size,
        actual_hash,
        storage_path,
        status,
        extension
      FROM uploads
      WHERE id = $1
        AND status = 'completed'
        AND storage_provider = 'local'
      FOR UPDATE SKIP LOCKED
    `,
    [fileId],
  );

  return result.rows[0] || null;
};
