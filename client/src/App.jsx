import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  deleteFile,
  getFileContentUrl,
  listFiles,
  renameFile,
  uploadStandardFile,
} from "./api/uploadsApi.js";
import { FileExplorer } from "./components/FileExplorer.jsx";
import {
  DeleteConfirmModal,
  FileDetailsDrawer,
  FilePreviewModal,
  RenameModal,
} from "./components/FileModals.jsx";
import { Sidebar } from "./components/Sidebar.jsx";
import { UploadDrawer } from "./components/UploadDrawer.jsx";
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
} from "./lib/resumableUpload.js";
import { hashBlob } from "./lib/sha256.js";

const SECTION_TITLES = {
  "my-files": "My Files",
  recent: "Recent Files",
  active: "In Progress",
};

function App() {
  const fileInputRef = useRef(null);
  const resumeInputRef = useRef(null);
  const abortMapRef = useRef(new Map());
  const pendingResumeTargetRef = useRef(null);
  const pendingQueueRef = useRef([]);
  const isDrainingQueueRef = useRef(false);
  const cancelledIdsRef = useRef(new Set());

  const [activeSection, setActiveSection] = useState("my-files");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [sortBy, setSortBy] = useState("date");
  const [sortOrder, setSortOrder] = useState("desc");
  const [viewMode, setViewMode] = useState("grid");

  const [files, setFiles] = useState([]);
  const [totalFiles, setTotalFiles] = useState(0);
  const [storageUsage, setStorageUsage] = useState({
    usedBytes: 0,
    completedFiles: 0,
    activeUploads: 0,
    missingFiles: 0,
  });
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [draggingOver, setDraggingOver] = useState(false);

  const [previewFile, setPreviewFile] = useState(null);
  const [detailsFile, setDetailsFile] = useState(null);
  const [renameTarget, setRenameTarget] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [actionNotice, setActionNotice] = useState("");

  const [transfers, setTransfers] = useState([]);
  const [drawerOpen, setDrawerOpen] = useState(true);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 200);
    return () => clearTimeout(timer);
  }, [search]);

  const fetchFilesList = useCallback(
    async (signal) => {
      setLoading(true);
      setListError("");
      try {
        const statusFilter =
          activeSection === "active"
            ? "active"
            : activeSection === "recent"
              ? "completed"
              : "all";
        const effectiveSortBy = activeSection === "recent" ? "date" : sortBy;
        const effectiveSortOrder = activeSection === "recent" ? "desc" : sortOrder;

        const data = await listFiles({
          q: debouncedSearch,
          sortBy: effectiveSortBy,
          sortOrder: effectiveSortOrder,
          status: statusFilter,
          signal,
        });

        setFiles(data.files || []);
        setTotalFiles(data.total || 0);
        if (data.storageUsage) {
          setStorageUsage(data.storageUsage);
        }
      } catch (err) {
        if (err.name !== "AbortError") {
          setListError(err.message || "Unable to load files from server.");
        }
      } finally {
        setLoading(false);
      }
    },
    [activeSection, debouncedSearch, sortBy, sortOrder],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchFilesList(controller.signal);
    return () => controller.abort();
  }, [fetchFilesList]);

  const refreshFiles = useCallback(() => {
    fetchFilesList();
  }, [fetchFilesList]);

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

  // Hydrate any saved resumable upload on reload from backend status endpoint.
  useEffect(() => {
    const saved = loadResumableSession();
    if (!saved?.uploadId) return;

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
            savedSession: saved,
            uploadId: saved.uploadId,
            fileName: saved.fileName,
            fileSize: saved.fileSize,
            totalChunks: snapshot.totalChunks,
            uploadedChunks: snapshot.uploadedChunks,
            verifiedBytes: snapshot.verifiedBytes,
            acceptedBytes: snapshot.acceptedBytes,
            verifiedPercent: snapshot.verifiedPercent,
            acceptedPercent: snapshot.acceptedPercent,
            phase: "paused",
            detail: snapshot.detail,
            error: "",
          },
        ]);

        if (snapshot.missingChunks.length === 0) {
          finalizeVerifiedUpload(saved, {
            signal: controller.signal,
            onProgress: (snap) => {
              updateTransfer(localId, {
                phase: snap.phase,
                uploadedChunks: snap.uploadedChunks,
                verifiedBytes: snap.verifiedBytes,
                acceptedBytes: snap.acceptedBytes,
                verifiedPercent: snap.verifiedPercent,
                acceptedPercent: snap.acceptedPercent,
                detail: snap.detail,
              });
            },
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
        if (err instanceof ApiError && err.status === 404) {
          clearResumableSession();
        }
      });

    return () => controller.abort();
  }, [refreshFiles, updateTransfer]);

  const startSingleTransfer = useCallback(
    async (localId, targetFile, savedSession = null) => {
      const controller = new AbortController();
      abortMapRef.current.set(localId, controller);

      try {
        if (targetFile.size === 0) {
          updateTransfer(localId, { phase: "hashing", detail: "Preparing empty file…" });
          const hash = await hashBlob(targetFile, { signal: controller.signal });
          updateTransfer(localId, { phase: "uploading", detail: "Uploading…" });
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
          onProgress: (snap) => {
            if (snap.uploadId && !refreshedInit) {
              refreshedInit = true;
              refreshFiles();
            }
            updateTransfer(localId, {
              uploadId: snap.uploadId,
              totalChunks: snap.totalChunks,
              uploadedChunks: snap.uploadedChunks,
              verifiedBytes: snap.verifiedBytes,
              acceptedBytes: snap.acceptedBytes,
              verifiedPercent: snap.verifiedPercent,
              acceptedPercent: snap.acceptedPercent,
              hashProgress: snap.hashProgress,
              phase: snap.phase,
              detail: snap.detail,
              error: "",
            });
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
      }
    },
    [refreshFiles, updateTransfer],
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
        await startSingleTransfer(nextItem.localId, nextItem.file, nextItem.savedSession);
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
        const totalChunks =
          candidate.size > 0 ? calculateTotalChunks(candidate.size, DEFAULT_CHUNK_SIZE) : 0;

        setTransfers((prev) => [
          ...prev,
          {
            localId,
            file: candidate,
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
        });
      }

      drainQueue();
    },
    [drainQueue],
  );

  const handlePauseTransfer = (localId) => {
    abortMapRef.current.get(localId)?.abort();
  };

  const handleResumeTransfer = (localId) => {
    const item = transfers.find((t) => t.localId === localId);
    if (!item?.file) return;
    cancelledIdsRef.current.delete(localId);
    const saved = loadResumableSession();
    const matched = doesFileMatchSession(item.file, saved) ? saved : item.savedSession;
    updateTransfer(localId, { phase: "queued", detail: "Queued to resume…", error: "" });
    pendingQueueRef.current.push({ localId, file: item.file, savedSession: matched });
    drainQueue();
  };

  const handleCancelTransfer = async (localId) => {
    cancelledIdsRef.current.add(localId);
    pendingQueueRef.current = pendingQueueRef.current.filter((entry) => entry.localId !== localId);
    abortMapRef.current.get(localId)?.abort();
    const item = transfers.find((t) => t.localId === localId);

    if (item?.uploadId && item.phase !== "complete") {
      try {
        await deleteFile(item.uploadId);
        refreshFiles();
      } catch {
        // Ignore if already removed or currently assembling
      }
    }

    const latestSaved = loadResumableSession();
    if (item?.savedSession?.uploadId && item.savedSession.uploadId === latestSaved?.uploadId) {
      clearResumableSession();
    } else if (item?.uploadId && item.uploadId === latestSaved?.uploadId) {
      clearResumableSession();
    }

    setTransfers((prev) => prev.filter((t) => t.localId !== localId));
  };

  const handleDownloadFile = async (file) => {
    if (file.status !== "completed") return;
    setActionNotice("");
    try {
      const link = document.createElement("a");
      link.href = getFileContentUrl(file.id);
      link.download = file.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch {
      setActionNotice("Unable to download file.");
    }
  };

  const handleRenameConfirm = async (file, newName) => {
    const updated = await renameFile(file.id, newName);
    setFiles((prev) => prev.map((f) => (f.id === updated.id ? updated : f)));
    if (detailsFile?.id === updated.id) setDetailsFile(updated);
    if (previewFile?.id === updated.id) setPreviewFile(updated);
  };

  const handleDeleteConfirm = async (file) => {
    await deleteFile(file.id);
    if (detailsFile?.id === file.id) setDetailsFile(null);
    if (previewFile?.id === file.id) setPreviewFile(null);
    refreshFiles();
  };

  const handleSelectResumeFile = (transferItem) => {
    pendingResumeTargetRef.current = transferItem;
    resumeInputRef.current?.click();
  };

  const activeQueueCount = transfers.filter((t) =>
    ["queued", "hashing", "initializing", "uploading", "verifying", "assembling"].includes(t.phase),
  ).length;

  return (
    <div
      className={`app-layout ${draggingOver ? "is-dragging-over" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDraggingOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          setDraggingOver(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDraggingOver(false);
        enqueueFiles(e.dataTransfer.files);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="sr-only"
        id="explorer-file-input"
        onChange={(e) => {
          enqueueFiles(e.target.files);
          e.target.value = "";
        }}
      />

      <input
        ref={resumeInputRef}
        type="file"
        className="sr-only"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          const target = pendingResumeTargetRef.current;
          e.target.value = "";
          if (!picked || !target) return;

          if (
            picked.name !== target.fileName ||
            picked.size !== target.fileSize
          ) {
            updateTransfer(target.localId, {
              error: `Please select "${target.fileName}" (${target.fileSize} bytes) to resume.`,
            });
            return;
          }

          updateTransfer(target.localId, { file: picked, error: "" });
          startSingleTransfer(target.localId, picked, target.savedSession);
        }}
      />

      <Sidebar
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        onTriggerUpload={() => fileInputRef.current?.click()}
        storageUsage={storageUsage}
        activeQueueCount={activeQueueCount}
        onToggleTransfers={() => setDrawerOpen((prev) => !prev)}
      />

      <main className="main-workspace">
        {actionNotice && (
          <div className="banner-error" role="alert">
            <span>{actionNotice}</span>
            <button type="button" onClick={() => setActionNotice("")}>
              Dismiss
            </button>
          </div>
        )}

        <FileExplorer
          title={SECTION_TITLES[activeSection] || "My Files"}
          files={files}
          total={totalFiles}
          loading={loading}
          error={listError}
          search={search}
          onSearchChange={setSearch}
          sortBy={sortBy}
          sortOrder={sortOrder}
          onSortChange={(col, ord) => {
            setSortBy(col);
            setSortOrder(ord);
          }}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          onRefresh={refreshFiles}
          onTriggerUpload={() => fileInputRef.current?.click()}
          onOpenFile={setPreviewFile}
          onDownloadFile={handleDownloadFile}
          onRenameFile={setRenameTarget}
          onInspectFile={setDetailsFile}
          onDeleteFile={setDeleteTarget}
        />
      </main>

      {detailsFile && (
        <FileDetailsDrawer
          file={detailsFile}
          onClose={() => setDetailsFile(null)}
          onDownload={handleDownloadFile}
          onRename={setRenameTarget}
          onDelete={setDeleteTarget}
        />
      )}

      {previewFile && (
        <FilePreviewModal
          file={previewFile}
          onClose={() => setPreviewFile(null)}
          onDownload={handleDownloadFile}
          onInspect={(f) => {
            setPreviewFile(null);
            setDetailsFile(f);
          }}
        />
      )}

      <RenameModal
        file={renameTarget}
        onClose={() => setRenameTarget(null)}
        onConfirm={handleRenameConfirm}
      />

      <DeleteConfirmModal
        file={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDeleteConfirm}
      />

      <UploadDrawer
        transfers={transfers}
        isOpen={drawerOpen}
        onToggleOpen={() => setDrawerOpen((prev) => !prev)}
        onPause={handlePauseTransfer}
        onResume={handleResumeTransfer}
        onRetry={handleResumeTransfer}
        onCancel={handleCancelTransfer}
        onClearDone={() => setTransfers((prev) => prev.filter((t) => t.phase !== "complete"))}
        onSelectResumeFile={handleSelectResumeFile}
      />

      {draggingOver && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay-card">
            <strong>Drop files to upload to Karna</strong>
            <span>Resumable 64 MiB chunked upload with SHA-256 verification</span>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
