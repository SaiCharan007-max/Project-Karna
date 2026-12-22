import fs from "node:fs";
import * as fileRetrievalService from "../service/fileRetrieval.service.js";
import asyncHandler from "../utils/asyncHandler.js";

const buildContentDisposition = (dispositionType, filename) => {
    const safeFallback = filename.replace(/["\\\r\n]/g, "_");
    const encoded = encodeURIComponent(filename).replace(
        /['()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `${dispositionType}; filename="${safeFallback}"; filename*=UTF-8''${encoded}`;
};

export const listFiles = asyncHandler(async (req, res) => {
    const result = await fileRetrievalService.listFiles(req.query, req.user.id);
    res.status(200).json(result);
});

export const getStorageUsage = asyncHandler(async (req, res) => {
    const usage = await fileRetrievalService.getStorageUsage(req.user.id);
    res.status(200).json(usage);
});

export const getFileMetadata = asyncHandler(async (req, res) => {
    const file = await fileRetrievalService.getFileMetadata(req.params.id, req.user.id);
    res.status(200).json(file);
});

export const getDownloadUrl = asyncHandler(async (req, res) => {
    const inline = req.query.inline === "1" || req.query.disposition === "inline";
    const result = await fileRetrievalService.getDownloadUrl(req.params.id, req.user.id, {
        inline,
    });
    res.status(200).json(result);
});

export const renameFile = asyncHandler(async (req, res) => {
    const updated = await fileRetrievalService.renameFile(req.params.id, req.body?.name, req.user.id);
    res.status(200).json(updated);
});

export const deleteFile = asyncHandler(async (req, res) => {
    const result = await fileRetrievalService.deleteFile(req.params.id, req.user.id);
    res.status(200).json(result);
});

export const getFileById = asyncHandler(async (req, res) => {
    const fileData = await fileRetrievalService.getFileById(req.params.id, req.user.id);
    const totalSize = Number(fileData.total_size);
    const dispositionType =
        req.query.inline === "1" || req.query.disposition === "inline" ? "inline" : "attachment";

    res.setHeader("Content-Type", fileData.mime_type);
    res.setHeader("Content-Disposition", buildContentDisposition(dispositionType, fileData.original_name));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Accept-Ranges", "bytes");

    const rangeHeader = req.headers.range;
    let streamOptions;

    if (rangeHeader && totalSize > 0) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        if (match) {
            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;

            if (start <= end && start < totalSize) {
                res.status(206);
                res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
                res.setHeader("Content-Length", end - start + 1);
                streamOptions = { start, end };
            } else {
                res.status(416).setHeader("Content-Range", `bytes */${totalSize}`).end();
                return;
            }
        }
    }

    if (!streamOptions) {
        res.setHeader("Content-Length", totalSize);
    }

    const fileStream = fs.createReadStream(fileData.storage_path, streamOptions);

    fileStream.on("error", (err) => {
        console.error("Error reading file:", err);
        if (!res.headersSent) {
            res.status(500).json({ success: false, message: "Error reading file" });
        } else {
            res.destroy(err);
        }
    });

    res.on("close", () => {
        fileStream.destroy();
    });

    fileStream.pipe(res);
});
