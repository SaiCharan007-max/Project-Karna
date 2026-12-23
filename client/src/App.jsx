import { useCallback, useEffect, useRef, useState } from "react";
import {
  deleteFile,
  fetchFileForDownload,
  getFileDownloadUrl,
  listFiles,
  renameFile,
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
import { ThemeProvider } from "./context/ThemeContext.jsx";
import { useUploadTransfers } from "./hooks/useUploadTransfers.js";

const PAGE_TITLES = {
  overview: { title: "Overview", subtitle: "Storage summary and recent activity" },
  files: { title: "My Files", subtitle: "Browse, preview, rename, and download stored files" },
  uploads: { title: "Uploads", subtitle: "Manage resumable and multipart file transfers" },
  settings: { title: "Settings", subtitle: "Account profile, password security, and session" },
};

function Workspace() {
  const { user, signOut } = useAuth();
  const fileInputRef = useRef(null);

  const [activePage, setActivePage] = useState("overview");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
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
    fetchFilesList(controller.signal);
    return () => controller.abort();
  }, [fetchFilesList]);

  const refreshFiles = useCallback(() => {
    fetchFilesList();
  }, [fetchFilesList]);

  const {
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
  } = useUploadTransfers({ refreshFiles });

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

  const handleSignOutClick = async () => {
    abortAllTransfers();
    await signOut();
  };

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
        onChange={handleResumeInputChange}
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
              onClearDone={clearCompletedTransfers}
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
          onClearDone={clearCompletedTransfers}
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
    <ThemeProvider>
      <AuthProvider>
        <AuthenticatedGate />
      </AuthProvider>
    </ThemeProvider>
  );
}

export default App;
