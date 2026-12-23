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
// the HTTP response. Durable state in PostgreSQL will be recovered by the
// periodic scheduler or on Redis reconnect.
const enqueueBestEffort = async (queue, jobName, jobData, logTag, logMeta) => {
    const client = getRedisClient(queue);

    if (client && client.status !== "ready") {
        if (client.status === "reconnecting" || client.status === "close" || client.status === "end") {
            console.warn(`[${logTag}] Skipping enqueue; Redis unavailable`, {
                ...logMeta,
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
            console.warn(`[${logTag}] Skipping enqueue; Redis not ready`, {
                ...logMeta,
                error: error.message,
            });
            return { enqueued: false, reason: "redis_unavailable" };
        } finally {
            clearTimeout(timer);
        }
    }

    try {
        const job = await queue.add(jobName, jobData);
        return { enqueued: true, jobId: job?.id ?? null };
    } catch (error) {
        console.error(`[${logTag}] Failed to enqueue job:`, {
            ...logMeta,
            error: error.message,
        });
        return { enqueued: false, reason: "enqueue_failed", error };
    }
};

export const enqueueChunkVerification = (
    { uploadId = null, chunkNumber = null, attemptId = null } = {},
    queue = chunkVerificationQueue,
) =>
    enqueueBestEffort(queue, VERIFY_CHUNKS_JOB, {}, "queue:chunk-verification", {
        uploadId,
        chunkNumber,
        attemptId,
    });

export const enqueueS3Verification = (
    { uploadId = null } = {},
    queue = chunkVerificationQueue,
) =>
    enqueueBestEffort(queue, VERIFY_S3_UPLOADS_JOB, { uploadId }, "queue:s3-verification", {
        uploadId,
    });
