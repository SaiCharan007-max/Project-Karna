import { Queue } from "bullmq";

import { createProducerConnectionOptions } from "../config/bullmq.js";

export const fileUploadUnfinishedRecoveryQueue = new Queue("file-upload-recovery-unfinished", {
  connection: createProducerConnectionOptions(),
});

export const fileUploadCompletedRecoveryQueue = new Queue("file-upload-recovery-completed", {
  connection: createProducerConnectionOptions(),
});

fileUploadUnfinishedRecoveryQueue.on("error", (error) => {
  console.error("[queue:file-upload-recovery-unfinished] Redis error:", error.message);
});

fileUploadCompletedRecoveryQueue.on("error", (error) => {
  console.error("[queue:file-upload-recovery-completed] Redis error:", error.message);
});
