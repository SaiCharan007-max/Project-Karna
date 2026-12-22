import { Queue } from "bullmq";

import { createProducerConnectionOptions } from "../config/bullmq.js";
import { VERIFY_CHUNKS_JOB, VERIFY_S3_UPLOADS_JOB } from "../constants/chunkVerificationJobs.js";

export const CHUNK_VERIFICATION_JOB_OPTIONS = {
    removeOnComplete: true,
    removeOnFail: 100,
    attempts: 3,
    backoff: {
        type: "exponential",
        delay: 5000,
    },
};

export const MAINTENANCE_JOB_OPTIONS = {
    removeOnComplete: 50,
    removeOnFail: 100,
    attempts: 3,
    backoff: {
        type: "exponential",
        delay: 5000,
    },
};

export const chunkVerificationQueue = new Queue("chunk-verification", {
    connection: createProducerConnectionOptions(),
    defaultJobOptions: CHUNK_VERIFICATION_JOB_OPTIONS,
});

chunkVerificationQueue.on("error", (error) => {
    console.error("[queue:chunk-verification] Redis error:", error.message);
});

const getRedisClient = (queue) => {
    try {
        return queue.getBackend?.()?.connection?._client ?? null;
    } catch {
        return null;
    }
};

export const isQueueRedisReady = (queue = chunkVerificationQueue) => {
    const client = getRedisClient(queue);
    return !client || client.status === "ready";
};

// Best-effort job enqueue: if Redis is down, log and return without blocking
// the HTTP response. The chunk is already durable in PostgreSQL and will be
// verified by the periodic scheduler or on Redis reconnect.
export const enqueueChunkVerification = async (
    { uploadId = null, chunkNumber = null, attemptId = null } = {},
    queue = chunkVerificationQueue,
) => {
    const client = getRedisClient(queue);

    // If the queue just booted against a healthy Redis, wait briefly for its
    // initial handshake; if it is already reconnecting or closed, skip at once.
    if (client && client.status !== "ready") {
        if (client.status === "reconnecting" || client.status === "close" || client.status === "end") {
            console.warn("[queue:chunk-verification] Skipping enqueue; Redis unavailable", {
                uploadId,
                chunkNumber,
                attemptId,
                clientStatus: client.status,
            });
            return { enqueued: false, reason: "redis_unavailable" };
        }

        let timer;
        try {
            await Promise.race([
                queue.waitUntilReady(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error("Redis initial connect timed out")), 500);
                    timer.unref?.();
                }),
            ]);
        } catch (error) {
            console.warn("[queue:chunk-verification] Skipping enqueue; Redis not ready", {
                uploadId,
                chunkNumber,
                attemptId,
                error: error.message,
            });
            return { enqueued: false, reason: "redis_unavailable" };
        } finally {
            clearTimeout(timer);
        }
    }

    try {
        const job = await queue.add(VERIFY_CHUNKS_JOB, {});
        return { enqueued: true, jobId: job?.id ?? null };
    } catch (error) {
        console.error("[queue:chunk-verification] Failed to enqueue chunk verification:", {
            uploadId,
            chunkNumber,
            attemptId,
            error: error.message,
        });
        return { enqueued: false, reason: "enqueue_failed", error };
    }
};

export const enqueueS3Verification = async (
    { uploadId = null } = {},
    queue = chunkVerificationQueue,
) => {
    const client = getRedisClient(queue);

    if (client && client.status !== "ready") {
        if (client.status === "reconnecting" || client.status === "close" || client.status === "end") {
            console.warn("[queue:s3-verification] Skipping enqueue; Redis unavailable", {
                uploadId,
                clientStatus: client.status,
            });
            return { enqueued: false, reason: "redis_unavailable" };
        }

        let timer;
        try {
            await Promise.race([
                queue.waitUntilReady(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error("Redis initial connect timed out")), 500);
                    timer.unref?.();
                }),
            ]);
        } catch (error) {
            console.warn("[queue:s3-verification] Skipping enqueue; Redis not ready", {
                uploadId,
                error: error.message,
            });
            return { enqueued: false, reason: "redis_unavailable" };
        } finally {
            clearTimeout(timer);
        }
    }

    try {
        const job = await queue.add(VERIFY_S3_UPLOADS_JOB, { uploadId });
        return { enqueued: true, jobId: job?.id ?? null };
    } catch (error) {
        console.error("[queue:s3-verification] Failed to enqueue S3 verification:", {
            uploadId,
            error: error.message,
        });
        return { enqueued: false, reason: "enqueue_failed", error };
    }
};
