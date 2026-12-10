import {
  fileUploadUnfinishedRecoveryQueue,
  fileUploadCompletedRecoveryQueue,
} from "../queues/fileUploadRecovery.queue.js";
import {
  chunkVerificationQueue,
  CHUNK_VERIFICATION_JOB_OPTIONS,
} from "../queues/chunkVerification.queue.js";
import { CHUNK_MAINTENANCE_JOB, VERIFY_CHUNKS_JOB } from "../constants/chunkVerificationJobs.js";

const initialiseFileUploadSchedulers = async () => {

  console.log("🔥 Initialising file upload schedulers...");

  const pendingScheduler =
    await fileUploadUnfinishedRecoveryQueue.upsertJobScheduler(
      "pending-upload-recovery",
      {
        every: 10 * 60 * 1000,
      },
      {
        name: "reconcile-pending",
      },
    );

  console.log(
    "🔥 Pending scheduler created:",
    pendingScheduler
  );

  const completedScheduler =
    await fileUploadCompletedRecoveryQueue.upsertJobScheduler(
      "completed-upload-audit",
      {
        every: 15 * 60 * 1000,
      },
      {
        name: "reconcile-completed",
      },
    );

  console.log(
    "🔥 Completed scheduler created:",
    completedScheduler
  );

  // Safety net: picks up pending chunks whose enqueue failed and
  // recovers expired streams and crashed assemblies.
  // 1. Verify pending chunks every 30 seconds.
  await chunkVerificationQueue.upsertJobScheduler(
    "chunk-verification-scheduler",
    {
      every: 30 * 1000,
    },
    {
      name: VERIFY_CHUNKS_JOB,
      data: {},
      opts: CHUNK_VERIFICATION_JOB_OPTIONS,
    },
  );

  // 2. Run maintenance every 60 seconds.
  await chunkVerificationQueue.upsertJobScheduler(
    "chunk-maintenance-scheduler",
    {
      every: 60 * 1000,
    },
    {
      name: CHUNK_MAINTENANCE_JOB,
      data: {},
      opts: CHUNK_VERIFICATION_JOB_OPTIONS,
    },
  );

  console.log("🔥 File upload schedulers initialized");
};

export default initialiseFileUploadSchedulers;