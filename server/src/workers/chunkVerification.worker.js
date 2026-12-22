import { Worker } from "bullmq";

import { createWorkerConnectionOptions } from "../config/bullmq.js";
import { verifyPendingChunks } from "../service/chunkVerification.service.js";
import { verifyPendingS3Uploads } from "../service/s3Verification.service.js";
import { cleanupTempFiles, recoverUploads } from "../service/chunkRecovery.service.js";
import {
    CLEANUP_TEMP_FILES_JOB,
    RECOVER_UPLOADS_JOB,
    VERIFY_CHUNKS_JOB,
    VERIFY_S3_UPLOADS_JOB,
} from "../constants/chunkVerificationJobs.js";

// Conservative concurrency (3): maintenance jobs (recover-uploads and
// cleanup-temp-files) are serialized via a single-flight + advisory lock so at
// most 1 slot runs maintenance while >=2 slots remain free for 64 MiB chunk
// verification without saturating disk I/O.
export const CHUNK_WORKER_CONCURRENCY = 3;

export const createChunkVerificationWorker = ({
    connection = createWorkerConnectionOptions(),
    concurrency = CHUNK_WORKER_CONCURRENCY,
} = {}) => {
    const worker = new Worker(
        "chunk-verification",
        async (job) => {
            switch (job.name) {
                case VERIFY_CHUNKS_JOB:
                    return verifyPendingChunks();
                case VERIFY_S3_UPLOADS_JOB:
                    return verifyPendingS3Uploads();
                case RECOVER_UPLOADS_JOB:
                    return recoverUploads(job.data || {});
                case CLEANUP_TEMP_FILES_JOB:
                    return cleanupTempFiles(job.data || {});
                default:
                    throw new Error(`Unknown chunk job: ${job.name}`);
            }
        },
        {
            connection,
            concurrency,
        },
    );

    worker.on("ready", () => {
        console.log("Chunk verification worker connected to Redis");
    });

    worker.on("error", (error) => {
        console.error("Chunk verification worker Redis error:", error.message);
    });

    worker.on("failed", (job, error) => {
        console.error("Chunk job failed:", job?.name, job?.id, error?.message || error);
    });

    return worker;
};

const chunkVerificationWorker = createChunkVerificationWorker();

console.log("Chunk verification worker initialized");

export default chunkVerificationWorker;
