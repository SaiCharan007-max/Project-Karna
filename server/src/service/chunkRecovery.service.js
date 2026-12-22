import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";

import pool from "../config/db.js";
import * as chunkRepository from "../repositories/chunks.repository.js";
import {
    ASSEMBLY_HEARTBEAT_INTERVAL_MS,
    STALE_ASSEMBLY_TIMEOUT_SECONDS,
    STALE_UPLOAD_TTL_SECONDS,
    TEMP_FILE_MIN_AGE_MS,
} from "../constants/chunkVerificationJobs.js";
import {
    FILE_PATTERNS,
    readDirectory,
    statIfExists,
    storagePath,
    verifyFile,
} from "../utils/storage.utils.js";
import { recoverS3Uploads } from "./s3Verification.service.js";

const TERMINAL_STATUSES = new Set(["completed", "failed", "storage_missing"]);
const MAX_CONSECUTIVE_HEARTBEAT_ERRORS = 2;

const removeChunkDirectory = async (uploadId) => {
    const dir = storagePath("chunks", uploadId);
    await fs.promises.rm(dir, { recursive: true, force: true }).catch((error) => {
        console.error("[recovery] Failed removing chunk directory:", dir, error.message);
    });
};

const revertWithDamagedChunks = async (uploadId, assemblyToken, damagedChunkNumbers) => {
    if (damagedChunkNumbers.length > 0) {
        const discarded = await chunkRepository.discardRecordedChunks(
            uploadId,
            assemblyToken,
            damagedChunkNumbers,
        );
        for (const row of discarded) {
            await fs.promises.rm(row.storage_path, { force: true }).catch(() => {});
        }
    }

    await chunkRepository.revertAssemblingUpload(uploadId, assemblyToken);
};

const inspectRecordedParts = async (upload) => {
    const recorded = await chunkRepository.getRecordedChunks(pool, upload.id);
    const totalChunks = Number(upload.total_chunks);
    const byNumber = new Map(recorded.map((row) => [Number(row.chunk_number), row]));

    const orderedParts = [];
    const damagedChunks = [];
    let missingAny = false;

    for (let i = 0; i < totalChunks; i++) {
        const chunk = byNumber.get(i);
        if (!chunk) {
            missingAny = true;
            continue;
        }

        const stats = await statIfExists(chunk.storage_path).catch(() => null);
        if (!stats || !stats.isFile() || stats.size !== Number(chunk.size)) {
            damagedChunks.push(i);
            continue;
        }

        orderedParts.push(chunk);
    }

    return {
        canAssemble: !missingAny && damagedChunks.length === 0 && orderedParts.length === totalChunks,
        orderedParts,
        damagedChunks,
    };
};

const recoverOneAssembly = async (upload, summary) => {
    const {
        id,
        extension,
        expected_size,
        expected_hash,
        assembly_token,
        previous_assembly_token,
    } = upload;

    const tempDir = storagePath("temp");
    const finishedDir = storagePath("finished");
    const tempPath = path.join(tempDir, `${id}.${assembly_token}.tmp`);
    const finalPath = path.join(finishedDir, `${id}${extension || ""}`);

    const abortController = new AbortController();
    let heartbeatStopped = false;
    let failedRenewals = 0;
    const heartbeat = setInterval(async () => {
        try {
            const owned = await chunkRepository.touchAssemblingUpload(id, assembly_token);
            if (heartbeatStopped) return;
            if (!owned) {
                stopHeartbeat();
                abortController.abort(new Error("Lost assembly ownership during recovery"));
                return;
            }
            failedRenewals = 0;
        } catch (error) {
            if (heartbeatStopped) return;
            failedRenewals += 1;
            console.error("[recovery] Assembly heartbeat error:", id, error.message);
            if (failedRenewals > MAX_CONSECUTIVE_HEARTBEAT_ERRORS) {
                stopHeartbeat();
                abortController.abort(new Error("Unable to confirm assembly ownership during recovery"));
            }
        }
    }, ASSEMBLY_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();
    const stopHeartbeat = () => {
        heartbeatStopped = true;
        clearInterval(heartbeat);
    };

    try {
        await fs.promises.mkdir(tempDir, { recursive: true });
        await fs.promises.mkdir(finishedDir, { recursive: true });

        if (previous_assembly_token) {
            const oldTemp = path.join(tempDir, `${id}.${previous_assembly_token}.tmp`);
            await fs.promises.rm(oldTemp, { force: true }).catch(() => {});
        }

        // Crash window: final file already renamed to finished/ before DB commit.
        const finalCheck = await verifyFile(finalPath, expected_size, expected_hash);
        if (finalCheck.exists) {
            if (finalCheck.isValid) {
                const commitClient = await chunkRepository.beginTransaction();
                try {
                    const locked = await chunkRepository.lockUpload(commitClient, id);
                    stopHeartbeat();
                    if (
                        !abortController.signal.aborted &&
                        locked &&
                        locked.status === "assembling" &&
                        locked.assembly_token === assembly_token
                    ) {
                        const completed = await chunkRepository.completeAssembledUpload(
                            id,
                            assembly_token,
                            finalPath,
                            finalCheck.size,
                            finalCheck.hash,
                            commitClient,
                        );
                        if (completed) {
                            await chunkRepository.commitTransaction(commitClient);
                            await removeChunkDirectory(id);
                            summary.completed += 1;
                            return;
                        }
                    }
                    await chunkRepository.rollbackTransaction(commitClient);
                } catch (error) {
                    await chunkRepository.rollbackTransaction(commitClient);
                    throw error;
                }
                return;
            }
            await fs.promises.unlink(finalPath);
        }

        const inspection = await inspectRecordedParts(upload);
        if (!inspection.canAssemble) {
            await revertWithDamagedChunks(id, assembly_token, inspection.damagedChunks);
            summary.reverted += 1;
            return;
        }

        const wholeHash = crypto.createHash("sha256");
        let totalSize = 0;
        let currentChunkNumber = null;
        let damagedChunk = null;

        try {
            await pipeline(
                async function* () {
                    for (const chunk of inspection.orderedParts) {
                        currentChunkNumber = chunk.chunk_number;
                        const partHash = crypto.createHash("sha256");
                        for await (const data of fs.createReadStream(chunk.storage_path)) {
                            partHash.update(data);
                            wholeHash.update(data);
                            totalSize += data.length;
                            yield data;
                        }
                        if (partHash.digest("hex") !== chunk.hash) {
                            damagedChunk = chunk.chunk_number;
                            throw new Error(`Part ${chunk.chunk_number} failed SHA-256 check`);
                        }
                    }
                },
                fs.createWriteStream(tempPath, { flags: "wx" }),
                { signal: abortController.signal },
            );
        } catch (error) {
            await fs.promises.rm(tempPath, { force: true }).catch(() => {});
            if (error.code === "ENOENT" && currentChunkNumber !== null) {
                damagedChunk = currentChunkNumber;
            }
            if (damagedChunk !== null) {
                await revertWithDamagedChunks(id, assembly_token, [damagedChunk]);
                summary.reverted += 1;
                return;
            }
            throw error;
        }

        const actualHash = wholeHash.digest("hex");
        if (totalSize !== Number(expected_size) || actualHash !== expected_hash) {
            await fs.promises.rm(tempPath, { force: true }).catch(() => {});
            const failed = await chunkRepository.failAssembledUpload(id, assembly_token);
            if (failed) {
                await removeChunkDirectory(id);
                summary.failed += 1;
            }
            return;
        }

        if (abortController.signal.aborted) {
            throw abortController.signal.reason;
        }

        const commitClient = await chunkRepository.beginTransaction();
        try {
            const locked = await chunkRepository.lockUpload(commitClient, id);
            stopHeartbeat();

            if (
                abortController.signal.aborted ||
                !locked ||
                locked.status !== "assembling" ||
                locked.assembly_token !== assembly_token
            ) {
                await chunkRepository.rollbackTransaction(commitClient);
                await fs.promises.rm(tempPath, { force: true }).catch(() => {});
                return;
            }

            await fs.promises.rename(tempPath, finalPath);
            const completed = await chunkRepository.completeAssembledUpload(
                id,
                assembly_token,
                finalPath,
                totalSize,
                actualHash,
                commitClient,
            );
            if (!completed) {
                await chunkRepository.rollbackTransaction(commitClient);
                return;
            }
            await chunkRepository.commitTransaction(commitClient);
            await removeChunkDirectory(id);
            summary.completed += 1;
            summary.reassembled += 1;
        } catch (error) {
            await chunkRepository.rollbackTransaction(commitClient);
            throw error;
        }
    } catch (error) {
        await fs.promises.rm(tempPath, { force: true }).catch(() => {});
        summary.errors += 1;
        console.error("[recovery] Failed recovering assembly:", id, error.message);
    } finally {
        stopHeartbeat();
    }
};

export const recoverIncompleteAssemblies = async ({
    assemblyTimeoutSeconds = STALE_ASSEMBLY_TIMEOUT_SECONDS,
    readyIdleSeconds = STALE_ASSEMBLY_TIMEOUT_SECONDS,
} = {}) => {
    const summary = { claimed: 0, completed: 0, reassembled: 0, reverted: 0, failed: 0, errors: 0 };
    const seen = new Set();

    const claimNext = async () => {
        const stalled = await chunkRepository.claimStaleAssemblingUpload(assemblyTimeoutSeconds);
        if (stalled) return stalled;
        return chunkRepository.claimReadyToAssembleUpload(readyIdleSeconds);
    };

    while (true) {
        const upload = await claimNext();
        if (!upload || seen.has(upload.id)) break;
        seen.add(upload.id);
        summary.claimed += 1;
        await recoverOneAssembly(upload, summary);
    }

    return summary;
};

/**
 * Recovers crashed streams, stalled/complete-but-unassembled uploads, expired
 * abandoned sessions, and DB records whose underlying files are missing on disk.
 */
export const recoverUploads = async ({
    assemblyTimeoutSeconds = STALE_ASSEMBLY_TIMEOUT_SECONDS,
    readyIdleSeconds = STALE_ASSEMBLY_TIMEOUT_SECONDS,
    staleUploadTtlSeconds = STALE_UPLOAD_TTL_SECONDS,
} = {}) => {
    const summary = {
        expiredStreamsDeleted: 0,
        assemblies: null,
        expiredUploadsFailed: 0,
        missingChunksReset: 0,
        missingCompletedMarked: 0,
        s3: null,
        errors: [],
    };

    // 1. Clean expired chunk streams whose request died mid-upload.
    const expiredStreams = await chunkRepository.deleteExpiredStreamingAttempts();
    for (const attempt of expiredStreams) {
        try {
            await fs.promises.rm(attempt.temp_path, { force: true });
            summary.expiredStreamsDeleted += 1;
        } catch (error) {
            summary.errors.push({ path: attempt.temp_path, message: error.message });
            console.error("[recovery] Failed deleting expired stream file:", attempt.temp_path, error.message);
        }
    }

    // 2. Recover stalled assemblies and idle uploads whose chunks are all verified.
    summary.assemblies = await recoverIncompleteAssemblies({
        assemblyTimeoutSeconds,
        readyIdleSeconds,
    });

    // 3. Expire genuinely abandoned chunked uploads past TTL.
    while (true) {
        const expired = await chunkRepository.claimExpiredChunkedUpload(staleUploadTtlSeconds);
        if (!expired) break;
        summary.expiredUploadsFailed += 1;
        await removeChunkDirectory(expired.id);
    }

    // 4. Detect active verified chunks whose .part file disappeared on disk.
    const activeChunks = await chunkRepository.getActiveRecordedChunks();
    for (const chunk of activeChunks) {
        try {
            const stats = await statIfExists(chunk.storage_path);
            if (!stats || !stats.isFile() || stats.size !== Number(chunk.size)) {
                const removed = await chunkRepository.removeMissingRecordedChunk(
                    chunk.upload_id,
                    chunk.chunk_number,
                );
                if (removed) summary.missingChunksReset += 1;
            }
        } catch (error) {
            summary.errors.push({ path: chunk.storage_path, message: error.message });
            console.error("[recovery] Failed checking recorded chunk:", chunk.storage_path, error.message);
        }
    }

    // 5. Mark completed uploads whose final file is missing on disk (never delete on error).
    const completedUploads = await chunkRepository.getCompletedChunkedUploads();
    for (const upload of completedUploads) {
        if (!upload.storage_path) {
            await chunkRepository.markUploadStorageMissing(upload.id);
            summary.missingCompletedMarked += 1;
            continue;
        }

        try {
            const stats = await statIfExists(upload.storage_path);
            if (!stats || !stats.isFile()) {
                await chunkRepository.markUploadStorageMissing(upload.id);
                summary.missingCompletedMarked += 1;
            }
        } catch (error) {
            summary.errors.push({ path: upload.storage_path, message: error.message });
            console.error("[recovery] Failed checking completed upload file:", upload.storage_path, error.message);
        }
    }

    // 6. Recover and verify S3 multipart uploads (stale initiating/completing, pending verification, expired, pending aborts).
    summary.s3 = await recoverS3Uploads({ staleUploadTtlSeconds });

    return summary;
};

const isOlderThan = (stats, minAgeMs, now) =>
    minAgeMs <= 0 || now - stats.mtimeMs >= minAgeMs;

const tryUnlinkAgedFile = async (filePath, minAgeMs, now, summary) => {
    try {
        const stats = await statIfExists(filePath);
        if (!stats) return false;
        if (!isOlderThan(stats, minAgeMs, now)) {
            summary.skippedRecent += 1;
            return false;
        }
        await fs.promises.unlink(filePath);
        return true;
    } catch (error) {
        summary.errors.push({ path: filePath, message: error.message });
        console.error("[cleanup] Failed deleting temp file:", filePath, error.message);
        return false;
    }
};

/**
 * Periodically removes abandoned temporary files in storage/chunks/ and storage/temp/
 * once older than `minAgeMs`, while protecting active uploads, verification attempts,
 * live assemblies, and completed files.
 */
export const cleanupTempFiles = async ({ minAgeMs = TEMP_FILE_MIN_AGE_MS } = {}) => {
    const summary = {
        deletedUploading: 0,
        deletedParts: 0,
        deletedDirs: 0,
        deletedTemp: 0,
        skippedRecent: 0,
        errors: [],
    };
    const now = Date.now();

    // 1. Inspect storage/chunks/<uploadId>/
    const chunksDir = storagePath("chunks");
    const chunkDirs = (await readDirectory(chunksDir)).filter(
        (entry) => entry.isDirectory() && FILE_PATTERNS.uuid.test(entry.name),
    );
    const chunkUploadIds = chunkDirs.map((entry) => entry.name);

    const [chunkUploads, refs] = await Promise.all([
        chunkRepository.getUploadsByIds(chunkUploadIds),
        chunkRepository.getChunkReferencesForUploads(chunkUploadIds),
    ]);

    const uploadMap = new Map(chunkUploads.map((u) => [u.id, u]));
    const recordedByUpload = new Map();
    for (const row of refs.recordedChunks) {
        if (!recordedByUpload.has(row.upload_id)) recordedByUpload.set(row.upload_id, new Set());
        recordedByUpload.get(row.upload_id).add(Number(row.chunk_number));
    }

    const attemptsByUpload = new Map();
    for (const row of refs.attempts) {
        if (!attemptsByUpload.has(row.upload_id)) attemptsByUpload.set(row.upload_id, []);
        attemptsByUpload.get(row.upload_id).push(row);
    }

    for (const dirEntry of chunkDirs) {
        const uploadId = dirEntry.name;
        const dirPath = path.join(chunksDir, uploadId);
        const upload = uploadMap.get(uploadId);
        const isTerminal = !upload || TERMINAL_STATUSES.has(upload.status);

        const liveUploadingNames = new Set();
        const pendingChunkNums = new Set();
        for (const att of attemptsByUpload.get(uploadId) || []) {
            const liveStream =
                att.status === "streaming" &&
                att.lease_expires_at &&
                new Date(att.lease_expires_at).getTime() >= now;
            if (att.status === "pending_verification" || liveStream) {
                liveUploadingNames.add(path.basename(att.temp_path));
            }
            if (att.status === "pending_verification") {
                pendingChunkNums.add(Number(att.chunk_number));
            }
        }

        const recordedSet = recordedByUpload.get(uploadId) || new Set();
        let entries;
        try {
            entries = await readDirectory(dirPath);
        } catch (error) {
            summary.errors.push({ path: dirPath, message: error.message });
            continue;
        }

        for (const entry of entries) {
            if (!entry.isFile()) continue;

            const isUploading = FILE_PATTERNS.uploading.test(entry.name);
            const partMatch = entry.name.match(FILE_PATTERNS.part);
            if (!isUploading && !partMatch) continue;

            const isProtected =
                !isTerminal &&
                (isUploading
                    ? liveUploadingNames.has(entry.name)
                    : recordedSet.has(Number(partMatch[1])) ||
                      pendingChunkNums.has(Number(partMatch[1])));

            if (isProtected) continue;

            const deleted = await tryUnlinkAgedFile(
                path.join(dirPath, entry.name),
                minAgeMs,
                now,
                summary,
            );
            if (deleted) {
                if (isUploading) summary.deletedUploading += 1;
                else summary.deletedParts += 1;
            }
        }

        if (isTerminal) {
            try {
                const remaining = await readDirectory(dirPath);
                const dirStats = remaining.length === 0 ? await statIfExists(dirPath) : null;
                if (dirStats && isOlderThan(dirStats, minAgeMs, now)) {
                    await fs.promises.rmdir(dirPath);
                    summary.deletedDirs += 1;
                }
            } catch (error) {
                summary.errors.push({ path: dirPath, message: error.message });
            }
        }
    }

    // 2. Inspect storage/temp/ for obsolete assembly and normal-upload temp files.
    const tempDir = storagePath("temp");
    const tempEntries = await readDirectory(tempDir);
    const tempFiles = [];
    const tempUploadIds = new Set();

    for (const entry of tempEntries) {
        if (!entry.isFile()) continue;
        const assemblyMatch = entry.name.match(FILE_PATTERNS.assemblyTemp);
        const normalMatch = !assemblyMatch && entry.name.match(FILE_PATTERNS.normalTemp);
        if (!assemblyMatch && !normalMatch) continue;

        const uploadId = (assemblyMatch || normalMatch)[1];
        tempFiles.push({
            name: entry.name,
            uploadId,
            token: assemblyMatch ? assemblyMatch[2] : null,
        });
        tempUploadIds.add(uploadId);
    }

    if (tempUploadIds.size > 0) {
        const tempUploads = await chunkRepository.getUploadsByIds([...tempUploadIds]);
        const tempUploadMap = new Map(tempUploads.map((u) => [u.id, u]));

        for (const item of tempFiles) {
            const upload = tempUploadMap.get(item.uploadId);
            const isProtected = item.token
                ? upload && upload.status === "assembling" && upload.assembly_token === item.token
                : upload && ["in_progress", "assembling"].includes(upload.status);

            if (isProtected) continue;

            const deleted = await tryUnlinkAgedFile(
                path.join(tempDir, item.name),
                minAgeMs,
                now,
                summary,
            );
            if (deleted) summary.deletedTemp += 1;
        }
    }

    return summary;
};
