import express from "express";
import * as chunksController from "../controllers/chunks.controller.js";

const router = express.Router();

router.get("/uploads/config", chunksController.getUploadConfig);
router.post("/uploads", chunksController.initializeUpload);
router.put("/uploads/:fileId/chunks/:chunkId", chunksController.uploadChunk);
router.post("/uploads/:fileId/part-urls", chunksController.getPartUrls);
router.get("/uploads/:fileId/parts", chunksController.listUploadParts);
router.get("/uploads/:fileId/status", chunksController.getUploadStatus);
router.post("/uploads/:fileId/complete", chunksController.completeUpload);
router.post("/uploads/:fileId/abort", chunksController.abortUpload);

export default router;
