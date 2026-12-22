import {
    fileUploadUnfinishedRecoveryQueue,
    fileUploadCompletedRecoveryQueue,
} from "../queues/fileUploadRecovery.queue.js";
import {
    chunkVerificationQueue,
    CHUNK_VERIFICATION_JOB_OPTIONS,
    MAINTENANCE_JOB_OPTIONS,
    isQueueRedisReady,
} from "../queues/chunkVerification.queue.js";
import {
    CLEANUP_TEMP_FILES_JOB,
    RECOVER_UPLOADS_JOB,
    VERIFY_CHUNKS_JOB,
    VERIFY_S3_UPLOADS_JOB,
} from "../constants/chunkVerificationJobs.js";

const MINUTE = 60 * 1000;

export const reconcileSchedulers = async ({
    chunkQueue = chunkVerificationQueue,
    unfinishedQueue = fileUploadUnfinishedRecoveryQueue,
    completedQueue = fileUploadCompletedRecoveryQueue,
    triggerRecovery = false,
    skipIfDisconnected = false,
} = {}) => {
    const tasks = [];

    let allQueuesIncluded = true;

    if (!skipIfDisconnected || isQueueRedisReady(unfinishedQueue)) {
        tasks.push(
            unfinishedQueue
                .upsertJobScheduler(
                    "pending-upload-recovery",
                    { every: 10 * MINUTE },
                    { name: "reconcile-pending" },
                )
                .then(() =>
                    triggerRecovery ? unfinishedQueue.add("reconcile-pending", {}) : null,
                ),
        );
    } else {
        allQueuesIncluded = false;
    }

    if (!skipIfDisconnected || isQueueRedisReady(completedQueue)) {
        tasks.push(
            completedQueue.upsertJobScheduler(
                "completed-upload-audit",
                { every: 15 * MINUTE },
                { name: "reconcile-completed" },
            ),
        );
    } else {
        allQueuesIncluded = false;
    }

    if (!skipIfDisconnected || isQueueRedisReady(chunkQueue)) {
        tasks.push(
            (async () => {
                // Replace the legacy combined scheduler from commit 56c0713 if present in Redis.
                await chunkQueue.removeJobScheduler("chunk-maintenance-scheduler").catch(() => {});

                // 1. Safety-net verification for pending chunks whose enqueue failed (every 30s).
                await chunkQueue.upsertJobScheduler(
                    "chunk-verification-scheduler",
                    { every: 30 * 1000 },
                    {
                        name: VERIFY_CHUNKS_JOB,
                        data: {},
                        opts: CHUNK_VERIFICATION_JOB_OPTIONS,
                    },
                );

                // 2. Recover expired streams, stalled/complete assemblies, abandoned sessions, and missing files (every 1m).
                await chunkQueue.upsertJobScheduler(
                    "chunk-recovery-scheduler",
                    { every: 30 * 1000 },
                    {
                        name: RECOVER_UPLOADS_JOB,
                        data: {},
                        opts: MAINTENANCE_JOB_OPTIONS,
                    },
                );

                // 3. Remove genuinely abandoned temporary files past the safe age threshold (every 10m).
                await chunkQueue.upsertJobScheduler(
                    "temp-cleanup-scheduler",
                    { every: 10 * MINUTE },
                    {
                        name: CLEANUP_TEMP_FILES_JOB,
                        data: {},
                        opts: MAINTENANCE_JOB_OPTIONS,
                    },
                );

                // Trigger an immediate verification/recovery pass after Redis becomes ready
                // so work recorded in PostgreSQL during an outage does not wait for the next tick.
                if (triggerRecovery) {
                    await chunkQueue.add(VERIFY_CHUNKS_JOB, {}, CHUNK_VERIFICATION_JOB_OPTIONS);
                    await chunkQueue.add(VERIFY_S3_UPLOADS_JOB, {}, CHUNK_VERIFICATION_JOB_OPTIONS);
                    await chunkQueue.add(RECOVER_UPLOADS_JOB, {}, MAINTENANCE_JOB_OPTIONS);
                }
            })(),
        );
    } else {
        allQueuesIncluded = false;
    }

    const results = await Promise.allSettled(tasks);
    const rejected = results.find((r) => r.status === "rejected");

    if (rejected) {
        throw rejected.reason;
    }

    return { reconciled: allQueuesIncluded };
};

let inFlight = null;
let rerunNeeded = false;
let retryTimer = null;
let stopped = false;
const attachedBackends = new WeakSet();

const clearRetryTimer = () => {
    if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
    }
};

export const stopFileUploadSchedulers = () => {
    stopped = true;
    rerunNeeded = false;
    clearRetryTimer();
};

export const startFileUploadSchedulers = ({
    chunkQueue = chunkVerificationQueue,
    unfinishedQueue = fileUploadUnfinishedRecoveryQueue,
    completedQueue = fileUploadCompletedRecoveryQueue,
    retryDelayMs = 5000,
} = {}) => {
    stopped = false;

    const runReconcile = (triggerRecovery) => {
        if (stopped) return Promise.resolve({ reconciled: false });
        if (inFlight) {
            rerunNeeded = true;
            return inFlight;
        }

        clearRetryTimer();

        inFlight = reconcileSchedulers({
            chunkQueue,
            unfinishedQueue,
            completedQueue,
            triggerRecovery,
            skipIfDisconnected: true,
        })
            .then((res) => {
                if (res.reconciled) {
                    console.log("File upload schedulers reconciled", { triggerRecovery });
                } else if (!stopped && !retryTimer) {
                    retryTimer = setTimeout(() => {
                        retryTimer = null;
                        void runReconcile(true);
                    }, retryDelayMs);
                    retryTimer.unref?.();
                }
                return res;
            })
            .catch((error) => {
                console.error("Scheduler reconciliation failed:", error.message);
                if (!stopped && !retryTimer) {
                    retryTimer = setTimeout(() => {
                        retryTimer = null;
                        void runReconcile(true);
                    }, retryDelayMs);
                    retryTimer.unref?.();
                }
                return { reconciled: false, error };
            })
            .finally(() => {
                inFlight = null;
                if (rerunNeeded && !stopped) {
                    rerunNeeded = false;
                    void runReconcile(true);
                }
            });

        return inFlight;
    };

    for (const queue of [chunkQueue, unfinishedQueue, completedQueue]) {
        const backend = queue.getBackend?.();
        if (backend && !attachedBackends.has(backend)) {
            attachedBackends.add(backend);
            backend.on("ready", () => {
                if (!stopped) {
                    console.log(`[scheduler:${queue.name}] Redis ready; reconciling schedulers`);
                    void runReconcile(true);
                }
            });
            backend.on("error", (error) => {
                if (!stopped) {
                    console.error(`[scheduler:${queue.name}] Redis error:`, error.message);
                }
            });
        }
    }

    return runReconcile(true);
};

const initialiseFileUploadSchedulers = async () => {
    console.log("Initialising file upload schedulers...");
    await reconcileSchedulers({ triggerRecovery: false });
    console.log("File upload schedulers initialized");
};

export default initialiseFileUploadSchedulers;
