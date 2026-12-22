import CHUNK_SIZE from "../constants/chunkSize.js";

export const STORAGE_PROVIDERS = Object.freeze({
    LOCAL: "local",
    S3: "s3",
});

// S3 multipart limits: up to 10,000 parts, 5 MiB min non-final part, 5 TiB max object.
export const S3_MAX_PARTS = 10000;
export const S3_MAX_OBJECT_BYTES = 5 * 1024 * 1024 * 1024 * 1024;

const DEFAULT_MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
const DEFAULT_USER_QUOTA_BYTES = 25 * 1024 * 1024 * 1024; // 25 GiB

const readBoundedInt = (envName, fallback, min, max) => {
    const raw = process.env[envName];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        return fallback;
    }
    return value;
};

export const getStorageProvider = () => {
    const raw = (process.env.STORAGE_PROVIDER || STORAGE_PROVIDERS.LOCAL).trim().toLowerCase();
    if (raw !== STORAGE_PROVIDERS.LOCAL && raw !== STORAGE_PROVIDERS.S3) {
        throw new Error(`Unsupported STORAGE_PROVIDER "${raw}". Expected "local" or "s3".`);
    }
    return raw;
};

export const getStorageConfig = () => {
    const provider = getStorageProvider();
    const maxFileSizeBytes = readBoundedInt(
        "MAX_FILE_SIZE_BYTES",
        DEFAULT_MAX_FILE_SIZE_BYTES,
        1,
        S3_MAX_OBJECT_BYTES,
    );
    const userQuotaBytes = readBoundedInt(
        "USER_STORAGE_QUOTA_BYTES",
        DEFAULT_USER_QUOTA_BYTES,
        1,
        Number.MAX_SAFE_INTEGER,
    );

    return {
        provider,
        chunkSize: CHUNK_SIZE,
        maxFileSizeBytes,
        userQuotaBytes,
        s3: {
            bucket:
                (process.env.AWS_S3_BUCKET || process.env.S3_BUCKET || "karna-user-storage-412807292894").trim(),
            region: (process.env.AWS_REGION || "ap-south-1").trim(),
            uploadPartUrlTtlSeconds: readBoundedInt("S3_PRESIGNED_UPLOAD_TTL_SECONDS", 900, 60, 3600),
            downloadUrlTtlSeconds: readBoundedInt("S3_PRESIGNED_DOWNLOAD_TTL_SECONDS", 300, 30, 3600),
            maxPartUrlBatchSize: readBoundedInt("S3_MAX_PART_URL_BATCH", 100, 1, 1000),
            maxParts: S3_MAX_PARTS,
            initiatingStaleTimeoutSeconds: readBoundedInt("S3_INITIATING_STALE_TIMEOUT_SECONDS", 300, 30, 3600),
            completingStaleTimeoutSeconds: readBoundedInt("S3_COMPLETING_STALE_TIMEOUT_SECONDS", 120, 30, 3600),
            verificationStaleTimeoutSeconds: readBoundedInt("S3_VERIFICATION_STALE_TIMEOUT_SECONDS", 300, 30, 3600),
            maxVerificationAttempts: readBoundedInt("MAX_VERIFICATION_ATTEMPTS", 5, 1, 50),
        },
    };
};
