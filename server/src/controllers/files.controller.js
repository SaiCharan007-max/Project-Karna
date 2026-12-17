import * as filesService from "../service/files.service.js";
import asyncHandler from "../utils/asyncHandler.js";

export const uploadFile = asyncHandler(async (req, res) => {
    const result = await filesService.uploadFile(req, { ownerId: req.user.id });
    res.status(201).json(result);
});
