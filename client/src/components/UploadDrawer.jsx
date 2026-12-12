import { formatBytes } from "../lib/formatters.js";
import { Icon } from "./Icons.jsx";

const PHASE_LABEL = {
  queued: "Queued",
  hashing: "Hashing",
  initializing: "Initializing",
  uploading: "Uploading",
  verifying: "Verifying chunks",
  assembling: "Assembling",
  paused: "Paused",
  complete: "Completed",
  error: "Failed",
};

export function UploadDrawer({
  transfers,
  isOpen,
  onToggleOpen,
  onPause,
  onResume,
  onRetry,
  onCancel,
  onClearDone,
  onSelectResumeFile,
}) {
  if (transfers.length === 0) return null;

  const activeCount = transfers.filter((t) =>
    ["queued", "hashing", "initializing", "uploading", "verifying", "assembling"].includes(t.phase),
  ).length;
  const totalBytes = transfers.reduce((sum, t) => sum + (t.fileSize || 0), 0);
  const verifiedBytes = transfers.reduce(
    (sum, t) => sum + (t.phase === "complete" ? t.fileSize || 0 : t.verifiedBytes || 0),
    0,
  );
  const overallPercent = totalBytes > 0 ? Math.round((verifiedBytes / totalBytes) * 100) : 0;

  return (
    <section
      className={`upload-drawer ${isOpen ? "is-open" : "is-collapsed"}`}
      aria-label="Upload transfers"
    >
      <header className="upload-drawer-header">
        <button type="button" className="drawer-toggle-btn" onClick={onToggleOpen}>
          <span className={`drawer-pulse ${activeCount > 0 ? "is-live" : ""}`} aria-hidden="true" />
          <span>
            {activeCount > 0
              ? `Uploading ${activeCount} ${activeCount === 1 ? "file" : "files"} · ${overallPercent}%`
              : `${transfers.length} ${transfers.length === 1 ? "transfer" : "transfers"}`}
          </span>
        </button>
        <div className="drawer-header-actions">
          {activeCount === 0 && (
            <button type="button" className="text-btn" onClick={onClearDone}>
              Clear
            </button>
          )}
          <button
            type="button"
            className="action-icon"
            onClick={onToggleOpen}
            aria-label="Toggle upload panel"
          >
            <Icon name={isOpen ? "arrowDown" : "arrowUp"} size={14} />
          </button>
        </div>
      </header>

      {isOpen && (
        <div className="upload-drawer-list">
          {transfers.map((item) => {
            const busy = [
              "hashing",
              "initializing",
              "uploading",
              "verifying",
              "assembling",
            ].includes(item.phase);
            const verifiedPct = item.phase === "complete" ? 100 : item.verifiedPercent || 0;
            const acceptedPct = item.phase === "complete" ? 100 : item.acceptedPercent || 0;

            return (
              <div key={item.localId} className="transfer-item">
                <div className="transfer-item-top">
                  <div className="transfer-item-name">
                    <strong title={item.fileName}>{item.fileName}</strong>
                    <span className="tabular-num">
                      {formatBytes(item.fileSize)} · {PHASE_LABEL[item.phase] || item.phase}
                      {item.totalChunks > 0 && item.phase !== "complete" && (
                        <>
                          {" "}
                          · {item.uploadedChunks?.length || 0}/{item.totalChunks} chunks
                        </>
                      )}
                    </span>
                  </div>

                  <div className="transfer-item-actions">
                    {busy && (
                      <button
                        type="button"
                        className="action-icon"
                        onClick={() => onPause(item.localId)}
                        title="Pause"
                        aria-label={`Pause ${item.fileName}`}
                      >
                        <Icon name="pause" size={13} />
                      </button>
                    )}
                    {item.phase === "paused" && item.file && (
                      <button
                        type="button"
                        className="action-icon"
                        onClick={() => onResume(item.localId)}
                        title="Resume"
                        aria-label={`Resume ${item.fileName}`}
                      >
                        <Icon name="play" size={13} />
                      </button>
                    )}
                    {item.phase === "paused" && !item.file && (
                      <button
                        type="button"
                        className="text-btn"
                        onClick={() => onSelectResumeFile(item)}
                      >
                        Select file
                      </button>
                    )}
                    {item.phase === "error" && item.file && (
                      <button
                        type="button"
                        className="action-icon"
                        onClick={() => onRetry(item.localId)}
                        title="Retry"
                        aria-label={`Retry ${item.fileName}`}
                      >
                        <Icon name="refresh" size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="action-icon is-danger"
                      onClick={() => onCancel(item.localId)}
                      title={item.phase === "complete" ? "Dismiss" : "Cancel upload"}
                      aria-label={`Cancel ${item.fileName}`}
                    >
                      <Icon name="close" size={13} />
                    </button>
                  </div>
                </div>

                {item.phase !== "complete" && (
                  <div className="transfer-progress-bar">
                    {item.phase === "hashing" ? (
                      <div
                        className="transfer-progress-fill is-pending"
                        style={{ width: `${item.hashProgress || 0}%` }}
                      />
                    ) : (
                      <>
                        <div
                          className="transfer-progress-fill is-pending"
                          style={{ width: `${acceptedPct}%` }}
                        />
                        <div
                          className="transfer-progress-fill"
                          style={{ width: `${verifiedPct}%` }}
                        />
                      </>
                    )}
                  </div>
                )}

                {item.detail && item.phase !== "error" && (
                  <p className="transfer-detail">{item.detail}</p>
                )}
                {item.error && (
                  <p className="transfer-error" role="alert">
                    {item.error}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
