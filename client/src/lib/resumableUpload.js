import {
  ApiError,
  getUploadStatus,
  initializeResumableUpload,
  uploadChunkBinary,
} from "../api/uploadsApi.js";
import { hashBlob } from "./sha256.js";
import {
  S3_PART_CONCURRENCY,
  S3_URL_BATCH_SIZE,
  buildS3ProgressSnapshot,
  executeS3MultipartUpload,
  getPartByteRange,
  sumPartBytes,
} from "./s3MultipartUpload.js";
import {
  DEFAULT_CHUNK_SIZE,
  MAX_CHUNK_RETRIES,
  MAX_VERIFY_RETRIES,
  POLL_INTERVAL_MS,
  STORAGE_KEY,
  attemptUploadCompletion,
  buildUploadProgressSnapshot,
  calculateTotalChunks,
  clearResumableSession,
  getByteRange,
  isCompletedUploadStatus,
  isRetryableChunkError,
  isTerminalUploadStatus,
  sleep,
  sumByteRanges,
} from "./uploadCommon.js";

export {
  DEFAULT_CHUNK_SIZE,
  S3_PART_CONCURRENCY,
  S3_URL_BATCH_SIZE,
  calculateTotalChunks,
  clearResumableSession,
  getPartByteRange,
  sumPartBytes,
};

export const getChunkByteRange = (chunkNumber, fileSize, chunkSize) =>
  getByteRange(chunkNumber, 0, fileSize, chunkSize);

export const sumChunkBytes = (chunkNumbers, fileSize, chunkSize) =>
  sumByteRanges(chunkNumbers, 0, fileSize, chunkSize);

export function generateIdempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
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

export function doesFileMatchSession(file, session) {
  if (!file || !session) return false;
  return (
    file.name === session.fileName &&
    file.size === session.fileSize &&
    file.lastModified === session.lastModified
  );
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

  return buildUploadProgressSnapshot({
    storageProvider: "local",
    phase,
    uploadId,
    backendStatus: statusPayload?.status || null,
    fileName,
    fileSize,
    chunkSize,
    totalCount: totalChunks,
    uploaded: uploadedChunks,
    uploading: uploadingChunks,
    pending: pendingVerificationChunks,
    missing: missingChunks,
    verifiedBytes,
    acceptedBytes: Math.min(fileSize, verifiedBytes + pendingBytes),
    hashProgress,
    activeChunk,
    activeChunkStreamPercent,
    detail,
  });
}

function buildStatusSnapshot(sessionMeta, statusPayload, { phase, detail }) {
  const isS3 =
    statusPayload?.storageProvider === "s3" || sessionMeta?.storageProvider === "s3";
  const chunkSize = statusPayload?.chunkSize || sessionMeta.chunkSize || DEFAULT_CHUNK_SIZE;
  const totalCount = isS3
    ? statusPayload?.totalParts || sessionMeta.totalParts || sessionMeta.totalChunks
    : statusPayload?.totalChunks || sessionMeta.totalChunks;

  if (isS3) {
    const uploadedParts =
      phase === "complete"
        ? statusPayload?.uploadedParts?.length > 0
          ? statusPayload.uploadedParts
          : Array.from({ length: totalCount }, (_, i) => i + 1)
        : statusPayload?.uploadedParts || [];
    const missingParts =
      phase === "complete" || phase === "assembling" || phase === "verifying"
        ? []
        : statusPayload?.missingParts || [];

    return buildS3ProgressSnapshot({
      phase,
      uploadId: sessionMeta.uploadId,
      fileName: sessionMeta.fileName,
      fileSize: sessionMeta.fileSize,
      chunkSize,
      totalParts: totalCount,
      uploadStatus: phase === "complete" ? "AVAILABLE" : statusPayload?.uploadStatus || null,
      uploadedParts,
      missingParts,
      detail,
    });
  }

  return buildProgressSnapshot({
    phase,
    uploadId: sessionMeta.uploadId,
    fileName: sessionMeta.fileName,
    fileSize: sessionMeta.fileSize,
    chunkSize,
    totalChunks: totalCount,
    statusPayload,
    detail,
  });
}

/**
 * Queries the backend's upload-status endpoint for a saved upload session on reload.
 */
export async function inspectSavedUpload(savedSession, { signal } = {}) {
  const statusPayload = await getUploadStatus(savedSession.uploadId, { signal });
  const isS3 = statusPayload.storageProvider === "s3" || savedSession.storageProvider === "s3";
  const completed = isCompletedUploadStatus(statusPayload);
  const failed = isTerminalUploadStatus(statusPayload);
  const phase = completed ? "complete" : failed ? "error" : "paused";

  const missingCount = isS3
    ? (statusPayload.missingParts || []).length
    : statusPayload.missingChunks?.length || 0;
  const unitWord = isS3 ? "part" : "chunk";

  const detail = completed
    ? "Upload verified and completed."
    : missingCount > 0
      ? `Select "${savedSession.fileName}" to resume ${missingCount} remaining ${unitWord}(s).`
      : isS3
        ? "All parts uploaded; verifying file integrity."
        : "All chunks uploaded; awaiting verification or completion.";

  return buildStatusSnapshot(savedSession, statusPayload, { phase, detail });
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

  let expectedHash =
    savedSession && doesFileMatchSession(file, savedSession) ? savedSession.expectedHash : null;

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

  const idempotencyKey =
    canReuseSaved && savedSession.idempotencyKey ? savedSession.idempotencyKey : generateIdempotencyKey();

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

  const sessionMeta = {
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
  saveResumableSession(sessionMeta);

  if (signal?.aborted) {
    throw new DOMException("Upload paused", "AbortError");
  }

  if (isCompletedUploadStatus(session)) {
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
    const snap = buildStatusSnapshot(sessionMeta, finalStatus, {
      phase: "complete",
      detail: "Upload verified and completed.",
    });
    onProgress(snap);
    return { uploadId, status: "completed", storageProvider, snapshot: snap };
  }

  if (isTerminalUploadStatus(session)) {
    clearResumableSession();
    throw new ApiError("This upload has failed or was aborted and cannot be resumed.", 410);
  }

  if (storageProvider === "s3") {
    return executeS3MultipartUpload({ file, session, onProgress, signal });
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
      const snap = buildStatusSnapshot(sessionMeta, statusPayload, {
        phase: "complete",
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

    if (statusPayload.missingChunks.length > 0) {
      const acceptedThisPass = [];

      for (const chunkNumber of statusPayload.missingChunks) {
        if (signal?.aborted) {
          throw new DOMException("Upload paused", "AbortError");
        }

        if ((verificationRejections.get(chunkNumber) || 0) > MAX_VERIFY_RETRIES) {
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
            if (error instanceof ApiError && (error.status === 410 || error.status === 404)) {
              clearResumableSession();
              throw error;
            }

            const freshStatus = await getUploadStatus(uploadId, { signal }).catch(() => null);
            if (freshStatus) {
              statusPayload = freshStatus;
              if (freshStatus.status === "completed") {
                clearResumableSession();
                const snap = buildStatusSnapshot(sessionMeta, freshStatus, {
                  phase: "complete",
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
      for (const ch of previouslyPending) {
        if (nextStatus.missingChunks.includes(ch)) {
          verificationRejections.set(ch, (verificationRejections.get(ch) || 0) + 1);
        }
      }
      continue;
    }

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

    const outcome = await attemptUploadCompletion(uploadId, { signal });
    if (outcome.completed) {
      clearResumableSession();
      const finalStatus = await getUploadStatus(uploadId, { signal }).catch(() => ({
        ...statusPayload,
        status: outcome.result.status || "completed",
      }));
      const snap = buildStatusSnapshot(sessionMeta, finalStatus, {
        phase: "complete",
        detail: "Upload verified and completed.",
      });
      onProgress(snap);
      return { uploadId, status: "completed", snapshot: snap };
    }

    assemblyRetries += 1;
    if (assemblyRetries > MAX_CHUNK_RETRIES + MAX_VERIFY_RETRIES) {
      throw outcome.conflictError;
    }
    for (const ch of outcome.conflictError.payload?.missingChunks || []) {
      verificationRejections.set(ch, (verificationRejections.get(ch) || 0) + 1);
    }
    await sleep(POLL_INTERVAL_MS, signal);
  }
}

/**
 * Completes a resumed upload when all chunks are already verified on the server
 * (no local file re-selection required).
 */
export async function finalizeVerifiedUpload(savedSession, { onProgress, signal } = {}) {
  const uploadId = savedSession.uploadId;

  while (true) {
    const statusPayload = await getUploadStatus(uploadId, { signal });
    const isS3 = statusPayload.storageProvider === "s3" || savedSession.storageProvider === "s3";

    if (isCompletedUploadStatus(statusPayload)) {
      clearResumableSession();
      const snap = buildStatusSnapshot(savedSession, statusPayload, {
        phase: "complete",
        detail: "Upload verified and completed.",
      });
      onProgress?.(snap);
      return { uploadId, status: "completed", snapshot: snap };
    }

    if (isTerminalUploadStatus(statusPayload)) {
      clearResumableSession();
      throw new ApiError("Upload failed or was aborted on the server.", 410);
    }

    const hasMissing = isS3
      ? (statusPayload.missingParts || []).length > 0
      : statusPayload.missingChunks.length > 0;
    if (hasMissing) {
      return { needsFile: true, snapshot: await inspectSavedUpload(savedSession, { signal }) };
    }

    const isWaitingOnServer = isS3
      ? statusPayload.uploadStatus === "COMPLETING" || statusPayload.uploadStatus === "PENDING_VERIFICATION"
      : statusPayload.pendingVerificationChunks.length > 0 ||
        statusPayload.uploadingChunks.length > 0 ||
        statusPayload.status === "assembling";

    if (isWaitingOnServer) {
      const isAssembling = isS3
        ? statusPayload.uploadStatus === "COMPLETING"
        : statusPayload.status === "assembling";
      onProgress?.(
        buildStatusSnapshot(savedSession, statusPayload, {
          phase: isAssembling ? "assembling" : "verifying",
          detail: isS3
            ? isAssembling
              ? "Finalizing S3 multipart upload…"
              : "Verifying whole-file SHA-256 integrity on server…"
            : isAssembling
              ? "Assembling and verifying final file…"
              : "Waiting for server chunk verification…",
        }),
      );
      await sleep(POLL_INTERVAL_MS, signal);
      continue;
    }

    onProgress?.(
      buildStatusSnapshot(
        savedSession,
        isS3 ? { ...statusPayload, uploadStatus: "COMPLETING" } : statusPayload,
        {
          phase: "assembling",
          detail: isS3
            ? "Completing S3 multipart upload…"
            : "Assembling chunks and verifying final file integrity…",
        },
      ),
    );

    const outcome = await attemptUploadCompletion(uploadId, { signal });
    if (!outcome.completed) {
      await sleep(POLL_INTERVAL_MS, signal);
    }
  }
}
