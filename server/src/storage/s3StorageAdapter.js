import {
    AbortMultipartUploadCommand,
    CompleteMultipartUploadCommand,
    CreateMultipartUploadCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    ListPartsCommand,
    S3Client,
    UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { getStorageConfig } from "../config/storage.js";

export const buildS3ObjectKey = ({ ownerId, fileId, attemptId }) =>
    `users/${ownerId}/files/${fileId}/attempts/${attemptId}`;

export const isS3NotFoundError = (error) => {
    const name = error?.name || error?.Code || error?.code || "";
    const status = error?.$metadata?.httpStatusCode;
    return (
        status === 404 ||
        name === "NotFound" ||
        name === "NoSuchKey" ||
        name === "NoSuchUpload"
    );
};

export const isNoSuchUploadError = (error) => {
    const name = error?.name || error?.Code || error?.code || "";
    return name === "NoSuchUpload";
};

export const isS3ForbiddenError = (error) => {
    const name = error?.name || error?.Code || error?.code || "";
    const status = error?.$metadata?.httpStatusCode;
    return status === 403 || name === "AccessDenied" || name === "Forbidden";
};

const defaultS3ClientFactory = (region) =>
    new S3Client({
        region,
        // Prevent SDK v3 from injecting an unsolicited 0-byte CRC32 checksum query param
        // into presigned UploadPart URLs where the body is streamed later by the browser.
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
    });

/**
 * Creates a stateless S3 storage adapter backed by AWS SDK v3.
 * Credentials are resolved exclusively from the AWS SDK default provider chain
 * (e.g., AWS_PROFILE or IAM role) and are never hardcoded or returned to callers.
 */
export const createS3StorageAdapter = ({
    client = null,
    region = null,
    presignFn = getSignedUrl,
} = {}) => {
    let cachedClient = client;
    let customClient = Boolean(client);
    let cachedRegion = region;
    let activePresignFn = presignFn;

    const setTestOverrides = ({ client: testClient = null, presignFn: testPresign = null } = {}) => {
        cachedClient = testClient;
        customClient = Boolean(testClient);
        cachedRegion = region;
        activePresignFn = testPresign || presignFn;
    };

    const getClient = () => {
        if (customClient && cachedClient) {
            return cachedClient;
        }
        const resolvedRegion = cachedRegion || getStorageConfig().s3.region;
        if (!cachedClient || cachedRegion !== resolvedRegion) {
            cachedRegion = resolvedRegion;
            cachedClient = defaultS3ClientFactory(resolvedRegion);
        }
        return cachedClient;
    };

    const createMultipartUpload = async ({ bucket, key, contentType }) => {
        const command = new CreateMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            ContentType: contentType || "application/octet-stream",
            ServerSideEncryption: "AES256",
        });

        const result = await getClient().send(command);
        if (!result?.UploadId) {
            throw new Error("S3 CreateMultipartUpload did not return an UploadId");
        }
        return {
            uploadId: result.UploadId,
            bucket: result.Bucket || bucket,
            key: result.Key || key,
        };
    };

    const getUploadPartPresignedUrl = async ({
        bucket,
        key,
        uploadId,
        partNumber,
        expiresIn,
    }) => {
        const command = new UploadPartCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
        });

        return activePresignFn(getClient(), command, { expiresIn });
    };

    const listAllParts = async ({ bucket, key, uploadId, maxParts = 1000 }) => {
        const parts = [];
        let partNumberMarker;
        let isTruncated = true;

        while (isTruncated) {
            const command = new ListPartsCommand({
                Bucket: bucket,
                Key: key,
                UploadId: uploadId,
                MaxParts: maxParts,
                ...(partNumberMarker !== undefined
                    ? { PartNumberMarker: String(partNumberMarker) }
                    : {}),
            });

            const response = await getClient().send(command);
            const batch = Array.isArray(response?.Parts) ? response.Parts : [];

            for (const part of batch) {
                const checksums = {};
                if (part.ChecksumCRC32) checksums.crc32 = part.ChecksumCRC32;
                if (part.ChecksumCRC32C) checksums.crc32c = part.ChecksumCRC32C;
                if (part.ChecksumSHA1) checksums.sha1 = part.ChecksumSHA1;
                if (part.ChecksumSHA256) checksums.sha256 = part.ChecksumSHA256;

                parts.push({
                    partNumber: Number(part.PartNumber),
                    size: Number(part.Size),
                    // Preserve S3 ETag verbatim, including surrounding double quotes.
                    eTag: part.ETag,
                    lastModified: part.LastModified || null,
                    ...(Object.keys(checksums).length > 0 ? { checksums } : {}),
                });
            }

            isTruncated = Boolean(response?.IsTruncated);
            partNumberMarker = response?.NextPartNumberMarker;
            if (isTruncated && (partNumberMarker === undefined || partNumberMarker === null)) {
                throw new Error("S3 ListParts returned IsTruncated=true without NextPartNumberMarker");
            }
        }

        parts.sort((a, b) => a.partNumber - b.partNumber);
        return parts;
    };

    const completeMultipartUpload = async ({ bucket, key, uploadId, parts }) => {
        const sortedParts = [...parts]
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((part) => ({
                PartNumber: Number(part.partNumber),
                ETag: part.eTag,
            }));

        const command = new CompleteMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
            MultipartUpload: {
                Parts: sortedParts,
            },
        });

        const result = await getClient().send(command);
        return {
            bucket: result?.Bucket || bucket,
            key: result?.Key || key,
            eTag: result?.ETag || null,
            location: result?.Location || null,
        };
    };

    const abortMultipartUpload = async ({ bucket, key, uploadId }) => {
        if (!uploadId) {
            return { aborted: true, alreadyGone: true };
        }

        const command = new AbortMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
        });

        try {
            await getClient().send(command);
            return { aborted: true, alreadyGone: false };
        } catch (error) {
            if (isNoSuchUploadError(error)) {
                return { aborted: true, alreadyGone: true };
            }
            throw error;
        }
    };

    const getDownloadPresignedUrl = async ({
        bucket,
        key,
        expiresIn,
        responseContentDisposition,
        responseContentType,
    }) => {
        const command = new GetObjectCommand({
            Bucket: bucket,
            Key: key,
            ...(responseContentDisposition
                ? { ResponseContentDisposition: responseContentDisposition }
                : {}),
            ...(responseContentType ? { ResponseContentType: responseContentType } : {}),
        });

        return activePresignFn(getClient(), command, { expiresIn });
    };

    const headObject = async ({ bucket, key }) => {
        const command = new HeadObjectCommand({
            Bucket: bucket,
            Key: key,
        });

        try {
            const response = await getClient().send(command);
            return {
                exists: true,
                contentLength: Number(response.ContentLength ?? 0),
                eTag: response.ETag || null,
                contentType: response.ContentType || null,
                serverSideEncryption: response.ServerSideEncryption || null,
            };
        } catch (error) {
            if (isS3NotFoundError(error)) {
                return { exists: false };
            }
            // With prefix-restricted s3:ListBucket (or without bucket-wide s3:ListBucket),
            // S3 returns 403 for HeadObject on a missing key. Fall back to a prefix-scoped
            // ListObjectsV2 query so missing objects can be distinguished from real IAM denials.
            if (isS3ForbiddenError(error)) {
                const listResp = await getClient().send(
                    new ListObjectsV2Command({
                        Bucket: bucket,
                        Prefix: key,
                        MaxKeys: 1,
                    }),
                );
                const match = (listResp?.Contents || []).find((item) => item.Key === key);
                if (!match) {
                    return { exists: false };
                }
                return {
                    exists: true,
                    contentLength: Number(match.Size ?? 0),
                    eTag: match.ETag || null,
                    contentType: null,
                    serverSideEncryption: null,
                };
            }
            throw error;
        }
    };

    const getObjectStream = async ({ bucket, key }) => {
        const command = new GetObjectCommand({
            Bucket: bucket,
            Key: key,
        });

        const response = await getClient().send(command);
        if (!response?.Body) {
            throw new Error("S3 GetObject did not return a response body stream");
        }
        return response.Body;
    };

    const deleteObject = async ({ bucket, key }) => {
        if (!key) return { deleted: true };
        const command = new DeleteObjectCommand({
            Bucket: bucket,
            Key: key,
        });
        await getClient().send(command);
        return { deleted: true };
    };

    return {
        createMultipartUpload,
        getUploadPartPresignedUrl,
        listAllParts,
        completeMultipartUpload,
        abortMultipartUpload,
        getDownloadPresignedUrl,
        headObject,
        getObjectStream,
        deleteObject,
        setTestOverrides,
    };
};

const defaultS3Adapter = createS3StorageAdapter();

export default defaultS3Adapter;
