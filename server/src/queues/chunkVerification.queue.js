import { Queue } from "bullmq";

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
    connection: {
        url: process.env.REDIS_URL,
    },
    defaultJobOptions: CHUNK_VERIFICATION_JOB_OPTIONS,
});
