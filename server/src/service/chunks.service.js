import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import crypto from "node:crypto";
import { Transform } from "node:stream";

import * as chunkRepository from "../repositories/chunks.repository.js";
import { chunkVerificationQueue } from "../queues/chunkVerification.queue.js";
import AppError from "../utils/AppError.js";
import CHUNK_SIZE from "../constants/chunkSize.js";
import { VERIFY_CHUNKS_JOB } from "../constants/chunkVerificationJobs.js";

const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Leases in chunks.repository.js last 2 minutes; renew well before that.
const LEASE_RENEW_INTERVAL_MS = 30 * 1000;

export const initializeUpload = async (idempotencyKey, metadata) => {
    const {
        fileName,
        mimeType = null,
        expectedSize,
        expectedHash,
    } = metadata ?? {};

    if (typeof idempotencyKey !== "string" || !UUID_PATTERN.test(idempotencyKey)) {
        throw new AppError("A valid UUID Idempotency-Key header is required", 400);
    }

    if (typeof fileName !== "string" || !fileName.trim()) {
        throw new AppError("fileName is required", 400);
    }

    if (mimeType !== null && typeof mimeType !== "string") {
        throw new AppError("mimeType must be a string", 400);
    }

    if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
        throw new AppError("expectedSize must be a positive integer", 400);
    }

    if (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
        throw new AppError("expectedHash must be a SHA-256 hex string", 400);
    }

    const normalizedHash = expectedHash.toLowerCase();
    const extension = path.extname(fileName).toLowerCase();
    const totalChunks = Math.ceil(expectedSize / CHUNK_SIZE);

    const upload = await chunkRepository.createResumableUpload(
        fileName,
        mimeType,
        expectedSize,
        normalizedHash,
        idempotencyKey,
        extension,
        CHUNK_SIZE,
        totalChunks,
    );

    if (upload) {
        return {
            created: true,
            session: {
                uploadId: upload.id,
                status: upload.status,
                chunkSize: Number(upload.chunk_size),
                totalChunks: upload.total_chunks,
            },
        };
    }

    const existingUpload =
        await chunkRepository.getResumableUploadByIdempotencyKey(idempotencyKey);

    if (!existingUpload) {
        throw new Error("Upload conflict occurred but existing upload was not found");
    }

    const isSameUpload =
        existingUpload.total_chunks !== null &&
        existingUpload.original_name === fileName &&
        existingUpload.mime_type === mimeType &&
        Number(existingUpload.expected_size) === expectedSize &&
        existingUpload.expected_hash === normalizedHash;

    if (!isSameUpload) {
        throw new AppError("Idempotency-Key was already used for a different upload", 409);
    }

    return {
        created: false,
        session: {
            uploadId: existingUpload.id,
            status: existingUpload.status,
            chunkSize: Number(existingUpload.chunk_size),
            totalChunks: existingUpload.total_chunks,
        },
    };
};

export const uploadChunk = async (req, fileId, chunkId) => {
    if (!UUID_PATTERN.test(fileId)) {
        throw new AppError("Invalid upload ID", 400);
    }

    const chunkNumber = Number(chunkId);

    if (!Number.isInteger(chunkNumber) || chunkNumber < 0) {
        throw new AppError("Invalid chunk number", 400);
    }

    const expectedChunkHash = req.headers["x-chunk-hash"];

    if (
        typeof expectedChunkHash !== "string" ||
        !/^[a-f0-9]{64}$/i.test(expectedChunkHash)
    ) {
        throw new AppError("A valid SHA-256 chunk hash is required", 400);
    }

    const attemptId = crypto.randomUUID();

    const uploadDirectory = path.join(process.cwd(), "storage", "chunks", fileId);

    // Each attempt writes to its own file, so two requests can never share one.
    const tempPath = path.join(
        uploadDirectory,
        `${chunkNumber}.${attemptId}.uploading`,
    );

    let expectedChunkSize;

    // Register the attempt while holding the upload row lock. Completion takes
    // the same lock, so it cannot start between this status check and the insert.
    const client = await chunkRepository.beginTransaction();

    try {
        const upload = await chunkRepository.lockUpload(client, fileId);

        if (!upload) {
            throw new AppError("Upload not found", 404);
        }

        if (upload.total_chunks === null) {
            throw new AppError("Upload is not a resumable upload", 409);
        }

        if (upload.status === "completed") {
            throw new AppError("Upload already completed", 409);
        }

        if (upload.status === "assembling") {
            throw new AppError("Upload is being completed; no more chunks are accepted", 409);
        }

        if (upload.status === "failed") {
            throw new AppError("Upload has failed", 410);
        }

        if (chunkNumber >= upload.total_chunks) {
            throw new AppError("Invalid chunk number", 400);
        }

        const chunkSize = Number(upload.chunk_size);
        const expectedSize = Number(upload.expected_size);

        // The last chunk is usually smaller than chunkSize.
        expectedChunkSize = Math.min(chunkSize, expectedSize - chunkNumber * chunkSize);

        const alreadyRecorded = await chunkRepository.isChunkRecorded(
            client,
            fileId,
            chunkNumber,
        );

        if (alreadyRecorded) {
            throw new AppError("Chunk already uploaded", 409);
        }

        const attempt = await chunkRepository.createChunkAttempt(
            client,
            attemptId,
            fileId,
            chunkNumber,
            expectedChunkSize,
            expectedChunkHash.toLowerCase(),
            tempPath,
        );

        if (!attempt) {
            throw new AppError("Chunk is already being uploaded", 409);
        }

        if (upload.status === "initiated") {
            await chunkRepository.updateUploadStatus(client, fileId, "in_progress");
        } else {
            await chunkRepository.touchUploadUpdatedAt(client, fileId);
        }

        await chunkRepository.commitTransaction(client);
    } catch (error) {
        await chunkRepository.rollbackTransaction(client);
        throw error;
    }

    let receivedBytes = 0;

    // Stop oversized bodies early instead of filling the disk.
    // Exact size and hash are checked later by the verification worker.
    const sizeLimiter = new Transform({
        transform(chunk, encoding, callback) {
            receivedBytes += chunk.length;

            if (receivedBytes > expectedChunkSize) {
                callback(new AppError("Chunk exceeds its expected size", 400));
                return;
            }

            callback(null, chunk);
        },
    });

    // Keep the lease alive while bytes arrive, so recovery never deletes
    // a file that is still being written. If a renewal fails, recovery may
    // remove this attempt at any moment, so stop the upload instead of
    // continuing without a lease.
    const heartbeat = setInterval(async () => {
        let renewed = false;

        try {
            renewed = await chunkRepository.renewStreamingLease(attemptId);
        } catch (error) {
            console.error("Failed to renew chunk lease:", attemptId, error);
        }

        if (!renewed) {
            clearInterval(heartbeat);
            sizeLimiter.destroy(
                new AppError("Chunk upload lease was lost; please retry the chunk", 409),
            );
        }
    }, LEASE_RENEW_INTERVAL_MS);

    try {
        await fs.promises.mkdir(uploadDirectory, { recursive: true });

        await pipeline(
            req,
            sizeLimiter,
            fs.createWriteStream(tempPath, { flags: "wx" }),
        );
    } catch (error) {
        // Clean up, but never let a cleanup failure hide the original error.
        // If cleanup fails, the expired lease lets recovery remove both later.
        await fs.promises.rm(tempPath, { force: true }).catch(() => { });
        await chunkRepository.deleteChunkAttempt(attemptId).catch(() => { });
        throw error;
    } finally {
        clearInterval(heartbeat);
    }

    let pendingAttempt;

    try {
        pendingAttempt = await chunkRepository.markAttemptPendingVerification(attemptId);
    } catch (error) {
        // We cannot tell whether the update committed. Removing our own attempt
        // is safe either way: if a worker already claimed it, it holds the row
        // lock, our delete waits for it, and a missing file only means the chunk
        // is rejected and re-sent. If this cleanup fails too, the streaming lease
        // expires and recovery removes both.
        await fs.promises.rm(tempPath, { force: true }).catch(() => { });
        await chunkRepository.deleteChunkAttempt(attemptId).catch(() => { });
        throw error;
    }

    if (!pendingAttempt) {
        // Our lease expired, so this chunk must not be published. The attempt ID
        // belongs only to this request, so removing it cannot affect a retry.
        await fs.promises.rm(tempPath, { force: true }).catch(() => { });
        await chunkRepository.deleteChunkAttempt(attemptId).catch(() => { });
        throw new AppError("Chunk upload timed out; please retry the chunk", 409);
    }

    // If this fails the attempt is still pending, and the scheduled sweep verifies it.
    try {
        await chunkVerificationQueue.add(VERIFY_CHUNKS_JOB, {});
    } catch (error) {
        console.error("Failed to enqueue chunk verification:", error);
    }

    return {
        uploadId: fileId,
        chunkNumber,
        status: "pending_verification",
    };
};

export const getUploadStatus = async (fileId) => {
    if (!UUID_PATTERN.test(fileId)) {
        throw new AppError("Invalid upload ID", 400);
    }

    const upload = await chunkRepository.getFileInfo(fileId);

    if (!upload) {
        throw new AppError("Upload not found", 404);
    }

    // Normal Busboy uploads have no chunks, so chunk status does not apply.
    if (upload.total_chunks === null) {
        throw new AppError("Upload is not a resumable upload", 409);
    }

    const totalChunks = upload.total_chunks;
    const chunkRows = await chunkRepository.getChunkStates(fileId);

    const uploadedChunks = [];
    const uploadingChunks = [];
    const pendingVerificationChunks = [];

    for (const row of chunkRows) {
        if (row.status === "uploaded") {
            uploadedChunks.push(row.chunk_number);
        } else if (row.status === "streaming") {
            uploadingChunks.push(row.chunk_number);
        } else {
            pendingVerificationChunks.push(row.chunk_number);
        }
    }

    // Check every expected chunk number so gaps at the start, middle,
    // and end are all detected. Active and pending chunks are not missing.
    const knownChunks = new Set([
        ...uploadedChunks,
        ...uploadingChunks,
        ...pendingVerificationChunks,
    ]);
    const missingChunks = [];

    for (let chunkNumber = 0; chunkNumber < totalChunks; chunkNumber++) {
        if (!knownChunks.has(chunkNumber)) {
            missingChunks.push(chunkNumber);
        }
    }

    return {
        uploadId: upload.id,
        status: upload.status,
        totalChunks,
        uploadedChunks,
        uploadingChunks,
        pendingVerificationChunks,
        missingChunks,
    };
};

export const completeUpload = async (fileId) => {
    if (!UUID_PATTERN.test(fileId)) {
        throw new AppError("Invalid upload ID", 400);
    }

    let upload;
    let recordedChunks;
    let assemblyToken;

    // Decide under the upload row lock. Chunk registration takes the same lock,
    // so once we set 'assembling' no new chunk upload can start.
    const client = await chunkRepository.beginTransaction();

    try {
        upload = await chunkRepository.lockUpload(client, fileId);

        if (!upload) {
            throw new AppError("Upload not found", 404);
        }

        if (upload.total_chunks === null) {
            throw new AppError("Upload is not a resumable upload", 409);
        }

        // Retrying a completion that already succeeded is not an error.
        if (upload.status === "completed") {
            await chunkRepository.rollbackTransaction(client);
            return {
                ready: true,
                uploadId: upload.id,
                status: upload.status,
            };
        }

        if (upload.status === "assembling") {
            throw new AppError("Upload is already being completed", 409);
        }

        if (upload.status === "failed") {
            throw new AppError("Upload has failed", 410);
        }

        recordedChunks = await chunkRepository.getRecordedChunks(client, fileId);
        const attemptRows = await chunkRepository.getChunkAttempts(fileId, client);

        const uploadedChunks = [];
        const uploadingChunks = [];
        const pendingVerificationChunks = [];

        for (const row of recordedChunks) {
            uploadedChunks.push(row.chunk_number);
        }

        for (const row of attemptRows) {
            if (row.status === "streaming") {
                uploadingChunks.push(row.chunk_number);
            } else {
                pendingVerificationChunks.push(row.chunk_number);
            }
        }

        const knownChunks = new Set([
            ...uploadedChunks,
            ...uploadingChunks,
            ...pendingVerificationChunks,
        ]);
        const missingChunks = [];

        for (let chunkNumber = 0; chunkNumber < upload.total_chunks; chunkNumber++) {
            if (!knownChunks.has(chunkNumber)) {
                missingChunks.push(chunkNumber);
            }
        }

        if (
            uploadingChunks.length > 0 ||
            pendingVerificationChunks.length > 0 ||
            missingChunks.length > 0
        ) {
            await chunkRepository.rollbackTransaction(client);
            return {
                ready: false,
                message: "Upload is not ready to complete; retry once every chunk is verified",
                uploadId: upload.id,
                status: upload.status,
                uploadingChunks,
                pendingVerificationChunks,
                missingChunks,
            };
        }

        assemblyToken = await chunkRepository.beginAssembly(client, fileId);
        await chunkRepository.commitTransaction(client);
    } catch (error) {
        await chunkRepository.rollbackTransaction(client);
        throw error;
    }

    // The temp file is named after the assembly token, so an assembler that
    // lost ownership can never write into the file of the one that replaced it.
    // The final path is the same as the normal upload's, so retrieval and the
    // completed-upload audit work unchanged.
    const tempPath = path.join(
        process.cwd(),
        "storage",
        "temp",
        `${fileId}.${assemblyToken}.tmp`,
    );
    const finalPath = path.join(
        process.cwd(),
        "storage",
        "finished",
        `${fileId}${upload.extension}`,
    );

    // Lets recovery tell a live assembly from a crashed one. If a renewal fails,
    // recovery may take over at any moment, so stop assembling instead of
    // continuing without ownership (same rule as the chunk streaming lease).
    const abortController = new AbortController();
    const heartbeat = setInterval(async () => {
        let renewed = false;

        try {
            renewed = await chunkRepository.touchAssemblingUpload(fileId, assemblyToken);
        } catch (error) {
            console.error("Failed to renew assembly heartbeat:", fileId, error);
        }

        if (!renewed) {
            clearInterval(heartbeat);
            abortController.abort(
                new AppError("Upload completion lost its lease; please retry", 409),
            );
        }
    }, LEASE_RENEW_INTERVAL_MS);

    // Set when stored parts turn out to be missing or damaged. Those chunks are
    // un-recorded so the client can re-send them, instead of every retry of the
    // completion failing the same way forever.
    let damagedChunks = null;

    try {
        // A fresh checkout has no storage/temp or storage/finished directory.
        await fs.promises.mkdir(path.dirname(tempPath), { recursive: true });
        await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });

        // Cheap first pass: every part must exist with its recorded size, so all
        // lost or truncated parts are reported in one response.
        const badParts = [];

        for (const chunk of recordedChunks) {
            const stats = await fs.promises.stat(chunk.storage_path).catch((error) => {
                if (error.code === "ENOENT") {
                    return null;
                }

                throw error;
            });

            if (!stats || !stats.isFile() || stats.size !== Number(chunk.size)) {
                badParts.push(chunk.chunk_number);
            }
        }

        if (badParts.length > 0) {
            damagedChunks = badParts;
            throw new AppError("Some uploaded chunks are missing from storage", 409);
        }

        const hash = crypto.createHash("sha256");
        let size = 0;

        // Read every part in order (recordedChunks is sorted by chunk_number)
        // and stream it into one file. Each part is checked against the hash it
        // was verified with, so a part damaged on disk is identified exactly.
        // pipeline handles backpressure and closes the output file on failure.
        await pipeline(
            async function* () {
                for (const chunk of recordedChunks) {
                    const partHash = crypto.createHash("sha256");

                    for await (const data of fs.createReadStream(chunk.storage_path)) {
                        partHash.update(data);
                        hash.update(data);
                        size += data.length;
                        yield data;
                    }

                    if (partHash.digest("hex") !== chunk.hash) {
                        damagedChunks = [chunk.chunk_number];
                        throw new AppError("An uploaded chunk is damaged in storage", 409);
                    }
                }
            },
            fs.createWriteStream(tempPath, { flags: "wx" }),
            { signal: abortController.signal },
        );

        const actualHash = hash.digest("hex");

        if (size !== Number(upload.expected_size) || actualHash !== upload.expected_hash) {
            // Every part matches the hash the client declared for it, so the
            // client's expectedHash for the whole file is wrong. Retrying cannot
            // help: the upload fails and its parts are removed.
            await fs.promises.rm(tempPath, { force: true }).catch(() => { });

            const failed = await chunkRepository.failAssembledUpload(fileId, assemblyToken);

            if (!failed) {
                throw new AppError("Upload completion was interrupted; please retry", 409);
            }

            await fs.promises
                .rm(path.join(process.cwd(), "storage", "chunks", fileId), {
                    recursive: true,
                    force: true,
                })
                .catch((error) => {
                    console.error("Failed to remove chunk directory:", fileId, error);
                });

            throw new AppError(
                "Assembled file does not match the expected hash; the upload has failed",
                422,
            );
        }

        await fs.promises.rename(tempPath, finalPath);

        const completed = await chunkRepository.completeAssembledUpload(
            fileId,
            assemblyToken,
            finalPath,
            size,
            actualHash,
        );

        if (!completed) {
            // Recovery decided this assembly had crashed and took it over.
            throw new AppError("Upload completion was interrupted; please retry", 409);
        }
    } catch (error) {
        // Keep the verified .part files so the client can retry completion.
        await fs.promises.rm(tempPath, { force: true }).catch(() => { });

        if (damagedChunks) {
            // Un-record the damaged chunks (only while we still own the assembly),
            // then return to in_progress so the client re-sends them.
            const discarded = await chunkRepository
                .discardRecordedChunks(fileId, assemblyToken, damagedChunks)
                .catch((discardError) => {
                    console.error("Failed to discard damaged chunks:", fileId, discardError);
                    return [];
                });

            for (const row of discarded) {
                await fs.promises.rm(row.storage_path, { force: true }).catch(() => { });
            }

            await chunkRepository.revertAssemblingUpload(fileId, assemblyToken).catch(() => { });
            clearInterval(heartbeat);

            if (discarded.length > 0) {
                return {
                    ready: false,
                    message: "Some chunks were missing or damaged in storage; re-send them and retry",
                    uploadId: fileId,
                    status: "in_progress",
                    uploadingChunks: [],
                    pendingVerificationChunks: [],
                    missingChunks: discarded.map((row) => row.chunk_number).sort((a, b) => a - b),
                };
            }

            throw error;
        }

        await chunkRepository.revertAssemblingUpload(fileId, assemblyToken).catch(() => { });

        // pipeline reports an abort as a generic AbortError; report the reason instead.
        if (error.name === "AbortError" && abortController.signal.aborted) {
            throw abortController.signal.reason;
        }

        throw error;
    } finally {
        clearInterval(heartbeat);
    }

    // The assembled file is verified and recorded, so the parts are no longer needed.
    // If this fails, cleanupOrphanedTempFiles removes them on a later sweep.
    await fs.promises
        .rm(path.join(process.cwd(), "storage", "chunks", fileId), {
            recursive: true,
            force: true,
        })
        .catch((error) => {
            console.error("Failed to remove chunk directory:", fileId, error);
        });

    return {
        ready: true,
        uploadId: fileId,
        status: "completed",
    };
};


export const deleteExpiredChunkStreams = async () => {
    const attempts = await chunkRepository.getExpiredChunkStreams();

    let deleted = 0;

    for (const attempt of attempts) {
        try {
            await fs.promises.rm(attempt.temp_path, { force: true });

            await chunkRepository.deleteExpiredStreamAttempt(attempt.id);

            deleted++;
        } catch (error) {
            console.error(
                "Failed to clean expired chunk stream:",
                attempt.temp_path,
                error
            );
        }
    }

    return deleted;
};