import { supabase } from "../lib/supabase.js";

const apiBase = import.meta.env?.VITE_API_URL || "";

let unauthorizedHandler = null;
let authClientOverride = null;

export function setUnauthorizedHandler(handler) {
  unauthorizedHandler = typeof handler === "function" ? handler : null;
}

export function setAuthClientForTesting(client) {
  authClientOverride = client || null;
}

function getClient() {
  return authClientOverride || supabase;
}

export class ApiError extends Error {
  constructor(message, status, payload = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
}

async function getAccessToken() {
  const client = getClient();
  if (!client) return null;
  const { data } = await client.auth.getSession();
  return data?.session?.access_token || null;
}

async function refreshAccessToken() {
  const client = getClient();
  if (!client?.auth?.refreshSession) return null;
  try {
    const { data, error } = await client.auth.refreshSession();
    if (error) return null;
    return data?.session?.access_token || null;
  } catch {
    return null;
  }
}

async function getAuthHeaders(extraHeaders = {}, explicitToken = null) {
  const token = explicitToken ?? (await getAccessToken());
  if (!token) {
    return extraHeaders;
  }
  return {
    ...extraHeaders,
    Authorization: `Bearer ${token}`,
  };
}

async function parseJsonSafe(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export function formatHttpErrorMessage(status, payload, fallback) {
  if (payload?.message) return payload.message;
  if (status === 401) return "Your session has expired. Please sign in again.";
  if (status === 403) return "You do not have permission to perform this action.";
  if (status === 404) return "The requested file or upload could not be found.";
  if (status >= 500) return "Server error while processing your request. Please try again.";
  return fallback || "Request failed";
}

async function notifyIfUnauthorized(status) {
  if (status === 401 && unauthorizedHandler) {
    await unauthorizedHandler();
  }
}

/**
 * Shared authenticated fetch wrapper:
 * - Attaches Supabase Bearer token
 * - Retries once after refreshing an expired access token on 401
 * - Invokes unauthorizedHandler if session cannot be recovered
 * - Maps HTTP status codes and network errors into ApiError
 */
async function apiFetch(path, { method = "GET", headers = {}, body, signal, fallbackError } = {}) {
  const url = `${apiBase}${path}`;

  const performFetch = async (tokenOverride = null) => {
    try {
      return await fetch(url, {
        method,
        headers: await getAuthHeaders(headers, tokenOverride),
        body,
        signal,
      });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new ApiError("Unable to reach server. Check your connection and try again.", 0);
    }
  };

  let response = await performFetch();

  if (response.status === 401) {
    const refreshedToken = await refreshAccessToken();
    if (refreshedToken) {
      response = await performFetch(refreshedToken);
    }
    if (response.status === 401) {
      const payload = await parseJsonSafe(response);
      await notifyIfUnauthorized(401);
      throw new ApiError(formatHttpErrorMessage(401, payload, fallbackError), 401, payload);
    }
  }

  return response;
}

async function apiJson(path, options = {}) {
  const response = await apiFetch(path, options);
  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw new ApiError(
      formatHttpErrorMessage(response.status, payload, options.fallbackError),
      response.status,
      payload,
    );
  }
  return payload;
}

function sendAuthenticatedXhr({ method, path, headers, body, onUploadProgress, signal, abortMessage, networkMessage, acceptStatus }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException(abortMessage, "AbortError"));
      return;
    }

    let abortedBeforeOpen = false;
    const onPreAbort = () => {
      abortedBeforeOpen = true;
    };
    signal?.addEventListener("abort", onPreAbort, { once: true });

    getAuthHeaders(headers)
      .then((resolvedHeaders) => {
        signal?.removeEventListener("abort", onPreAbort);
        if (abortedBeforeOpen || signal?.aborted) {
          reject(new DOMException(abortMessage, "AbortError"));
          return;
        }

        const request = new XMLHttpRequest();
        request.open(method, `${apiBase}${path}`);
        for (const [key, value] of Object.entries(resolvedHeaders)) {
          request.setRequestHeader(key, value);
        }

        const onAbort = () => request.abort();
        signal?.addEventListener("abort", onAbort, { once: true });

        request.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            onUploadProgress?.(event.loaded, event.total);
          }
        };

        request.onabort = () => {
          signal?.removeEventListener("abort", onAbort);
          reject(new DOMException(abortMessage, "AbortError"));
        };

        request.onerror = () => {
          signal?.removeEventListener("abort", onAbort);
          reject(new ApiError(networkMessage, 0));
        };

        request.onload = async () => {
          signal?.removeEventListener("abort", onAbort);
          let payload = {};
          try {
            payload = JSON.parse(request.responseText);
          } catch {
            // ignore non-JSON body
          }
          if (acceptStatus(request.status)) {
            resolve(payload);
            return;
          }
          await notifyIfUnauthorized(request.status);
          reject(
            new ApiError(
              formatHttpErrorMessage(request.status, payload, networkMessage),
              request.status,
              payload,
            ),
          );
        };

        request.send(body);
      })
      .catch((error) => {
        signal?.removeEventListener("abort", onPreAbort);
        reject(error);
      });
  });
}

/**
 * Fetch active upload storage configuration: GET /files/uploads/config
 */
export function getUploadConfig({ signal } = {}) {
  return apiJson("/files/uploads/config", {
    method: "GET",
    signal,
    fallbackError: "Failed to load upload configuration",
  });
}

/**
 * Normal multipart/form-data upload endpoint: POST /files/upload
 * Preserves the existing Busboy streaming upload behaviour.
 */
export function uploadStandardFile({ file, idempotencyKey, expectedHash, onProgress, signal }) {
  const data = new FormData();
  data.append("file", file, file.name);

  return sendAuthenticatedXhr({
    method: "POST",
    path: "/files/upload",
    headers: {
      "Idempotency-Key": idempotencyKey,
      "expected-size": String(file.size),
      "expected-hash": expectedHash,
    },
    body: data,
    onUploadProgress: (loaded, total) => onProgress?.(Math.round((loaded / total) * 100)),
    signal,
    abortMessage: "Upload aborted",
    networkMessage: "Network error during upload",
    acceptStatus: (status) => status >= 200 && status < 300,
  });
}

/**
 * Initialize or idempotently fetch a resumable upload session: POST /files/uploads
 */
export function initializeResumableUpload({
  idempotencyKey,
  fileName,
  mimeType,
  expectedSize,
  expectedHash,
  signal,
}) {
  return apiJson("/files/uploads", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      fileName,
      mimeType,
      expectedSize,
      expectedHash,
    }),
    signal,
    fallbackError: "Failed to initialize upload",
  });
}

/**
 * Upload one raw binary chunk slice: PUT /files/uploads/:fileId/chunks/:chunkId
 * Expects 202 Accepted ({ uploadId, chunkNumber, status: "pending_verification" }).
 */
export function uploadChunkBinary({ uploadId, chunkNumber, chunkBlob, chunkHash, onStreamProgress, signal }) {
  return sendAuthenticatedXhr({
    method: "PUT",
    path: `/files/uploads/${encodeURIComponent(uploadId)}/chunks/${chunkNumber}`,
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Chunk-Hash": chunkHash,
    },
    body: chunkBlob,
    onUploadProgress: onStreamProgress,
    signal,
    abortMessage: "Chunk upload aborted",
    networkMessage: `Network error uploading chunk ${chunkNumber + 1}`,
    acceptStatus: (status) => status === 202 || (status >= 200 && status < 300),
  });
}

/**
 * Request short-lived S3 presigned URLs for missing parts:
 * POST /files/uploads/:fileId/part-urls
 */
export function requestS3PartUrls(uploadId, partNumbers, { signal } = {}) {
  return apiJson(`/files/uploads/${encodeURIComponent(uploadId)}/part-urls`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ partNumbers }),
    signal,
    fallbackError: "Failed to generate S3 part upload URLs",
  });
}

/**
 * Inspect authoritative S3 part list: GET /files/uploads/:fileId/parts
 */
export function getS3UploadParts(uploadId, { signal } = {}) {
  return apiJson(`/files/uploads/${encodeURIComponent(uploadId)}/parts`, {
    method: "GET",
    signal,
    fallbackError: "Failed to fetch uploaded S3 parts",
  });
}

/**
 * Abort an S3 multipart upload: POST /files/uploads/:fileId/abort
 */
export function abortS3Upload(uploadId, { signal } = {}) {
  return apiJson(`/files/uploads/${encodeURIComponent(uploadId)}/abort`, {
    method: "POST",
    signal,
    fallbackError: "Failed to abort S3 upload",
  });
}

const extractS3XmlTag = (xml, tag) => {
  if (typeof xml !== "string" || !xml) return "";
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i").exec(xml);
  return match ? match[1].trim() : "";
};

/**
 * Classifies S3 HTTP error responses on presigned PUT uploads.
 * Only recognized presigned-URL expiration responses set `isExpiredUrl: true`;
 * authorization/signature errors (AccessDenied, SignatureDoesNotMatch, InvalidAccessKeyId)
 * are surfaced directly without triggering URL refresh loops.
 */
export function classifyS3PutError(status, responseText = "", partNumber = null) {
  const code = extractS3XmlTag(responseText, "Code");
  const message = extractS3XmlTag(responseText, "Message");
  const partLabel = partNumber !== null ? `part ${partNumber}` : "part";

  const isExpiredUrl =
    status === 403 &&
    (code === "ExpiredToken" ||
      code === "RequestExpired" ||
      (code === "AccessDenied" && /request has expired/i.test(message)));

  if (isExpiredUrl) {
    return {
      isExpiredUrl: true,
      errorCode: code,
      errorMessage: `Presigned URL expired for ${partLabel}`,
    };
  }

  if (status === 403) {
    const detail = code
      ? `${code}${message ? `: ${message}` : ""}`
      : "Authorization or signature error";
    return {
      isExpiredUrl: false,
      errorCode: code || null,
      errorMessage: `S3 rejected ${partLabel} (${detail})`,
    };
  }

  return {
    isExpiredUrl: false,
    errorCode: code || null,
    errorMessage: `S3 rejected ${partLabel} (HTTP ${status})`,
  };
}

/**
 * Upload one raw binary Blob slice directly to an S3 presigned URL via HTTP PUT.
 * Never attaches KARNA/Supabase Authorization headers.
 */
export function uploadPartToPresignedUrl({
  url,
  partBlob,
  partNumber,
  onStreamProgress,
  signal,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Part upload aborted", "AbortError"));
      return;
    }

    const request = new XMLHttpRequest();
    request.open("PUT", url);

    const onAbort = () => request.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onStreamProgress?.(event.loaded, event.total);
      }
    };

    request.onabort = () => {
      signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("Part upload aborted", "AbortError"));
    };

    request.onerror = () => {
      signal?.removeEventListener("abort", onAbort);
      reject(new ApiError(`Network error uploading part ${partNumber}`, 0));
    };

    request.onload = () => {
      signal?.removeEventListener("abort", onAbort);
      if (request.status >= 200 && request.status < 300) {
        const eTag =
          request.getResponseHeader("ETag") ||
          request.getResponseHeader("etag") ||
          null;
        resolve({ partNumber, eTag });
        return;
      }

      const body = request.responseText || "";
      const classified = classifyS3PutError(request.status, body, partNumber);

      reject(
        new ApiError(classified.errorMessage, request.status, {
          isExpiredUrl: classified.isExpiredUrl,
          errorCode: classified.errorCode,
          rawBody: body,
        }),
      );
    };

    request.send(partBlob);
  });
}

/**
 * Request a short-lived S3 presigned download URL: GET /files/:id/download-url
 */
export function getFileDownloadUrl(fileId, { inline = false, signal } = {}) {
  const path = `/files/${encodeURIComponent(fileId)}/download-url${inline ? "?inline=1" : ""}`;
  return apiJson(path, {
    method: "GET",
    signal,
    fallbackError: "Unable to obtain download URL",
  });
}

/**
 * Query server-side upload status: GET /files/uploads/:fileId/status
 */
export function getUploadStatus(uploadId, { signal } = {}) {
  return apiJson(`/files/uploads/${encodeURIComponent(uploadId)}/status`, {
    method: "GET",
    signal,
    fallbackError: "Failed to fetch upload status",
  });
}

/**
 * Assemble and verify final file: POST /files/uploads/:fileId/complete
 */
export function completeResumableUpload(uploadId, { signal } = {}) {
  return apiJson(`/files/uploads/${encodeURIComponent(uploadId)}/complete`, {
    method: "POST",
    signal,
    fallbackError: "Failed to complete upload",
  });
}

export function getFileContentUrl(fileId, { inline = false } = {}) {
  return `${apiBase}/files/${encodeURIComponent(fileId)}${inline ? "?inline=1" : ""}`;
}

/**
 * Download or preview completed file:
 * - For S3 files: fetches a short-lived presigned URL from KARNA and fetches directly from S3 (no Auth header).
 * - For local files: fetches from GET /files/:id with Authorization header.
 */
export async function fetchFileForDownload(
  fileId,
  { inline = false, storageProvider = null, signal } = {},
) {
  if (storageProvider === "s3") {
    const { url } = await getFileDownloadUrl(fileId, { inline, signal });
    let s3Response;
    try {
      s3Response = await fetch(url, { method: "GET", signal });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new ApiError("Unable to reach storage server. Check your connection and try again.", 0);
    }
    if (!s3Response.ok) {
      throw new ApiError(
        formatHttpErrorMessage(s3Response.status, {}, "Unable to retrieve file from S3"),
        s3Response.status,
      );
    }
    return s3Response;
  }

  const path = `/files/${encodeURIComponent(fileId)}${inline ? "?inline=1" : ""}`;
  const response = await apiFetch(path, {
    method: "GET",
    signal,
    fallbackError: "Unable to retrieve file",
  });

  if (!response.ok) {
    const payload = await parseJsonSafe(response);
    throw new ApiError(
      formatHttpErrorMessage(response.status, payload, "Unable to retrieve file"),
      response.status,
      payload,
    );
  }
  return response;
}

export async function fetchFileBlobUrl(
  fileId,
  { inline = true, storageProvider = null, signal } = {},
) {
  const response = await fetchFileForDownload(fileId, { inline, storageProvider, signal });
  const blob = await response.blob();
  return URL.createObjectURL(blob);
}

export function listFiles({
  q = "",
  sortBy = "date",
  sortOrder = "desc",
  status = "all",
  limit = 100,
  offset = 0,
  signal,
} = {}) {
  const params = new URLSearchParams();
  if (q.trim()) params.set("q", q.trim());
  if (sortBy) params.set("sortBy", sortBy);
  if (sortOrder) params.set("sortOrder", sortOrder);
  if (status && status !== "all") params.set("status", status);
  params.set("limit", String(limit));
  params.set("offset", String(offset));

  return apiJson(`/files?${params.toString()}`, {
    method: "GET",
    signal,
    fallbackError: "Failed to load files",
  });
}

export function getStorageUsage({ signal } = {}) {
  return apiJson("/files/usage", {
    method: "GET",
    signal,
    fallbackError: "Failed to load storage usage",
  });
}

export function getFileMetadata(fileId, { signal } = {}) {
  return apiJson(`/files/${encodeURIComponent(fileId)}/meta`, {
    method: "GET",
    signal,
    fallbackError: "Failed to load file details",
  });
}

export function renameFile(fileId, name) {
  return apiJson(`/files/${encodeURIComponent(fileId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
    fallbackError: "Failed to rename file",
  });
}

export function deleteFile(fileId) {
  return apiJson(`/files/${encodeURIComponent(fileId)}`, {
    method: "DELETE",
    fallbackError: "Failed to delete file",
  });
}
