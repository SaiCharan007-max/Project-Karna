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

export {
    beginTransaction,
    commitTransaction,
    rollbackTransaction,
} from "../config/db.js";

export const acquireOwnerQuotaLock = async (client, ownerId) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, [ownerId]);
};

export const getUserQuotaUsageBytes = async (client, ownerId) => {
    const result = await client.query(
        `SELECT COALESCE(SUM(COALESCE(total_size, expected_size, 0)), 0)::bigint AS used_bytes
        FROM uploads
        WHERE owner_id = $1
            AND status IN ('initiated', 'in_progress', 'assembling', 'completed')`,
        [ownerId],
    );
    return Number(result.rows[0]?.used_bytes ?? 0);
};

export const getUploadByIdempotencyKey = async (idempotencyKey, client = pool) => {
    const result = await client.query(
        `SELECT ${S3_UPLOAD_COLUMNS} FROM uploads WHERE idempotency_key = $1`,
        [idempotencyKey],
    );
    return result.rows[0] || null;
};

export const getS3UploadById = async (uploadId, ownerId = null, client = pool) => {
    const params = [uploadId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $2") : "";
    const result = await client.query(
        `SELECT ${S3_UPLOAD_COLUMNS} FROM uploads WHERE id = $1 ${ownerClause}`,
        params,
    );
    return result.rows[0] || null;
};

export const lockUpload = async (client, uploadId, ownerId = null) => {
    const params = [uploadId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $2") : "";
    const result = await client.query(
        `SELECT ${S3_UPLOAD_COLUMNS} FROM uploads WHERE id = $1 ${ownerClause} FOR UPDATE`,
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
            id, owner_id, original_name, mime_type, extension,
            expected_size, expected_hash, storage_provider, bucket, storage_key,
            attempt_id, chunk_size, total_parts, status, upload_status, idempotency_key, updated_at
        )
        VALUES (
            $1, $2, $3, $4, $5, $6, $7, 's3', $8, $9,
            $10, $11, $12, 'initiated', 'INITIATING', $13, NOW()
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

// Shared conditional state transition helper for S3 uploads.
const transitionS3Upload = async ({
    client = pool,
    uploadId,
    ownerId = null,
    expectedUploadStatuses = null,
    assemblyToken = null,
    setClauses = [],
    params = [],
}) => {
    const allParams = [uploadId, ...params];
    const where = ["id = $1", "storage_provider = 's3'"];

    if (ownerId) {
        allParams.push(ownerId);
        where.push(`owner_id = $${allParams.length}`);
    }
    if (expectedUploadStatuses) {
        allParams.push(expectedUploadStatuses);
        where.push(`upload_status = ANY($${allParams.length}::text[])`);
    }
    if (assemblyToken) {
        allParams.push(assemblyToken);
        where.push(`assembly_token = $${allParams.length}`);
    }

    const result = await client.query(
        `UPDATE uploads
        SET ${[...setClauses, "updated_at = NOW()"].join(", ")}
        WHERE ${where.join(" AND ")}
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        allParams,
    );
    return result.rows[0] || null;
};

export const markS3UploadUploading = (uploadId, s3UploadId, client = pool) =>
    transitionS3Upload({
        client,
        uploadId,
        expectedUploadStatuses: ["INITIATING"],
        setClauses: ["s3_upload_id = $2", "upload_status = 'UPLOADING'", "status = 'in_progress'"],
        params: [s3UploadId],
    });

export const markS3UploadFailed = (uploadId, expectedUploadStatuses = null, client = pool) =>
    transitionS3Upload({
        client,
        uploadId,
        expectedUploadStatuses,
        setClauses: ["upload_status = 'FAILED'", "status = 'failed'", "assembly_token = NULL"],
    });

export const transitionUploadingToCompleting = (uploadId, ownerId, client = pool) =>
    transitionS3Upload({
        client,
        uploadId,
        ownerId,
        expectedUploadStatuses: ["UPLOADING"],
        setClauses: ["upload_status = 'COMPLETING'", "status = 'assembling'"],
    });

export const revertCompletingToUploading = (uploadId, client = pool) =>
    transitionS3Upload({
        client,
        uploadId,
        expectedUploadStatuses: ["COMPLETING"],
        setClauses: ["upload_status = 'UPLOADING'", "status = 'in_progress'"],
    });

export const markCompletingPendingVerification = (uploadId, totalSize = null, client = pool) =>
    transitionS3Upload({
        client,
        uploadId,
        expectedUploadStatuses: ["COMPLETING"],
        setClauses: [
            "upload_status = 'PENDING_VERIFICATION'",
            "status = 'assembling'",
            "total_size = COALESCE($2, total_size)",
        ],
        params: [totalSize],
    });

export const abortS3UploadInDb = (client, uploadId, ownerId = null) =>
    transitionS3Upload({
        client,
        uploadId,
        ownerId,
        expectedUploadStatuses: ["INITIATING", "UPLOADING"],
        setClauses: [
            "upload_status = 'ABORTED'",
            "status = 'aborted'",
            "aborted_at = NOW()",
            "assembly_token = NULL",
        ],
    });

export const clearAbortedS3UploadId = async (uploadId, client = pool) =>
    Boolean(
        await transitionS3Upload({
            client,
            uploadId,
            expectedUploadStatuses: ["ABORTED"],
            setClauses: ["s3_upload_id = NULL"],
        }),
    );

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
                AND (assembly_token IS NULL OR updated_at < NOW() - make_interval(secs => $1))
            ORDER BY updated_at ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        RETURNING ${S3_UPLOAD_COLUMNS}`,
        [staleLeaseSeconds],
    );
    return result.rows[0] || null;
};

export const touchS3VerificationLease = async (uploadId, assemblyToken) =>
    Boolean(
        await transitionS3Upload({
            uploadId,
            expectedUploadStatuses: ["PENDING_VERIFICATION"],
            assemblyToken,
            setClauses: [],
        }),
    );

export const markS3UploadAvailable = (uploadId, assemblyToken, totalSize, actualHash) =>
    transitionS3Upload({
        uploadId,
        expectedUploadStatuses: ["PENDING_VERIFICATION"],
        assemblyToken,
        setClauses: [
            "upload_status = 'AVAILABLE'",
            "status = 'completed'",
            "total_size = $2",
            "actual_hash = $3",
            "assembly_token = NULL",
            "verified_at = NOW()",
        ],
        params: [totalSize, actualHash],
    });

export const failS3Verification = (uploadId, assemblyToken) =>
    transitionS3Upload({
        uploadId,
        expectedUploadStatuses: ["PENDING_VERIFICATION"],
        assemblyToken,
        setClauses: ["upload_status = 'FAILED'", "status = 'failed'", "assembly_token = NULL"],
    });

export const releaseS3VerificationClaim = async (uploadId, assemblyToken) =>
    Boolean(
        await transitionS3Upload({
            uploadId,
            expectedUploadStatuses: ["PENDING_VERIFICATION"],
            assemblyToken,
            setClauses: ["assembly_token = NULL"],
        }),
    );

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
    );
    return result.rows;
};
