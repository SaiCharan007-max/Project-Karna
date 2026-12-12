import { Worker } from "bullmq";

import { verifyPendingChunks } from "../service/chunkVerification.service.js";
import { cleanupTempFiles, recoverUploads } from "../service/chunkRecovery.service.js";
import {
    CLEANUP_TEMP_FILES_JOB,
    RECOVER_UPLOADS_JOB,
    VERIFY_CHUNKS_JOB,
} from "../constants/chunkVerificationJobs.js";

const chunkVerificationWorker = new Worker(
    "chunk-verification",
    async (job) => {
        switch (job.name) {
            case VERIFY_CHUNKS_JOB:
                return verifyPendingChunks();
            case RECOVER_UPLOADS_JOB:
                return recoverUploads(job.data || {});
            case CLEANUP_TEMP_FILES_JOB:
                return cleanupTempFiles(job.data || {});
            default:
                throw new Error(`Unknown chunk job: ${job.name}`);
        }
    },
    {
        connection: {
            url: process.env.REDIS_URL,
        },
        concurrency: 1,
    },
);

chunkVerificationWorker.on("ready", () => {
    console.log("Chunk verification worker connected to Redis");
});

chunkVerificationWorker.on("failed", (job, error) => {
    console.error("Chunk job failed:", job?.name, job?.id, error);
});

console.log("Chunk verification worker initialized");

export default chunkVerificationWorker;
