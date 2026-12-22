import crypto from "node:crypto";

import { getStorageConfig } from "../config/storage.js";
import * as defaultRepo from "../repositories/s3Uploads.repository.js";
import defaultS3Adapter, { isS3NotFoundError } from "../storage/s3StorageAdapter.js";
import { createS3UploadsService } from "./s3Uploads.service.js";
import { STALE_UPLOAD_TTL_SECONDS } from "../constants/chunkVerificationJobs.js";

const DEFAULT_LEASE_RENEW_INTERVAL_MS = 30 * 1000;

export const createS3VerificationService = ({
    repo = defaultRepo,
    s3Adapter = defaultS3Adapter,
    getConfig = getStorageConfig,
    enqueueVerification = async () => ({ enqueued: false }),
    leaseRenewIntervalMs = DEFAULT_LEASE_RENEW_INTERVAL_MS,
} = {}) => {
    const { reconcileCompletingS3Upload } = createS3UploadsService({
        repo,
        s3Adapter,
        getConfig,
        enqueueVerification,
    });

    const verifySingleS3Upload = async (upload) => {
        const config = getConfig();
        const maxAttempts = config.s3.maxVerificationAttempts;

        if (Number(upload.verification_attempts) > maxAttempts) {
            await s3Adapter
                .deleteObject({ bucket: upload.bucket, key: upload.storage_key })
                .catch(() => {});
            await repo.failS3Verification(upload.id, upload.assembly_token);
            return "rejected";
        }

        const head = await s3Adapter.headObject({
            bucket: upload.bucket,
            key: upload.storage_key,
        });

        const expectedSize = Number(upload.expected_size);
        if (!head.exists || head.contentLength !== expectedSize) {
            if (head.exists) {
                await s3Adapter
                    .deleteObject({ bucket: upload.bucket, key: upload.storage_key })
                    .catch(() => {});
            }
            const failed = await repo.failS3Verification(upload.id, upload.assembly_token);
            return failed ? "rejected" : "lost_claim";
        }

        let stream;
        try {
            stream = await s3Adapter.getObjectStream({
                bucket: upload.bucket,
                key: upload.storage_key,
            });
        } catch (error) {
            if (isS3NotFoundError(error)) {
                const failed = await repo.failS3Verification(upload.id, upload.assembly_token);
                return failed ? "rejected" : "lost_claim";
            }
            throw error;
        }

        const hash = crypto.createHash("sha256");
        let actualSize = 0;
        let leaseLost = false;

        const timer = setInterval(async () => {
            try {
                const renewed = await repo.touchS3VerificationLease(
                    upload.id,
                    upload.assembly_token,
                );
                if (!renewed) {
                    leaseLost = true;
                    stream.destroy?.();
                }
            } catch (err) {
                console.error("[s3:verify] Failed renewing verification lease:", upload.id, err.message);
            }
        }, leaseRenewIntervalMs);
        timer.unref?.();

        try {
            for await (const chunk of stream) {
                if (leaseLost) {
                    return "lost_claim";
                }
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                actualSize += buf.length;
                if (actualSize > expectedSize) {
                    stream.destroy?.();
                    break;
                }
                hash.update(buf);
            }
        } catch (streamError) {
            if (leaseLost) {
                return "lost_claim";
            }
            throw streamError;
        } finally {
            clearInterval(timer);
        }

        if (leaseLost) {
            return "lost_claim";
        }

        const actualHash = hash.digest("hex");

        if (actualSize !== expectedSize || actualHash !== upload.expected_hash) {
            await s3Adapter
                .deleteObject({ bucket: upload.bucket, key: upload.storage_key })
                .catch(() => {});
            const failed = await repo.failS3Verification(upload.id, upload.assembly_token);
            return failed ? "rejected" : "lost_claim";
        }

        const available = await repo.markS3UploadAvailable(
            upload.id,
            upload.assembly_token,
            actualSize,
            actualHash,
        );

        return available ? "verified" : "lost_claim";
    };

    const verifyPendingS3Uploads = async () => {
        const config = getConfig();
        const summary = {
            verified: 0,
            rejected: 0,
            lost_claim: 0,
            failed: 0,
        };

        while (true) {
            const upload = await repo.claimPendingS3Verification(
                config.s3.verificationStaleTimeoutSeconds,
            );
            if (!upload) {
                return summary;
            }

            try {
                const outcome = await verifySingleS3Upload(upload);
                summary[outcome] += 1;
            } catch (error) {
                summary.failed += 1;
                console.error("[s3:verify] Verification error:", upload.id, error.message);
                await repo
                    .releaseS3VerificationClaim(upload.id, upload.assembly_token)
                    .catch((releaseErr) => {
                        console.error(
                            "[s3:verify] Failed releasing claim:",
                            upload.id,
                            releaseErr.message,
                        );
                    });
            }
        }
    };

    const recoverS3Uploads = async ({
        staleUploadTtlSeconds = STALE_UPLOAD_TTL_SECONDS,
    } = {}) => {
        const config = getConfig();
        const summary = {
            staleInitiatingFailed: 0,
            completingReconciled: 0,
            verification: null,
            expiredAborted: 0,
            abortRetriesCleared: 0,
            errors: [],
        };

        // 1. Fail stale INITIATING rows that crashed before S3 CreateMultipartUpload completed.
        const staleInitiating = await repo.getStaleS3InitiatingUploads(
            config.s3.initiatingStaleTimeoutSeconds,
        );
        for (const upload of staleInitiating) {
            try {
                const failed = await repo.markS3UploadFailed(upload.id, ["INITIATING"]);
                if (failed) summary.staleInitiatingFailed += 1;
            } catch (error) {
                summary.errors.push({ uploadId: upload.id, message: error.message });
            }
        }

        // 2. Claim and reconcile stale COMPLETING rows one at a time with FOR UPDATE SKIP LOCKED
        //    so concurrent recovery workers never mutate the same upload simultaneously.
        const seenCompleting = new Set();
        while (true) {
            const upload = await repo.claimStaleCompletingS3Upload(
                config.s3.completingStaleTimeoutSeconds,
            );
            if (!upload || seenCompleting.has(upload.id)) {
                break;
            }
            seenCompleting.add(upload.id);
            try {
                await reconcileCompletingS3Upload(upload);
                summary.completingReconciled += 1;
            } catch (error) {
                summary.errors.push({ uploadId: upload.id, message: error.message });
            }
        }

        // 3. Process any PENDING_VERIFICATION uploads (including ones whose BullMQ enqueue failed).
        summary.verification = await verifyPendingS3Uploads();

        // 4. Expire abandoned UPLOADING sessions past TTL and abort them in S3.
        const expiredUploading = await repo.getExpiredS3UploadingUploads(staleUploadTtlSeconds);
        for (const upload of expiredUploading) {
            const client = await repo.beginTransaction();
            try {
                const locked = await repo.lockUpload(client, upload.id);
                if (!locked || locked.upload_status !== "UPLOADING") {
                    await repo.rollbackTransaction(client);
                    continue;
                }
                const aborted = await repo.abortS3UploadInDb(client, upload.id, upload.owner_id);
                await repo.commitTransaction(client);

                if (aborted?.s3_upload_id) {
                    await s3Adapter.abortMultipartUpload({
                        bucket: aborted.bucket,
                        key: aborted.storage_key,
                        uploadId: aborted.s3_upload_id,
                    });
                    await repo.clearAbortedS3UploadId(aborted.id).catch(() => {});
                }
                summary.expiredAborted += 1;
            } catch (error) {
                await repo.rollbackTransaction(client);
                summary.errors.push({ uploadId: upload.id, message: error.message });
            }
        }

        // 5. Retry S3 AbortMultipartUpload for ABORTED rows whose S3 abort call failed earlier.
        const pendingAborts = await repo.getPendingAbortCleanupUploads();
        for (const upload of pendingAborts) {
            try {
                await s3Adapter.abortMultipartUpload({
                    bucket: upload.bucket,
                    key: upload.storage_key,
                    uploadId: upload.s3_upload_id,
                });
                const cleared = await repo.clearAbortedS3UploadId(upload.id);
                if (cleared) summary.abortRetriesCleared += 1;
            } catch (error) {
                summary.errors.push({ uploadId: upload.id, message: error.message });
            }
        }

        return summary;
    };

    return {
        verifySingleS3Upload,
        verifyPendingS3Uploads,
        recoverS3Uploads,
    };
};

const defaultS3VerificationService = createS3VerificationService();

export const {
    verifySingleS3Upload,
    verifyPendingS3Uploads,
    recoverS3Uploads,
} = defaultS3VerificationService;
