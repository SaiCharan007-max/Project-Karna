import pool from "../config/db.js";

const SORT_COLUMNS = {
    name: "LOWER(u.original_name)",
    size: "COALESCE(u.total_size, u.expected_size, 0)",
    date: "u.created_at",
};

const escapeLike = (value) => value.replace(/[\\%_]/g, "\\$&");

export const listFiles = async ({
    ownerId = null,
    search = "",
    sortBy = "date",
    sortOrder = "desc",
    status = "all",
    limit = 100,
    offset = 0,
} = {}) => {
    const conditions = [];
    const params = [];

    if (ownerId) {
        params.push(ownerId);
        conditions.push(`u.owner_id = $${params.length}`);
    }

    if (search.trim()) {
        params.push(`%${escapeLike(search.trim())}%`);
        conditions.push(`u.original_name ILIKE $${params.length} ESCAPE '\\'`);
    }

    if (status === "active") {
        conditions.push(`u.status IN ('initiated', 'in_progress', 'assembling')`);
    } else if (status === "aborted") {
        conditions.push(`u.status = 'aborted'`);
    } else if (status && status !== "all") {
        params.push(status);
        conditions.push(`u.status = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const orderColumn = SORT_COLUMNS[sortBy] || SORT_COLUMNS.date;
    const direction = sortOrder === "asc" ? "ASC" : "DESC";

    const countResult = await pool.query(
        `SELECT COUNT(*)::int AS total FROM uploads u ${whereClause}`,
        params,
    );

    const listParams = [...params, limit, offset];
    const rowsResult = await pool.query(
        `SELECT
            u.id,
            u.original_name,
            u.mime_type,
            u.extension,
            u.expected_size,
            u.expected_hash,
            u.total_size,
            u.actual_hash,
            u.status,
            u.upload_status,
            u.storage_provider,
            u.chunk_size,
            u.total_chunks,
            u.total_parts,
            u.created_at,
            u.updated_at,
            (
                SELECT COUNT(*)::int
                FROM upload_chunks c
                WHERE c.upload_id = u.id AND c.status = 'uploaded'
            ) AS verified_chunks
        FROM uploads u
        ${whereClause}
        ORDER BY ${orderColumn} ${direction}, u.created_at DESC
        LIMIT $${listParams.length - 1}
        OFFSET $${listParams.length}`,
        listParams,
    );

    return {
        rows: rowsResult.rows,
        total: countResult.rows[0]?.total || 0,
    };
};

export const getStorageUsage = async (ownerId = null) => {
    const params = [];
    const whereClause = ownerId ? (params.push(ownerId), "WHERE owner_id = $1") : "";
    const result = await pool.query(
        `SELECT
            COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_files,
            COALESCE(SUM(COALESCE(total_size, expected_size, 0)) FILTER (WHERE status = 'completed'), 0)::bigint AS used_bytes,
            COUNT(*) FILTER (WHERE status IN ('initiated', 'in_progress', 'assembling'))::int AS active_uploads,
            COUNT(*) FILTER (WHERE status = 'storage_missing')::int AS missing_files,
            COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_uploads
        FROM uploads
        ${whereClause}`,
        params,
    );

    return result.rows[0];
};

export const getFileById = async (fileId, ownerId = null) => {
    const params = [fileId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND u.owner_id = $2") : "";
    const result = await pool.query(
        `SELECT
            u.id,
            u.owner_id,
            u.original_name,
            u.mime_type,
            u.expected_size,
            u.expected_hash,
            u.total_size,
            u.actual_hash,
            u.storage_path,
            u.storage_provider,
            u.bucket,
            u.storage_key,
            u.s3_upload_id,
            u.status,
            u.upload_status,
            u.extension,
            u.chunk_size,
            u.total_chunks,
            u.total_parts,
            u.created_at,
            u.updated_at,
            (
                SELECT COUNT(*)::int
                FROM upload_chunks c
                WHERE c.upload_id = u.id AND c.status = 'uploaded'
            ) AS verified_chunks
        FROM uploads u
        WHERE u.id = $1
            ${ownerClause}`,
        params,
    );

    return result.rows[0] || null;
};

export const renameFile = async (fileId, newName, extension, ownerId = null) => {
    const params = [fileId, newName, extension];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $4") : "";
    const result = await pool.query(
        `UPDATE uploads
        SET
            original_name = $2,
            extension = $3,
            updated_at = NOW()
        WHERE id = $1
            ${ownerClause}
            AND status <> 'assembling'
        RETURNING
            id,
            original_name,
            mime_type,
            extension,
            expected_size,
            expected_hash,
            total_size,
            actual_hash,
            status,
            chunk_size,
            total_chunks,
            created_at,
            updated_at`,
        params,
    );

    return result.rows[0] || null;
};

export const markStorageMissing = async (fileId, ownerId = null) => {
    const params = [fileId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $2") : "";
    await pool.query(
        `UPDATE uploads
        SET status = 'storage_missing', updated_at = NOW()
        WHERE id = $1 ${ownerClause} AND status = 'completed'`,
        params,
    );
};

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

export const lockUploadForDelete = async (client, fileId, ownerId = null) => {
    const params = [fileId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $2") : "";
    const result = await client.query(
        `SELECT id, owner_id, status, upload_status, storage_provider, bucket, storage_key, s3_upload_id, storage_path, extension
        FROM uploads
        WHERE id = $1
            ${ownerClause}
        FOR UPDATE`,
        params,
    );
    return result.rows[0] || null;
};

export const deleteUploadRow = async (client, fileId, ownerId = null) => {
    const params = [fileId];
    const ownerClause = ownerId ? (params.push(ownerId), "AND owner_id = $2") : "";
    const result = await client.query(
        `DELETE FROM uploads WHERE id = $1 ${ownerClause} RETURNING id`,
        params,
    );
    return result.rowCount > 0;
};
