import {
    fileUploadUnfinishedRecoveryQueue,
    fileUploadCompletedRecoveryQueue,
} from "../queues/fileUploadRecovery.queue.js";
import {
    chunkVerificationQueue,
    CHUNK_VERIFICATION_JOB_OPTIONS,
    MAINTENANCE_JOB_OPTIONS,
} from "../queues/chunkVerification.queue.js";
import {
    CLEANUP_TEMP_FILES_JOB,
    RECOVER_UPLOADS_JOB,
    VERIFY_CHUNKS_JOB,
} from "../constants/chunkVerificationJobs.js";

const MINUTE = 60 * 1000;

const initialiseFileUploadSchedulers = async () => {
    console.log("Initialising file upload schedulers...");

    await fileUploadUnfinishedRecoveryQueue.upsertJobScheduler(
        "pending-upload-recovery",
        { every: 10 * MINUTE },
        { name: "reconcile-pending" },
    );

    await fileUploadCompletedRecoveryQueue.upsertJobScheduler(
        "completed-upload-audit",
        { every: 15 * MINUTE },
        { name: "reconcile-completed" },
    );

    // Replace the legacy combined scheduler from commit 56c0713 if present in Redis.
    await chunkVerificationQueue.removeJobScheduler("chunk-maintenance-scheduler").catch(() => {});

    // 1. Safety-net verification for any pending chunks whose enqueue failed (every 30s).
    await chunkVerificationQueue.upsertJobScheduler(
        "chunk-verification-scheduler",
        { every: 30 * 1000 },
        {
            name: VERIFY_CHUNKS_JOB,
            data: {},
            opts: CHUNK_VERIFICATION_JOB_OPTIONS,
        },
    );

    // 2. Recover expired streams, stalled/complete assemblies, abandoned sessions, and missing files (every 1m).
    await chunkVerificationQueue.upsertJobScheduler(
        "chunk-recovery-scheduler",
        { every: MINUTE },
        {
            name: RECOVER_UPLOADS_JOB,
            data: {},
            opts: MAINTENANCE_JOB_OPTIONS,
        },
    );

    // 3. Remove genuinely abandoned temporary files past the safe age threshold (every 10m).
    await chunkVerificationQueue.upsertJobScheduler(
        "temp-cleanup-scheduler",
        { every: 10 * MINUTE },
        {
            name: CLEANUP_TEMP_FILES_JOB,
            data: {},
            opts: MAINTENANCE_JOB_OPTIONS,
        },
    );

    console.log("File upload schedulers initialized");
};

export default initialiseFileUploadSchedulers;
