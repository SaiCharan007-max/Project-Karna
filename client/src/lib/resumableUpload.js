import {
  ApiError,
  completeResumableUpload,
  getUploadStatus,
  initializeResumableUpload,
  requestS3PartUrls,
  uploadChunkBinary,
  uploadPartToPresignedUrl,
} from "../api/uploadsApi.js";
import { hashBlob } from "./sha256.js";

// Matches server/src/constants/chunkSize.js (64 MiB).
export const DEFAULT_CHUNK_SIZE = 1024 * 1024 * 64;
export const S3_PART_CONCURRENCY = 4;
export const S3_URL_BATCH_SIZE = 16;

const STORAGE_KEY = "karna-resumable-session";
const MAX_CHUNK_RETRIES = 3;
const MAX_VERIFY_RETRIES = 2;
const POLL_INTERVAL_MS = 500;

export function getPartByteRange(partNumber, fileSize, chunkSize) {
  const start = (partNumber - 1) * chunkSize;
  const end = Math.min(fileSize, start + chunkSize);
  return { start, end, size: Math.max(0, end - start) };
}

export function sumPartBytes(partNumbers, fileSize, chunkSize) {
  if (!Array.isArray(partNumbers) || !fileSize || !chunkSize) return 0;
  let total = 0;
  for (const partNumber of partNumbers) {
    total += getPartByteRange(partNumber, fileSize, chunkSize).size;
  }
  return total;
}

export function calculateTotalChunks(fileSize, chunkSize = DEFAULT_CHUNK_SIZE) {
  if (!Number.isFinite(fileSize) || fileSize <= 0 || chunkSize <= 0) return 0;
  return Math.ceil(fileSize / chunkSize);
}

export function getChunkByteRange(chunkNumber, fileSize, chunkSize) {
  const start = chunkNumber * chunkSize;
  const end = Math.min(fileSize, start + chunkSize);
  return { start, end, size: Math.max(0, end - start) };
}

export function sumChunkBytes(chunkNumbers, fileSize, chunkSize) {
  if (!Array.isArray(chunkNumbers) || !fileSize || !chunkSize) return 0;
  let total = 0;
  for (const chunkNumber of chunkNumbers) {
    total += getChunkByteRange(chunkNumber, fileSize, chunkSize).size;
  }
  return total;
}

export function generateIdempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // RFC 4122 v4 fallback for non-secure contexts
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function saveResumableSession(session) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadResumableSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearResumableSession() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function doesFileMatchSession(file, session) {
  if (!file || !session) return false;
  return (
    file.name === session.fileName &&
    file.size === session.fileSize &&
    file.lastModified === session.lastModified
  );
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildProgressSnapshot({
  phase,
  uploadId = null,
  fileName,
  fileSize,
  chunkSize,
  totalChunks,
  statusPayload = null,
  extraPendingChunks = [],
  hashProgress = 0,
  activeChunk = null,
  activeChunkStreamPercent = 0,
  detail = "",
}) {
  const uploadedChunks = statusPayload?.uploadedChunks || [];
  const uploadingChunks = statusPayload?.uploadingChunks || [];
  const backendPending = statusPayload?.pendingVerificationChunks || [];

  const uploadedSet = new Set(uploadedChunks);
  const pendingSet = new Set(backendPending);
  for (const ch of extraPendingChunks) {
    if (!uploadedSet.has(ch)) {
      pendingSet.add(ch);
    }
  }
  const pendingVerificationChunks = [...pendingSet].sort((a, b) => a - b);

  const missingChunks = statusPayload?.missingChunks
    ? statusPayload.missingChunks.filter((ch) => !uploadedSet.has(ch) && !pendingSet.has(ch))
    : [];

  const verifiedBytes = sumChunkBytes(uploadedChunks, fileSize, chunkSize);
  const pendingBytes = sumChunkBytes(pendingVerificationChunks, fileSize, chunkSize);
  const acceptedBytes = Math.min(fileSize, verifiedBytes + pendingBytes);

  return {
    phase,
    uploadId,
    backendStatus: statusPayload?.status || null,
    fileName,
    fileSize,
    chunkSize,
    totalChunks,
    uploadedChunks,
    uploadingChunks,
    pendingVerificationChunks,
    missingChunks,
    verifiedBytes,
    acceptedBytes,
    verifiedPercent: fileSize > 0 ? Math.round((verifiedBytes / fileSize) * 100) : 0,
    acceptedPercent: fileSize > 0 ? Math.round((acceptedBytes / fileSize) * 100) : 0,
    hashProgress,
    activeChunk,
    activeChunkStreamPercent,
    detail,
  };
}

function buildS3ProgressSnapshot({
  phase,
  uploadId = null,
  fileName,
  fileSize,
  chunkSize,
  totalParts,
  uploadStatus = null,
  uploadedParts = [],
  missingParts = [],
  inFlightBytes = 0,
  hashProgress = 0,
  detail = "",
}) {
  const uploadedSet = new Set(uploadedParts);
  const uploadedBytes = sumPartBytes(Array.from(uploadedSet), fileSize, chunkSize);
  const acceptedBytes = Math.min(fileSize, uploadedBytes + inFlightBytes);
  const verifiedBytes = uploadStatus === "AVAILABLE" ? fileSize : uploadedBytes;

  return {
    phase,
    uploadId,
    storageProvider: "s3",
    backendStatus: uploadStatus,
    fileName,
    fileSize,
    chunkSize,
    totalChunks: totalParts,
    totalParts,
    uploadedChunks: Array.from(uploadedSet).sort((a, b) => a - b),
    uploadedParts: Array.from(uploadedSet).sort((a, b) => a - b),
    uploadingChunks: [],
    pendingVerificationChunks: [],
    missingChunks: missingParts,
    missingParts,
    verifiedBytes,
    acceptedBytes,
    verifiedPercent: fileSize > 0 ? Math.round((verifiedBytes / fileSize) * 100) : 0,
    acceptedPercent: fileSize > 0 ? Math.round((acceptedBytes / fileSize) * 100) : 0,
    hashProgress,
    detail,
  };
}

/**
 * Queries the backend's upload-status endpoint for a saved upload session on reload.
 */
export async function inspectSavedUpload(savedSession, { signal } = {}) {
  const statusPayload = await getUploadStatus(savedSession.uploadId, { signal });
  if (statusPayload.storageProvider === "s3" || savedSession.storageProvider === "s3") {
    const totalParts = statusPayload.totalParts || savedSession.totalParts || savedSession.totalChunks;
    const uploadedParts = statusPayload.uploadedParts || [];
    const missingParts = statusPayload.missingParts || [];
    const uploadStatus = statusPayload.uploadStatus;
    return buildS3ProgressSnapshot({
      phase:
        statusPayload.status === "completed" || uploadStatus === "AVAILABLE"
          ? "complete"
          : statusPayload.status === "failed" ||
              statusPayload.status === "aborted" ||
              statusPayload.status === "storage_missing" ||
              uploadStatus === "FAILED" ||
              uploadStatus === "ABORTED"
            ? "error"
            : "paused",
      uploadId: savedSession.uploadId,
      fileName: savedSession.fileName,
      fileSize: savedSession.fileSize,
      chunkSize: statusPayload.chunkSize || savedSession.chunkSize || DEFAULT_CHUNK_SIZE,
      totalParts,
      uploadStatus,
      uploadedParts,
      missingParts,
      detail:
        statusPayload.status === "completed" || uploadStatus === "AVAILABLE"
          ? "Upload verified and completed."
          : missingParts.length > 0
            ? `Select "${savedSession.fileName}" to resume ${missingParts.length} remaining part(s).`
            : "All parts uploaded; verifying file integrity.",
    });
  }

  return buildProgressSnapshot({
    phase:
      statusPayload.status === "completed"
        ? "complete"
        : statusPayload.status === "failed" || statusPayload.status === "storage_missing"
          ? "error"
          : "paused",
    uploadId: savedSession.uploadId,
    fileName: savedSession.fileName,
    fileSize: savedSession.fileSize,
    chunkSize: savedSession.chunkSize || DEFAULT_CHUNK_SIZE,
    totalChunks: statusPayload.totalChunks || savedSession.totalChunks,
    statusPayload,
    detail:
      statusPayload.status === "completed"
        ? "Upload verified and completed."
        : statusPayload.missingChunks?.length > 0
          ? `Select "${savedSession.fileName}" to resume ${statusPayload.missingChunks.length} remaining chunk(s).`
          : "All chunks uploaded; awaiting verification or completion.",
  });
}

function isRetryableChunkError(error) {
  if (error?.name === "AbortError") return false;
  if (error instanceof ApiError) {
    return error.status === 0 || error.status >= 500 || error.status === 409;
  }
  return true;
}

async function executeS3MultipartUpload({
  file,
  session,
  onProgress,
  signal,
  concurrency = S3_PART_CONCURRENCY,
  batchSize = S3_URL_BATCH_SIZE,
}) {
  const uploadId = session.uploadId;
  const chunkSize = session.chunkSize || DEFAULT_CHUNK_SIZE;
  const totalParts = session.totalParts || calculateTotalChunks(file.size, chunkSize);

  const completedETags = new Map();
  let completeRetries = 0;

  while (true) {
    if (signal?.aborted) {
      throw new DOMException("Upload paused", "AbortError");
    }

    const statusPayload = await getUploadStatus(uploadId, { signal });
    const uploadStatus = statusPayload.uploadStatus;
    const uploadedParts = statusPayload.uploadedParts || [];
    const missingParts = statusPayload.missingParts || [];

    if (statusPayload.status === "completed" || uploadStatus === "AVAILABLE") {
      clearResumableSession();
      const snap = buildS3ProgressSnapshot({
        phase: "complete",
        uploadId,
        fileName: file.name,
        fileSize: file.size,
        chunkSize,
        totalParts,
        uploadStatus: "AVAILABLE",
        uploadedParts: Array.from({ length: totalParts }, (_, i) => i + 1),
        missingParts: [],
        detail: "Upload verified and completed.",
      });
      onProgress(snap);
      return { uploadId, status: "completed", storageProvider: "s3", snapshot: snap };
    }

    if (
      statusPayload.status === "failed" ||
      statusPayload.status === "aborted" ||
      statusPayload.status === "storage_missing" ||
      uploadStatus === "FAILED" ||
      uploadStatus === "ABORTED"
    ) {
      clearResumableSession();
      throw new ApiError(
        uploadStatus === "ABORTED" ? "Upload was aborted." : "Upload failed on the server.",
        410,
      );
    }

    if (uploadStatus === "COMPLETING" || uploadStatus === "PENDING_VERIFICATION") {
      onProgress(
        buildS3ProgressSnapshot({
          phase: uploadStatus === "COMPLETING" ? "assembling" : "verifying",
          uploadId,
          fileName: file.name,
          fileSize: file.size,
          chunkSize,
          totalParts,
          uploadStatus,
          uploadedParts,
          missingParts: [],
          detail:
            uploadStatus === "COMPLETING"
              ? "Finalizing S3 multipart upload…"
              : "Verifying whole-file SHA-256 integrity on server…",
        }),
      );
      await sleep(POLL_INTERVAL_MS, signal);
      continue;
    }

    if (missingParts.length > 0) {
      const localUploaded = new Set(uploadedParts);
      const inFlightBytesByPart = new Map();

      const emitUploadingProgress = (detail) => {
        let inFlightBytes = 0;
        for (const bytes of inFlightBytesByPart.values()) {
          inFlightBytes += bytes;
        }
        onProgress(
          buildS3ProgressSnapshot({
            phase: "uploading",
            uploadId,
            fileName: file.name,
            fileSize: file.size,
            chunkSize,
            totalParts,
            uploadStatus: "UPLOADING",
            uploadedParts: Array.from(localUploaded),
            missingParts: missingParts.filter((p) => !localUploaded.has(p)),
            inFlightBytes,
            detail,
          }),
        );
      };

      for (let offset = 0; offset < missingParts.length; offset += batchSize) {
        if (signal?.aborted) {
          throw new DOMException("Upload paused", "AbortError");
        }

        const batchNumbers = missingParts.slice(offset, offset + batchSize);
        const urlBatch = await requestS3PartUrls(uploadId, batchNumbers, { signal });

        for (const already of urlBatch.alreadyUploadedParts || []) {
          localUploaded.add(already);
        }

        const workItems = [...(urlBatch.urls || [])];
        if (workItems.length === 0) {
          emitUploadingProgress(`Verified ${localUploaded.size}/${totalParts} parts in S3…`);
          continue;
        }

        const batchController = new AbortController();
        const onOuterAbort = () => batchController.abort();
        signal?.addEventListener("abort", onOuterAbort, { once: true });

        let cursor = 0;
        let firstFatalError = null;
        const workerCount = Math.min(concurrency, workItems.length);

        const uploadOnePart = async (item) => {
          const { partNumber } = item;
          let currentUrl = item.url;
          let attempt = 0;

          while (true) {
            if (batchController.signal.aborted) {
              throw new DOMException("Part upload aborted", "AbortError");
            }
            attempt += 1;
            const { start, end } = getPartByteRange(partNumber, file.size, chunkSize);
            const partBlob = file.slice(start, end);

            try {
              inFlightBytesByPart.set(partNumber, 0);
              emitUploadingProgress(
                `Uploading part ${partNumber} of ${totalParts} directly to S3…`,
              );

              const { eTag } = await uploadPartToPresignedUrl({
                url: currentUrl,
                partBlob,
                partNumber,
                signal: batchController.signal,
                onStreamProgress: (loaded) => {
                  inFlightBytesByPart.set(partNumber, loaded);
                  emitUploadingProgress(
                    `Uploading ${localUploaded.size}/${totalParts} parts to S3…`,
                  );
                },
              });

              inFlightBytesByPart.delete(partNumber);
              if (eTag) completedETags.set(partNumber, eTag);
              localUploaded.add(partNumber);
              emitUploadingProgress(
                `Uploaded ${localUploaded.size} of ${totalParts} parts to S3.`,
              );
              return;
            } catch (error) {
              inFlightBytesByPart.delete(partNumber);
              if (error.name === "AbortError") {
                throw error;
              }

              if (error instanceof ApiError && (error.status === 410 || error.status === 404)) {
                if (!signal?.aborted) {
                  clearResumableSession();
                }
                if (!firstFatalError) {
                  firstFatalError = error;
                }
                batchController.abort();
                throw error;
              }

              const isExpiredUrl =
                error instanceof ApiError && error.payload?.isExpiredUrl === true;

              if (attempt >= MAX_CHUNK_RETRIES || (!isExpiredUrl && !isRetryableChunkError(error))) {
                if (!firstFatalError) {
                  firstFatalError = error;
                }
                batchController.abort();
                throw error;
              }

              if (isExpiredUrl) {
                const refreshed = await requestS3PartUrls(uploadId, [partNumber], {
                  signal: batchController.signal,
                });
                if (refreshed.alreadyUploadedParts?.includes(partNumber)) {
                  localUploaded.add(partNumber);
                  return;
                }
                const freshItem = refreshed.urls?.find((u) => u.partNumber === partNumber);
                if (!freshItem?.url) {
                  if (!firstFatalError) {
                    firstFatalError = error;
                  }
                  batchController.abort();
                  throw error;
                }
                currentUrl = freshItem.url;
              }

              await sleep(Math.min(4000, 1000 * 2 ** (attempt - 1)), batchController.signal);
            }
          }
        };

        const workers = Array.from({ length: workerCount }, async () => {
          while (true) {
            if (batchController.signal.aborted) {
              return;
            }
            const index = cursor;
            cursor += 1;
            if (index >= workItems.length) return;
            await uploadOnePart(workItems[index]);
          }
        });

        try {
          const settled = await Promise.allSettled(workers);
          if (signal?.aborted) {
            throw new DOMException("Upload paused", "AbortError");
          }
          if (firstFatalError) {
            throw firstFatalError;
          }
          const unexpectedRejection = settled.find(
            (r) => r.status === "rejected" && r.reason?.name !== "AbortError",
          );
          if (unexpectedRejection) {
            throw unexpectedRejection.reason;
          }
        } finally {
          signal?.removeEventListener("abort", onOuterAbort);
        }
      }

      continue;
    }

    // All parts are present in S3 ListParts -> complete multipart upload.
    onProgress(
      buildS3ProgressSnapshot({
        phase: "assembling",
        uploadId,
        fileName: file.name,
        fileSize: file.size,
        chunkSize,
        totalParts,
        uploadStatus: "COMPLETING",
        uploadedParts,
        missingParts: [],
        detail: "Completing S3 multipart upload…",
      }),
    );

    try {
      await completeResumableUpload(uploadId, { signal });
    } catch (error) {
      if (error.name === "AbortError") throw error;

      if (error instanceof ApiError && error.status === 409) {
        completeRetries += 1;
        if (completeRetries > MAX_CHUNK_RETRIES + MAX_VERIFY_RETRIES) {
          throw error;
        }
        await sleep(POLL_INTERVAL_MS, signal);
        continue;
      }

      if (error instanceof ApiError && (error.status === 410 || error.status === 422 || error.status === 404)) {
        clearResumableSession();
      }
      throw error;
    }
  }
}

/**
 * Runs or resumes a chunked/multipart upload from initialization through chunk/part upload,
 * verification polling, and final completion.
 */
export async function executeResumableUpload({
  file,
  savedSession = null,
  onProgress,
  onSessionInitialized = null,
  initSignal = undefined,
  signal,
}) {
  if (!file) {
    throw new Error("Choose a file before uploading.");
  }
  if (file.size <= 0) {
    throw new Error("Resumable upload requires a non-empty file. Switch to Standard upload for 0-byte files.");
  }

  let chunkSize = savedSession?.chunkSize || DEFAULT_CHUNK_SIZE;
  let totalChunks = calculateTotalChunks(file.size, chunkSize);
  const mimeType = file.type || null;

  let expectedHash = savedSession && doesFileMatchSession(file, savedSession)
    ? savedSession.expectedHash
    : null;

  if (!expectedHash) {
    onProgress(
      buildProgressSnapshot({
        phase: "hashing",
        fileName: file.name,
        fileSize: file.size,
        chunkSize,
        totalChunks,
        hashProgress: 0,
        detail: "Calculating SHA-256 checksum without loading file into memory…",
      }),
    );

    expectedHash = await hashBlob(file, {
      signal,
      onProgress: (done, total) => {
        onProgress(
          buildProgressSnapshot({
            phase: "hashing",
            fileName: file.name,
            fileSize: file.size,
            chunkSize,
            totalChunks,
            hashProgress: total > 0 ? Math.round((done / total) * 100) : 100,
            detail: "Calculating SHA-256 checksum…",
          }),
        );
      },
    });
  }

  const canReuseSaved =
    savedSession &&
    savedSession.fileName === file.name &&
    savedSession.fileSize === file.size &&
    savedSession.expectedHash === expectedHash;

  const idempotencyKey = canReuseSaved && savedSession.idempotencyKey
    ? savedSession.idempotencyKey
    : generateIdempotencyKey();

  onProgress(
    buildProgressSnapshot({
      phase: "initializing",
      uploadId: canReuseSaved ? savedSession.uploadId : null,
      fileName: file.name,
      fileSize: file.size,
      chunkSize,
      totalChunks,
      detail: canReuseSaved ? "Restoring upload session…" : "Initializing resumable upload session…",
    }),
  );

  const session = await initializeResumableUpload({
    idempotencyKey,
    fileName: file.name,
    mimeType,
    expectedSize: file.size,
    expectedHash,
    signal: initSignal === undefined ? signal : initSignal,
  });

  onSessionInitialized?.(session);

  const uploadId = session.uploadId;
  const storageProvider = session.storageProvider || "local";
  chunkSize = session.chunkSize || DEFAULT_CHUNK_SIZE;
  totalChunks =
    storageProvider === "s3"
      ? session.totalParts || calculateTotalChunks(file.size, chunkSize)
      : session.totalChunks || calculateTotalChunks(file.size, chunkSize);

  const persisted = {
    uploadId,
    storageProvider,
    idempotencyKey,
    fileName: file.name,
    fileSize: file.size,
    lastModified: file.lastModified,
    mimeType,
    expectedHash,
    chunkSize,
    totalChunks,
    totalParts: storageProvider === "s3" ? totalChunks : undefined,
    updatedAt: Date.now(),
  };
  saveResumableSession(persisted);

  if (signal?.aborted) {
    throw new DOMException("Upload paused", "AbortError");
  }

  if (session.status === "completed" || session.uploadStatus === "AVAILABLE") {
    clearResumableSession();
    const finalStatus = await getUploadStatus(uploadId, { signal }).catch(() => ({
      status: "completed",
      uploadStatus: "AVAILABLE",
      storageProvider,
      totalChunks,
      totalParts: totalChunks,
      uploadedChunks: Array.from({ length: totalChunks }, (_, i) => i),
      uploadedParts: Array.from({ length: totalChunks }, (_, i) => i + 1),
      uploadingChunks: [],
      pendingVerificationChunks: [],
      missingChunks: [],
      missingParts: [],
    }));
    const snap =
      storageProvider === "s3"
        ? buildS3ProgressSnapshot({
            phase: "complete",
            uploadId,
            fileName: file.name,
            fileSize: file.size,
            chunkSize,
            totalParts: totalChunks,
            uploadStatus: "AVAILABLE",
            uploadedParts: finalStatus.uploadedParts || Array.from({ length: totalChunks }, (_, i) => i + 1),
            missingParts: [],
            detail: "Upload verified and completed.",
          })
        : buildProgressSnapshot({
            phase: "complete",
            uploadId,
            fileName: file.name,
            fileSize: file.size,
            chunkSize,
            totalChunks,
            statusPayload: finalStatus,
            detail: "Upload verified and completed.",
          });
    onProgress(snap);
    return { uploadId, status: "completed", storageProvider, snapshot: snap };
  }

  if (
    session.status === "failed" ||
    session.status === "aborted" ||
    session.status === "storage_missing" ||
    session.uploadStatus === "FAILED" ||
    session.uploadStatus === "ABORTED"
  ) {
    clearResumableSession();
    throw new ApiError("This upload has failed or was aborted and cannot be resumed.", 410);
  }

  if (storageProvider === "s3") {
    return executeS3MultipartUpload({
      file,
      session,
      onProgress,
      signal,
    });
  }

  const verificationRejections = new Map();
  let assemblyRetries = 0;

  while (true) {
    if (signal?.aborted) {
      throw new DOMException("Upload paused", "AbortError");
    }

    let statusPayload = await getUploadStatus(uploadId, { signal });

    if (statusPayload.status === "completed") {
      clearResumableSession();
      const snap = buildProgressSnapshot({
        phase: "complete",
        uploadId,
        fileName: file.name,
        fileSize: file.size,
        chunkSize,
        totalChunks,
        statusPayload,
        detail: "Upload verified and completed.",
      });
      onProgress(snap);
      return { uploadId, status: "completed", snapshot: snap };
    }

    if (statusPayload.status === "failed" || statusPayload.status === "storage_missing") {
      clearResumableSession();
      throw new ApiError("Upload failed on the server.", 410);
    }

    if (statusPayload.status === "assembling") {
      onProgress(
        buildProgressSnapshot({
          phase: "assembling",
          uploadId,
          fileName: file.name,
          fileSize: file.size,
          chunkSize,
          totalChunks,
          statusPayload,
          detail: "Assembling and verifying final file…",
        }),
      );
      await sleep(POLL_INTERVAL_MS, signal);
      continue;
    }

    // Upload only the missing chunks reported by the backend.
    if (statusPayload.missingChunks.length > 0) {
      const acceptedThisPass = [];

      for (const chunkNumber of statusPayload.missingChunks) {
        if (signal?.aborted) {
          throw new DOMException("Upload paused", "AbortError");
        }

        const priorRejects = verificationRejections.get(chunkNumber) || 0;
        if (priorRejects > MAX_VERIFY_RETRIES) {
          throw new ApiError(
            `Chunk ${chunkNumber + 1} of ${totalChunks} failed server verification repeatedly.`,
            422,
          );
        }

        const { start, end } = getChunkByteRange(chunkNumber, file.size, chunkSize);
        const chunkBlob = file.slice(start, end);

        onProgress(
          buildProgressSnapshot({
            phase: "uploading",
            uploadId,
            fileName: file.name,
            fileSize: file.size,
            chunkSize,
            totalChunks,
            statusPayload,
            extraPendingChunks: acceptedThisPass,
            activeChunk: chunkNumber,
            detail: `Preparing chunk ${chunkNumber + 1} of ${totalChunks}…`,
          }),
        );

        const chunkHash = await hashBlob(chunkBlob, { signal });

        let attempt = 0;
        let chunkHandled = false;

        while (!chunkHandled) {
          attempt += 1;
          try {
            onProgress(
              buildProgressSnapshot({
                phase: "uploading",
                uploadId,
                fileName: file.name,
                fileSize: file.size,
                chunkSize,
                totalChunks,
                statusPayload,
                extraPendingChunks: acceptedThisPass,
                activeChunk: chunkNumber,
                activeChunkStreamPercent: 0,
                detail:
                  attempt > 1
                    ? `Retrying chunk ${chunkNumber + 1} of ${totalChunks} (attempt ${attempt}/${MAX_CHUNK_RETRIES})…`
                    : `Uploading chunk ${chunkNumber + 1} of ${totalChunks}…`,
              }),
            );

            await uploadChunkBinary({
              uploadId,
              chunkNumber,
              chunkBlob,
              chunkHash,
              signal,
              onStreamProgress: (loaded, total) => {
                onProgress(
                  buildProgressSnapshot({
                    phase: "uploading",
                    uploadId,
                    fileName: file.name,
                    fileSize: file.size,
                    chunkSize,
                    totalChunks,
                    statusPayload,
                    extraPendingChunks: acceptedThisPass,
                    activeChunk: chunkNumber,
                    activeChunkStreamPercent: total > 0 ? Math.round((loaded / total) * 100) : 0,
                    detail: `Uploading chunk ${chunkNumber + 1} of ${totalChunks}…`,
                  }),
                );
              },
            });

            acceptedThisPass.push(chunkNumber);
            chunkHandled = true;
          } catch (error) {
            if (error.name === "AbortError") throw error;

            // Terminal upload states cannot recover by retrying the chunk.
            if (error instanceof ApiError && (error.status === 410 || error.status === 404)) {
              clearResumableSession();
              throw error;
            }

            // Always inspect backend status before deciding to retry or skip.
            const freshStatus = await getUploadStatus(uploadId, { signal }).catch(() => null);
            if (freshStatus) {
              statusPayload = freshStatus;
              if (freshStatus.status === "completed") {
                clearResumableSession();
                const snap = buildProgressSnapshot({
                  phase: "complete",
                  uploadId,
                  fileName: file.name,
                  fileSize: file.size,
                  chunkSize,
                  totalChunks,
                  statusPayload: freshStatus,
                  detail: "Upload verified and completed.",
                });
                onProgress(snap);
                return { uploadId, status: "completed", snapshot: snap };
              }
              if (freshStatus.uploadedChunks.includes(chunkNumber)) {
                chunkHandled = true;
                break;
              }
              if (freshStatus.pendingVerificationChunks.includes(chunkNumber)) {
                acceptedThisPass.push(chunkNumber);
                chunkHandled = true;
                break;
              }
            }

            if (!isRetryableChunkError(error) || attempt >= MAX_CHUNK_RETRIES) {
              throw error;
            }

            await sleep(Math.min(4000, 1000 * 2 ** (attempt - 1)), signal);
          }
        }

        // Refresh backend status after each chunk so progress stays tied to server state.
        statusPayload = await getUploadStatus(uploadId, { signal });
        onProgress(
          buildProgressSnapshot({
            phase: "uploading",
            uploadId,
            fileName: file.name,
            fileSize: file.size,
            chunkSize,
            totalChunks,
            statusPayload,
            detail: `Chunk ${chunkNumber + 1} of ${totalChunks} accepted (pending verification).`,
          }),
        );
      }

      continue;
    }

    // Wait for all active or pending-verification chunks before calling /complete.
    if (
      statusPayload.pendingVerificationChunks.length > 0 ||
      statusPayload.uploadingChunks.length > 0
    ) {
      const previouslyPending = new Set(statusPayload.pendingVerificationChunks);
      onProgress(
        buildProgressSnapshot({
          phase: "verifying",
          uploadId,
          fileName: file.name,
          fileSize: file.size,
          chunkSize,
          totalChunks,
          statusPayload,
          detail: `Verifying ${statusPayload.pendingVerificationChunks.length + statusPayload.uploadingChunks.length} chunk(s) on server…`,
        }),
      );

      await sleep(POLL_INTERVAL_MS, signal);
      const nextStatus = await getUploadStatus(uploadId, { signal });

      // Detect chunks rejected by worker verification so we bound re-uploads.
      for (const ch of previouslyPending) {
        if (nextStatus.missingChunks.includes(ch)) {
          verificationRejections.set(ch, (verificationRejections.get(ch) || 0) + 1);
        }
      }
      continue;
    }

    // All chunks are recorded in upload_chunks -> safe to call /complete.
    onProgress(
      buildProgressSnapshot({
        phase: "assembling",
        uploadId,
        fileName: file.name,
        fileSize: file.size,
        chunkSize,
        totalChunks,
        statusPayload,
        detail: "Assembling chunks and verifying final file integrity…",
      }),
    );

    try {
      const result = await completeResumableUpload(uploadId, { signal });
      clearResumableSession();
      const finalStatus = await getUploadStatus(uploadId, { signal }).catch(() => ({
        ...statusPayload,
        status: result.status || "completed",
      }));
      const snap = buildProgressSnapshot({
        phase: "complete",
        uploadId,
        fileName: file.name,
        fileSize: file.size,
        chunkSize,
        totalChunks,
        statusPayload: finalStatus,
        detail: "Upload verified and completed.",
      });
      onProgress(snap);
      return { uploadId, status: "completed", snapshot: snap };
    } catch (error) {
      if (error.name === "AbortError") throw error;

      if (error instanceof ApiError && error.status === 409) {
        assemblyRetries += 1;
        if (assemblyRetries > MAX_CHUNK_RETRIES + MAX_VERIFY_RETRIES) {
          throw error;
        }
        const missing = error.payload?.missingChunks || [];
        for (const ch of missing) {
          verificationRejections.set(ch, (verificationRejections.get(ch) || 0) + 1);
        }
        await sleep(POLL_INTERVAL_MS, signal);
        continue;
      }

      if (error instanceof ApiError && (error.status === 410 || error.status === 422 || error.status === 404)) {
        clearResumableSession();
      }
      throw error;
    }
  }
}

/**
 * Completes a resumed upload when all chunks are already verified on the server
 * (no local file re-selection required).
 */
export async function finalizeVerifiedUpload(savedSession, { onProgress, signal } = {}) {
  const uploadId = savedSession.uploadId;
  const chunkSize = savedSession.chunkSize || DEFAULT_CHUNK_SIZE;
  const totalChunks =
    savedSession.totalParts || savedSession.totalChunks || calculateTotalChunks(savedSession.fileSize, chunkSize);

  while (true) {
    const statusPayload = await getUploadStatus(uploadId, { signal });
    const isS3 = statusPayload.storageProvider === "s3" || savedSession.storageProvider === "s3";

    if (statusPayload.status === "completed" || statusPayload.uploadStatus === "AVAILABLE") {
      clearResumableSession();
      const snap = isS3
        ? buildS3ProgressSnapshot({
            phase: "complete",
            uploadId,
            fileName: savedSession.fileName,
            fileSize: savedSession.fileSize,
            chunkSize,
            totalParts: totalChunks,
            uploadStatus: "AVAILABLE",
            uploadedParts: statusPayload.uploadedParts || [],
            missingParts: [],
            detail: "Upload verified and completed.",
          })
        : buildProgressSnapshot({
            phase: "complete",
            uploadId,
            fileName: savedSession.fileName,
            fileSize: savedSession.fileSize,
            chunkSize,
            totalChunks,
            statusPayload,
            detail: "Upload verified and completed.",
          });
      onProgress?.(snap);
      return { uploadId, status: "completed", snapshot: snap };
    }

    if (
      statusPayload.status === "failed" ||
      statusPayload.status === "aborted" ||
      statusPayload.status === "storage_missing" ||
      statusPayload.uploadStatus === "FAILED" ||
      statusPayload.uploadStatus === "ABORTED"
    ) {
      clearResumableSession();
      throw new ApiError("Upload failed or was aborted on the server.", 410);
    }

    if (isS3) {
      const missingParts = statusPayload.missingParts || [];
      if (missingParts.length > 0) {
        return { needsFile: true, snapshot: await inspectSavedUpload(savedSession, { signal }) };
      }

      if (
        statusPayload.uploadStatus === "COMPLETING" ||
        statusPayload.uploadStatus === "PENDING_VERIFICATION"
      ) {
        onProgress?.(
          buildS3ProgressSnapshot({
            phase: statusPayload.uploadStatus === "COMPLETING" ? "assembling" : "verifying",
            uploadId,
            fileName: savedSession.fileName,
            fileSize: savedSession.fileSize,
            chunkSize,
            totalParts: totalChunks,
            uploadStatus: statusPayload.uploadStatus,
            uploadedParts: statusPayload.uploadedParts || [],
            missingParts: [],
            detail:
              statusPayload.uploadStatus === "COMPLETING"
                ? "Finalizing S3 multipart upload…"
                : "Verifying whole-file SHA-256 integrity on server…",
          }),
        );
        await sleep(POLL_INTERVAL_MS, signal);
        continue;
      }

      onProgress?.(
        buildS3ProgressSnapshot({
          phase: "assembling",
          uploadId,
          fileName: savedSession.fileName,
          fileSize: savedSession.fileSize,
          chunkSize,
          totalParts: totalChunks,
          uploadStatus: "COMPLETING",
          uploadedParts: statusPayload.uploadedParts || [],
          missingParts: [],
          detail: "Completing S3 multipart upload…",
        }),
      );

      try {
        await completeResumableUpload(uploadId, { signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          await sleep(POLL_INTERVAL_MS, signal);
          continue;
        }
        if (error instanceof ApiError && (error.status === 410 || error.status === 422 || error.status === 404)) {
          clearResumableSession();
        }
        throw error;
      }
      continue;
    }

    if (statusPayload.missingChunks.length > 0) {
      return { needsFile: true, snapshot: await inspectSavedUpload(savedSession, { signal }) };
    }

    if (
      statusPayload.pendingVerificationChunks.length > 0 ||
      statusPayload.uploadingChunks.length > 0 ||
      statusPayload.status === "assembling"
    ) {
      onProgress?.(
        buildProgressSnapshot({
          phase: statusPayload.status === "assembling" ? "assembling" : "verifying",
          uploadId,
          fileName: savedSession.fileName,
          fileSize: savedSession.fileSize,
          chunkSize,
          totalChunks,
          statusPayload,
          detail:
            statusPayload.status === "assembling"
              ? "Assembling and verifying final file…"
              : "Waiting for server chunk verification…",
        }),
      );
      await sleep(POLL_INTERVAL_MS, signal);
      continue;
    }

    onProgress?.(
      buildProgressSnapshot({
        phase: "assembling",
        uploadId,
        fileName: savedSession.fileName,
        fileSize: savedSession.fileSize,
        chunkSize,
        totalChunks,
        statusPayload,
        detail: "Assembling chunks and verifying final file integrity…",
      }),
    );

    try {
      await completeResumableUpload(uploadId, { signal });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        await sleep(POLL_INTERVAL_MS, signal);
        continue;
      }
      if (error instanceof ApiError && (error.status === 410 || error.status === 422 || error.status === 404)) {
        clearResumableSession();
      }
      throw error;
    }
  }
}

