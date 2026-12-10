import express from "express";
import * as chunksController from "../controllers/chunks.controller.js";


const router = express.Router();
router.post("/uploads", chunksController.initializeUpload);
router.put("/uploads/:fileId/chunks/:chunkId", chunksController.uploadChunk);
router.get("/uploads/:fileId/status", chunksController.getUploadStatus);
router.post("/uploads/:fileId/complete", chunksController.completeUpload);

export default router;
