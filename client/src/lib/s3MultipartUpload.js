import {
  ApiError,
  getUploadStatus,
  requestS3PartUrls,
  uploadPartToPresignedUrl,
} from "../api/uploadsApi.js";
import {
  DEFAULT_CHUNK_SIZE,
  MAX_CHUNK_RETRIES,
  MAX_VERIFY_RETRIES,
  POLL_INTERVAL_MS,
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

export const S3_PART_CONCURRENCY = 4;
export const S3_URL_BATCH_SIZE = 16;

export const getPartByteRange = (partNumber, fileSize, chunkSize) =>
  getByteRange(partNumber, 1, fileSize, chunkSize);

export const sumPartBytes = (partNumbers, fileSize, chunkSize) =>
  sumByteRanges(partNumbers, 1, fileSize, chunkSize);

export function buildS3ProgressSnapshot({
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
  const sortedUploaded = Array.from(new Set(uploadedParts)).sort((a, b) => a - b);
  const uploadedBytes = sumPartBytes(sortedUploaded, fileSize, chunkSize);

  return buildUploadProgressSnapshot({
    storageProvider: "s3",
    phase,
    uploadId,
    backendStatus: uploadStatus,
    fileName,
    fileSize,
    chunkSize,
    totalCount: totalParts,
    uploaded: sortedUploaded,
    missing: missingParts,
    verifiedBytes: uploadStatus === "AVAILABLE" ? fileSize : uploadedBytes,
    acceptedBytes: Math.min(fileSize, uploadedBytes + inFlightBytes),
    hashProgress,
    detail,
  });
}

/**
 * Runs a bounded pool of async workers over `workItems` with shared sibling cancellation.
 * If any worker sets `fatalError` and aborts `batchController`, sibling XHRs cancel without
 * masking `fatalError` or outer `signal` pause/cancellation.
 */
async function runBatchWithAbort({ workItems, concurrency, outerSignal, runItem }) {
  const batchController = new AbortController();
  const onOuterAbort = () => batchController.abort();
  outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

  let cursor = 0;
  let firstFatalError = null;
  const markFatal = (error) => {
    if (!firstFatalError) {
      firstFatalError = error;
    }
    batchController.abort();
  };

  const workerCount = Math.min(concurrency, workItems.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!batchController.signal.aborted) {
      const index = cursor;
      cursor += 1;
      if (index >= workItems.length) return;
      await runItem(workItems[index], batchController.signal, markFatal);
    }
  });

  try {
    const settled = await Promise.allSettled(workers);
    if (outerSignal?.aborted) {
      throw new DOMException("Upload paused", "AbortError");
    }
    if (firstFatalError) {
      throw firstFatalError;
    }
    const unexpected = settled.find(
      (r) => r.status === "rejected" && r.reason?.name !== "AbortError",
    );
    if (unexpected) {
      throw unexpected.reason;
    }
  } finally {
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

async function uploadS3PartWithRetry({
  file,
  uploadId,
  item,
  chunkSize,
  totalParts,
  localUploaded,
  inFlightBytesByPart,
  emitProgress,
  outerSignal,
  batchSignal,
  markFatal,
}) {
  const { partNumber } = item;
  let currentUrl = item.url;
  let attempt = 0;

  while (true) {
    if (batchSignal.aborted) {
      throw new DOMException("Part upload aborted", "AbortError");
    }
    attempt += 1;
    const { start, end } = getPartByteRange(partNumber, file.size, chunkSize);
    const partBlob = file.slice(start, end);

    try {
      inFlightBytesByPart.set(partNumber, 0);
      emitProgress(`Uploading part ${partNumber} of ${totalParts} directly to S3…`);

      await uploadPartToPresignedUrl({
        url: currentUrl,
        partBlob,
        partNumber,
        signal: batchSignal,
        onStreamProgress: (loaded) => {
          inFlightBytesByPart.set(partNumber, loaded);
          emitProgress(`Uploading ${localUploaded.size}/${totalParts} parts to S3…`);
        },
      });

      inFlightBytesByPart.delete(partNumber);
      localUploaded.add(partNumber);
      emitProgress(`Uploaded ${localUploaded.size} of ${totalParts} parts to S3.`);
      return;
    } catch (error) {
      inFlightBytesByPart.delete(partNumber);
      if (error.name === "AbortError") {
        throw error;
      }

      if (error instanceof ApiError && (error.status === 410 || error.status === 404)) {
        if (!outerSignal?.aborted) {
          clearResumableSession();
        }
        markFatal(error);
        throw error;
      }

      const isExpiredUrl = error instanceof ApiError && error.payload?.isExpiredUrl === true;
      if (attempt >= MAX_CHUNK_RETRIES || (!isExpiredUrl && !isRetryableChunkError(error))) {
        markFatal(error);
        throw error;
      }

      if (isExpiredUrl) {
        const refreshed = await requestS3PartUrls(uploadId, [partNumber], { signal: batchSignal });
        if (refreshed.alreadyUploadedParts?.includes(partNumber)) {
          localUploaded.add(partNumber);
          return;
        }
        const freshItem = refreshed.urls?.find((u) => u.partNumber === partNumber);
        if (!freshItem?.url) {
          markFatal(error);
          throw error;
        }
        currentUrl = freshItem.url;
      }

      await sleep(Math.min(4000, 1000 * 2 ** (attempt - 1)), batchSignal);
    }
  }
}

export async function executeS3MultipartUpload({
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

  let completeRetries = 0;

  while (true) {
    if (signal?.aborted) {
      throw new DOMException("Upload paused", "AbortError");
    }

    const statusPayload = await getUploadStatus(uploadId, { signal });
    const uploadStatus = statusPayload.uploadStatus;
    const uploadedParts = statusPayload.uploadedParts || [];
    const missingParts = statusPayload.missingParts || [];

    if (isCompletedUploadStatus(statusPayload)) {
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

    if (isTerminalUploadStatus(statusPayload)) {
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

      const emitProgress = (detail) => {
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
          emitProgress(`Verified ${localUploaded.size}/${totalParts} parts in S3…`);
          continue;
        }

        await runBatchWithAbort({
          workItems,
          concurrency,
          outerSignal: signal,
          runItem: (item, batchSignal, markFatal) =>
            uploadS3PartWithRetry({
              file,
              uploadId,
              item,
              chunkSize,
              totalParts,
              localUploaded,
              inFlightBytesByPart,
              emitProgress,
              outerSignal: signal,
              batchSignal,
              markFatal,
            }),
        });
      }

      continue;
    }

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

    const outcome = await attemptUploadCompletion(uploadId, { signal });
    if (!outcome.completed) {
      completeRetries += 1;
      if (completeRetries > MAX_CHUNK_RETRIES + MAX_VERIFY_RETRIES) {
        throw outcome.conflictError;
      }
      await sleep(POLL_INTERVAL_MS, signal);
    }
  }
}
