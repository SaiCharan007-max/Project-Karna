import { ApiError, completeResumableUpload } from "../api/uploadsApi.js";

// Matches server/src/constants/chunkSize.js (64 MiB).
export const DEFAULT_CHUNK_SIZE = 1024 * 1024 * 64;
export const MAX_CHUNK_RETRIES = 3;
export const MAX_VERIFY_RETRIES = 2;
export const POLL_INTERVAL_MS = 500;

export const STORAGE_KEY = "karna-resumable-session";

export function clearResumableSession() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function calculateTotalChunks(fileSize, chunkSize = DEFAULT_CHUNK_SIZE) {
  if (!Number.isFinite(fileSize) || fileSize <= 0 || chunkSize <= 0) return 0;
  return Math.ceil(fileSize / chunkSize);
}

export function getByteRange(index, base, fileSize, chunkSize) {
  const start = (index - base) * chunkSize;
  const end = Math.min(fileSize, start + chunkSize);
  return { start, end, size: Math.max(0, end - start) };
}

export function sumByteRanges(indices, base, fileSize, chunkSize) {
  if (!Array.isArray(indices) || !fileSize || !chunkSize) return 0;
  let total = 0;
  for (const index of indices) {
    total += getByteRange(index, base, fileSize, chunkSize).size;
  }
  return total;
}

export function sleep(ms, signal) {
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

export function isRetryableChunkError(error) {
  if (error?.name === "AbortError") return false;
  if (error instanceof ApiError) {
    return error.status === 0 || error.status >= 500 || error.status === 409;
  }
  return true;
}

export function isCompletedUploadStatus(payload) {
  return payload?.status === "completed" || payload?.uploadStatus === "AVAILABLE";
}

export function isTerminalUploadStatus(payload) {
  return (
    payload?.status === "failed" ||
    payload?.status === "aborted" ||
    payload?.status === "storage_missing" ||
    payload?.uploadStatus === "FAILED" ||
    payload?.uploadStatus === "ABORTED"
  );
}

export function buildUploadProgressSnapshot({
  storageProvider = "local",
  phase,
  uploadId = null,
  backendStatus = null,
  fileName,
  fileSize,
  chunkSize,
  totalCount,
  uploaded = [],
  uploading = [],
  pending = [],
  missing = [],
  verifiedBytes = 0,
  acceptedBytes = 0,
  hashProgress = 0,
  activeChunk = null,
  activeChunkStreamPercent = 0,
  detail = "",
}) {
  const base = {
    phase,
    uploadId,
    backendStatus,
    fileName,
    fileSize,
    chunkSize,
    totalChunks: totalCount,
    uploadedChunks: uploaded,
    uploadingChunks: uploading,
    pendingVerificationChunks: pending,
    missingChunks: missing,
    verifiedBytes,
    acceptedBytes,
    verifiedPercent: fileSize > 0 ? Math.round((verifiedBytes / fileSize) * 100) : 0,
    acceptedPercent: fileSize > 0 ? Math.round((acceptedBytes / fileSize) * 100) : 0,
    hashProgress,
    detail,
  };

  if (storageProvider === "s3") {
    return {
      ...base,
      storageProvider: "s3",
      totalParts: totalCount,
      uploadedParts: uploaded,
      missingParts: missing,
    };
  }

  return {
    ...base,
    activeChunk,
    activeChunkStreamPercent,
  };
}

/**
 * Calls `/complete` and normalizes 409 conflicts vs terminal 404/410/422 errors.
 * Returns `{ completed: true, result }` or `{ completed: false, conflictError }`.
 */
export async function attemptUploadCompletion(uploadId, { signal } = {}) {
  try {
    const result = await completeResumableUpload(uploadId, { signal });
    return { completed: true, result };
  } catch (error) {
    if (error.name === "AbortError") throw error;
    if (error instanceof ApiError && error.status === 409) {
      return { completed: false, conflictError: error };
    }
    if (
      error instanceof ApiError &&
      (error.status === 410 || error.status === 422 || error.status === 404)
    ) {
      clearResumableSession();
    }
    throw error;
  }
}
