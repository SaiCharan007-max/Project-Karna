import { useRef, useState } from "react";
import { STATUS_META, formatBytes, formatDate } from "../lib/formatters.js";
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

export function UploadsPage({
  transfers,
  uploadMode,
  storageProvider = "local",
  onUploadModeChange,
  onDropFiles,
  onPause,
  onResume,
  onRetry,
  onCancel,
  onClearDone,
  onSelectResumeFile,
  serverFiles,
  onDeleteServerUpload,
}) {
  const zoneInputRef = useRef(null);
  const [zoneDragging, setZoneDragging] = useState(false);

  const nonCompletedServerUploads = serverFiles.filter((f) => f.status !== "completed");
  const activeCount = transfers.filter((t) =>
    ["queued", "hashing", "initializing", "uploading", "verifying", "assembling"].includes(t.phase),
  ).length;
  const completedCount = transfers.filter((t) => t.phase === "complete").length;

  return (
    <div className="page-stack">
      <section className="surface-card">
        <header className="surface-card-header">
          <div>
            <h3>Upload Files</h3>
            <span>
              {storageProvider === "s3"
                ? "Direct-to-S3 64 MiB multipart upload with SHA-256 verification"
                : "Choose resumable 64 MiB chunked transfer or single-request multipart upload"}
            </span>
          </div>

          {storageProvider !== "s3" && (
            <div className="mode-toggle" role="group" aria-label="Upload protocol">
            <button
              type="button"
              className={uploadMode === "auto" ? "is-active" : ""}
              onClick={() => onUploadModeChange("auto")}
            >
              Resumable (64 MiB chunks)
            </button>
            <button
              type="button"
              className={uploadMode === "standard" ? "is-active" : ""}
              onClick={() => onUploadModeChange("standard")}
            >
              Normal Multipart (&lt; 64 MiB)
            </button>
          </div>
          )}
        </header>

        <input
          ref={zoneInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) {
              onDropFiles(e.target.files);
            }
            e.target.value = "";
          }}
        />

        <div
          className={`upload-dropzone ${zoneDragging ? "is-dragging" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setZoneDragging(true);
          }}
          onDragLeave={() => setZoneDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setZoneDragging(false);
            if (e.dataTransfer.files?.length) {
              onDropFiles(e.dataTransfer.files);
            }
          }}
        >
          <div className="empty-icon">
            <Icon name="upload" size={24} />
          </div>
          <h4>Drop files here to upload</h4>
          <p>
            {storageProvider === "s3"
              ? "Computes SHA-256 incrementally, splits into 64 MiB parts, uploads concurrently via presigned S3 URLs, and verifies whole-file integrity on the server."
              : uploadMode === "standard"
                ? "Streams via Busboy multipart upload with SHA-256 integrity validation (files >= 64 MiB automatically use resumable chunks)."
                : "Computes SHA-256, splits into 64 MiB binary chunks, persists resume state in localStorage, and verifies via BullMQ workers."}
          </p>
          <button
            type="button"
            className="btn-primary"
            onClick={() => zoneInputRef.current?.click()}
          >
            <Icon name="plus" size={15} />
            <span>Select files</span>
          </button>
        </div>
      </section>

      <section className="surface-card">
        <header className="surface-card-header">
          <div>
            <h3>Transfer Queue</h3>
            <span>
              {activeCount > 0
                ? `${activeCount} active transfer${activeCount === 1 ? "" : "s"}`
                : `${transfers.length} transfer${transfers.length === 1 ? "" : "s"} in this session`}
            </span>
          </div>
          {completedCount > 0 && (
            <button type="button" className="btn-secondary" onClick={onClearDone}>
              Clear completed
            </button>
          )}
        </header>

        {transfers.length === 0 ? (
          <div className="card-empty">
            <p>
              No active transfers in your browser queue. Drop files above or resume a paused session
              after reload.
            </p>
          </div>
        ) : (
          <div className="queue-list">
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
                <article key={item.localId} className="queue-card">
                  <div className="queue-card-top">
                    <div className="queue-card-title">
                      <strong title={item.fileName}>{item.fileName}</strong>
                      <span className="tabular-num">
                        {formatBytes(item.fileSize)} · {PHASE_LABEL[item.phase] || item.phase}
                        {item.totalChunks > 0 && item.phase !== "complete" && (
                          <>
                            {" "}
                            · {item.uploadedChunks?.length || 0}/{item.totalChunks}{" "}
                            {item.storageProvider === "s3" ? "parts uploaded" : "chunks verified"}
                          </>
                        )}
                      </span>
                    </div>

                    <div className="queue-card-actions">
                      {busy && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => onPause(item.localId)}
                        >
                          <Icon name="pause" size={13} />
                          <span>Pause</span>
                        </button>
                      )}

                      {item.phase === "paused" && item.file && (
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() => onResume(item.localId)}
                        >
                          <Icon name="play" size={13} />
                          <span>Resume</span>
                        </button>
                      )}

                      {item.phase === "paused" && !item.file && (
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() => onSelectResumeFile(item)}
                        >
                          <Icon name="upload" size={13} />
                          <span>Reselect file</span>
                        </button>
                      )}

                      {item.phase === "error" && item.file && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => onRetry(item.localId)}
                        >
                          <Icon name="refresh" size={13} />
                          <span>Retry</span>
                        </button>
                      )}

                      {item.phase !== "complete" && (
                        <button
                          type="button"
                          className="btn-secondary is-danger-text"
                          onClick={() => onCancel(item.localId)}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="progress-track">
                    <div className="progress-accepted" style={{ width: `${acceptedPct}%` }} />
                    <div
                      className={`progress-verified ${item.phase === "error" ? "is-error" : ""} ${
                        item.phase === "complete" ? "is-complete" : ""
                      }`}
                      style={{ width: `${verifiedPct}%` }}
                    />
                  </div>

                  <div className="queue-card-footer">
                    <span className={item.error ? "text-danger" : ""}>
                      {item.error || item.detail}
                    </span>
                    <span className="tabular-num">{verifiedPct}%</span>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {nonCompletedServerUploads.length > 0 && (
        <section className="surface-card">
          <header className="surface-card-header">
            <div>
              <h3>Server Upload Sessions</h3>
              <span>Incomplete or failed upload sessions recorded in PostgreSQL</span>
            </div>
          </header>

          <ul className="compact-list">
            {nonCompletedServerUploads.map((file) => {
              const meta = STATUS_META[file.status] || { label: file.status, tone: "neutral" };
              return (
                <li key={file.id} className="compact-row">
                  <div className="compact-row-text">
                    <strong title={file.name}>{file.name}</strong>
                    <span>
                      {formatBytes(file.size)}
                      {file.totalChunks
                        ? ` · ${file.verifiedChunks || 0}/${file.totalChunks} chunks`
                        : file.totalParts
                          ? ` · ${file.totalParts} parts`
                          : ""}{" "}
                      · {formatDate(file.createdAt)}
                    </span>
                  </div>
                  <div className="row-actions-inline">
                    <span className={`status-pill tone-${meta.tone}`}>
                      <span className="status-dot" aria-hidden="true" />
                      <span>{meta.label}</span>
                    </span>
                    <button
                      type="button"
                      className="action-icon is-danger"
                      onClick={() => onDeleteServerUpload(file)}
                      disabled={file.status === "assembling"}
                      aria-label={`Delete ${file.name}`}
                      title="Delete session"
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
