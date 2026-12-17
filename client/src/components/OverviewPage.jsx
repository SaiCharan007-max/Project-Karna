import { STATUS_META, formatBytes, formatDate, getFileKind } from "../lib/formatters.js";
import { Icon } from "./Icons.jsx";

export function OverviewPage({
  userEmail,
  files,
  storageUsage,
  transfers,
  loading,
  error,
  onRetry,
  onTriggerUpload,
  onNavigate,
  onOpenFile,
  onDownloadFile,
}) {
  const completedFiles = files.filter((f) => f.status === "completed").slice(0, 5);
  const recentUploads = files.slice(0, 6);
  const attentionCount = (storageUsage?.failedUploads || 0) + (storageUsage?.missingFiles || 0);

  return (
    <div className="page-stack">
      <section className="welcome-card">
        <div className="welcome-copy">
          <span className="title-eyebrow">Workspace Overview</span>
          <h2>Welcome back, {userEmail}</h2>
          <p>
            Upload files directly or stream large files in 64 MiB verified chunks with PostgreSQL
            state tracking and SHA-256 integrity checks.
          </p>
        </div>
        <div className="welcome-actions">
          <button type="button" className="btn-primary" onClick={onTriggerUpload}>
            <Icon name="upload" size={15} />
            <span>Upload files</span>
          </button>
          <button type="button" className="btn-secondary" onClick={() => onNavigate("files")}>
            <Icon name="files" size={15} />
            <span>Browse My Files</span>
          </button>
        </div>
      </section>

      {error && (
        <div className="banner-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}

      <section className="stats-grid" aria-label="Account storage metrics">
        <article className="stat-card">
          <span className="stat-label">Storage Used</span>
          <strong className="stat-value tabular-num">
            {formatBytes(storageUsage?.usedBytes || 0)}
          </strong>
          <span className="stat-meta">Across verified stored objects</span>
        </article>

        <article className="stat-card">
          <span className="stat-label">Total Stored Files</span>
          <strong className="stat-value tabular-num">{storageUsage?.completedFiles || 0}</strong>
          <span className="stat-meta">Completed &amp; SHA-256 verified</span>
        </article>

        <article className="stat-card">
          <span className="stat-label">Active Uploads</span>
          <strong className="stat-value tabular-num">{storageUsage?.activeUploads || 0}</strong>
          <span className="stat-meta">
            {transfers.filter((t) =>
              ["queued", "hashing", "initializing", "uploading", "verifying", "assembling"].includes(
                t.phase,
              ),
            ).length > 0
              ? "Live browser transfer running"
              : "In-progress or assembling on server"}
          </span>
        </article>

        <article className="stat-card">
          <span className="stat-label">Needs Attention</span>
          <strong className="stat-value tabular-num">{attentionCount}</strong>
          <span className="stat-meta">
            {storageUsage?.failedUploads || 0} failed · {storageUsage?.missingFiles || 0} missing
          </span>
        </article>
      </section>

      <div className="overview-columns">
        <section className="surface-card">
          <header className="surface-card-header">
            <div>
              <h3>Recent Files</h3>
              <span>Latest completed uploads ready to view or download</span>
            </div>
            <button type="button" className="text-btn" onClick={() => onNavigate("files")}>
              View all
            </button>
          </header>

          {loading && completedFiles.length === 0 ? (
            <div className="card-empty">
              <div className="spinner" />
              <p>Loading recent files…</p>
            </div>
          ) : completedFiles.length === 0 ? (
            <div className="card-empty">
              <p>No completed files yet. Upload a file to verify and store it.</p>
              <button type="button" className="btn-secondary" onClick={onTriggerUpload}>
                Upload file
              </button>
            </div>
          ) : (
            <ul className="compact-list">
              {completedFiles.map((file) => {
                const kind = getFileKind(file);
                return (
                  <li key={file.id} className="compact-row">
                    <button
                      type="button"
                      className="compact-row-main"
                      onClick={() => onOpenFile(file)}
                    >
                      <span className={`table-kind kind-${kind}`}>
                        <Icon name={kind} size={15} />
                      </span>
                      <span className="compact-row-text">
                        <strong title={file.name}>{file.name}</strong>
                        <span>
                          {formatBytes(file.size)} · {formatDate(file.createdAt)}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="action-icon"
                      onClick={() => onDownloadFile(file)}
                      aria-label={`Download ${file.name}`}
                      title="Download"
                    >
                      <Icon name="download" size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="surface-card">
          <header className="surface-card-header">
            <div>
              <h3>Upload Activity</h3>
              <span>Live transfers and recent server upload records</span>
            </div>
            <button type="button" className="text-btn" onClick={() => onNavigate("uploads")}>
              Manage uploads
            </button>
          </header>

          {transfers.length === 0 && recentUploads.length === 0 ? (
            <div className="card-empty">
              <p>No recent upload activity for this account.</p>
            </div>
          ) : (
            <ul className="compact-list">
              {transfers.slice(0, 3).map((item) => (
                <li key={item.localId} className="compact-row is-transfer">
                  <div className="compact-row-text">
                    <strong title={item.fileName}>{item.fileName}</strong>
                    <span>
                      {formatBytes(item.fileSize)} · {item.detail || item.phase}
                    </span>
                  </div>
                  <span className="activity-pct tabular-num">
                    {item.phase === "complete" ? 100 : item.verifiedPercent || 0}%
                  </span>
                </li>
              ))}

              {recentUploads.map((file) => {
                const meta = STATUS_META[file.status] || { label: file.status, tone: "neutral" };
                return (
                  <li key={file.id} className="compact-row">
                    <div className="compact-row-text">
                      <strong title={file.name}>{file.name}</strong>
                      <span>
                        {formatBytes(file.size)} · {formatDate(file.createdAt)}
                      </span>
                    </div>
                    <span className={`status-pill tone-${meta.tone}`}>
                      <span className="status-dot" aria-hidden="true" />
                      <span>{meta.label}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
