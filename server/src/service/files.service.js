import fs from "fs";
import path from "path";
import busboy from "busboy";
import { pipeline } from "stream/promises";
import { Transform } from "stream";
import crypto from "crypto";

import * as filesRepo from "../repositories/files.repository.js";
import AppError from "../utils/AppError.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

// Normal upload recovery treats >60s without activity as stale. Renew every 20s.
export const NORMAL_UPLOAD_HEARTBEAT_INTERVAL_MS = 20 * 1000;

export const uploadFile = async (
  req,
  {
    ownerId = null,
    heartbeatIntervalMs = NORMAL_UPLOAD_HEARTBEAT_INTERVAL_MS,
    maxHeartbeatErrors = 1,
  } = {},
) => {
  const bb = busboy({
    headers: req.headers,
  });

  const idempotencyKey = req.headers["idempotency-key"];

  const expectedSize = req.headers["expected-size"]
    ? Number(req.headers["expected-size"])
    : null;

  const expectedHash = req.headers["expected-hash"]
    ? req.headers["expected-hash"].trim().toLowerCase()
    : null;

  return new Promise((resolve, reject) => {
    let sawFile = false;
    let settled = false;

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    req.pipe(bb);

    bb.on("file", async (fieldName, fileStream, info) => {
      sawFile = true;
      let tempPath = null;
      let uploadId = null;
      let stopHeartbeat = () => {};

      try {
        const fileName = info.filename;
        const mimeType = info.mimeType || null;
        const hash = crypto.createHash("sha256");

        if (typeof fileName !== "string" || !fileName.trim()) {
          fileStream.resume();
          throw new AppError("fileName is required", 400);
        }

        const extension = path.extname(fileName).toLowerCase().slice(0, 20);

        if (typeof idempotencyKey !== "string" || !UUID_PATTERN.test(idempotencyKey)) {
          fileStream.resume();
          throw new AppError("A valid UUID Idempotency-Key header is required", 400);
        }

        if (expectedSize === null || expectedHash === null) {
          fileStream.resume();
          throw new AppError("expectedSize and expectedHash are required", 400);
        }

        if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
          fileStream.resume();
          throw new AppError("Invalid expectedSize", 400);
        }

        if (!SHA256_PATTERN.test(expectedHash)) {
          fileStream.resume();
          throw new AppError("expectedHash must be a SHA-256 hex string", 400);
        }

        const upload = await filesRepo.uploadFile(
          fileName,
          mimeType,
          expectedSize,
          expectedHash,
          idempotencyKey,
          extension,
          ownerId,
        );

        if (!upload) {
          fileStream.resume();
          const existingUpload = await filesRepo.checkExistence(idempotencyKey);

          if (!existingUpload) {
            throw new Error("Upload conflict occurred but existing upload was not found");
          }

          const isSameUpload =
            existingUpload.owner_id === ownerId &&
            existingUpload.total_chunks === null &&
            existingUpload.original_name === fileName &&
            Number(existingUpload.expected_size) === expectedSize &&
            existingUpload.expected_hash === expectedHash;

          if (!isSameUpload) {
            throw new AppError("Idempotency-Key was already used for a different upload", 409);
          }

          finishResolve({
            id: existingUpload.id,
            status: existingUpload.status,
          });
          return;
        }

        uploadId = upload.id;

        const tempDir = path.join(process.cwd(), "storage", "temp");
        const finishedDir = path.join(process.cwd(), "storage", "finished");
        tempPath = path.join(tempDir, `${upload.id}.tmp`);
        const finalPath = path.join(finishedDir, `${upload.id}${extension}`);

        await fs.promises.mkdir(tempDir, { recursive: true });
        await fs.promises.mkdir(finishedDir, { recursive: true });

        let size = 0;

        const counter = new Transform({
          transform(chunk, encoding, callback) {
            size += chunk.length;
            if (size > expectedSize) {
              callback(new AppError("File exceeds its expected size", 400));
              return;
            }
            hash.update(chunk);
            callback(null, chunk);
          },
        });

        const abortController = new AbortController();
        let heartbeatStopped = false;
        let failedRenewals = 0;
        const heartbeatTimer = setInterval(async () => {
          try {
            const active = await filesRepo.touchUpload(uploadId);
            if (heartbeatStopped) return;
            if (!active) {
              stopHeartbeat();
              abortController.abort(
                new AppError("Upload activity lease was lost; please retry the upload", 409),
              );
              return;
            }
            failedRenewals = 0;
          } catch (error) {
            if (heartbeatStopped) return;
            failedRenewals += 1;
            console.error("[upload:normal] Heartbeat renewal error:", uploadId, error.message);
            if (failedRenewals > maxHeartbeatErrors) {
              stopHeartbeat();
              abortController.abort(
                new AppError("Upload activity lease could not be confirmed; please retry the upload", 409),
              );
            }
          }
        }, heartbeatIntervalMs);
        heartbeatTimer.unref?.();
        stopHeartbeat = () => {
          heartbeatStopped = true;
          clearInterval(heartbeatTimer);
        };

        try {
          await pipeline(
            fileStream,
            counter,
            fs.createWriteStream(tempPath, { flags: "wx" }),
            { signal: abortController.signal },
          );
        } catch (error) {
          stopHeartbeat();
          await fs.promises.rm(tempPath, { force: true }).catch(() => {});
          await filesRepo.failUploadIfInProgress(uploadId).catch(() => {});

          if (error.name === "AbortError" && abortController.signal.aborted) {
            throw abortController.signal.reason;
          }
          throw error;
        } finally {
          stopHeartbeat();
        }

        const actualHash = hash.digest("hex");

        if (actualHash !== expectedHash || size !== expectedSize) {
          await fs.promises.rm(tempPath, { force: true }).catch(() => {});
          await filesRepo.failUploadIfInProgress(uploadId).catch(() => {});
          throw new AppError("File verification failed", 422);
        }

        if (abortController.signal.aborted) {
          await fs.promises.rm(tempPath, { force: true }).catch(() => {});
          throw abortController.signal.reason;
        }

        // Coordinate final rename and DB status transition under the upload row
        // lock so pending recovery cannot touch the temp file or flip status concurrently.
        const client = await filesRepo.beginTransaction();
        try {
          const locked = await filesRepo.lockUpload(client, uploadId);
          if (!locked || locked.status !== "in_progress") {
            throw new AppError("Upload is no longer active; please retry", 409);
          }

          await fs.promises.rename(tempPath, finalPath);
          const completed = await filesRepo.completeUpload(
            upload.id,
            finalPath,
            size,
            actualHash,
            client,
          );

          if (!completed) {
            throw new AppError("Upload completion conflicted with recovery", 409);
          }

          await filesRepo.commitTransaction(client);
        } catch (error) {
          await filesRepo.rollbackTransaction(client);
          await fs.promises.rm(tempPath, { force: true }).catch(() => {});
          throw error;
        }

        finishResolve({
          success: true,
          id: upload.id,
          path: finalPath,
          size,
        });
      } catch (error) {
        stopHeartbeat();
        finishReject(error);
      }
    });

    bb.on("close", () => {
      if (!sawFile && !settled) {
        finishReject(new AppError("A file field is required", 400));
      }
    });

    bb.on("error", (error) => {
      finishReject(error);
    });
  });
};
