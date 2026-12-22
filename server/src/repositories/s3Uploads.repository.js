import pool from "../config/db.js";

const S3_UPLOAD_COLUMNS = `
    id,
    owner_id,
    original_name,
    mime_type,
    extension,
    expected_size,
    expected_hash,
    total_size,
    actual_hash,
    storage_provider,
    bucket,
    storage_key,
    s3_upload_id,
    chunk_size,
    total_parts,
    attempt_id,
    status,
    upload_status,
    idempotency_key,
    assembly_token,
    verification_attempts,
    created_at,
    updated_at,
    verified_at,
    aborted_at
`;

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

export const acquireOwnerQuotaLock = async (client, ownerId) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, [ownerId]);
};

export const getUserQuotaUsageBytes = async (client, ownerId) => {
    const result = await client.query(
        `SELECT COALESCE(
            SUM(COALESCE(total_size, expected_size, 0)),
            0
        )::bigint AS used_bytes
        FROM uploads
        WHERE owner_id = $1
            AND status IN ('initiated', 'in_progress', 'assembling', 'completed')`,
        [ownerId],
    );
    return Number(result.rows[0]?.used_bytes ?? 0);
};

export const getUploadByIdempotencyKey = async (idempotencyKey, client = pool) => {
    const result = await client.query(
        `SELECT ${S3_UPLOAD_COLUMNS}
        FROM uploads
        WHERE idempotency_key = $1`,
        [idempotencyKey],
    );
    return result.rows[0] || null;
};

export const getS3UploadById = async (uploadId, ownerId = null, client = pool) => {
    const params = [uploadId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $2") : "";
    const result = await client.query(
        `SELECT ${S3_UPLOAD_COLUMNS}
        FROM uploads
        WHERE id = $1
            ${ownerClause}`,
        params,
    );
    return result.rows[0] || null;
};

export const lockUpload = async (client, uploadId, ownerId = null) => {
    const params = [uploadId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $2") : "";
    const result = await client.query(
        `SELECT ${S3_UPLOAD_COLUMNS}
        FROM uploads
        WHERE id = $1
            ${ownerClause}
        FOR UPDATE`,
        params,
    );
    return result.rows[0] || null;
};

export const createInitiatingS3Upload = async (
    client,
    {
        id,
        ownerId,
        fileName,
        mimeType,
        extension,
        expectedSize,
        expectedHash,
        idempotencyKey,
        bucket,
        storageKey,
        attemptId,
        chunkSize,
        totalParts,
    },
) => {
    const result = await client.query(
        `INSERT INTO uploads (
            id,
            owner_id,
            original_name,
            mime_type,
            extension,
            expected_size,
            expected_hash,
            storage_provider,
            bucket,
            storage_key,
            attempt_id,
            chunk_size,
            total_parts,
            status,
            upload_status,
            idempotency_key,
            updated_at
        )
        VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            's3', $8, $9, $10, $11, $12,
            'initiated', 'INITIATING', $13, NOW()
        )
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        [
            id,
            ownerId,
            fileName,
            mimeType,
            extension,
            expectedSize,
            expectedHash,
            bucket,
            storageKey,
            attemptId,
            chunkSize,
            totalParts,
            idempotencyKey,
        ],
    );
    return result.rows[0] || null;
};

export const markS3UploadUploading = async (uploadId, s3UploadId, client = pool) => {
    const result = await client.query(
        `UPDATE uploads
        SET
            s3_upload_id = $2,
            upload_status = 'UPLOADING',
            status = 'in_progress',
            updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            AND upload_status = 'INITIATING'
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        [uploadId, s3UploadId],
    );
    return result.rows[0] || null;
};

export const markS3UploadFailed = async (
    uploadId,
    expectedUploadStatuses = null,
    client = pool,
) => {
    const params = [uploadId];
    const statusClause = expectedUploadStatuses
        ? (params.push(expectedUploadStatuses), "AND upload_status = ANY($2::text[])")
        : "";
    const result = await client.query(
        `UPDATE uploads
        SET
            upload_status = 'FAILED',
            status = 'failed',
            assembly_token = NULL,
            updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            ${statusClause}
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        params,
    );
    return result.rows[0] || null;
};

export const transitionUploadingToCompleting = async (uploadId, ownerId, client = pool) => {
    const params = [uploadId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $2") : "";
    const result = await client.query(
        `UPDATE uploads
        SET
            upload_status = 'COMPLETING',
            status = 'assembling',
            updated_at = NOW()
        WHERE id = $1
            ${ownerClause}
            AND storage_provider = 's3'
            AND upload_status = 'UPLOADING'
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        params,
    );
    return result.rows[0] || null;
};

export const revertCompletingToUploading = async (uploadId, client = pool) => {
    const result = await client.query(
        `UPDATE uploads
        SET
            upload_status = 'UPLOADING',
            status = 'in_progress',
            updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            AND upload_status = 'COMPLETING'
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        [uploadId],
    );
    return result.rows[0] || null;
};

export const markCompletingPendingVerification = async (
    uploadId,
    totalSize = null,
    client = pool,
) => {
    const result = await client.query(
        `UPDATE uploads
        SET
            upload_status = 'PENDING_VERIFICATION',
            status = 'assembling',
            total_size = COALESCE($2, total_size),
            updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            AND upload_status = 'COMPLETING'
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        [uploadId, totalSize],
    );
    return result.rows[0] || null;
};

export const abortS3UploadInDb = async (client, uploadId, ownerId = null) => {
    const params = [uploadId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $2") : "";
    const result = await client.query(
        `UPDATE uploads
        SET
            upload_status = 'ABORTED',
            status = 'aborted',
            aborted_at = NOW(),
            assembly_token = NULL,
            updated_at = NOW()
        WHERE id = $1
            ${ownerClause}
            AND storage_provider = 's3'
            AND upload_status IN ('INITIATING', 'UPLOADING')
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        params,
    );
    return result.rows[0] || null;
};

export const clearAbortedS3UploadId = async (uploadId, client = pool) => {
    const result = await client.query(
        `UPDATE uploads
        SET s3_upload_id = NULL, updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            AND upload_status = 'ABORTED'`,
        [uploadId],
    );
    return result.rowCount > 0;
};

export const setAbortedS3UploadIdIfMissing = async (uploadId, s3UploadId, client = pool) => {
    const result = await client.query(
        `UPDATE uploads
        SET s3_upload_id = $2, updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            AND upload_status = 'ABORTED'
            AND s3_upload_id IS NULL`,
        [uploadId, s3UploadId],
    );
    return result.rowCount > 0;
};

export const claimPendingS3Verification = async (staleLeaseSeconds = 300) => {
    const result = await pool.query(
        `UPDATE uploads
        SET
            assembly_token = gen_random_uuid(),
            verification_attempts = verification_attempts + 1,
            updated_at = NOW()
        WHERE id = (
            SELECT id
            FROM uploads
            WHERE storage_provider = 's3'
                AND upload_status = 'PENDING_VERIFICATION'
                AND (
                    assembly_token IS NULL
                    OR updated_at < NOW() - make_interval(secs => $1)
                )
            ORDER BY updated_at ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        [staleLeaseSeconds],
    );
    return result.rows[0] || null;
};

export const touchS3VerificationLease = async (uploadId, assemblyToken) => {
    const result = await pool.query(
        `UPDATE uploads
        SET updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            AND upload_status = 'PENDING_VERIFICATION'
            AND assembly_token = $2`,
        [uploadId, assemblyToken],
    );
    return result.rowCount > 0;
};

export const markS3UploadAvailable = async (
    uploadId,
    assemblyToken,
    totalSize,
    actualHash,
) => {
    const result = await pool.query(
        `UPDATE uploads
        SET
            upload_status = 'AVAILABLE',
            status = 'completed',
            total_size = $3,
            actual_hash = $4,
            assembly_token = NULL,
            verified_at = NOW(),
            updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            AND upload_status = 'PENDING_VERIFICATION'
            AND assembly_token = $2
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        [uploadId, assemblyToken, totalSize, actualHash],
    );
    return result.rows[0] || null;
};

export const failS3Verification = async (uploadId, assemblyToken) => {
    const result = await pool.query(
        `UPDATE uploads
        SET
            upload_status = 'FAILED',
            status = 'failed',
            assembly_token = NULL,
            updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            AND upload_status = 'PENDING_VERIFICATION'
            AND assembly_token = $2
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        [uploadId, assemblyToken],
    );
    return result.rows[0] || null;
};

export const releaseS3VerificationClaim = async (uploadId, assemblyToken) => {
    const result = await pool.query(
        `UPDATE uploads
        SET
            assembly_token = NULL,
            updated_at = NOW()
        WHERE id = $1
            AND storage_provider = 's3'
            AND upload_status = 'PENDING_VERIFICATION'
            AND assembly_token = $2`,
        [uploadId, assemblyToken],
    );
    return result.rowCount > 0;
};

export const getStaleS3InitiatingUploads = async (staleSeconds = 300) => {
    const result = await pool.query(
        `SELECT ${S3_UPLOAD_COLUMNS}
        FROM uploads
        WHERE storage_provider = 's3'
            AND upload_status = 'INITIATING'
            AND updated_at < NOW() - make_interval(secs => $1)
        ORDER BY updated_at ASC`,
        [staleSeconds],
    );
    return result.rows;
};

export const claimStaleCompletingS3Upload = async (staleSeconds = 120) => {
    const result = await pool.query(
        `UPDATE uploads
        SET updated_at = NOW()
        WHERE id = (
            SELECT id
            FROM uploads
            WHERE storage_provider = 's3'
                AND upload_status = 'COMPLETING'
                AND updated_at < NOW() - make_interval(secs => $1)
            ORDER BY updated_at ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        [staleSeconds],
    );
    return result.rows[0] || null;
};

export const getExpiredS3UploadingUploads = async (ttlSeconds = 86400) => {
    const result = await pool.query(
        `SELECT ${S3_UPLOAD_COLUMNS}
        FROM uploads
        WHERE storage_provider = 's3'
            AND upload_status = 'UPLOADING'
            AND updated_at < NOW() - make_interval(secs => $1)
        ORDER BY updated_at ASC`,
        [ttlSeconds],
    );
    return result.rows;
};

export const getPendingAbortCleanupUploads = async () => {
    const result = await pool.query(
        `SELECT ${S3_UPLOAD_COLUMNS}
        FROM uploads
        WHERE storage_provider = 's3'
            AND upload_status = 'ABORTED'
            AND s3_upload_id IS NOT NULL
        ORDER BY updated_at ASC`,
        [],
    );
    return result.rows;
};
