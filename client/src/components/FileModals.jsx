import { useEffect, useState } from "react";
import {
  fetchFileBlobUrl,
  fetchFileForDownload,
  getFileDownloadUrl,
  getFileMetadata,
} from "../api/uploadsApi.js";
import {
  STATUS_META,
  formatBytes,
  formatDate,
  getFileKind,
  readableFileType,
} from "../lib/formatters.js";
import { Icon } from "./Icons.jsx";

function useEscapeClose(active, onClose, disabled = false) {
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !disabled) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, onClose, disabled]);
}

export function FilePreviewModal({ file, onClose, onDownload, onInspect }) {
  const [textContent, setTextContent] = useState(null);
  const [textError, setTextError] = useState("");
  const [mediaUrl, setMediaUrl] = useState("");
  const [mediaError, setMediaError] = useState("");

  useEscapeClose(Boolean(file), onClose);

  const kind = file ? getFileKind(file) : "file";
  const isMediaKind = kind === "image" || kind === "pdf" || kind === "video" || kind === "audio";

  useEffect(() => {
    if (!file || file.status !== "completed" || kind !== "text") {
      setTextContent(null);
      setTextError("");
      return;
    }

    if (file.size > 1024 * 1024) {
      setTextError("Text file exceeds 1 MB preview limit; download to view the complete file.");
      return;
    }

    const controller = new AbortController();
    setTextContent(null);
    setTextError("");

    fetchFileForDownload(file.id, {
      inline: true,
      storageProvider: file.storageProvider,
      signal: controller.signal,
    })
      .then((res) => res.text())
      .then(setTextContent)
      .catch((err) => {
        if (err.name !== "AbortError") {
          setTextError(err.message || "Unable to preview this file.");
        }
      });

    return () => controller.abort();
  }, [file, kind]);

  useEffect(() => {
    setMediaUrl("");
    setMediaError("");

    if (!file || file.status !== "completed" || !isMediaKind) {
      return undefined;
    }

    let objectUrl = "";
    const controller = new AbortController();

    if (file.storageProvider === "s3") {
      getFileDownloadUrl(file.id, { inline: true, signal: controller.signal })
        .then(({ url }) => setMediaUrl(url))
        .catch((err) => {
          if (err.name !== "AbortError") {
            setMediaError(err.message || "Unable to load preview from S3.");
          }
        });
      return () => controller.abort();
    }

    fetchFileBlobUrl(file.id, { inline: true, signal: controller.signal })
      .then((url) => {
        objectUrl = url;
        setMediaUrl(url);
      })
      .catch((err) => {
        if (err.name !== "AbortError") {
          setMediaError(err.message || "Unable to load preview from storage.");
        }
      });

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [file, isMediaKind]);

  if (!file) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${file.name}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel preview-modal">
        <header className="modal-header">
          <div className="modal-title-group">
            <span className={`modal-kind-badge kind-${kind}`}>
              <Icon name={kind} size={17} />
            </span>
            <div>
              <h2 title={file.name}>{file.name}</h2>
              <span>
                {formatBytes(file.size)} · {readableFileType(file)}
              </span>
            </div>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn-secondary" onClick={() => onInspect(file)}>
              <Icon name="info" size={14} />
              <span>Details</span>
            </button>
            {file.status === "completed" && (
              <button type="button" className="btn-primary" onClick={() => onDownload(file)}>
                <Icon name="download" size={14} />
                <span>Download</span>
              </button>
            )}
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close preview">
              <Icon name="close" size={15} />
            </button>
          </div>
        </header>

        <div className="preview-body">
          {file.status !== "completed" ? (
            <div className="preview-fallback">
              <div className="empty-icon">
                <Icon name={kind} size={26} />
              </div>
              <h3>File not ready for preview</h3>
              <p>
                Status: <strong>{(STATUS_META[file.status] || { label: file.status }).label}</strong>
                {file.status === "storage_missing"
                  ? " — Stored object could not be located on disk."
                  : ""}
              </p>
            </div>
          ) : mediaError ? (
            <div className="preview-fallback">
              <div className="empty-icon">
                <Icon name={kind} size={26} />
              </div>
              <h3>Unable to render preview</h3>
              <p>{mediaError}</p>
              <button type="button" className="btn-primary" onClick={() => onDownload(file)}>
                <Icon name="download" size={14} />
                <span>Download file</span>
              </button>
            </div>
          ) : isMediaKind && !mediaUrl ? (
            <div className="preview-fallback">
              <div className="spinner" />
              <p>Loading preview…</p>
            </div>
          ) : kind === "image" ? (
            <img
              src={mediaUrl}
              alt={file.name}
              className="preview-image"
              onError={() => setMediaError("The image could not be loaded from storage.")}
            />
          ) : kind === "pdf" ? (
            <iframe title={file.name} src={mediaUrl} className="preview-pdf" />
          ) : kind === "video" ? (
            <video controls src={mediaUrl} className="preview-video" />
          ) : kind === "audio" ? (
            <div className="preview-fallback">
              <div className="empty-icon">
                <Icon name="audio" size={26} />
              </div>
              <audio controls src={mediaUrl} className="preview-audio" />
            </div>
          ) : kind === "text" ? (
            textError ? (
              <div className="preview-fallback">
                <p>{textError}</p>
                <button type="button" className="btn-primary" onClick={() => onDownload(file)}>
                  Download file
                </button>
              </div>
            ) : textContent === null ? (
              <div className="preview-fallback">
                <div className="spinner" />
                <p>Loading document…</p>
              </div>
            ) : (
              <pre className="preview-text">{textContent}</pre>
            )
          ) : (
            <div className="preview-fallback">
              <div className="empty-icon">
                <Icon name={kind} size={26} />
              </div>
              <h3>Preview unavailable</h3>
              <p>Download this {readableFileType(file)} to open it locally.</p>
              <button type="button" className="btn-primary" onClick={() => onDownload(file)}>
                <Icon name="download" size={14} />
                <span>Download file</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function FileDetailsDrawer({ file, onClose, onDownload, onRename, onDelete }) {
  const [details, setDetails] = useState(file);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [copiedField, setCopiedField] = useState("");

  useEscapeClose(Boolean(file), onClose);

  useEffect(() => {
    if (!file) return;
    setDetails(file);
    setError("");
    setLoading(true);
    const controller = new AbortController();

    getFileMetadata(file.id, { signal: controller.signal })
      .then(setDetails)
      .catch((err) => {
        if (err.name !== "AbortError") setError(err.message);
      })
      .finally(() => setLoading(false));

    return () => controller.abort();
  }, [file]);

  if (!file) return null;
  const info = details || file;
  const kind = getFileKind(info);
  const statusMeta = STATUS_META[info.status] || { label: info.status, tone: "neutral" };

  const copyValue = async (field, value) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField(""), 1500);
    } catch {
      // ignore clipboard restrictions
    }
  };

  return (
    <aside className="details-drawer" aria-label="File details">
      <header className="drawer-header">
        <h2>Inspector</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close details">
          <Icon name="close" size={15} />
        </button>
      </header>

      <div className="drawer-body">
        <div className="drawer-file-title">
          <span className={`drawer-kind-badge kind-${kind}`}>
            <Icon name={kind} size={20} />
          </span>
          <div>
            <strong>{info.name}</strong>
            <span className={`status-pill tone-${statusMeta.tone}`}>
              <span className="status-dot" aria-hidden="true" />
              <span>{statusMeta.label}</span>
            </span>
          </div>
        </div>

        {loading && <p className="muted-note">Refreshing metadata…</p>}
        {error && <p className="inline-error">{error}</p>}

        <dl className="details-list">
          <div>
            <dt>File ID</dt>
            <dd className="mono-copy">
              <code>{info.id}</code>
              <button type="button" className="copy-mini" onClick={() => copyValue("id", info.id)}>
                <Icon name={copiedField === "id" ? "check" : "copy"} size={12} />
                <span>{copiedField === "id" ? "Copied" : "Copy"}</span>
              </button>
            </dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd className="tabular-num">
              {formatBytes(info.size)} ({info.size?.toLocaleString?.() || 0} bytes)
            </dd>
          </div>
          <div>
            <dt>Format</dt>
            <dd>{info.mimeType || readableFileType(info)}</dd>
          </div>
          <div>
            <dt>Extension</dt>
            <dd>{info.extension || "—"}</dd>
          </div>
          <div>
            <dt>Created</dt>
            <dd>{formatDate(info.createdAt)}</dd>
          </div>
          <div>
            <dt>Modified</dt>
            <dd>{formatDate(info.updatedAt)}</dd>
          </div>
          {(info.totalChunks !== null || info.totalParts !== null) && (
            <div>
              <dt>{info.storageProvider === "s3" ? "S3 Parts" : "Chunks"}</dt>
              <dd className="tabular-num">
                {info.storageProvider === "s3"
                  ? `${info.totalParts || 0} parts (${formatBytes(info.chunkSize || 0)}/part)`
                  : `${info.verifiedChunks ?? 0} / ${info.totalChunks} verified (${formatBytes(info.chunkSize || 0)})`}
              </dd>
            </div>
          )}
          {info.hash && (
            <div>
              <dt>SHA-256 Digest</dt>
              <dd className="mono-copy">
                <code>{info.hash}</code>
                <button
                  type="button"
                  className="copy-mini"
                  onClick={() => copyValue("hash", info.hash)}
                >
                  <Icon name={copiedField === "hash" ? "check" : "copy"} size={12} />
                  <span>{copiedField === "hash" ? "Copied" : "Copy"}</span>
                </button>
              </dd>
            </div>
          )}
        </dl>

        <div className="drawer-actions">
          {info.status === "completed" && (
            <button type="button" className="btn-primary" onClick={() => onDownload(info)}>
              <Icon name="download" size={14} />
              <span>Download</span>
            </button>
          )}
          <div className="drawer-secondary-row">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => onRename(info)}
              disabled={info.status === "assembling"}
            >
              <Icon name="edit" size={14} />
              <span>Rename</span>
            </button>
            <button
              type="button"
              className="btn-danger-ghost"
              onClick={() => onDelete(info)}
              disabled={info.status === "assembling"}
            >
              <Icon name="trash" size={14} />
              <span>Delete</span>
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}

export function RenameModal({ file, onClose, onConfirm }) {
  const [name, setName] = useState(file?.name || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEscapeClose(Boolean(file), onClose, saving);

  useEffect(() => {
    setName(file?.name || "");
    setError("");
  }, [file]);

  if (!file) return null;

  const submit = async (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Filename is required.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onConfirm(file, trimmed);
      onClose();
    } catch (err) {
      setError(err.message || "Failed to rename file.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Rename file"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <form className="modal-panel small-modal" onSubmit={submit}>
        <header className="modal-header">
          <h2>Rename file</h2>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close"
            disabled={saving}
          >
            <Icon name="close" size={15} />
          </button>
        </header>
        <div className="modal-body">
          <label htmlFor="rename-input" className="field-label">
            Filename
          </label>
          <input
            id="rename-input"
            className="text-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
          {error && <p className="inline-error">{error}</p>}
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={saving}>
            {saving ? "Saving…" : "Save changes"}
          </button>
        </footer>
      </form>
    </div>
  );
}

export function DeleteConfirmModal({ file, onClose, onConfirm }) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  useEscapeClose(Boolean(file), onClose, deleting);

  useEffect(() => {
    setError("");
    setDeleting(false);
  }, [file]);

  if (!file) return null;

  const confirm = async () => {
    setDeleting(true);
    setError("");
    try {
      await onConfirm(file);
      onClose();
    } catch (err) {
      setError(err.message || "Failed to delete file.");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Confirm deletion"
      onClick={(e) => {
        if (e.target === e.currentTarget && !deleting) onClose();
      }}
    >
      <div className="modal-panel small-modal">
        <header className="modal-header">
          <h2>Delete permanently</h2>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close"
            disabled={deleting}
          >
            <Icon name="close" size={15} />
          </button>
        </header>
        <div className="modal-body">
          <p className="confirm-copy">
            <strong>{file.name}</strong> ({formatBytes(file.size)}) and its stored data will be permanently removed from Karna. This cannot be undone.
          </p>
          {error && <p className="inline-error">{error}</p>}
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={deleting}>
            Cancel
          </button>
          <button type="button" className="btn-danger" onClick={confirm} disabled={deleting}>
            {deleting ? "Deleting…" : "Delete file"}
          </button>
        </footer>
      </div>
    </div>
  );
}
