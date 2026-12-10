import * as chunksService from "../service/chunks.service.js";
import asyncHandler from "../utils/asyncHandler.js";

export const uploadChunk = asyncHandler(async (req, res) => {
    const { fileId, chunkId } = req.params;
    const result = await chunksService.uploadChunk(req, fileId, chunkId);
    // 202: the chunk is stored but not yet verified.
    res.status(202).json(result);
});

export const initializeUpload = asyncHandler(async (req, res) => {
    const { created, session } = await chunksService.initializeUpload(
        req.headers["idempotency-key"],
        req.body,
    );
    res.status(created ? 201 : 200).json(session);
});

export const getUploadStatus = asyncHandler(async (req, res) => {
    const result = await chunksService.getUploadStatus(req.params.fileId);
    res.status(200).json(result);
});

export const completeUpload = asyncHandler(async (req, res) => {
    const { ready, ...result } = await chunksService.completeUpload(req.params.fileId);
    // 409 when chunks are still uploading, awaiting verification, or missing.
    res.status(ready ? 200 : 409).json(result);
});
