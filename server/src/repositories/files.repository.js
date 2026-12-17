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

export const lockUpload = async (client, fileId) => {
  const result = await client.query(
    `SELECT id, status, storage_path, extension
     FROM uploads
     WHERE id = $1
     FOR UPDATE`,
    [fileId],
  );
  return result.rows[0] || null;
};

export const uploadFile = async (
  fileName,
  mimeType,
  expectedSize,
  expectedHash,
  idempotencyKey,
  extension,
  ownerId = null,
) => {
  const result = await pool.query(
    `
      INSERT INTO uploads(
        original_name,
        mime_type,
        expected_size,
        expected_hash,
        status,
        idempotency_key,
        extension,
        owner_id,
        updated_at
      )
      VALUES(
        $1,
        $2,
        $3,
        $4,
        'in_progress',
        $5,
        $6,
        $7,
        NOW()
      )
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING
        id,
        original_name,
        mime_type,
        expected_size,
        expected_hash,
        status
    `,
    [
      fileName,
      mimeType,
      expectedSize,
      expectedHash,
      idempotencyKey,
      extension,
      ownerId,
    ],
  );

  return result.rows[0] || null;
};

// Renews activity timestamp only while the normal upload is still in_progress.
// Returns false once recovery or completion has transitioned the upload.
export const touchUpload = async (fileId) => {
  const result = await pool.query(
    `
      UPDATE uploads
      SET updated_at = NOW()
      WHERE id = $1
        AND status = 'in_progress'
        AND total_chunks IS NULL
    `,
    [fileId],
  );

  return result.rowCount > 0;
};

export const updateStatus = async (fileId, status, client = pool) => {
  const result = await client.query(
    `
      UPDATE uploads
      SET
        status = $2,
        updated_at = NOW()
      WHERE id = $1
      RETURNING
        id,
        original_name,
        mime_type,
        status
    `,
    [fileId, status],
  );

  return result.rows[0] || null;
};

export const failUploadIfInProgress = async (fileId, client = pool) => {
  const result = await client.query(
    `
      UPDATE uploads
      SET
        status = 'failed',
        updated_at = NOW()
      WHERE id = $1
        AND status = 'in_progress'
      RETURNING id, status
    `,
    [fileId],
  );

  return result.rows[0] || null;
};

export const completeUpload = async (
  fileId,
  storagePath,
  size,
  actualHash,
  client = pool,
) => {
  const result = await client.query(
    `
      UPDATE uploads
      SET
        storage_path = $2,
        total_size = $3,
        actual_hash = $4,
        status = 'completed',
        updated_at = NOW()
      WHERE id = $1
        AND status = 'in_progress'
      RETURNING
        id,
        original_name,
        mime_type,
        status,
        storage_path,
        total_size
    `,
    [
      fileId,
      storagePath,
      size,
      actualHash,
    ],
  );

  return result.rows[0] || null;
};

export const checkExistence = async (idempotencyKey) => {
  const result = await pool.query(
    `
      SELECT
        id,
        owner_id,
        original_name,
        mime_type,
        expected_size,
        expected_hash,
        total_chunks,
        status
      FROM uploads
      WHERE idempotency_key = $1
    `,
    [idempotencyKey],
  );

  return result.rows[0] || null;
};
