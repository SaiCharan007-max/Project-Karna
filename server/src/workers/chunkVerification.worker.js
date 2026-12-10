
import { Worker } from "bullmq";

import {
    verifyPendingChunks,
} from "../service/chunkVerification.service.js";

import {
    deleteExpiredChunkStreams,
} from "../service/chunks.service.js";

import {
    VERIFY_CHUNKS_JOB,
    CHUNK_MAINTENANCE_JOB,
} from "../constants/chunkVerificationJobs.js";

const connection = {
    url: process.env.REDIS_URL,
};

const chunkVerificationWorker = new Worker(
    "chunk-verification",
    async (job) => {
        // Normal job: verify chunks after upload.
        if (job.name === VERIFY_CHUNKS_JOB) {
            return verifyPendingChunks();
        }

        // Periodic job: clean expired streams, then verify pending chunks.
        if (job.name === CHUNK_MAINTENANCE_JOB) {
            const expiredStreamsDeleted =
                await deleteExpiredChunkStreams();

            const verificationResults =
                await verifyPendingChunks();

            return {
                expiredStreamsDeleted,
                ...verificationResults,
            };
        }

        throw new Error(`Unknown chunk verification job: ${job.name}`);
    },
    {
        connection,
    }
);

chunkVerificationWorker.on("ready", () => {
    console.log("Chunk verification worker connected to Redis");
});

chunkVerificationWorker.on("failed", (job, error) => {
    console.error("Chunk verification job failed:", job?.id, error);
});

console.log("Chunk verification worker initialized");
