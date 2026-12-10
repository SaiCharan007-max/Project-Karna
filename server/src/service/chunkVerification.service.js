import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import * as chunkRepository from "../repositories/chunks.repository.js";

const ACCEPTING_STATUSES = new Set(["initiated", "in_progress"]);
const RETRY_DELAY_SECONDS = 30;

const getChunkPath = (attempt) =>
    path.join(path.dirname(attempt.temp_path), `${attempt.chunk_number}.part`);

const statIfExists = async (filePath) => {
    try {
        return await fs.promises.stat(filePath);
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
    }
};

// Checks whether the uploaded chunk is valid.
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

    const hash = crypto.createHash("sha256");
    let actualSize = 0;

    // Read the file as a stream instead of loading everything into memory.
    for await (const buffer of fs.createReadStream(filePath)) {
        hash.update(buffer);
        actualSize += buffer.length;
    }

    const actualHash = hash.digest("hex");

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

// Saves a verified chunk in the database.
const finalizeAttempt = async (attempt, verdict) => {
    const client = await chunkRepository.beginTransaction();

    try {
        const upload = await chunkRepository.lockUpload(
            client,
            attempt.upload_id
        );

        // FENCING: check whether this worker still owns the attempt.
        const stillOwnsAttempt =
            upload &&
            (await chunkRepository.lockClaimedAttempt(
                client,
                attempt.id,
                attempt.claim_token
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

        // Reject an invalid chunk.
        if (!verdict.valid) {
            await fs.promises.rm(attempt.temp_path, { force: true });
            await fs.promises.rm(getChunkPath(attempt), { force: true });

            await chunkRepository.deleteChunkAttempt(attempt.id, client);
            await chunkRepository.commitTransaction(client);

            return "rejected";
        }

        // Insert the verified chunk into PostgreSQL.
        await chunkRepository.insertVerifiedChunk(
            client,
            attempt.upload_id,
            attempt.chunk_number,
            verdict.size,
            verdict.hash,
            getChunkPath(attempt)
        );

        // Rename the temporary file to its final chunk name.
        if (!verdict.alreadyRenamed) {
            await fs.promises.rename(
                attempt.temp_path,
                getChunkPath(attempt)
            );
        }

        await chunkRepository.deleteChunkAttempt(attempt.id, client);

        await chunkRepository.commitTransaction(client);

        return "verified";
    } catch (error) {
        await chunkRepository.rollbackTransaction(client);
        throw error;
    }
};

// Verifies one chunk and finalizes it.
export const verifyChunkAttempt = async (attempt) => {
    const verdict = await inspectChunkFile(attempt);
    return finalizeAttempt(attempt, verdict);
};

// Processes all pending chunks.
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

            await chunkRepository.releaseClaimedAttempt(
                attempt.id,
                attempt.claim_token,
                RETRY_DELAY_SECONDS
            );
        }
    }
};