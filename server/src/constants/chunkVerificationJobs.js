const readNonNegativeInt = (envName, fallback) => {
    const raw = process.env[envName];
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
};

// Job names on the "chunk-verification" queue.
export const VERIFY_CHUNKS_JOB = "verify-chunks";
export const VERIFY_S3_UPLOADS_JOB = "verify-s3-uploads";
export const RECOVER_UPLOADS_JOB = "recover-uploads";
export const CLEANUP_TEMP_FILES_JOB = "cleanup-temp-files";

// Shared retry, lease, and retention configuration.
export const VERIFICATION_RETRY_DELAY_SECONDS = 30;
export const MAX_VERIFICATION_ATTEMPTS = readNonNegativeInt("MAX_VERIFICATION_ATTEMPTS", 5);
export const STALE_ASSEMBLY_TIMEOUT_SECONDS = readNonNegativeInt("STALE_ASSEMBLY_TIMEOUT_SECONDS", 120);
export const STALE_UPLOAD_TTL_SECONDS = readNonNegativeInt("UPLOAD_EXPIRATION_SECONDS", 24 * 60 * 60);
export const TEMP_FILE_MIN_AGE_MS = readNonNegativeInt("TEMP_FILE_MIN_AGE_MS", 5 * 60 * 1000);
export const ASSEMBLY_HEARTBEAT_INTERVAL_MS = 30 * 1000;
