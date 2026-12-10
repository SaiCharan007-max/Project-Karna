const apiBase = import.meta.env?.VITE_API_URL || "";

export class ApiError extends Error {
  constructor(message, status, payload = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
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

/**
 * Normal multipart/form-data upload endpoint: POST /files/upload
 * Preserves the existing Busboy streaming upload behaviour.
 */
export function uploadStandardFile({ file, idempotencyKey, expectedHash, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", `${apiBase}/files/upload`);
    request.setRequestHeader("Idempotency-Key", idempotencyKey);
    request.setRequestHeader("expected-size", String(file.size));
    request.setRequestHeader("expected-hash", expectedHash);

    const onAbort = () => request.abort();
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException("Upload aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress?.(Math.round((event.loaded / event.total) * 100));
      }
    };

    request.onabort = () => {
      signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("Upload aborted", "AbortError"));
    };

    request.onerror = () => {
      signal?.removeEventListener("abort", onAbort);
      reject(new ApiError("Network error during upload", 0));
    };

    request.onload = () => {
      signal?.removeEventListener("abort", onAbort);
      let body = {};
      try {
        body = JSON.parse(request.responseText);
      } catch {
        // ignore non-JSON body
      }
      if (request.status >= 200 && request.status < 300) {
        resolve(body);
      } else {
        reject(new ApiError(body?.message || "Upload failed", request.status, body));
      }
    };

    const data = new FormData();
    data.append("file", file, file.name);
    request.send(data);
  });
}

/**
 * Initialize or idempotently fetch a resumable upload session: POST /files/uploads
 */
export async function initializeResumableUpload({
  idempotencyKey,
  fileName,
  mimeType,
  expectedSize,
  expectedHash,
  signal,
}) {
  let response;
  try {
    response = await fetch(`${apiBase}/files/uploads`, {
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
    });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new ApiError("Network error while initializing upload", 0);
  }

  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw new ApiError(payload?.message || "Failed to initialize upload", response.status, payload);
  }
  return payload;
}

/**
 * Upload one raw binary chunk slice: PUT /files/uploads/:fileId/chunks/:chunkId
 * Expects 202 Accepted ({ uploadId, chunkNumber, status: "pending_verification" }).
 */
export function uploadChunkBinary({ uploadId, chunkNumber, chunkBlob, chunkHash, onStreamProgress, signal }) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", `${apiBase}/files/uploads/${encodeURIComponent(uploadId)}/chunks/${chunkNumber}`);
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.setRequestHeader("X-Chunk-Hash", chunkHash);

    const onAbort = () => request.abort();
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException("Chunk upload aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onStreamProgress?.(event.loaded, event.total);
      }
    };

    request.onabort = () => {
      signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("Chunk upload aborted", "AbortError"));
    };

    request.onerror = () => {
      signal?.removeEventListener("abort", onAbort);
      reject(new ApiError(`Network error uploading chunk ${chunkNumber + 1}`, 0));
    };

    request.onload = () => {
      signal?.removeEventListener("abort", onAbort);
      let body = {};
      try {
        body = JSON.parse(request.responseText);
      } catch {
        // ignore non-JSON body
      }
      if (request.status === 202 || (request.status >= 200 && request.status < 300)) {
        resolve(body);
      } else {
        reject(new ApiError(body?.message || `Chunk ${chunkNumber + 1} failed`, request.status, body));
      }
    };

    request.send(chunkBlob);
  });
}

/**
 * Query server-side upload status: GET /files/uploads/:fileId/status
 */
export async function getUploadStatus(uploadId, { signal } = {}) {
  let response;
  try {
    response = await fetch(`${apiBase}/files/uploads/${encodeURIComponent(uploadId)}/status`, {
      method: "GET",
      signal,
    });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new ApiError("Network error while checking upload status", 0);
  }

  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw new ApiError(payload?.message || "Failed to fetch upload status", response.status, payload);
  }
  return payload;
}

/**
 * Assemble and verify final file: POST /files/uploads/:fileId/complete
 */
export async function completeResumableUpload(uploadId, { signal } = {}) {
  let response;
  try {
    response = await fetch(`${apiBase}/files/uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: "POST",
      signal,
    });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new ApiError("Network error while completing upload", 0);
  }

  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw new ApiError(payload?.message || "Failed to complete upload", response.status, payload);
  }
  return payload;
}

/**
 * Download completed file: GET /files/:id
 */
export async function fetchFileForDownload(fileId) {
  let response;
  try {
    response = await fetch(`${apiBase}/files/${encodeURIComponent(fileId)}`);
  } catch {
    throw new ApiError("Network error while retrieving file", 0);
  }

  if (!response.ok) {
    const payload = await parseJsonSafe(response);
    throw new ApiError(payload?.message || "Unable to retrieve file", response.status, payload);
  }
  return response;
}

