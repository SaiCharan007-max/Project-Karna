import fsp from "node:fs/promises";
import path from "node:path";

import * as filesRecoveryRepo from "../repositories/fileUploadRecovery.repository.js";
import * as filesRepo from "../repositories/files.repository.js";
import { statIfExists, storagePath, verifyFile } from "../utils/storage.utils.js";

const unlinkIfExists = async (filePath) => {
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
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
      const tempPath = storagePath("temp", `${id}.tmp`);
      const finalPath = storagePath("finished", `${id}${extension || ""}`);

      let filePath = null;
      let isTempFile = false;

      for (const [candidatePath, isTemp] of [
        [storage_path, false],
        [finalPath, false],
        [tempPath, true],
      ]) {
        if (candidatePath && (await statIfExists(candidatePath))) {
          filePath = candidatePath;
          isTempFile = isTemp;
          break;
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

      const { exists, isValid } = await verifyFile(
        storage_path,
        expected_size ?? total_size,
        expected_hash ?? actual_hash,
      );

      if (!exists || !isValid) {
        if (exists) {
          await unlinkIfExists(storage_path);
        }
        await filesRepo.updateStatus(id, "storage_missing", client);
        summary.markedMissing += 1;
      }

      await filesRecoveryRepo.commitTransaction(client);
    } catch (error) {
      await filesRecoveryRepo.rollbackTransaction(client);
      throw error;
    }
  }

  return summary;
};
