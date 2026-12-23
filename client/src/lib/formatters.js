export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** unit;
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatDate(isoString) {
  if (!isoString) return "—";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function readableFileType(file) {
  const ext = (file.extension || "").replace(/^\./, "").toUpperCase();
  if (ext) return `${ext} file`;
  if (file.mimeType && file.mimeType !== "application/octet-stream") return file.mimeType;
  return "Binary file";
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"]);
const TEXT_EXTS = new Set([".txt", ".md", ".json", ".csv", ".log", ".xml", ".yml", ".yaml", ".js", ".css", ".html"]);
const VIDEO_EXTS = new Set([".mp4", ".webm", ".ogg", ".mov", ".mkv"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac"]);
const ARCHIVE_EXTS = new Set([".zip", ".tar", ".gz", ".rar", ".7z"]);

export function getFileKind(file) {
  const mime = (file?.mimeType || "").toLowerCase();
  const ext = (file?.extension || "").toLowerCase();

  if (mime.startsWith("image/") || IMAGE_EXTS.has(ext)) return "image";
  if (mime === "application/pdf" || ext === ".pdf") return "pdf";
  if (mime.startsWith("video/") || VIDEO_EXTS.has(ext)) return "video";
  if (mime.startsWith("audio/") || AUDIO_EXTS.has(ext)) return "audio";
  if (mime.startsWith("text/") || mime === "application/json" || TEXT_EXTS.has(ext)) return "text";
  if (ARCHIVE_EXTS.has(ext) || mime.includes("zip") || mime.includes("compressed")) return "archive";
  return "file";
}

export const STATUS_META = {
  completed: { label: "Stored", tone: "success" },
  initiated: { label: "Initialized", tone: "info" },
  in_progress: { label: "Uploading", tone: "info" },
  assembling: { label: "Verifying", tone: "info" },
  failed: { label: "Failed", tone: "danger" },
  aborted: { label: "Aborted", tone: "neutral" },
  storage_missing: { label: "Missing file", tone: "warning" },
};

export const PHASE_LABEL = {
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

export const ACTIVE_TRANSFER_PHASES = new Set([
  "queued",
  "hashing",
  "initializing",
  "uploading",
  "verifying",
  "assembling",
]);

export const BUSY_TRANSFER_PHASES = new Set([
  "hashing",
  "initializing",
  "uploading",
  "verifying",
  "assembling",
]);

export const isActiveTransferPhase = (phase) => ACTIVE_TRANSFER_PHASES.has(phase);
export const isBusyTransferPhase = (phase) => BUSY_TRANSFER_PHASES.has(phase);
export const formatTransferUnitLabel = (item) =>
  item?.storageProvider === "s3" ? "parts uploaded" : "chunks verified";
