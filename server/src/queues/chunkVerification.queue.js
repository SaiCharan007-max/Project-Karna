import { Queue } from "bullmq";

// Jobs carry no data (the work is found in PostgreSQL), so finished jobs are
// not worth keeping: without these limits Redis keeps every job forever.
export const CHUNK_VERIFICATION_JOB_OPTIONS = {
  removeOnComplete: true,
  removeOnFail: 100,
};

export const chunkVerificationQueue = new Queue("chunk-verification", {
  connection: {
    url: process.env.REDIS_URL,
  },
  defaultJobOptions: CHUNK_VERIFICATION_JOB_OPTIONS,
});
