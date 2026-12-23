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
  const displayName = userEmail ? userEmail.split("@")[0] : "there";
  const liveTransfersCount = transfers.filter((t) =>
    ["queued", "hashing", "initializing", "uploading", "verifying", "assembling"].includes(
      t.phase,
    ),
  ).length;

  return (
    <div className="page-stack">
      <section className="welcome-card">
        <div className="welcome-copy">
          <div className="welcome-badge">
            <Icon name="shield" size={12} />
            <span>Encrypted · SHA-256 Verified</span>
          </div>
          <h2>Welcome back, {displayName}</h2>
          <p>
            Signed in as <strong>{userEmail}</strong>. Stream large files in 64 MiB verified parts
            with resilient pause, resume, and server-side SHA-256 integrity checks.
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
          <div className="stat-card-top">
            <span className="stat-label">Storage Used</span>
            <span className="stat-icon tone-accent" aria-hidden="true">
              <Icon name="database" size={14} />
            </span>
          </div>
          <strong className="stat-value tabular-num">
            {formatBytes(storageUsage?.usedBytes || 0)}
          </strong>
          <span className="stat-meta">Across verified stored objects</span>
        </article>

        <article className="stat-card">
          <div className="stat-card-top">
            <span className="stat-label">Total Stored Files</span>
            <span className="stat-icon tone-success" aria-hidden="true">
              <Icon name="check" size={14} />
            </span>
          </div>
          <strong className="stat-value tabular-num">{storageUsage?.completedFiles || 0}</strong>
          <span className="stat-meta">Completed &amp; SHA-256 verified</span>
        </article>

        <article className="stat-card">
          <div className="stat-card-top">
            <span className="stat-label">Active Uploads</span>
            <span className="stat-icon tone-info" aria-hidden="true">
              <Icon name="activity" size={14} />
            </span>
          </div>
          <strong className="stat-value tabular-num">{storageUsage?.activeUploads || 0}</strong>
          <span className="stat-meta">
            {liveTransfersCount > 0
              ? `${liveTransfersCount} live browser transfer${liveTransfersCount === 1 ? "" : "s"}`
              : "In-progress or verifying on server"}
          </span>
        </article>

        <article className="stat-card">
          <div className="stat-card-top">
            <span className="stat-label">Needs Attention</span>
            <span
              className={`stat-icon ${attentionCount > 0 ? "tone-warning" : "tone-neutral"}`}
              aria-hidden="true"
            >
              <Icon name="shield" size={14} />
            </span>
          </div>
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
