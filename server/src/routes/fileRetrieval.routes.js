import express from "express";
import * as fileRetrievalController from "../controllers/fileRetrieval.controller.js";

const router = express.Router();

router.get("/", fileRetrievalController.listFiles);
router.get("/usage", fileRetrievalController.getStorageUsage);
router.get("/:id/meta", fileRetrievalController.getFileMetadata);
router.get("/:id/download-url", fileRetrievalController.getDownloadUrl);
router.patch("/:id", fileRetrievalController.renameFile);
router.delete("/:id", fileRetrievalController.deleteFile);
router.get("/:id", fileRetrievalController.getFileById);

export default router;
