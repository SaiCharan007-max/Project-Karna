import { useEffect, useRef, useState } from "react";
import { fetchFileBlobUrl, getFileDownloadUrl } from "../api/uploadsApi.js";
import {
  STATUS_META,
  formatBytes,
  formatDate,
  getFileKind,
  readableFileType,
} from "../lib/formatters.js";
import { Icon } from "./Icons.jsx";

function FileThumb({ file }) {
  const kind = getFileKind(file);
  const extLabel = file.extension ? file.extension.replace(/^\./, "").toUpperCase() : "";
  const [thumbUrl, setThumbUrl] = useState("");
  const isCompletedImage = kind === "image" && file.status === "completed";

  useEffect(() => {
    if (!isCompletedImage) {
      setThumbUrl("");
      return undefined;
    }

    let objectUrl = "";
    const controller = new AbortController();

    if (file.storageProvider === "s3") {
      getFileDownloadUrl(file.id, { inline: true, signal: controller.signal })
        .then(({ url }) => setThumbUrl(url))
        .catch(() => {
          if (!controller.signal.aborted) {
            setThumbUrl("");
          }
        });
      return () => controller.abort();
    }

    fetchFileBlobUrl(file.id, { inline: true, signal: controller.signal })
      .then((url) => {
        objectUrl = url;
        setThumbUrl(url);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setThumbUrl("");
        }
      });

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [file.id, file.storageProvider, isCompletedImage]);

  if (isCompletedImage && thumbUrl) {
    return (
      <div className="card-thumb is-image">
        <img
          src={thumbUrl}
          alt={file.name}
          loading="lazy"
        />
      </div>
    );
  }
  return (
    <div className={`card-thumb kind-${kind}`}>
      <div className="thumb-emblem">
        <Icon name={kind} size={24} />
      </div>
      {extLabel && <span className="thumb-ext">{extLabel}</span>}
    </div>
  );
}

function FileActionsMenu({ file, onOpenFile, onDownloadFile, onInspectFile, onRenameFile, onDeleteFile }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const run = (fn) => {
    setOpen(false);
    fn(file);
  };

  return (
    <div className="file-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className="action-icon"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
        aria-label={`Actions for ${file.name}`}
        aria-expanded={open}
        aria-haspopup="menu"
        title="File actions"
      >
        <Icon name="moreVertical" size={14} />
      </button>

      {open && (
        <div className="dropdown-menu file-actions-menu" role="menu">
          <button type="button" className="dropdown-item" role="menuitem" onClick={() => run(onOpenFile)}>
            <Icon name="eye" size={14} />
            <span>Preview</span>
          </button>
          {file.status === "completed" && (
            <button
              type="button"
              className="dropdown-item"
              role="menuitem"
              onClick={() => run(onDownloadFile)}
            >
              <Icon name="download" size={14} />
              <span>Download</span>
            </button>
          )}
          <button
            type="button"
            className="dropdown-item"
            role="menuitem"
            onClick={() => run(onInspectFile)}
          >
            <Icon name="info" size={14} />
            <span>Details</span>
          </button>
          <button
            type="button"
            className="dropdown-item"
            role="menuitem"
            disabled={file.status === "assembling"}
            onClick={() => run(onRenameFile)}
          >
            <Icon name="edit" size={14} />
            <span>Rename</span>
          </button>
          <div className="dropdown-divider" />
          <button
            type="button"
            className="dropdown-item is-danger"
            role="menuitem"
            disabled={file.status === "assembling"}
            onClick={() => run(onDeleteFile)}
          >
            <Icon name="trash" size={14} />
            <span>{file.status === "completed" ? "Delete" : "Cancel & Delete"}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function StatusPill({ file }) {
  const meta = STATUS_META[file.status] || { label: file.status, tone: "neutral" };
  const chunkInfo =
    file.totalChunks && file.status !== "completed" && file.verifiedChunks !== null
      ? ` ${file.verifiedChunks}/${file.totalChunks}`
      : file.totalParts && file.status !== "completed"
        ? ` ${file.totalParts} parts`
        : "";
  return (
    <span className={`status-pill tone-${meta.tone}`}>
      <span className="status-dot" aria-hidden="true" />
      <span>
        {meta.label}
        {chunkInfo}
      </span>
    </span>
  );
}

export function FileExplorer({
  title,
  files,
  total,
  loading,
  error,
  search,
  onSearchChange,
  statusFilter = "all",
  onStatusFilterChange,
  sortBy,
  sortOrder,
  onSortChange,
  viewMode,
  onViewModeChange,
  onRefresh,
  onTriggerUpload,
  onOpenFile,
  onDownloadFile,
  onRenameFile,
  onInspectFile,
  onDeleteFile,
}) {
  const searchRef = useRef(null);

  useEffect(() => {
    const onKeyDown = (e) => {
      const tag = document.activeElement?.tagName;
      const editing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (!editing && e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const toggleSort = (column) => {
    if (sortBy === column) {
      onSortChange(column, sortOrder === "asc" ? "desc" : "asc");
    } else {
      onSortChange(column, column === "name" ? "asc" : "desc");
    }
  };

  return (
    <div className="explorer-container">
      <header className="explorer-header">
        <div className="title-block">
          <div className="title-eyebrow">Karna Vault</div>
          <div className="title-row">
            <h1>{title}</h1>
            <span className="count-label">
              {total} {total === 1 ? "item" : "items"}
            </span>
          </div>
        </div>

        <div className="toolbar">
          <div className="search-box">
            <Icon name="search" size={15} className="search-icon" />
            <input
              ref={searchRef}
              type="search"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search files…"
              aria-label="Search files by name"
            />
            {search ? (
              <button
                type="button"
                className="icon-clear"
                onClick={() => onSearchChange("")}
                aria-label="Clear search"
              >
                <Icon name="close" size={13} />
              </button>
            ) : (
              <kbd className="search-shortcut" aria-hidden="true">
                /
              </kbd>
            )}
          </div>

          {onStatusFilterChange && (
            <div className="control-pill">
              <label htmlFor="status-filter" className="sr-only">
                Filter by status
              </label>
              <select
                id="status-filter"
                value={statusFilter}
                onChange={(e) => onStatusFilterChange(e.target.value)}
              >
                <option value="all">All files</option>
                <option value="completed">Completed</option>
                <option value="active">In progress</option>
                <option value="failed">Failed</option>
              </select>
            </div>
          )}

          <div className="control-pill">
            <label htmlFor="sort-select" className="sr-only">
              Sort by
            </label>
            <select
              id="sort-select"
              value={sortBy}
              onChange={(e) => onSortChange(e.target.value, sortOrder)}
            >
              <option value="date">Date</option>
              <option value="name">Name</option>
              <option value="size">Size</option>
            </select>
            <span className="pill-divider" aria-hidden="true" />
            <button
              type="button"
              className="pill-icon-btn"
              onClick={() => onSortChange(sortBy, sortOrder === "asc" ? "desc" : "asc")}
              aria-label={`Sort ${sortOrder === "asc" ? "descending" : "ascending"}`}
              title={sortOrder === "asc" ? "Ascending" : "Descending"}
            >
              <Icon name={sortOrder === "asc" ? "arrowUp" : "arrowDown"} size={14} />
            </button>
          </div>

          <div className="view-toggle" role="group" aria-label="View layout">
            <button
              type="button"
              className={viewMode === "grid" ? "is-active" : ""}
              onClick={() => onViewModeChange("grid")}
              aria-label="Grid view"
              title="Grid view"
            >
              <Icon name="grid" size={15} />
            </button>
            <button
              type="button"
              className={viewMode === "list" ? "is-active" : ""}
              onClick={() => onViewModeChange("list")}
              aria-label="List view"
              title="List view"
            >
              <Icon name="list" size={15} />
            </button>
          </div>

          <button
            type="button"
            className={`icon-btn ${loading ? "is-spinning" : ""}`}
            onClick={onRefresh}
            aria-label="Refresh files"
            title="Refresh"
          >
            <Icon name="refresh" size={15} />
          </button>

          <button type="button" className="toolbar-upload-btn" onClick={onTriggerUpload}>
            <Icon name="plus" size={15} />
            <span>Upload</span>
          </button>
        </div>
      </header>

      {error && (
        <div className="banner-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={onRefresh}>
            Retry
          </button>
        </div>
      )}

      {loading && files.length === 0 ? (
        <div className="empty-panel">
          <div className="spinner" />
          <p>Loading your collection…</p>
        </div>
      ) : files.length === 0 ? (
        <div className="empty-panel">
          <div className="empty-icon">
            <Icon name={search ? "search" : "files"} size={24} />
          </div>
          <h2>{search ? "No matching files" : "Your vault is empty"}</h2>
          <p>
            {search
              ? `No files matched “${search}”. Try adjusting your search term.`
              : "Drop files anywhere on this canvas or choose a file to store securely with 64 MiB verified chunks."}
          </p>
          {search ? (
            <button type="button" className="btn-secondary" onClick={() => onSearchChange("")}>
              Clear search
            </button>
          ) : (
            <button type="button" className="btn-primary" onClick={onTriggerUpload}>
              <Icon name="upload" size={15} />
              <span>Upload your first file</span>
            </button>
          )}
        </div>
      ) : viewMode === "grid" ? (
        <div className="file-grid">
          {files.map((file) => (
            <article key={file.id} className="file-card">
              <div className="card-preview-wrap">
                <button
                  type="button"
                  className="card-preview-trigger"
                  onClick={() => onOpenFile(file)}
                  aria-label={`Open ${file.name}`}
                >
                  <FileThumb file={file} />
                </button>

                <div className="card-hover-actions">
                  {file.status === "completed" && (
                    <button
                      type="button"
                      className="action-icon"
                      onClick={() => onDownloadFile(file)}
                      title="Download"
                      aria-label={`Download ${file.name}`}
                    >
                      <Icon name="download" size={14} />
                    </button>
                  )}
                  <FileActionsMenu
                    file={file}
                    onOpenFile={onOpenFile}
                    onDownloadFile={onDownloadFile}
                    onInspectFile={onInspectFile}
                    onRenameFile={onRenameFile}
                    onDeleteFile={onDeleteFile}
                  />
                </div>
              </div>

              <div className="card-body">
                <button
                  type="button"
                  className="card-title"
                  onClick={() => onOpenFile(file)}
                  title={file.name}
                >
                  {file.name}
                </button>
                <div className="card-footer">
                  <div className="card-meta">
                    <span className="tabular-num">{formatBytes(file.size)}</span>
                    <span className="meta-dot">·</span>
                    <span>{formatDate(file.createdAt)}</span>
                  </div>
                  <StatusPill file={file} />
                </div>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="file-table">
            <thead>
              <tr>
                <th>
                  <button type="button" className="sort-col" onClick={() => toggleSort("name")}>
                    <span>Name</span>
                    {sortBy === "name" && (
                      <Icon name={sortOrder === "asc" ? "arrowUp" : "arrowDown"} size={12} />
                    )}
                  </button>
                </th>
                <th>Type</th>
                <th>
                  <button type="button" className="sort-col" onClick={() => toggleSort("size")}>
                    <span>Size</span>
                    {sortBy === "size" && (
                      <Icon name={sortOrder === "asc" ? "arrowUp" : "arrowDown"} size={12} />
                    )}
                  </button>
                </th>
                <th>
                  <button type="button" className="sort-col" onClick={() => toggleSort("date")}>
                    <span>Uploaded</span>
                    {sortBy === "date" && (
                      <Icon name={sortOrder === "asc" ? "arrowUp" : "arrowDown"} size={12} />
                    )}
                  </button>
                </th>
                <th>Status</th>
                <th className="col-actions">Actions</th>
              </tr>
            </thead>
            <tbody>
              {files.map((file) => {
                const kind = getFileKind(file);
                return (
                  <tr key={file.id}>
                    <td>
                      <button
                        type="button"
                        className="table-name-btn"
                        onClick={() => onOpenFile(file)}
                      >
                        <span className={`table-icon kind-${kind}`}>
                          <Icon name={kind} size={15} />
                        </span>
                        <span className="table-filename" title={file.name}>
                          {file.name}
                        </span>
                      </button>
                    </td>
                    <td className="muted-cell">{readableFileType(file)}</td>
                    <td className="mono-cell">{formatBytes(file.size)}</td>
                    <td className="muted-cell">{formatDate(file.createdAt)}</td>
                    <td>
                      <StatusPill file={file} />
                    </td>
                    <td className="col-actions">
                      <div className="row-actions">
                        {file.status === "completed" && (
                          <button
                            type="button"
                            className="action-icon"
                            onClick={() => onDownloadFile(file)}
                            title="Download"
                            aria-label={`Download ${file.name}`}
                          >
                            <Icon name="download" size={14} />
                          </button>
                        )}
                        <FileActionsMenu
                          file={file}
                          onOpenFile={onOpenFile}
                          onDownloadFile={onDownloadFile}
                          onInspectFile={onInspectFile}
                          onRenameFile={onRenameFile}
                          onDeleteFile={onDeleteFile}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
