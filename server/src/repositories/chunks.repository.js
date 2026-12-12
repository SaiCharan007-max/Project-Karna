import pool from "../config/db.js";

export const getFileInfo = async (fileId) => {
    const result = await pool.query(
        `SELECT * FROM uploads WHERE id = $1`,
        [fileId]
    );
    return result.rows[0] || null;
};


export const createResumableUpload = async (
    fileName,
    mimeType,
    expectedSize,
    expectedHash,
    idempotencyKey,
    extension,
    chunkSize,
    totalChunks,
) => {
    const result = await pool.query(
        `INSERT INTO uploads (
            original_name,
            mime_type,
            expected_size,
            expected_hash,
            status,
            idempotency_key,
            extension,
            chunk_size,
            total_chunks,
            updated_at
        )
        VALUES ($1, $2, $3, $4, 'initiated', $5, $6, $7, $8, NOW())
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING id, status, chunk_size, total_chunks`,
        [
            fileName,
            mimeType,
            expectedSize,
            expectedHash,
            idempotencyKey,
            extension,
            chunkSize,
            totalChunks,
        ]
    );

    return result.rows[0] || null;
};

export const getResumableUploadByIdempotencyKey = async (idempotencyKey) => {
    const result = await pool.query(
        `SELECT
            id,
            original_name,
            mime_type,
            expected_size,
            expected_hash,
            status,
            chunk_size,
            total_chunks
        FROM uploads
        WHERE idempotency_key = $1`,
        [idempotencyKey]
    );

    return result.rows[0] || null;
};

// Every chunk of the upload with its state: 'uploaded' (upload_chunks),
// 'streaming' or 'pending_verification' (chunk_upload_attempts).
// One statement reads both tables from one snapshot. Verification moves a chunk
// from attempts to upload_chunks in one transaction, so a chunk is never missing
// from (or listed twice in) the result.
export const getChunkStates = async (uploadId) => {
    const result = await pool.query(
        `SELECT chunk_number, status
        FROM upload_chunks
        WHERE upload_id = $1
        UNION ALL
        SELECT chunk_number, status
        FROM chunk_upload_attempts
        WHERE upload_id = $1
        ORDER BY chunk_number ASC`,
        [uploadId]
    );

    return result.rows;
};


// ------------------------------------------------------------
// Transactions
// ------------------------------------------------------------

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

// Locks the upload row until the transaction ends. Chunk registration,
// completion and the worker's chunk finalization all take this lock first,
// so they never interleave and always lock rows in the same order
// (upload, then attempt), which rules out deadlocks between them.
//
// FOR UPDATE (not FOR NO KEY UPDATE) is deliberate: it also conflicts with the
// FOR KEY SHARE lock that inserts into upload_chunks/chunk_upload_attempts take
// through their foreign key, so no chunk row can appear for this upload while
// the lock is held.
export const lockUpload = async (client, uploadId) => {
    const result = await client.query(
        `SELECT
            id,
            status,
            extension,
            expected_size,
            expected_hash,
            chunk_size,
            total_chunks
        FROM uploads
        WHERE id = $1
        FOR UPDATE`,
        [uploadId]
    );

    return result.rows[0] || null;
};

export const updateUploadStatus = async (client, uploadId, status) => {
    await client.query(
        `UPDATE uploads
        SET status = $2, updated_at = NOW()
        WHERE id = $1`,
        [uploadId, status]
    );
};

export const touchUploadUpdatedAt = async (client, uploadId) => {
    await client.query(
        `UPDATE uploads
        SET updated_at = NOW()
        WHERE id = $1`,
        [uploadId]
    );
};

export const isChunkRecorded = async (client, uploadId, chunkNumber) => {
    const result = await client.query(
        `SELECT 1
        FROM upload_chunks
        WHERE upload_id = $1 AND chunk_number = $2`,
        [uploadId, chunkNumber]
    );

    return result.rows.length > 0;
};

export const getRecordedChunks = async (client, uploadId) => {
    const result = await client.query(
        `SELECT chunk_number, storage_path, size, hash
        FROM upload_chunks
        WHERE upload_id = $1
            AND status = 'uploaded'
        ORDER BY chunk_number ASC`,
        [uploadId]
    );

    return result.rows;
};

// ------------------------------------------------------------
// Chunk upload attempts
// ------------------------------------------------------------

// Returns null when another live attempt for the same chunk already exists.
// Must run inside the transaction that holds lockUpload.
export const createChunkAttempt = async (
    client,
    attemptId,
    uploadId,
    chunkNumber,
    expectedSize,
    expectedHash,
    tempPath,
) => {
    // A streaming attempt whose lease expired belongs to a request that is gone
    // (crashed process or dead connection). Replace it now instead of making the
    // client wait for the recovery sweep. Its temp file is removed by
    // cleanupOrphanedTempFiles, because no row refers to it any more; if that
    // request is somehow still running, its lease checks fail and it stops.
    // Attempts pending verification are never replaced.
    await client.query(
        `DELETE FROM chunk_upload_attempts
        WHERE upload_id = $1
            AND chunk_number = $2
            AND status = 'streaming'
            AND lease_expires_at < NOW()`,
        [uploadId, chunkNumber]
    );

    const result = await client.query(
        `INSERT INTO chunk_upload_attempts (
            id,
            upload_id,
            chunk_number,
            expected_size,
            expected_hash,
            temp_path,
            status,
            lease_expires_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'streaming', NOW() + INTERVAL '2 minutes')
        ON CONFLICT (upload_id, chunk_number) DO NOTHING
        RETURNING id`,
        [attemptId, uploadId, chunkNumber, expectedSize, expectedHash, tempPath]
    );

    return result.rows[0] || null;
};

// Returns false if the lease had already expired. An expired lease is never
// extended, because recovery may already be removing this attempt.
export const renewStreamingLease = async (attemptId) => {
    const result = await pool.query(
        `UPDATE chunk_upload_attempts
        SET lease_expires_at = NOW() + INTERVAL '2 minutes', updated_at = NOW()
        WHERE id = $1
            AND status = 'streaming'
            AND lease_expires_at > NOW()`,
        [attemptId]
    );

    return result.rowCount > 0;
};

// Returns null if the lease expired or the attempt was already cleaned up,
// so a request that lost its lease can never publish its chunk.
export const markAttemptPendingVerification = async (attemptId) => {
    const result = await pool.query(
        `UPDATE chunk_upload_attempts
        SET status = 'pending_verification', lease_expires_at = NULL, updated_at = NOW()
        WHERE id = $1
            AND status = 'streaming'
            AND lease_expires_at > NOW()
        RETURNING id`,
        [attemptId]
    );

    return result.rows[0] || null;
};

export const deleteChunkAttempt = async (attemptId, client = pool) => {
    await client.query(
        `DELETE FROM chunk_upload_attempts WHERE id = $1`,
        [attemptId]
    );
};


export const getChunkAttempts = async (uploadId, client = pool) => {
    const result = await client.query(
        `SELECT chunk_number, status
        FROM chunk_upload_attempts
        WHERE upload_id = $1
        ORDER BY chunk_number ASC`,
        [uploadId]
    );

    return result.rows;
};

// Claims one pending attempt for this worker. SKIP LOCKED plus the lease
// stop two workers (on any instance) from verifying the same attempt.
// An expired lease means the previous worker crashed, so the attempt is reclaimed.
// Each claim gets a new claim_token, which the worker must still hold to finalize.
export const claimPendingAttempt = async () => {
    const result = await pool.query(
        `UPDATE chunk_upload_attempts
        SET
            lease_expires_at = NOW() + INTERVAL '5 minutes',
            claim_token = gen_random_uuid(),
            verification_attempts = verification_attempts + 1,
            updated_at = NOW()
        WHERE id = (
            SELECT id
            FROM chunk_upload_attempts
            WHERE status = 'pending_verification'
                AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
            ORDER BY created_at ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        RETURNING *`
    );

    return result.rows[0] || null;
};

// After a failed verification, makes the attempt claimable again after
// retryDelaySeconds instead of waiting for the full 5-minute claim lease.
// Only the current claim holder can release; returns false otherwise.
export const releaseClaimedAttempt = async (attemptId, claimToken, retryDelaySeconds) => {
    const result = await pool.query(
        `UPDATE chunk_upload_attempts
        SET
            lease_expires_at = NOW() + make_interval(secs => $3),
            updated_at = NOW()
        WHERE id = $1
            AND claim_token = $2
            AND status = 'pending_verification'`,
        [attemptId, claimToken, retryDelaySeconds]
    );

    return result.rowCount > 0;
};

// Locks the attempt only if this worker's claim is still the current one.
// The caller must already hold lockUpload for the attempt's upload.
// While the lock is held no other worker can reclaim the attempt
// (claimPendingAttempt skips locked rows). Returns null if ownership was lost.
export const lockClaimedAttempt = async (client, attemptId, claimToken) => {
    const result = await client.query(
        `SELECT id
        FROM chunk_upload_attempts
        WHERE id = $1
            AND claim_token = $2
            AND status = 'pending_verification'
        FOR UPDATE`,
        [attemptId, claimToken]
    );

    return result.rows[0] || null;
};

// No ON CONFLICT: a chunk is only registered while it is not recorded, so a
// duplicate here means the invariants are broken. It must fail (and roll back
// the worker's transaction) instead of silently keeping the old row's hash for
// a .part file that was just replaced.
export const insertVerifiedChunk = async (
    client,
    uploadId,
    chunkNumber,
    size,
    hash,
    storagePath,
) => {
    await client.query(
        `INSERT INTO upload_chunks (
            upload_id,
            chunk_number,
            size,
            hash,
            storage_path,
            status
        )
        VALUES ($1, $2, $3, $4, $5, 'uploaded')`,
        [uploadId, chunkNumber, size, hash, storagePath]
    );
};

// Deletes streaming attempts whose request stopped renewing its lease
// (crashed process or dead connection) and returns their temp files.
export const getExpiredChunkStreams = async () => {
    const result = await pool.query(
        `
        SELECT id, temp_path
        FROM chunk_upload_attempts
        WHERE status = 'streaming'
          AND lease_expires_at < NOW();
        `
    );

    return result.rows;
};

export const deleteExpiredStreamAttempt = async (id) => {
    await pool.query(
        `
        DELETE FROM chunk_upload_attempts
        WHERE id = $1;
        `,
        [id]
    );
};

export const deleteExpiredStreamingAttempts = async () => {
    const result = await pool.query(
        `DELETE FROM chunk_upload_attempts
        WHERE status = 'streaming'
            AND lease_expires_at < NOW()
        RETURNING id, temp_path`
    );

    return result.rows;
};

// ------------------------------------------------------------
// Assembly
// ------------------------------------------------------------

// Moves the upload to 'assembling' with a new assembly token and returns the token.
// Must run inside the transaction that holds lockUpload.
export const beginAssembly = async (client, uploadId) => {
    const result = await client.query(
        `UPDATE uploads
        SET
            status = 'assembling',
            assembly_token = gen_random_uuid(),
            updated_at = NOW()
        WHERE id = $1
        RETURNING assembly_token`,
        [uploadId]
    );

    return result.rows[0].assembly_token;
};

// Heartbeat while assembling, so recovery can tell a live assembly from a crashed one.
// Returns false once this assembler no longer owns the upload (recovery took
// over), so the caller can stop instead of continuing without ownership.
export const touchAssemblingUpload = async (uploadId, assemblyToken) => {
    const result = await pool.query(
        `UPDATE uploads
        SET updated_at = NOW()
        WHERE id = $1
            AND status = 'assembling'
            AND assembly_token = $2`,
        [uploadId, assemblyToken]
    );

    return result.rowCount > 0;
};

// Returns null if this assembler no longer owns the upload.
export const completeAssembledUpload = async (
    uploadId,
    assemblyToken,
    storagePath,
    size,
    hash,
) => {
    const result = await pool.query(
        `UPDATE uploads
        SET
            storage_path = $3,
            total_size = $4,
            actual_hash = $5,
            status = 'completed',
            assembly_token = NULL,
            updated_at = NOW()
        WHERE id = $1
            AND status = 'assembling'
            AND assembly_token = $2
        RETURNING id, status, storage_path, total_size`,
        [uploadId, assemblyToken, storagePath, size, hash]
    );

    return result.rows[0] || null;
};

// Every part matched its own hash but the whole file did not match the
// client's expected hash: the upload cannot succeed. Returns false if this
// assembler no longer owns the upload.
export const failAssembledUpload = async (uploadId, assemblyToken) => {
    const result = await pool.query(
        `UPDATE uploads
        SET status = 'failed', assembly_token = NULL, updated_at = NOW()
        WHERE id = $1
            AND status = 'assembling'
            AND assembly_token = $2`,
        [uploadId, assemblyToken]
    );

    return result.rowCount > 0;
};

// Un-records chunks whose .part file was found missing or damaged during
// assembly, so the client can upload them again. Only while the caller still
// owns the assembly: while the upload is 'assembling' no chunk can be
// registered or verified, so nothing else touches these rows.
// Returns the removed rows (chunk_number, storage_path) so their files can be deleted.
export const discardRecordedChunks = async (uploadId, assemblyToken, chunkNumbers) => {
    const result = await pool.query(
        `DELETE FROM upload_chunks
        WHERE upload_id = $1
            AND chunk_number = ANY($3::int[])
            AND EXISTS (
                SELECT 1
                FROM uploads
                WHERE id = $1
                    AND status = 'assembling'
                    AND assembly_token = $2
            )
        RETURNING chunk_number, storage_path`,
        [uploadId, assemblyToken, chunkNumbers]
    );

    return result.rows;
};

// Back to in_progress so the client can retry completion; .part files are kept.
// Does nothing if this assembler no longer owns the upload.
export const revertAssemblingUpload = async (uploadId, assemblyToken) => {
    await pool.query(
        `UPDATE uploads
        SET status = 'in_progress', assembly_token = NULL, updated_at = NOW()
        WHERE id = $1
            AND status = 'assembling'
            AND assembly_token = $2`,
        [uploadId, assemblyToken]
    );
};

// Assemblies whose heartbeat stopped for 2 minutes are assumed crashed.
// Claiming sets a new assembly token, which fences off the previous assembler
// (if it is in fact still running) and any earlier recovery of the same upload.
// previous_assembly_token names the previous assembler's temp file; it is NULL
// for uploads that entered 'assembling' before migration 001.
export const claimStaleAssemblingUpload = async (timeoutSeconds = 120) => {
    const result = await pool.query(
        `WITH stale AS (
            SELECT id, assembly_token
            FROM uploads
            WHERE status = 'assembling'
                AND updated_at < NOW() - make_interval(secs => $1)
            ORDER BY updated_at ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        UPDATE uploads
        SET assembly_token = gen_random_uuid(), updated_at = NOW()
        FROM stale
        WHERE uploads.id = stale.id
        RETURNING
            uploads.id,
            uploads.extension,
            uploads.expected_size,
            uploads.expected_hash,
            uploads.total_chunks,
            uploads.assembly_token,
            stale.assembly_token AS previous_assembly_token`,
        [timeoutSeconds]
    );

    return result.rows[0] || null;
};

// Claims one idle 'in_progress' upload whose chunks are all verified in PostgreSQL
// so it can be assembled automatically when the client never called /complete.
export const claimReadyToAssembleUpload = async (idleSeconds = 120) => {
    const result = await pool.query(
        `WITH ready AS (
            SELECT u.id
            FROM uploads u
            WHERE u.total_chunks IS NOT NULL
                AND u.status = 'in_progress'
                AND u.updated_at < NOW() - make_interval(secs => $1)
                AND NOT EXISTS (
                    SELECT 1 FROM chunk_upload_attempts a WHERE a.upload_id = u.id
                )
                AND (
                    SELECT COUNT(*)::int
                    FROM upload_chunks c
                    WHERE c.upload_id = u.id AND c.status = 'uploaded'
                ) = u.total_chunks
            ORDER BY u.updated_at ASC
            LIMIT 1
            FOR UPDATE OF u SKIP LOCKED
        )
        UPDATE uploads
        SET
            status = 'assembling',
            assembly_token = gen_random_uuid(),
            updated_at = NOW()
        FROM ready
        WHERE uploads.id = ready.id
        RETURNING
            uploads.id,
            uploads.extension,
            uploads.expected_size,
            uploads.expected_hash,
            uploads.total_chunks,
            uploads.assembly_token,
            NULL::uuid AS previous_assembly_token`,
        [idleSeconds]
    );

    return result.rows[0] || null;
};

// Expires one abandoned chunked upload past retention TTL and clears its chunk rows.
export const claimExpiredChunkedUpload = async (ttlSeconds) => {
    const client = await beginTransaction();

    try {
        const candidate = await client.query(
            `SELECT u.id
            FROM uploads u
            WHERE u.total_chunks IS NOT NULL
                AND u.status IN ('initiated', 'in_progress')
                AND NOT EXISTS (
                    SELECT 1
                    FROM chunk_upload_attempts a
                    WHERE a.upload_id = u.id
                        AND (
                            a.status = 'pending_verification'
                            OR (a.status = 'streaming' AND a.lease_expires_at >= NOW())
                        )
                )
                AND GREATEST(
                    u.updated_at,
                    COALESCE((SELECT MAX(c.updated_at) FROM upload_chunks c WHERE c.upload_id = u.id), u.updated_at),
                    COALESCE((SELECT MAX(a.updated_at) FROM chunk_upload_attempts a WHERE a.upload_id = u.id), u.updated_at)
                ) < NOW() - make_interval(secs => $1)
            ORDER BY u.updated_at ASC
            LIMIT 1
            FOR UPDATE OF u SKIP LOCKED`,
            [ttlSeconds]
        );

        const row = candidate.rows[0];
        if (!row) {
            await rollbackTransaction(client);
            return null;
        }

        await client.query(`DELETE FROM chunk_upload_attempts WHERE upload_id = $1`, [row.id]);
        await client.query(`DELETE FROM upload_chunks WHERE upload_id = $1`, [row.id]);
        await client.query(`UPDATE uploads SET status = 'failed', updated_at = NOW() WHERE id = $1`, [row.id]);

        await commitTransaction(client);
        return { id: row.id };
    } catch (error) {
        await rollbackTransaction(client);
        throw error;
    }
};

// ------------------------------------------------------------
// Recovery & cleanup queries
// ------------------------------------------------------------

export const getUploadsByIds = async (uploadIds) => {
    if (!uploadIds || uploadIds.length === 0) return [];
    const result = await pool.query(
        `SELECT id, status, assembly_token, total_chunks
        FROM uploads
        WHERE id = ANY($1::uuid[])`,
        [uploadIds]
    );
    return result.rows;
};

export const getChunkReferencesForUploads = async (uploadIds) => {
    if (!uploadIds || uploadIds.length === 0) {
        return { recordedChunks: [], attempts: [] };
    }

    const [recordedResult, attemptsResult] = await Promise.all([
        pool.query(
            `SELECT upload_id, chunk_number
            FROM upload_chunks
            WHERE upload_id = ANY($1::uuid[])`,
            [uploadIds]
        ),
        pool.query(
            `SELECT upload_id, chunk_number, status, temp_path, lease_expires_at
            FROM chunk_upload_attempts
            WHERE upload_id = ANY($1::uuid[])`,
            [uploadIds]
        ),
    ]);

    return {
        recordedChunks: recordedResult.rows,
        attempts: attemptsResult.rows,
    };
};

export const getActiveRecordedChunks = async () => {
    const result = await pool.query(
        `SELECT c.upload_id, c.chunk_number, c.size, c.storage_path
        FROM upload_chunks c
        JOIN uploads u ON u.id = c.upload_id
        WHERE u.status IN ('initiated', 'in_progress')
            AND c.status = 'uploaded'`
    );
    return result.rows;
};

export const removeMissingRecordedChunk = async (uploadId, chunkNumber) => {
    const client = await beginTransaction();

    try {
        const upload = await lockUpload(client, uploadId);
        if (!upload || (upload.status !== "initiated" && upload.status !== "in_progress")) {
            await rollbackTransaction(client);
            return false;
        }

        const result = await client.query(
            `DELETE FROM upload_chunks
            WHERE upload_id = $1 AND chunk_number = $2`,
            [uploadId, chunkNumber]
        );

        await commitTransaction(client);
        return result.rowCount > 0;
    } catch (error) {
        await rollbackTransaction(client);
        throw error;
    }
};

export const getCompletedChunkedUploads = async () => {
    const result = await pool.query(
        `SELECT id, storage_path, expected_size, expected_hash, total_size, actual_hash
        FROM uploads
        WHERE status = 'completed'
            AND total_chunks IS NOT NULL`
    );
    return result.rows;
};

export const markUploadStorageMissing = async (uploadId) => {
    const result = await pool.query(
        `UPDATE uploads
        SET status = 'storage_missing', updated_at = NOW()
        WHERE id = $1 AND status = 'completed'`,
        [uploadId]
    );
    return result.rowCount > 0;
};
