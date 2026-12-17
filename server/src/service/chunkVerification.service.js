import fs from "node:fs";
import path from "node:path";

import * as chunkRepository from "../repositories/chunks.repository.js";
import {
    MAX_VERIFICATION_ATTEMPTS,
    VERIFICATION_RETRY_DELAY_SECONDS,
} from "../constants/chunkVerificationJobs.js";
import { hashFile, statIfExists } from "../utils/storage.utils.js";

export { MAX_VERIFICATION_ATTEMPTS, VERIFICATION_RETRY_DELAY_SECONDS };

const ACCEPTING_STATUSES = new Set(["initiated", "in_progress"]);

const getChunkPath = (attempt) =>
    path.join(path.dirname(attempt.temp_path), `${attempt.chunk_number}.part`);

const inspectChunkFile = async (attempt) => {
    const finalChunkPath = getChunkPath(attempt);

    let filePath = attempt.temp_path;
    let alreadyRenamed = false;
    let stats = await statIfExists(filePath);

    // A previous worker may have renamed the file before crashing.
    if (!stats) {
        stats = await statIfExists(finalChunkPath);
        filePath = finalChunkPath;
        alreadyRenamed = true;
    }

    if (!stats || !stats.isFile()) {
        return { valid: false, reason: "Chunk file is missing or invalid" };
    }

    const expectedSize = Number(attempt.expected_size);
    if (stats.size !== expectedSize) {
        return { valid: false, reason: "Chunk size does not match" };
    }

    const { size: actualSize, hash: actualHash } = await hashFile(filePath);

    if (actualSize !== expectedSize || actualHash !== attempt.expected_hash) {
        return { valid: false, reason: "Chunk contents do not match" };
    }

    return {
        valid: true,
        size: actualSize,
        hash: actualHash,
        alreadyRenamed,
    };
};


const finalizeAttempt = async (attempt, verdict) => {
    const client = await chunkRepository.beginTransaction();

    let cleanupPaths = [];

    try {
        const upload = await chunkRepository.lockUpload(
            client,
            attempt.upload_id,
        );

        // Fencing: verify this worker still owns the attempt claim.
        const stillOwnsAttempt =
            upload &&
            (await chunkRepository.lockClaimedAttempt(
                client,
                attempt.id,
                attempt.claim_token,
            ));

        if (!stillOwnsAttempt) {
            await chunkRepository.rollbackTransaction(client);
            return "lost_claim";
        }

        if (verdict.valid && !ACCEPTING_STATUSES.has(upload.status)) {
            verdict = {
                valid: false,
                reason: "Upload is no longer accepting chunks",
            };
        }

        const finalChunkPath = getChunkPath(attempt);

        if (!verdict.valid) {
            await chunkRepository.deleteChunkAttempt(
                attempt.id,
                client,
            );

            cleanupPaths = [
                attempt.temp_path,
                finalChunkPath,
            ];

            await chunkRepository.commitTransaction(client);

            // Filesystem cleanup happens after the DB transaction.
            for (const filePath of cleanupPaths) {
                try {
                    await fs.promises.rm(filePath, { force: true });
                } catch (error) {
                    console.error(
                        "Failed to clean up rejected chunk file:",
                        filePath,
                        error.message,
                    );
                }
            }

            return "rejected";
        }

        await chunkRepository.insertVerifiedChunk(
            client,
            attempt.upload_id,
            attempt.chunk_number,
            verdict.size,
            verdict.hash,
            finalChunkPath,
        );

        if (!verdict.alreadyRenamed) {
            await fs.promises.rename(
                attempt.temp_path,
                finalChunkPath,
            );
        }

        await chunkRepository.deleteChunkAttempt(
            attempt.id,
            client,
        );

        await chunkRepository.touchUploadUpdatedAt(
            client,
            attempt.upload_id,
        );

        await chunkRepository.commitTransaction(client);

        return "verified";
    } catch (error) {
        await chunkRepository.rollbackTransaction(client);
        throw error;
    }
};


export const verifyChunkAttempt = async (attempt) => {
    if (Number(attempt.verification_attempts) > MAX_VERIFICATION_ATTEMPTS) {
        return finalizeAttempt(attempt, {
            valid: false,
            reason: "Exceeded maximum verification attempts",
        });
    }

    const verdict = await inspectChunkFile(attempt);
    return finalizeAttempt(attempt, verdict);
};

export const verifyPendingChunks = async () => {
    const results = {
        verified: 0,
        rejected: 0,
        lost_claim: 0,
        failed: 0,
    };

    while (true) {
        const attempt = await chunkRepository.claimPendingAttempt();
        if (!attempt) {
            return results;
        }

        try {
            const result = await verifyChunkAttempt(attempt);
            results[result] += 1;
        } catch (error) {
            results.failed += 1;
            console.error("Failed verifying chunk attempt:", attempt.id, error.message);

            try {
                await chunkRepository.releaseClaimedAttempt(
                    attempt.id,
                    attempt.claim_token,
                    VERIFICATION_RETRY_DELAY_SECONDS,
                );
            } catch (releaseError) {
                console.error(
                    "Failed releasing chunk attempt claim:",
                    attempt.id,
                    releaseError.message,
                );
            }
        }
    }
};
