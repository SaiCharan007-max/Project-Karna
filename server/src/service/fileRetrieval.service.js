import fs from "node:fs";
import path from "node:path";

import * as fileRetrievalRepo from "../repositories/fileRetrieval.repository.js";
import * as s3UploadsService from "./s3Uploads.service.js";
import defaultS3Adapter from "../storage/s3StorageAdapter.js";
import AppError from "../utils/AppError.js";
import { storagePath } from "../utils/storage.utils.js";

const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALLOWED_SORT_BY = new Set(["name", "size", "date"]);
const ALLOWED_SORT_ORDER = new Set(["asc", "desc"]);
const ALLOWED_STATUS_FILTERS = new Set([
    "all",
    "active",
    "initiated",
    "in_progress",
    "assembling",
    "completed",
    "failed",
    "storage_missing",
    "aborted",
]);

const assertValidId = (fileId) => {
    if (typeof fileId !== "string" || !UUID_PATTERN.test(fileId)) {
        throw new AppError("Invalid file ID", 400);
    }
};

const isInsideDirectory = (targetPath, rootDir) => {
    const resolvedRoot = path.resolve(rootDir);
    const resolvedTarget = path.resolve(targetPath);
    const relative = path.relative(resolvedRoot, resolvedTarget);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

// Never expose internal filesystem paths (storage_path), S3 keys/buckets, or internal tokens to clients.
const toFileDto = (row) => ({
    id: row.id,
    name: row.original_name,
    mimeType: row.mime_type || "application/octet-stream",
    extension: row.extension || "",
    size: Number(row.total_size ?? row.expected_size ?? 0),
    expectedSize: row.expected_size !== null ? Number(row.expected_size) : null,
    hash: row.actual_hash || row.expected_hash || null,
    status: row.status,
    uploadStatus: row.upload_status || null,
    storageProvider: row.storage_provider || "local",
    chunkSize: row.chunk_size !== null ? Number(row.chunk_size) : null,
    totalChunks: row.total_chunks !== null ? Number(row.total_chunks) : null,
    totalParts: row.total_parts !== null && row.total_parts !== undefined ? Number(row.total_parts) : null,
    verifiedChunks: row.verified_chunks !== undefined ? Number(row.verified_chunks) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
});

export const listFiles = async (query = {}, ownerId = null) => {
    const search = typeof query.q === "string" ? query.q.slice(0, 200) : "";
    const sortBy = ALLOWED_SORT_BY.has(query.sortBy) ? query.sortBy : "date";
    const sortOrder = ALLOWED_SORT_ORDER.has(query.sortOrder) ? query.sortOrder : "desc";
    const status = ALLOWED_STATUS_FILTERS.has(query.status) ? query.status : "all";

    const parsedLimit = Number(query.limit);
    const parsedOffset = Number(query.offset);
    const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 200) : 100;
    const offset = Number.isInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

    const [{ rows, total }, usage] = await Promise.all([
        fileRetrievalRepo.listFiles({ ownerId, search, sortBy, sortOrder, status, limit, offset }),
        fileRetrievalRepo.getStorageUsage(ownerId),
    ]);

    return {
        files: rows.map(toFileDto),
        total,
        limit,
        offset,
        storageUsage: {
            usedBytes: Number(usage.used_bytes),
            completedFiles: usage.completed_files,
            activeUploads: usage.active_uploads,
            missingFiles: usage.missing_files,
            failedUploads: usage.failed_uploads,
        },
    };
};

export const getStorageUsage = async (ownerId = null) => {
    const usage = await fileRetrievalRepo.getStorageUsage(ownerId);
    return {
        usedBytes: Number(usage.used_bytes),
        completedFiles: usage.completed_files,
        activeUploads: usage.active_uploads,
        missingFiles: usage.missing_files,
        failedUploads: usage.failed_uploads,
    };
};

export const getFileMetadata = async (fileId, ownerId = null) => {
    assertValidId(fileId);
    const row = await fileRetrievalRepo.getFileById(fileId, ownerId);
    if (!row) {
        throw new AppError("File not found", 404);
    }
    return toFileDto(row);
};

export const getFileById = async (fileId, ownerId = null) => {
    assertValidId(fileId);
    const fileData = await fileRetrievalRepo.getFileById(fileId, ownerId);

    if (!fileData) {
        throw new AppError("File not found", 404);
    }

    if (
        fileData.status === "initiated" ||
        fileData.status === "in_progress" ||
        fileData.status === "assembling"
    ) {
        throw new AppError("File upload is still in progress", 409);
    }

    if (fileData.status === "failed") {
        throw new AppError("File upload failed", 410);
    }

    if (fileData.status === "storage_missing") {
        throw new AppError("File is no longer available", 404);
    }

    if (fileData.status === "aborted") {
        throw new AppError("File upload was aborted", 410);
    }

    if (fileData.storage_provider === "s3") {
        throw new AppError(
            "S3 files must be downloaded via /files/:id/download-url",
            400,
        );
    }

    if (fileData.status !== "completed" || !fileData.storage_path) {
        throw new AppError("File is not available", 409);
    }

    const finishedRoot = storagePath("finished");
    if (!isInsideDirectory(fileData.storage_path, finishedRoot)) {
        throw new AppError("Invalid file storage location", 403);
    }

    const resolvedPath = path.resolve(fileData.storage_path);
    let stats;

    try {
        stats = await fs.promises.stat(resolvedPath);
    } catch (error) {
        if (error.code === "ENOENT") {
            await fileRetrievalRepo.markStorageMissing(fileId, ownerId).catch(() => {});
            throw new AppError("File is no longer available", 404);
        }
        throw error;
    }

    if (!stats.isFile()) {
        throw new AppError("File is no longer available", 404);
    }

    return {
        ...fileData,
        storage_path: resolvedPath,
        mime_type: fileData.mime_type || "application/octet-stream",
        total_size: stats.size,
    };
};

export const renameFile = async (fileId, name, ownerId = null) => {
    assertValidId(fileId);

    if (typeof name !== "string") {
        throw new AppError("A valid filename is required", 400);
    }

    const trimmed = name.trim();
    if (
        !trimmed ||
        trimmed.length > 255 ||
        trimmed === "." ||
        trimmed === ".." ||
        /[\\/\0]/.test(trimmed)
    ) {
        throw new AppError("Filename cannot be empty or contain slashes", 400);
    }

    const existing = await fileRetrievalRepo.getFileById(fileId, ownerId);
    if (!existing) {
        throw new AppError("File not found", 404);
    }

    if (existing.status === "assembling") {
        throw new AppError("Cannot rename a file while it is assembling", 409);
    }

    const extension = path.extname(trimmed).toLowerCase().slice(0, 20);
    const updated = await fileRetrievalRepo.renameFile(fileId, trimmed, extension, ownerId);
    if (!updated) {
        throw new AppError("File could not be renamed right now", 409);
    }

    return toFileDto({ ...updated, verified_chunks: existing.verified_chunks });
};

const removeFileIfInsideStorage = async (targetPath) => {
    if (!targetPath) return;
    if (!isInsideDirectory(targetPath, storagePath())) {
        throw new AppError("Refusing to delete file outside storage directory", 403);
    }
    try {
        await fs.promises.unlink(path.resolve(targetPath));
    } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
    }
};

export const getDownloadUrl = async (fileId, ownerId = null, { inline = false } = {}) => {
    return s3UploadsService.getS3DownloadUrl(fileId, ownerId, { inline });
};

export const deleteFile = async (fileId, ownerId = null, { s3Adapter = defaultS3Adapter } = {}) => {
    assertValidId(fileId);
    const client = await fileRetrievalRepo.beginTransaction();

    try {
        const upload = await fileRetrievalRepo.lockUploadForDelete(client, fileId, ownerId);
        if (!upload) {
            throw new AppError("File not found", 404);
        }

        if (upload.status === "assembling") {
            throw new AppError("Cannot delete a file while assembly is in progress", 409);
        }

        await fileRetrievalRepo.deleteUploadRow(client, fileId, ownerId);

        if (upload.storage_provider === "s3") {
            if (upload.upload_status === "AVAILABLE" && upload.bucket && upload.storage_key) {
                await s3Adapter.deleteObject({
                    bucket: upload.bucket,
                    key: upload.storage_key,
                });
            } else if (
                upload.s3_upload_id &&
                upload.bucket &&
                upload.storage_key &&
                (upload.upload_status === "INITIATING" || upload.upload_status === "UPLOADING")
            ) {
                await s3Adapter.abortMultipartUpload({
                    bucket: upload.bucket,
                    key: upload.storage_key,
                    uploadId: upload.s3_upload_id,
                });
            }
        } else {
            // Remove physical storage files while holding the DB lock so filesystem errors
            // roll back the DB delete cleanly instead of leaving orphaned files behind.
            await removeFileIfInsideStorage(upload.storage_path);
            await removeFileIfInsideStorage(storagePath("temp", `${fileId}.tmp`));
            await fs.promises.rm(storagePath("chunks", fileId), { recursive: true, force: true });
        }

        await fileRetrievalRepo.commitTransaction(client);
        return { deleted: true, id: fileId };
    } catch (error) {
        await fileRetrievalRepo.rollbackTransaction(client);
        throw error;
    }
};
