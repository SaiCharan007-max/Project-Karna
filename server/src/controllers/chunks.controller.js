import { getStorageConfig, getStorageProvider, STORAGE_PROVIDERS } from "../config/storage.js";
import * as chunkRepository from "../repositories/chunks.repository.js";
import * as chunksService from "../service/chunks.service.js";
import * as s3UploadsService from "../service/s3Uploads.service.js";
import asyncHandler from "../utils/asyncHandler.js";
import AppError from "../utils/AppError.js";

const resolveUploadProvider = async (fileId) => {
    s3UploadsService.assertValidUuid(fileId, "upload ID");
    const upload = await chunkRepository.getFileInfo(fileId);
    if (!upload) {
        return null;
    }
    return upload.storage_provider || STORAGE_PROVIDERS.LOCAL;
};

export const getUploadConfig = asyncHandler(async (_req, res) => {
    const config = getStorageConfig();
    res.status(200).json({
        storageProvider: config.provider,
        chunkSize: config.chunkSize,
        maxFileSizeBytes: config.maxFileSizeBytes,
        partNumberBase: config.provider === STORAGE_PROVIDERS.S3 ? 1 : 0,
    });
});

export const initializeUpload = asyncHandler(async (req, res) => {
    const provider = getStorageProvider();
    if (provider === STORAGE_PROVIDERS.S3) {
        const { created, session } = await s3UploadsService.initializeS3Upload(
            req.headers["idempotency-key"],
            req.body,
            req.user.id,
        );
        res.status(created ? 201 : 200).json(session);
        return;
    }

    const { created, session } = await chunksService.initializeUpload(
        req.headers["idempotency-key"],
        req.body,
        req.user.id,
    );
    res.status(created ? 201 : 200).json(session);
});

export const uploadChunk = asyncHandler(async (req, res) => {
    const { fileId, chunkId } = req.params;
    const provider = await resolveUploadProvider(fileId);
    if (provider === STORAGE_PROVIDERS.S3) {
        throw new AppError("S3 uploads must upload parts directly via presigned URLs", 409);
    }

    const result = await chunksService.uploadChunk(req, fileId, chunkId, req.user.id);
    // 202: the chunk is stored but not yet verified.
    res.status(202).json(result);
});

export const getPartUrls = asyncHandler(async (req, res) => {
    const result = await s3UploadsService.getPartPresignedUrls(
        req.params.fileId,
        req.body?.partNumbers,
        req.user.id,
    );
    res.status(200).json(result);
});

export const listUploadParts = asyncHandler(async (req, res) => {
    const result = await s3UploadsService.listUploadParts(req.params.fileId, req.user.id);
    res.status(200).json(result);
});

export const getUploadStatus = asyncHandler(async (req, res) => {
    const provider = await resolveUploadProvider(req.params.fileId);
    if (provider === STORAGE_PROVIDERS.S3) {
        const result = await s3UploadsService.getS3UploadStatus(req.params.fileId, req.user.id);
        res.status(200).json(result);
        return;
    }

    const result = await chunksService.getUploadStatus(req.params.fileId, req.user.id);
    res.status(200).json(result);
});

export const completeUpload = asyncHandler(async (req, res) => {
    const provider = await resolveUploadProvider(req.params.fileId);
    if (provider === STORAGE_PROVIDERS.S3) {
        const { ready, ...result } = await s3UploadsService.completeS3Upload(
            req.params.fileId,
            req.user.id,
        );
        res.status(ready ? 202 : 409).json(result);
        return;
    }

    const { ready, ...result } = await chunksService.completeUpload(req.params.fileId, {
        ownerId: req.user.id,
    });
    // 409 when chunks are still uploading, awaiting verification, or missing.
    res.status(ready ? 200 : 409).json(result);
});

export const abortUpload = asyncHandler(async (req, res) => {
    const provider = await resolveUploadProvider(req.params.fileId);
    if (provider === null) {
        throw new AppError("Upload not found", 404);
    }
    if (provider !== STORAGE_PROVIDERS.S3) {
        throw new AppError("Abort endpoint is only supported for S3 multipart uploads", 409);
    }
    const result = await s3UploadsService.abortS3Upload(req.params.fileId, req.user.id);
    res.status(200).json(result);
});
