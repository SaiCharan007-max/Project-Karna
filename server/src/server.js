import "dotenv/config";

import app from "./app.js";
import pool from "./config/db.js";
import {
  startFileUploadSchedulers,
  stopFileUploadSchedulers,
} from "./schedulers/fileUpload.schedulers.js";
import { chunkVerificationQueue } from "./queues/chunkVerification.queue.js";
import {
  fileUploadUnfinishedRecoveryQueue,
  fileUploadCompletedRecoveryQueue,
} from "./queues/fileUploadRecovery.queue.js";
import chunkVerificationWorker from "./workers/chunkVerification.worker.js";
import {
  pendingRecoveryWorker,
  completedRecoveryWorker,
} from "./workers/fileUploadRecovery.worker.js";

const PORT = process.env.PORT || 3000;

pool.connect().then((client) => {
  client.release();
  console.log("Connected to the database");
}).catch((error) => {
  console.error("Error connecting to the database:", error);
  process.exit(1);
});

// Express starts independently of Redis so API/health endpoints stay available
// while BullMQ scheduler reconciliation connects and retries in the background.
const server = app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

startFileUploadSchedulers().catch((error) => {
  console.error("Initial scheduler reconciliation error:", error.message);
});

let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down gracefully...`);
  stopFileUploadSchedulers();

  await Promise.allSettled([
    new Promise((resolve) => server.close(resolve)),
    chunkVerificationWorker.close(),
    pendingRecoveryWorker.close(),
    completedRecoveryWorker.close(),
    chunkVerificationQueue.close(),
    fileUploadUnfinishedRecoveryQueue.close(),
    fileUploadCompletedRecoveryQueue.close(),
    pool.end(),
  ]);

  process.exit(0);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
