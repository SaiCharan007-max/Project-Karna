import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  abortS3Upload,
  deleteFile,
  fetchFileForDownload,
  getFileDownloadUrl,
  getUploadConfig,
  listFiles,
  renameFile,
  uploadStandardFile,
} from "./api/uploadsApi.js";
import { AuthScreen } from "./components/AuthScreen.jsx";
import { FileExplorer } from "./components/FileExplorer.jsx";
import {
  DeleteConfirmModal,
  FileDetailsDrawer,
  FilePreviewModal,
  RenameModal,
} from "./components/FileModals.jsx";
import { OverviewPage } from "./components/OverviewPage.jsx";
import { SettingsPage } from "./components/SettingsPage.jsx";
import { Sidebar } from "./components/Sidebar.jsx";
import { TopBar } from "./components/TopBar.jsx";
import { UploadDrawer } from "./components/UploadDrawer.jsx";
import { UploadsPage } from "./components/UploadsPage.jsx";
import { AuthProvider, useAuth } from "./context/AuthContext.jsx";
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

const PAGE_TITLES = {
  overview: { title: "Overview", subtitle: "Storage summary and recent activity" },
  files: { title: "My Files", subtitle: "Browse, preview, rename, and download stored files" },
  uploads: { title: "Uploads", subtitle: "Manage resumable and multipart file transfers" },
  settings: { title: "Settings", subtitle: "Account profile, password security, and session" },
};

function Workspace() {
  const { user, signOut } = useAuth();

  const fileInputRef = useRef(null);
  const resumeInputRef = useRef(null);
  const abortMapRef = useRef(new Map());
  const pendingResumeTargetRef = useRef(null);
  const pendingQueueRef = useRef([]);
  const isDrainingQueueRef = useRef(false);
  const cancelledIdsRef = useRef(new Set());
  const activePhaseRef = useRef(new Map());

  const [activePage, setActivePage] = useState("overview");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [sortBy, setSortBy] = useState("date");
  const [sortOrder, setSortOrder] = useState("desc");
  const [viewMode, setViewMode] = useState("grid");
  const [uploadMode, setUploadMode] = useState("auto");
  const [storageConfig, setStorageConfig] = useState({
    storageProvider: "local",
    chunkSize: DEFAULT_CHUNK_SIZE,
  });

  const [files, setFiles] = useState([]);
  const [totalFiles, setTotalFiles] = useState(0);
  const [storageUsage, setStorageUsage] = useState({
    usedBytes: 0,
    completedFiles: 0,
    activeUploads: 0,
    missingFiles: 0,
    failedUploads: 0,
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
        const useExplorerFilters = activePage === "files";
        const data = await listFiles({
          q: useExplorerFilters ? debouncedSearch : "",
          sortBy: useExplorerFilters ? sortBy : "date",
          sortOrder: useExplorerFilters ? sortOrder : "desc",
          status: useExplorerFilters ? statusFilter : "all",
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
    [activePage, debouncedSearch, sortBy, sortOrder, statusFilter],
  );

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
          updateTransfer(localId, {
            phase: "hashing",
            detail: "Calculating file SHA-256…",
          });
          const hash = await hashBlob(targetFile, { signal: controller.signal });
          setPhase("uploading");
          updateTransfer(localId, {
            phase: "uploading",
            detail: "Uploading via multipart stream…",
          });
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
            updateTransfer(localId, {
              uploadId: snap.uploadId,
              storageProvider: snap.storageProvider || storageConfig.storageProvider,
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
        if (cancelledIdsRef.current.has(localId)) {
          if (resolvedSession?.uploadId) {
            try {
              if ((resolvedSession.storageProvider || storageConfig.storageProvider) === "s3") {
                await abortS3Upload(resolvedSession.uploadId);
              } else {
                await deleteFile(resolvedSession.uploadId);
              }
              refreshFiles();
            } catch {
              // Ignore cleanup errors if already aborted/removed
            }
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
    [refreshFiles, storageConfig.storageProvider, updateTransfer],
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
    pendingQueueRef.current.push({
      localId,
      file: item.file,
      savedSession: matched,
      mode: item.mode || "auto",
    });
    drainQueue();
  };

  const handleCancelTransfer = async (localId) => {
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
      try {
        if (item.storageProvider === "s3" || item.savedSession?.storageProvider === "s3") {
          await abortS3Upload(item.uploadId);
        } else {
          await deleteFile(item.uploadId);
        }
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
      if (file.storageProvider === "s3") {
        const { url } = await getFileDownloadUrl(file.id, { inline: false });
        const link = document.createElement("a");
        link.href = url;
        link.download = file.name;
        link.rel = "noopener noreferrer";
        document.body.appendChild(link);
        link.click();
        link.remove();
        return;
      }

      const response = await fetchFileForDownload(file.id);
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = file.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (err) {
      setActionNotice(err?.message || "Unable to download file.");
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

  const handleSignOutClick = async () => {
    for (const controller of abortMapRef.current.values()) {
      controller.abort();
    }
    abortMapRef.current.clear();
    pendingQueueRef.current = [];
    clearResumableSession();
    await signOut();
  };

  const activeQueueCount = transfers.filter((t) =>
    ["queued", "hashing", "initializing", "uploading", "verifying", "assembling"].includes(t.phase),
  ).length;

  const pageHeader = PAGE_TITLES[activePage] || PAGE_TITLES.overview;

  return (
    <div
      className={`app-layout ${draggingOver ? "is-dragging-over" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDraggingOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDraggingOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDraggingOver(false);
        if (e.dataTransfer.files?.length) {
          enqueueFiles(e.dataTransfer.files);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          enqueueFiles(e.target.files);
          e.target.value = "";
        }}
      />

      <input
        ref={resumeInputRef}
        type="file"
        hidden
        onChange={(e) => {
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
        }}
      />

      <Sidebar
        activePage={activePage}
        onSelectPage={setActivePage}
        onTriggerUpload={() => fileInputRef.current?.click()}
        storageUsage={storageUsage}
        activeQueueCount={activeQueueCount}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((prev) => !prev)}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="workspace-shell">
        <TopBar
          title={pageHeader.title}
          subtitle={pageHeader.subtitle}
          userEmail={user?.email || ""}
          emailConfirmed={Boolean(user?.email_confirmed_at)}
          activeQueueCount={activeQueueCount}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onTriggerUpload={() => fileInputRef.current?.click()}
          onOpenUploads={() => setActivePage("uploads")}
          onOpenSettings={() => setActivePage("settings")}
          onSignOut={handleSignOutClick}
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

          {activePage === "overview" && (
            <OverviewPage
              userEmail={user?.email || ""}
              files={files}
              storageUsage={storageUsage}
              transfers={transfers}
              loading={loading}
              error={listError}
              onRetry={refreshFiles}
              onTriggerUpload={() => fileInputRef.current?.click()}
              onNavigate={setActivePage}
              onOpenFile={setPreviewFile}
              onDownloadFile={handleDownloadFile}
            />
          )}

          {activePage === "files" && (
            <FileExplorer
              title="My Files"
              files={files}
              total={totalFiles}
              loading={loading}
              error={listError}
              search={search}
              onSearchChange={setSearch}
              statusFilter={statusFilter}
              onStatusFilterChange={setStatusFilter}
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
          )}

          {activePage === "uploads" && (
            <UploadsPage
              transfers={transfers}
              uploadMode={uploadMode}
              storageProvider={storageConfig.storageProvider}
              onUploadModeChange={setUploadMode}
              onDropFiles={enqueueFiles}
              onPause={handlePauseTransfer}
              onResume={handleResumeTransfer}
              onRetry={handleResumeTransfer}
              onCancel={handleCancelTransfer}
              onClearDone={() => setTransfers((prev) => prev.filter((t) => t.phase !== "complete"))}
              onSelectResumeFile={handleSelectResumeFile}
              serverFiles={files}
              onDeleteServerUpload={setDeleteTarget}
            />
          )}

          {activePage === "settings" && <SettingsPage />}
        </main>
      </div>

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

      {activePage !== "uploads" && (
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
      )}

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

function AuthenticatedGate() {
  const { isConfigured, session, loading, authMode } = useAuth();

  if (loading) {
    return (
      <div className="auth-shell">
        <div className="auth-card auth-loading">
          <div className="spinner" />
          <p className="auth-subtitle">Restoring your session…</p>
        </div>
      </div>
    );
  }

  if (!isConfigured || !session || authMode === "recovery") {
    return <AuthScreen />;
  }

  return <Workspace key={session.user.id} />;
}

function App() {
  return (
    <AuthProvider>
      <AuthenticatedGate />
    </AuthProvider>
  );
}

export default App;
