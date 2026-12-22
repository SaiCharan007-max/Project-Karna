import { getStorageProvider, STORAGE_PROVIDERS } from "../config/storage.js";
import * as filesService from "../service/files.service.js";
import AppError from "../utils/AppError.js";
import asyncHandler from "../utils/asyncHandler.js";

export const uploadFile = asyncHandler(async (req, res) => {
    if (getStorageProvider() === STORAGE_PROVIDERS.S3) {
        throw new AppError(
            "Direct local upload is disabled when STORAGE_PROVIDER=s3; initialize an S3 multipart upload via POST /files/uploads",
            409,
        );
    }
    const result = await filesService.uploadFile(req, { ownerId: req.user.id });
    res.status(201).json(result);
});
