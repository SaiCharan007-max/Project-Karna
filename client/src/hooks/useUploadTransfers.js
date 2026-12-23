import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  abortS3Upload,
  deleteFile,
  getUploadConfig,
  uploadStandardFile,
} from "../api/uploadsApi.js";
import {
  DEFAULT_CHUNK_SIZE,
  calculateTotalChunks,
  clearResumableSession,
  doesFileMatchSession,
  executeResumableUpload,
  finalizeVerifiedUpload,
  generateIdempotencyKey,
  inspectSavedUpload,
  loadResumableSession,
} from "../lib/resumableUpload.js";
import { isActiveTransferPhase } from "../lib/formatters.js";
import { hashBlob } from "../lib/sha256.js";

function snapshotToTransferPatch(snap, extra = {}) {
  return {
    phase: snap.phase,
    totalChunks: snap.totalChunks,
    uploadedChunks: snap.uploadedChunks,
    verifiedBytes: snap.verifiedBytes,
    acceptedBytes: snap.acceptedBytes,
    verifiedPercent: snap.verifiedPercent,
    acceptedPercent: snap.acceptedPercent,
    hashProgress: snap.hashProgress,
    detail: snap.detail,
    ...extra,
  };
}

export function useUploadTransfers({ refreshFiles }) {
  const resumeInputRef = useRef(null);
  const abortMapRef = useRef(new Map());
  const pendingResumeTargetRef = useRef(null);
  const pendingQueueRef = useRef([]);
  const isDrainingQueueRef = useRef(false);
  const cancelledIdsRef = useRef(new Set());
  const activePhaseRef = useRef(new Map());

  const [uploadMode, setUploadMode] = useState("auto");
  const [storageConfig, setStorageConfig] = useState({
    storageProvider: "local",
    chunkSize: DEFAULT_CHUNK_SIZE,
  });
  const [transfers, setTransfers] = useState([]);
  const [drawerOpen, setDrawerOpen] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    getUploadConfig({ signal: controller.signal })
      .then((cfg) => {
        if (cfg?.storageProvider) {
          setStorageConfig(cfg);
        }
      })
      .catch(() => {
        // Default gracefully to local config if unavailable.
      });
    return () => controller.abort();
  }, []);

  const updateTransfer = useCallback((localId, updater) => {
    setTransfers((prev) =>
      prev.map((item) =>
        item.localId === localId
          ? typeof updater === "function"
            ? updater(item)
            : { ...item, ...updater }
          : item,
      ),
    );
  }, []);

  const abortServerUpload = useCallback(
    async (uploadId, isS3) => {
      try {
        if (isS3) {
          await abortS3Upload(uploadId);
        } else {
          await deleteFile(uploadId);
        }
        refreshFiles();
      } catch {
        // Ignore cleanup errors if already aborted, removed, or assembling
      }
    },
    [refreshFiles],
  );

  // Hydrate any saved resumable upload on reload from backend status endpoint.
  useEffect(() => {
    const saved = loadResumableSession();
    if (!saved?.uploadId) return undefined;

    const controller = new AbortController();
    const localId = `saved-${saved.uploadId}`;
    abortMapRef.current.set(localId, controller);

    inspectSavedUpload(saved, { signal: controller.signal })
      .then((snapshot) => {
        if (snapshot.phase === "complete") {
          clearResumableSession();
          refreshFiles();
          return;
        }
        if (snapshot.phase === "error") {
          clearResumableSession();
          return;
        }

        setDrawerOpen(true);
        setTransfers((prev) => [
          ...prev.filter((t) => t.localId !== localId),
          {
            localId,
            file: null,
            storageProvider: saved.storageProvider || "local",
            savedSession: saved,
            uploadId: saved.uploadId,
            fileName: saved.fileName,
            fileSize: saved.fileSize,
            ...snapshotToTransferPatch(snapshot, { phase: "paused", error: "" }),
          },
        ]);

        if (snapshot.missingChunks.length === 0) {
          finalizeVerifiedUpload(saved, {
            signal: controller.signal,
            onProgress: (snap) => updateTransfer(localId, snapshotToTransferPatch(snap)),
          })
            .then((res) => {
              if (res.needsFile) {
                updateTransfer(localId, {
                  phase: "paused",
                  detail: res.snapshot.detail,
                });
                return;
              }
              updateTransfer(localId, {
                phase: "complete",
                verifiedPercent: 100,
                acceptedPercent: 100,
                detail: "Upload verified and completed.",
              });
              refreshFiles();
            })
            .catch((err) => {
              if (err.name !== "AbortError") {
                updateTransfer(localId, {
                  phase: "error",
                  error: err.message || "Failed finalizing upload.",
                });
              }
            });
        }
      })
      .catch((err) => {
        if (err instanceof ApiError && (err.status === 404 || err.status === 401)) {
          clearResumableSession();
        }
      });

    return () => controller.abort();
  }, [refreshFiles, updateTransfer]);

  const startSingleTransfer = useCallback(
    async (localId, targetFile, savedSession = null, mode = "auto") => {
      const controller = new AbortController();
      abortMapRef.current.set(localId, controller);

      let resolvedSession = savedSession || null;
      const setPhase = (phase) => activePhaseRef.current.set(localId, phase);

      try {
        const useStandard =
          storageConfig.storageProvider !== "s3" &&
          (targetFile.size === 0 ||
            (mode === "standard" && !savedSession && targetFile.size < DEFAULT_CHUNK_SIZE));

        if (useStandard) {
          setPhase("hashing");
          updateTransfer(localId, { phase: "hashing", detail: "Calculating file SHA-256…" });
          const hash = await hashBlob(targetFile, { signal: controller.signal });

          setPhase("uploading");
          updateTransfer(localId, { phase: "uploading", detail: "Uploading via multipart stream…" });
          const res = await uploadStandardFile({
            file: targetFile,
            idempotencyKey: generateIdempotencyKey(),
            expectedHash: hash,
            onProgress: (pct) => updateTransfer(localId, { acceptedPercent: pct, verifiedPercent: pct }),
            signal: controller.signal,
          });
          const uploadedId =
            res?.id ||
            res?.path?.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] ||
            null;
          updateTransfer(localId, {
            uploadId: uploadedId,
            phase: "complete",
            verifiedPercent: 100,
            acceptedPercent: 100,
            detail: "Stored in My Files.",
          });
          refreshFiles();
          return;
        }

        let refreshedInit = false;
        const outcome = await executeResumableUpload({
          file: targetFile,
          savedSession,
          signal: controller.signal,
          // On user Cancel during POST /files/uploads, allow the small init response
          // to resolve so we receive the created uploadId and can abort it cleanly.
          initSignal: null,
          onSessionInitialized: (session) => {
            resolvedSession = session;
            if (cancelledIdsRef.current.has(localId)) {
              controller.abort();
            }
          },
          onProgress: (snap) => {
            setPhase(snap.phase);
            if (snap.uploadId && !refreshedInit) {
              refreshedInit = true;
              refreshFiles();
            }
            updateTransfer(
              localId,
              snapshotToTransferPatch(snap, {
                uploadId: snap.uploadId,
                storageProvider: snap.storageProvider || storageConfig.storageProvider,
                error: "",
              }),
            );
          },
        });

        updateTransfer(localId, {
          uploadId: outcome.uploadId,
          phase: "complete",
          verifiedPercent: 100,
          acceptedPercent: 100,
          detail: "Verified and stored in My Files.",
        });
        refreshFiles();
      } catch (err) {
        if (cancelledIdsRef.current.has(localId)) {
          if (resolvedSession?.uploadId) {
            const isS3 = (resolvedSession.storageProvider || storageConfig.storageProvider) === "s3";
            await abortServerUpload(resolvedSession.uploadId, isS3);
          }
          const latestSaved = loadResumableSession();
          if (resolvedSession?.uploadId && resolvedSession.uploadId === latestSaved?.uploadId) {
            clearResumableSession();
          }
          return;
        }
        if (err.name === "AbortError") {
          const latestSaved = loadResumableSession();
          updateTransfer(localId, {
            phase: "paused",
            savedSession: doesFileMatchSession(targetFile, latestSaved) ? latestSaved : savedSession,
            detail: "Upload paused.",
          });
          return;
        }
        const latestSaved = loadResumableSession();
        updateTransfer(localId, {
          phase: "error",
          savedSession: doesFileMatchSession(targetFile, latestSaved) ? latestSaved : savedSession,
          error: err.message || "Upload failed.",
        });
      } finally {
        abortMapRef.current.delete(localId);
        activePhaseRef.current.delete(localId);
      }
    },
    [abortServerUpload, refreshFiles, storageConfig.storageProvider, updateTransfer],
  );

  const drainQueue = useCallback(async () => {
    if (isDrainingQueueRef.current) return;
    isDrainingQueueRef.current = true;
    try {
      while (pendingQueueRef.current.length > 0) {
        const nextItem = pendingQueueRef.current.shift();
        if (!nextItem || cancelledIdsRef.current.has(nextItem.localId)) {
          continue;
        }
        await startSingleTransfer(
          nextItem.localId,
          nextItem.file,
          nextItem.savedSession,
          nextItem.mode,
        );
      }
    } finally {
      isDrainingQueueRef.current = false;
    }
  }, [startSingleTransfer]);

  const enqueueFiles = useCallback(
    (fileList) => {
      const candidates = Array.from(fileList || []);
      if (candidates.length === 0) return;
      setDrawerOpen(true);

      const currentSaved = loadResumableSession();
      for (const candidate of candidates) {
        const localId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const matchesSaved = doesFileMatchSession(candidate, currentSaved);
        const isStandardSingleShot =
          storageConfig.storageProvider !== "s3" &&
          (candidate.size === 0 ||
            (uploadMode === "standard" && !matchesSaved && candidate.size < DEFAULT_CHUNK_SIZE));
        const totalChunks = isStandardSingleShot
          ? 0
          : calculateTotalChunks(candidate.size, storageConfig.chunkSize || DEFAULT_CHUNK_SIZE);

        setTransfers((prev) => [
          ...prev,
          {
            localId,
            file: candidate,
            mode: uploadMode,
            storageProvider: matchesSaved
              ? currentSaved.storageProvider || storageConfig.storageProvider
              : storageConfig.storageProvider,
            savedSession: matchesSaved ? currentSaved : null,
            uploadId: matchesSaved ? currentSaved.uploadId : null,
            fileName: candidate.name,
            fileSize: candidate.size,
            totalChunks,
            uploadedChunks: [],
            verifiedBytes: 0,
            acceptedBytes: 0,
            verifiedPercent: 0,
            acceptedPercent: 0,
            hashProgress: 0,
            phase: "queued",
            detail: "Queued for upload…",
            error: "",
          },
        ]);

        pendingQueueRef.current.push({
          localId,
          file: candidate,
          savedSession: matchesSaved ? currentSaved : null,
          mode: uploadMode,
        });
      }

      drainQueue();
    },
    [drainQueue, storageConfig.chunkSize, storageConfig.storageProvider, uploadMode],
  );

  const handlePauseTransfer = useCallback((localId) => {
    abortMapRef.current.get(localId)?.abort();
  }, []);

  const handleResumeTransfer = useCallback(
    (localId) => {
      const item = transfers.find((t) => t.localId === localId);
      if (!item?.file) return;
      cancelledIdsRef.current.delete(localId);
      const saved = loadResumableSession();
      const matched = doesFileMatchSession(item.file, saved) ? saved : item.savedSession;
      updateTransfer(localId, { phase: "queued", detail: "Queued to resume…", error: "" });
      pendingQueueRef.current.push({
        localId,
        file: item.file,
        savedSession: matched,
        mode: item.mode || "auto",
      });
      drainQueue();
    },
    [drainQueue, transfers, updateTransfer],
  );

  const handleCancelTransfer = useCallback(
    async (localId) => {
      cancelledIdsRef.current.add(localId);
      pendingQueueRef.current = pendingQueueRef.current.filter((entry) => entry.localId !== localId);
      const activePhase = activePhaseRef.current.get(localId);
      const item = transfers.find((t) => t.localId === localId);

      // If POST /files/uploads is currently in flight, let init finish so startSingleTransfer
      // learns the created uploadId and aborts it cleanly on the server and S3.
      if (activePhase !== "initializing" || item?.uploadId) {
        abortMapRef.current.get(localId)?.abort();
      }

      if (item?.uploadId && item.phase !== "complete") {
        const isS3 =
          item.storageProvider === "s3" || item.savedSession?.storageProvider === "s3";
        await abortServerUpload(item.uploadId, isS3);
      }

      const latestSaved = loadResumableSession();
      const matchedSavedId = item?.savedSession?.uploadId || item?.uploadId;
      if (matchedSavedId && matchedSavedId === latestSaved?.uploadId) {
        clearResumableSession();
      }

      setTransfers((prev) => prev.filter((t) => t.localId !== localId));
    },
    [abortServerUpload, transfers],
  );

  const handleSelectResumeFile = useCallback((transferItem) => {
    pendingResumeTargetRef.current = transferItem;
    resumeInputRef.current?.click();
  }, []);

  const handleResumeInputChange = useCallback(
    (e) => {
      const picked = e.target.files?.[0];
      const target = pendingResumeTargetRef.current;
      pendingResumeTargetRef.current = null;
      e.target.value = "";
      if (!picked || !target) return;

      if (!doesFileMatchSession(picked, target.savedSession)) {
        updateTransfer(target.localId, {
          error: `Selected file does not match "${target.fileName}" (${target.fileSize} bytes).`,
        });
        return;
      }
      updateTransfer(target.localId, { file: picked, error: "", phase: "queued" });
      startSingleTransfer(target.localId, picked, target.savedSession, "auto");
    },
    [startSingleTransfer, updateTransfer],
  );

  const clearCompletedTransfers = useCallback(() => {
    setTransfers((prev) => prev.filter((t) => t.phase !== "complete"));
  }, []);

  const abortAllTransfers = useCallback(() => {
    for (const controller of abortMapRef.current.values()) {
      controller.abort();
    }
    abortMapRef.current.clear();
    pendingQueueRef.current = [];
    clearResumableSession();
  }, []);

  const activeQueueCount = transfers.filter((t) => isActiveTransferPhase(t.phase)).length;

  return {
    resumeInputRef,
    uploadMode,
    setUploadMode,
    storageConfig,
    transfers,
    drawerOpen,
    setDrawerOpen,
    activeQueueCount,
    enqueueFiles,
    handlePauseTransfer,
    handleResumeTransfer,
    handleCancelTransfer,
    handleSelectResumeFile,
    handleResumeInputChange,
    clearCompletedTransfers,
    abortAllTransfers,
  };
}
