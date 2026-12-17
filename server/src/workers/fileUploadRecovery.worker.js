import { Worker } from "bullmq";

import { createWorkerConnectionOptions } from "../config/bullmq.js";
import {
  reconcileUploadsPending,
  reconcileUploadsCompleted,
} from "../service/fileUploadRecovery.service.js";

const connection = createWorkerConnectionOptions();

// ============================================================
// Pending / Unfinished Upload Recovery Worker
// ============================================================

export const pendingRecoveryWorker = new Worker(
  "file-upload-recovery-unfinished",
  async (job) => {
    console.log("Pending recovery job received:", job.name, job.id);
    return reconcileUploadsPending();
  },
  {
    connection,
    concurrency: 1,
  },
);

// ============================================================
// Completed Upload Audit Worker
// ============================================================

export const completedRecoveryWorker = new Worker(
  "file-upload-recovery-completed",
  async (job) => {
    console.log("Completed audit job received:", job.name, job.id);
    return reconcileUploadsCompleted();
  },
  {
    connection,
    concurrency: 1,
  },
);

// ============================================================
// Worker Events
// ============================================================

pendingRecoveryWorker.on("ready", () => {
  console.log("Pending recovery worker connected to Redis");
});

pendingRecoveryWorker.on("error", (error) => {
  console.error("Pending recovery worker Redis error:", error.message);
});

pendingRecoveryWorker.on("completed", (job) => {
  console.log("Pending recovery job completed:", job.id);
});

pendingRecoveryWorker.on("failed", (job, error) => {
  console.error("Pending recovery job failed:", job?.id, error?.message || error);
});

completedRecoveryWorker.on("ready", () => {
  console.log("Completed audit worker connected to Redis");
});

completedRecoveryWorker.on("error", (error) => {
  console.error("Completed audit worker Redis error:", error.message);
});

completedRecoveryWorker.on("completed", (job) => {
  console.log("Completed audit job completed:", job.id);
});

completedRecoveryWorker.on("failed", (job, error) => {
  console.error("Completed audit job failed:", job?.id, error?.message || error);
});

console.log("File upload recovery workers initialized");
