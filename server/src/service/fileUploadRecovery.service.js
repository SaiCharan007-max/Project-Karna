import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import crypto from "crypto";

import * as filesRecoveryRepo from "../repositories/fileUploadRecovery.repository.js";
import * as filesRepo from "../repositories/files.repository.js";

const getTempFilePath = (id) => {
  return path.join(process.cwd(), "storage", "temp", `${id}.tmp`);
};

const getFinalFilePath = (id, extension) => {
  return path.join(process.cwd(), "storage", "finished", `${id}${extension || ""}`);
};

const calculateFileHash = async (filePath) => {
  const hash = crypto.createHash("sha256");

  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
  }

  return hash.digest("hex");
};

const unlinkIfExists = async (filePath) => {
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
};

export const verifyFile = async (filePath, expectedSize, expectedHash) => {
  const stats = await fsp.stat(filePath);
  const calculatedHash = await calculateFileHash(filePath);

  const expectedSizeNumber = Number(expectedSize);

  const isValid =
    calculatedHash === expectedHash && stats.size === expectedSizeNumber;

  return {
    isValid,
    size: stats.size,
    hash: calculatedHash,
  };
};

export const reconcileUploadsPending = async ({ staleSeconds = 60 } = {}) => {
  const summary = {
    checked: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
  };

  const candidates = await filesRecoveryRepo.getUnfinishedFiles(staleSeconds);

  for (const candidate of candidates) {
    const client = await filesRecoveryRepo.beginTransaction();

    try {
      // Re-check staleness under FOR UPDATE SKIP LOCKED so active uploads whose
      // heartbeat just renewed updated_at or concurrent workers are skipped safely.
      const upload = await filesRecoveryRepo.lockUnfinishedFileForRecovery(
        client,
        candidate.id,
        staleSeconds,
      );

      if (!upload) {
        await filesRecoveryRepo.rollbackTransaction(client);
        summary.skipped += 1;
        continue;
      }

      summary.checked += 1;

      const { id, expected_size, expected_hash, storage_path, extension } = upload;
      const tempPath = getTempFilePath(id);
      const finalPath = getFinalFilePath(id, extension);

      let filePath = null;
      let isTempFile = false;

      if (storage_path) {
        try {
          await fsp.stat(storage_path);
          filePath = storage_path;
        } catch (error) {
          if (error.code !== "ENOENT") {
            throw error;
          }
        }
      }

      if (!filePath) {
        try {
          await fsp.stat(finalPath);
          filePath = finalPath;
        } catch (error) {
          if (error.code !== "ENOENT") {
            throw error;
          }
        }
      }

      if (!filePath) {
        try {
          await fsp.stat(tempPath);
          filePath = tempPath;
          isTempFile = true;
        } catch (error) {
          if (error.code !== "ENOENT") {
            throw error;
          }
        }
      }

      if (!filePath) {
        await filesRepo.failUploadIfInProgress(id, client);
        await filesRecoveryRepo.commitTransaction(client);
        summary.failed += 1;
        continue;
      }

      const { isValid, size, hash } = await verifyFile(
        filePath,
        expected_size,
        expected_hash,
      );

      if (!isValid) {
        await unlinkIfExists(filePath);
        await filesRepo.failUploadIfInProgress(id, client);
        await filesRecoveryRepo.commitTransaction(client);
        summary.failed += 1;
        continue;
      }

      if (isTempFile) {
        await fsp.mkdir(path.dirname(finalPath), { recursive: true });
        await fsp.rename(tempPath, finalPath);
        filePath = finalPath;
      }

      await filesRepo.completeUpload(id, filePath, size, hash, client);
      await filesRecoveryRepo.commitTransaction(client);
      summary.completed += 1;
    } catch (error) {
      await filesRecoveryRepo.rollbackTransaction(client);
      throw error;
    }
  }

  return summary;
};

export const reconcileUploadsCompleted = async ({ staleSeconds = 60 } = {}) => {
  const summary = {
    checked: 0,
    markedMissing: 0,
    skipped: 0,
  };

  const candidates = await filesRecoveryRepo.getCompletedFiles(staleSeconds);

  for (const candidate of candidates) {
    const client = await filesRecoveryRepo.beginTransaction();

    try {
      const upload = await filesRecoveryRepo.lockCompletedFileForAudit(client, candidate.id);
      if (!upload) {
        await filesRecoveryRepo.rollbackTransaction(client);
        summary.skipped += 1;
        continue;
      }

      summary.checked += 1;

      const { id, expected_size, expected_hash, total_size, actual_hash, storage_path } = upload;

      if (!storage_path) {
        await filesRepo.updateStatus(id, "storage_missing", client);
        await filesRecoveryRepo.commitTransaction(client);
        summary.markedMissing += 1;
        continue;
      }

      try {
        const { isValid } = await verifyFile(
          storage_path,
          expected_size ?? total_size,
          expected_hash ?? actual_hash,
        );

        if (!isValid) {
          await unlinkIfExists(storage_path);
          await filesRepo.updateStatus(id, "storage_missing", client);
          summary.markedMissing += 1;
        }
      } catch (error) {
        if (error.code === "ENOENT") {
          await filesRepo.updateStatus(id, "storage_missing", client);
          summary.markedMissing += 1;
        } else {
          throw error;
        }
      }

      await filesRecoveryRepo.commitTransaction(client);
    } catch (error) {
      await filesRecoveryRepo.rollbackTransaction(client);
      throw error;
    }
  }

  return summary;
};
