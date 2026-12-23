import crypto from "node:crypto";
import path from "node:path";

import { getStorageConfig, S3_MAX_OBJECT_BYTES } from "../config/storage.js";
import * as defaultRepo from "../repositories/s3Uploads.repository.js";
import defaultS3Adapter, {
    buildS3ObjectKey,
    isNoSuchUploadError,
} from "../storage/s3StorageAdapter.js";
import AppError from "../utils/AppError.js";
import {
    assertValidUuid,
    buildContentDisposition,
    isValidSha256,
    isValidUuid,
    validateFileName,
} from "../utils/validation.js";

export { assertValidUuid, buildContentDisposition, validateFileName };

// Lazy import avoids opening a BullMQ Redis handle in unit tests that mock queues.
const defaultEnqueueS3Verification = async (payload) => {
    const { enqueueS3Verification } = await import("../queues/chunkVerification.queue.js");
    return enqueueS3Verification(payload);
};

const MIME_PATTERN =
    /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(?:\s*;\s*[^;\r\n]+)*$/i;

const TRANSIENT_S3_ERROR_NAMES = new Set([
    "RequestTimeout",
    "SlowDown",
    "Throttling",
    "ThrottlingException",
    "TooManyRequestsException",
    "ServiceUnavailable",
    "InternalError",
]);

const PERMANENT_S3_INIT_ERROR_NAMES = new Set([
    "AccessDenied",
    "InvalidAccessKeyId",
    "SignatureDoesNotMatch",
    "NoSuchBucket",
    "InvalidBucketName",
    "AllAccessDisabled",
    "AccountProblem",
    "InvalidArgument",
    "AuthorizationHeaderMalformed",
]);

export const isPermanentS3InitError = (error) => {
    const name = error?.name || error?.Code || error?.code || "";
    if (TRANSIENT_S3_ERROR_NAMES.has(name)) {
        return false;
    }
    if (PERMANENT_S3_INIT_ERROR_NAMES.has(name)) {
        return true;
    }
    const status = error?.$metadata?.httpStatusCode;
    return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
};

export const validateMimeType = (mimeType) => {
    if (mimeType === null || mimeType === undefined || mimeType === "") {
        return "application/octet-stream";
    }
    if (typeof mimeType !== "string") {
        throw new AppError("mimeType must be a string", 400);
    }
    const trimmed = mimeType.trim();
    if (trimmed.length > 128 || !MIME_PATTERN.test(trimmed)) {
        throw new AppError("Invalid mimeType", 400);
    }
    return trimmed;
};

export const getExpectedPartSize = (partNumber, expectedSize, chunkSize, totalParts) => {
    if (partNumber < 1 || partNumber > totalParts) {
        return 0;
    }
    if (partNumber < totalParts) {
        return chunkSize;
    }
    return expectedSize - (totalParts - 1) * chunkSize;
};

const toS3SessionDto = (row) => ({
    uploadId: row.id,
    status: row.status,
    uploadStatus: row.upload_status,
    storageProvider: "s3",
    chunkSize: Number(row.chunk_size),
    totalParts: Number(row.total_parts),
    partNumberBase: 1,
});

const toReadyResult = (row) => ({
    ready: true,
    uploadId: row.id,
    status: row.status,
    uploadStatus: row.upload_status,
    storageProvider: "s3",
});

const toAbortResult = (row) => ({
    aborted: true,
    uploadId: row.id,
    status: row.status,
    uploadStatus: row.upload_status,
    storageProvider: "s3",
});

const validateInitRequest = (idempotencyKey, metadata, ownerId, config) => {
    if (!isValidUuid(idempotencyKey)) {
        throw new AppError("A valid UUID Idempotency-Key header is required", 400);
    }
    if (!isValidUuid(ownerId)) {
        throw new AppError("Authenticated user ID is required", 401);
    }

    const {
        fileName: rawFileName,
        mimeType: rawMimeType = null,
        expectedSize,
        expectedHash,
    } = metadata ?? {};

    const fileName = validateFileName(rawFileName);
    const mimeType = validateMimeType(rawMimeType);

    if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
        throw new AppError("expectedSize must be a positive integer", 400);
    }
    if (expectedSize > config.maxFileSizeBytes || expectedSize > S3_MAX_OBJECT_BYTES) {
        throw new AppError(
            `File size exceeds maximum allowed limit of ${config.maxFileSizeBytes} bytes`,
            413,
        );
    }
    if (!isValidSha256(expectedHash)) {
        throw new AppError("expectedHash must be a SHA-256 hex string", 400);
    }

    const chunkSize = config.chunkSize;
    const totalParts = Math.ceil(expectedSize / chunkSize);
    if (totalParts < 1 || totalParts > config.s3.maxParts) {
        throw new AppError(
            `File requires ${totalParts} parts, exceeding S3 limit of ${config.s3.maxParts}`,
            400,
        );
    }

    return {
        fileName,
        mimeType,
        expectedSize,
        expectedHash: expectedHash.toLowerCase(),
        extension: path.extname(fileName).toLowerCase().slice(0, 20),
        chunkSize,
        totalParts,
    };
};

const validatePartNumbersBatch = (partNumbers, maxBatchSize, totalParts) => {
    if (!Array.isArray(partNumbers) || partNumbers.length === 0) {
        throw new AppError("partNumbers must be a non-empty array", 400);
    }
    if (partNumbers.length > maxBatchSize) {
        throw new AppError(
            `Requested part batch exceeds maximum of ${maxBatchSize} parts`,
            400,
        );
    }

    const deduped = [];
    const seen = new Set();
    for (const rawNum of partNumbers) {
        if (!Number.isInteger(rawNum) || rawNum < 1) {
            throw new AppError("partNumbers must contain positive integers (1-based)", 400);
        }
        if (rawNum > totalParts) {
            throw new AppError(
                `Part number ${rawNum} exceeds totalParts (${totalParts})`,
                400,
            );
        }
        if (!seen.has(rawNum)) {
            seen.add(rawNum);
            deduped.push(rawNum);
        }
    }
    return deduped;
};

const partitionS3Parts = (s3Parts, { expectedSize, chunkSize, totalParts }) => {
    const byNumber = new Map();
    for (const part of s3Parts) {
        byNumber.set(part.partNumber, part);
    }

    const validByPart = new Map();
    const orderedValidParts = [];
    const missingParts = [];
    const invalidParts = [];
    let summedSize = 0;

    for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
        const part = byNumber.get(partNumber);
        if (!part) {
            missingParts.push(partNumber);
            continue;
        }
        const expectedPartBytes = getExpectedPartSize(
            partNumber,
            expectedSize,
            chunkSize,
            totalParts,
        );
        if (typeof part.eTag !== "string" || part.eTag.length === 0 || part.size !== expectedPartBytes) {
            invalidParts.push(partNumber);
            continue;
        }
        validByPart.set(partNumber, part);
        orderedValidParts.push(part);
        summedSize += part.size;
    }

    return {
        validByPart,
        orderedValidParts,
        missingParts,
        invalidParts,
        summedSize,
    };
};

export const createS3UploadsService = ({
    repo = defaultRepo,
    s3Adapter = defaultS3Adapter,
    getConfig = getStorageConfig,
    enqueueVerification = defaultEnqueueS3Verification,
} = {}) => {
    const loadOwnedS3Upload = async (
        uploadId,
        ownerId,
        {
            idLabel = "upload ID",
            notFoundMessage = "Upload not found",
            nonS3Message = "Upload is not an S3 multipart upload",
        } = {},
    ) => {
        assertValidUuid(uploadId, idLabel);
        assertValidUuid(ownerId, "user ID");

        const upload = await repo.getS3UploadById(uploadId, ownerId);
        if (!upload) {
            throw new AppError(notFoundMessage, 404);
        }
        if (upload.storage_provider !== "s3") {
            throw new AppError(nonS3Message, 409);
        }
        return upload;
    };

    const cleanupOrphanedS3Init = async (uploadRow, s3UploadId, latestRow) => {
        try {
            await s3Adapter.abortMultipartUpload({
                bucket: uploadRow.bucket,
                key: uploadRow.storage_key,
                uploadId: s3UploadId,
            });
        } catch {
            // If a concurrent abort won before UploadId persisted, record UploadId for recovery cleanup.
            if (latestRow?.upload_status === "ABORTED" && !latestRow.s3_upload_id) {
                await repo.setAbortedS3UploadIdIfMissing(uploadRow.id, s3UploadId).catch(() => {});
            }b
        }
    };

    const verifyCompletedObjectOnNoSuchUpload = async (upload, expectedSize) => {
        const head = await s3Adapter.headObject({
            bucket: upload.bucket,
            key: upload.storage_key,
        });
        return head.exists && head.contentLength === expectedSize;
    };

    const finishPendingVerification = async (uploadId, ownerId, expectedSize) => {
        const updated = await repo.markCompletingPendingVerification(uploadId, expectedSize);
        if (updated) {
            await enqueueVerification({ uploadId });
            return toReadyResult(updated);
        }

        const latest = await repo.getS3UploadById(uploadId, ownerId);
        if (
            latest &&
            (latest.upload_status === "PENDING_VERIFICATION" ||
                latest.upload_status === "AVAILABLE")
        ) {
            if (latest.upload_status === "PENDING_VERIFICATION") {
                await enqueueVerification({ uploadId: latest.id });
            }
            return toReadyResult(latest);
        }

        throw new AppError("Failed updating upload state after S3 completion", 500);
    };

    const initializeS3Upload = async (idempotencyKey, metadata, ownerId) => {
        const config = getConfig();
        const params = validateInitRequest(idempotencyKey, metadata, ownerId, config);

        let uploadRow = null;
        let created = false;
        let needsS3Create = false;

        const client = await repo.beginTransaction();
        try {
            await repo.acquireOwnerQuotaLock(client, ownerId);

            const existing = await repo.getUploadByIdempotencyKey(idempotencyKey, client);
            if (existing) {
                const isSameUpload =
                    existing.owner_id === ownerId &&
                    existing.storage_provider === "s3" &&
                    existing.original_name === params.fileName &&
                    (existing.mime_type || "application/octet-stream") === params.mimeType &&
                    Number(existing.expected_size) === params.expectedSize &&
                    existing.expected_hash === params.expectedHash;

                if (!isSameUpload) {
                    throw new AppError("Idempotency-Key was already used for a different upload", 409);
                }
                if (existing.upload_status === "ABORTED" || existing.upload_status === "FAILED") {
                    throw new AppError("Upload session has already terminated; start a new upload", 409);
                }

                uploadRow = existing;
                needsS3Create = existing.upload_status === "INITIATING" && !existing.s3_upload_id;
            } else {
                const usedAndReserved = await repo.getUserQuotaUsageBytes(client, ownerId);
                if (usedAndReserved + params.expectedSize > config.userQuotaBytes) {
                    throw new AppError("Storage quota exceeded", 413);
                }

                const fileId = crypto.randomUUID();
                const attemptId = crypto.randomUUID();
                uploadRow = await repo.createInitiatingS3Upload(client, {
                    id: fileId,
                    ownerId,
                    ...params,
                    idempotencyKey,
                    bucket: config.s3.bucket,
                    storageKey: buildS3ObjectKey({ ownerId, fileId, attemptId }),
                    attemptId,
                });

                if (!uploadRow) {
                    throw new Error("Upload insert conflict occurred unexpectedly under quota lock");
                }
                created = true;
                needsS3Create = true;
            }

            await repo.commitTransaction(client);
        } catch (error) {
            await repo.rollbackTransaction(client);
            throw error;
        }

        if (!needsS3Create) {
            return { created: false, session: toS3SessionDto(uploadRow) };
        }

        let s3Init;
        try {
            s3Init = await s3Adapter.createMultipartUpload({
                bucket: uploadRow.bucket,
                key: uploadRow.storage_key,
                contentType: uploadRow.mime_type || "application/octet-stream",
            });
        } catch (s3Error) {
            if (isPermanentS3InitError(s3Error)) {
                await repo.markS3UploadFailed(uploadRow.id, ["INITIATING"]).catch(() => {});
                throw new AppError("S3 storage rejected upload initialization", 502);
            }
            throw s3Error;
        }

        let updatedRow;
        try {
            updatedRow = await repo.markS3UploadUploading(uploadRow.id, s3Init.uploadId);
        } catch (dbError) {
            // Re-read PostgreSQL before aborting S3 in case markS3UploadUploading committed prior to a drop.
            const current = await repo.getS3UploadById(uploadRow.id, ownerId).catch(() => null);
            if (current?.upload_status === "UPLOADING" && current.s3_upload_id === s3Init.uploadId) {
                return { created, session: toS3SessionDto(current) };
            }
            await cleanupOrphanedS3Init(uploadRow, s3Init.uploadId, current);
            throw dbError;
        }
 
        if (!updatedRow) {
            const winner = await repo.getS3UploadById(uploadRow.id, ownerId);
            if (winner?.s3_upload_id !== s3Init.uploadId) {
                await cleanupOrphanedS3Init(uploadRow, s3Init.uploadId, winner);
            }
            if (!winner || winner.upload_status === "ABORTED" || winner.upload_status === "FAILED") {
                throw new AppError("Upload initialization was cancelled or failed", 409);
            }
            return { created: false, session: toS3SessionDto(winner) };
        }

        return { created, session: toS3SessionDto(updatedRow) };
    };

    const getPartPresignedUrls = async (uploadId, partNumbers, ownerId) => {
        const config = getConfig();
        // Validate cheap array shape early before querying DB, then validate range against totalParts.
        if (!Array.isArray(partNumbers) || partNumbers.length === 0) {
            throw new AppError("partNumbers must be a non-empty array", 400);
        }
        if (partNumbers.length > config.s3.maxPartUrlBatchSize) {
            throw new AppError(
                `Requested part batch exceeds maximum of ${config.s3.maxPartUrlBatchSize} parts`,
                400,
            );
        }

        const upload = await loadOwnedS3Upload(uploadId, ownerId);
        if (upload.upload_status === "ABORTED" || upload.upload_status === "FAILED") {
            throw new AppError(`Upload is ${upload.upload_status}`, 410);
        }
        if (upload.upload_status !== "UPLOADING" || !upload.s3_upload_id) {
            throw new AppError(`Upload cannot issue part URLs in state ${upload.upload_status}`, 409);
        }

        const totalParts = Number(upload.total_parts);
        const expectedSize = Number(upload.expected_size);
        const chunkSize = Number(upload.chunk_size);
        const dedupedParts = validatePartNumbersBatch(
            partNumbers,
            config.s3.maxPartUrlBatchSize,
            totalParts,
        );

        let s3Parts;
        try {
            s3Parts = await s3Adapter.listAllParts({
                bucket: upload.bucket,
                key: upload.storage_key,
                uploadId: upload.s3_upload_id,
            });
        } catch (error) {
            if (isNoSuchUploadError(error)) {
                throw new AppError("S3 multipart upload session is no longer active", 409);
            }
            throw error;
        }

        const { validByPart } = partitionS3Parts(s3Parts, { expectedSize, chunkSize, totalParts });
        const alreadyUploadedParts = [];
        const missingParts = [];
        for (const partNumber of dedupedParts) {
            if (validByPart.has(partNumber)) {
                alreadyUploadedParts.push(partNumber);
            } else {
                missingParts.push(partNumber);
            }
        }

        const expiresIn = config.s3.uploadPartUrlTtlSeconds;
        const urls = await Promise.all(
            missingParts.map(async (partNumber) => ({
                partNumber,
                url: await s3Adapter.getUploadPartPresignedUrl({
                    bucket: upload.bucket,
                    key: upload.storage_key,
                    uploadId: upload.s3_upload_id,
                    partNumber,
                    expiresIn,
                }),
                expectedSize: getExpectedPartSize(partNumber, expectedSize, chunkSize, totalParts),
            })),
        );

        return {
            uploadId: upload.id,
            status: upload.status,
            uploadStatus: upload.upload_status,
            storageProvider: "s3",
            expiresIn,
            urls,
            alreadyUploadedParts,
            totalParts,
        };
    };

    const getS3UploadStatus = async (uploadId, ownerId) => {
        const upload = await loadOwnedS3Upload(uploadId, ownerId);
        const totalParts = Number(upload.total_parts);
        const expectedSize = Number(upload.expected_size);
        const chunkSize = Number(upload.chunk_size);

        let parts = [];
        if (
            (upload.upload_status === "UPLOADING" || upload.upload_status === "COMPLETING") &&
            upload.s3_upload_id
        ) {
            try {
                parts = await s3Adapter.listAllParts({
                    bucket: upload.bucket,
                    key: upload.storage_key,
                    uploadId: upload.s3_upload_id,
                });
            } catch (error) {
                if (!isNoSuchUploadError(error)) {
                    throw error;
                }
            }
        }

        const isAllDone =
            upload.upload_status === "AVAILABLE" || upload.upload_status === "PENDING_VERIFICATION";
        let uploadedParts;
        let missingParts;

        if (isAllDone) {
            uploadedParts = Array.from({ length: totalParts }, (_, i) => i + 1);
            missingParts = [];
        } else {
            const { orderedValidParts, missingParts: missing, invalidParts } = partitionS3Parts(
                parts,
                { expectedSize, chunkSize, totalParts },
            );
            uploadedParts = orderedValidParts.map((part) => part.partNumber);
            missingParts = [...missing, ...invalidParts].sort((a, b) => a - b);
        }

        return {
            uploadId: upload.id,
            status: upload.status,
            uploadStatus: upload.upload_status,
            storageProvider: "s3",
            chunkSize,
            totalParts,
            partNumberBase: 1,
            uploadedParts,
            missingParts,
            parts,
        };
    };

    const reconcileCompletingS3Upload = async (upload) => {
        const head = await s3Adapter.headObject({
            bucket: upload.bucket,
            key: upload.storage_key,
        });

        if (head.exists && head.contentLength === Number(upload.expected_size)) {
            const pending = await repo.markCompletingPendingVerification(upload.id, head.contentLength);
            if (pending) {
                await enqueueVerification({ uploadId: upload.id });
            }
            return { reconciled: true, action: "pending_verification" };
        }

        if (head.exists) {
            await s3Adapter.deleteObject({ bucket: upload.bucket, key: upload.storage_key }).catch(() => {});
            await repo.markS3UploadFailed(upload.id, ["COMPLETING"]);
            return { reconciled: true, action: "failed_size_mismatch" };
        }

        if (upload.s3_upload_id) {
            try {
                await s3Adapter.listAllParts({
                    bucket: upload.bucket,
                    key: upload.storage_key,
                    uploadId: upload.s3_upload_id,
                });
                await repo.revertCompletingToUploading(upload.id);
                return { reconciled: true, action: "reverted_to_uploading" };
            } catch (error) {
                if (isNoSuchUploadError(error)) {
                    await repo.markS3UploadFailed(upload.id, ["COMPLETING"]);
                    return { reconciled: true, action: "failed_no_such_upload" };
                }
                throw error;
            }
        }

        await repo.markS3UploadFailed(upload.id, ["COMPLETING"]);
        return { reconciled: true, action: "failed" };
    };

    const completeS3Upload = async (uploadId, ownerId) => {
        const config = getConfig();
        let existing = await loadOwnedS3Upload(uploadId, ownerId);

        if (existing.upload_status === "AVAILABLE") {
            return toReadyResult(existing);
        }
        if (existing.upload_status === "PENDING_VERIFICATION") {
            await enqueueVerification({ uploadId: existing.id });
            return toReadyResult(existing);
        }
        if (existing.upload_status === "ABORTED" || existing.upload_status === "FAILED") {
            throw new AppError(`Upload is ${existing.upload_status}`, 410);
        }
        if (existing.upload_status === "INITIATING") {
            throw new AppError("Upload is still initializing", 409);
        }

        if (existing.upload_status === "COMPLETING") {
            const ageMs = Date.now() - new Date(existing.updated_at).getTime();
            if (ageMs < config.s3.completingStaleTimeoutSeconds * 1000) {
                throw new AppError("Upload is already being completed", 409);
            }
            const outcome = await reconcileCompletingS3Upload(existing);
            existing = await repo.getS3UploadById(uploadId, ownerId);
            if (!existing) throw new AppError("Upload not found", 404);
            if (existing.upload_status === "PENDING_VERIFICATION") {
                return toReadyResult(existing);
            }
            if (existing.upload_status !== "UPLOADING") {
                throw new AppError(`Upload reconciliation transitioned to ${outcome.action}`, 409);
            }
        }

        const locked = await repo.transitionUploadingToCompleting(uploadId, ownerId);
        if (!locked) {
            const latest = await repo.getS3UploadById(uploadId, ownerId);
            if (!latest) throw new AppError("Upload not found", 404);
            if (latest.upload_status === "AVAILABLE" || latest.upload_status === "PENDING_VERIFICATION") {
                return toReadyResult(latest);
            }
            if (latest.upload_status === "ABORTED" || latest.upload_status === "FAILED") {
                throw new AppError(`Upload is ${latest.upload_status}`, 410);
            }
            throw new AppError("Upload is already being completed", 409);
        }

        const totalParts = Number(locked.total_parts);
        const expectedSize = Number(locked.expected_size);
        const chunkSize = Number(locked.chunk_size);
        let s3Completed = false;

        try {
            let s3Parts;
            try {
                s3Parts = await s3Adapter.listAllParts({
                    bucket: locked.bucket,
                    key: locked.storage_key,
                    uploadId: locked.s3_upload_id,
                });
            } catch (error) {
                if (isNoSuchUploadError(error) && (await verifyCompletedObjectOnNoSuchUpload(locked, expectedSize))) {
                    s3Completed = true;
                    return finishPendingVerification(locked.id, ownerId, expectedSize);
                }
                throw error;
            }

            const { orderedValidParts, missingParts, invalidParts, summedSize } = partitionS3Parts(
                s3Parts,
                { expectedSize, chunkSize, totalParts },
            );

            if (missingParts.length > 0 || invalidParts.length > 0 || summedSize !== expectedSize) {
                await repo.revertCompletingToUploading(locked.id);
                return {
                    ready: false,
                    message: "Upload is not ready to complete; some parts are missing or invalid",
                    uploadId: locked.id,
                    status: "in_progress",
                    uploadStatus: "UPLOADING",
                    storageProvider: "s3",
                    missingParts,
                    invalidParts,
                };
            }

            try {
                await s3Adapter.completeMultipartUpload({
                    bucket: locked.bucket,
                    key: locked.storage_key,
                    uploadId: locked.s3_upload_id,
                    parts: orderedValidParts,
                });
                s3Completed = true;
            } catch (error) {
                if (isNoSuchUploadError(error) && (await verifyCompletedObjectOnNoSuchUpload(locked, expectedSize))) {
                    s3Completed = true;
                } else {
                    throw error;
                }
            }

            return finishPendingVerification(locked.id, ownerId, summedSize);
        } catch (error) {
            if (!s3Completed) {
                await repo.revertCompletingToUploading(locked.id).catch(() => {});
            }
            throw error;
        }
    };

    const abortS3Upload = async (uploadId, ownerId) => {
        assertValidUuid(uploadId, "upload ID");
        assertValidUuid(ownerId, "user ID");

        let abortedRow = null;
        const client = await repo.beginTransaction();
        try {
            const locked = await repo.lockUpload(client, uploadId, ownerId);
            if (!locked) {
                throw new AppError("Upload not found", 404);
            }
            if (locked.storage_provider !== "s3") {
                throw new AppError("Upload is not an S3 multipart upload", 409);
            }
            if (locked.upload_status === "ABORTED" || locked.upload_status === "FAILED") {
                await repo.commitTransaction(client);
                return toAbortResult(locked);
            }
            if (
                locked.upload_status === "AVAILABLE" ||
                locked.upload_status === "COMPLETING" ||
                locked.upload_status === "PENDING_VERIFICATION"
            ) {
                throw new AppError(`Cannot abort upload in ${locked.upload_status} state`, 409);
            }

            abortedRow = await repo.abortS3UploadInDb(client, uploadId, ownerId);
            await repo.commitTransaction(client);
        } catch (error) {
            await repo.rollbackTransaction(client);
            throw error;
        }

        if (abortedRow?.s3_upload_id) {
            try {
                await s3Adapter.abortMultipartUpload({
                    bucket: abortedRow.bucket,
                    key: abortedRow.storage_key,
                    uploadId: abortedRow.s3_upload_id,
                });
                await repo.clearAbortedS3UploadId(abortedRow.id).catch(() => {});
            } catch (error) {
                console.error(
                    "[s3:abort] Failed aborting S3 multipart session (will retry in recovery):",
                    abortedRow.id,
                    error.message,
                );
            }
        }

        return toAbortResult(abortedRow);
    };

    const getS3DownloadUrl = async (fileId, ownerId, { inline = false } = {}) => {
        const fileData = await loadOwnedS3Upload(fileId, ownerId, {
            idLabel: "file ID",
            notFoundMessage: "File not found",
            nonS3Message: "File is not stored in S3",
        });

        if (
            fileData.upload_status === "INITIATING" ||
            fileData.upload_status === "UPLOADING" ||
            fileData.upload_status === "COMPLETING" ||
            fileData.upload_status === "PENDING_VERIFICATION"
        ) {
            throw new AppError("File upload and verification are not yet complete", 409);
        }
        if (fileData.upload_status === "ABORTED" || fileData.upload_status === "FAILED") {
            throw new AppError("File upload was aborted or failed", 410);
        }
        if (fileData.status === "storage_missing") {
            throw new AppError("File is no longer available", 404);
        }
        if (fileData.status !== "completed" || fileData.upload_status !== "AVAILABLE") {
            throw new AppError("File is not available", 409);
        }

        const config = getConfig();
        const expiresIn = config.s3.downloadUrlTtlSeconds;
        const mimeType = fileData.mime_type || "application/octet-stream";

        const url = await s3Adapter.getDownloadPresignedUrl({
            bucket: fileData.bucket,
            key: fileData.storage_key,
            expiresIn,
            responseContentDisposition: buildContentDisposition(
                inline ? "inline" : "attachment",
                fileData.original_name,
            ),
            responseContentType: mimeType,
        });

        return {
            url,
            expiresIn,
            storageProvider: "s3",
            fileName: fileData.original_name,
            mimeType,
            size: Number(fileData.total_size ?? fileData.expected_size ?? 0),
        };
    };

    return {
        initializeS3Upload,
        getPartPresignedUrls,
        listUploadParts: getS3UploadStatus,
        getS3UploadStatus,
        completeS3Upload,
        abortS3Upload,
        getS3DownloadUrl,
        reconcileCompletingS3Upload,
    };
};

const defaultS3UploadsService = createS3UploadsService();

export const {
    initializeS3Upload,
    getPartPresignedUrls,
    listUploadParts,
    getS3UploadStatus,
    completeS3Upload,
    abortS3Upload,
    getS3DownloadUrl,
    reconcileCompletingS3Upload,
} = defaultS3UploadsService;
