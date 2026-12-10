import {
  ApiError,
  completeResumableUpload,
  getUploadStatus,
  initializeResumableUpload,
  uploadChunkBinary,
} from "../api/uploadsApi.js";
import { hashBlob } from "./sha256.js";

// Matches server/src/constants/chunkSize.js (64 MiB).
export const DEFAULT_CHUNK_SIZE = 1024 * 1024 * 64;

const STORAGE_KEY = "karna-resumable-session";
const MAX_CHUNK_RETRIES = 3;
const MAX_VERIFY_RETRIES = 2;
const POLL_INTERVAL_MS = 500;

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

/**
 * Queries the backend's upload-status endpoint for a saved upload session on reload.
 */
export async function inspectSavedUpload(savedSession, { signal } = {}) {
  const statusPayload = await getUploadStatus(savedSession.uploadId, { signal });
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

/**
 * Runs or resumes a chunked upload from initialization through chunk upload,
 * worker verification polling, and final assembly completion.
 */
export async function executeResumableUpload({
  file,
  savedSession = null,
  onProgress,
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
    signal,
  });

  const uploadId = session.uploadId;
  chunkSize = session.chunkSize || DEFAULT_CHUNK_SIZE;
  totalChunks = session.totalChunks || calculateTotalChunks(file.size, chunkSize);

  const persisted = {
    uploadId,
    idempotencyKey,
    fileName: file.name,
    fileSize: file.size,
    lastModified: file.lastModified,
    mimeType,
    expectedHash,
    chunkSize,
    totalChunks,
    updatedAt: Date.now(),
  };
  saveResumableSession(persisted);

  if (session.status === "completed") {
    clearResumableSession();
    const finalStatus = await getUploadStatus(uploadId, { signal }).catch(() => ({
      status: "completed",
      totalChunks,
      uploadedChunks: Array.from({ length: totalChunks }, (_, i) => i),
      uploadingChunks: [],
      pendingVerificationChunks: [],
      missingChunks: [],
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
  }

  if (session.status === "failed" || session.status === "storage_missing") {
    clearResumableSession();
    throw new ApiError("This upload has failed and cannot be resumed.", 410);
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
  const totalChunks = savedSession.totalChunks || calculateTotalChunks(savedSession.fileSize, chunkSize);

  while (true) {
    const statusPayload = await getUploadStatus(uploadId, { signal });

    if (statusPayload.status === "completed") {
      clearResumableSession();
      const snap = buildProgressSnapshot({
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

    if (statusPayload.status === "failed" || statusPayload.status === "storage_missing") {
      clearResumableSession();
      throw new ApiError("Upload failed on the server.", 410);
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

