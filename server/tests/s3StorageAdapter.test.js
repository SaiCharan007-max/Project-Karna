import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import {
    buildS3ObjectKey,
    createS3StorageAdapter,
} from "../src/storage/s3StorageAdapter.js";

test("buildS3ObjectKey produces scoped attempt key without original filename", () => {
    const key = buildS3ObjectKey({
        ownerId: "user-123",
        fileId: "file-456",
        attemptId: "att-789",
    });
    assert.equal(key, "users/user-123/files/file-456/attempts/att-789");
});

test("createMultipartUpload sends Bucket, Key, ContentType, and AES256 SSE-S3", async () => {
    const sent = [];
    const adapter = createS3StorageAdapter({
        client: {
            async send(cmd) {
                sent.push(cmd);
                return { UploadId: "aws-upload-1", Bucket: cmd.input.Bucket, Key: cmd.input.Key };
            },
        },
    });

    const result = await adapter.createMultipartUpload({
        bucket: "karna-test-bucket",
        key: "users/u/files/f/attempts/a",
        contentType: "video/mp4",
    });

    assert.equal(result.uploadId, "aws-upload-1");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].constructor.name, "CreateMultipartUploadCommand");
    assert.deepEqual(sent[0].input, {
        Bucket: "karna-test-bucket",
        Key: "users/u/files/f/attempts/a",
        ContentType: "video/mp4",
        ServerSideEncryption: "AES256",
    });
});

test("getUploadPartPresignedUrl and getDownloadPresignedUrl generate short-lived presigned URLs", async () => {
    const calls = [];
    const fakeClient = { send: async () => ({}) };
    const adapter = createS3StorageAdapter({
        client: fakeClient,
        presignFn: async (client, command, opts) => {
            calls.push({ client, commandName: command.constructor.name, input: command.input, opts });
            return `https://signed.example.com/${command.constructor.name}/${command.input.PartNumber || "get"}`;
        },
    });

    const putUrl = await adapter.getUploadPartPresignedUrl({
        bucket: "b",
        key: "k",
        uploadId: "up-1",
        partNumber: 3,
        expiresIn: 600,
    });
    assert.equal(putUrl, "https://signed.example.com/UploadPartCommand/3");
    assert.equal(calls[0].commandName, "UploadPartCommand");
    assert.equal(calls[0].opts.expiresIn, 600);
    assert.equal(calls[0].input.PartNumber, 3);

    const getUrl = await adapter.getDownloadPresignedUrl({
        bucket: "b",
        key: "k",
        expiresIn: 180,
        responseContentDisposition: 'attachment; filename="report.pdf"',
        responseContentType: "application/pdf",
    });
    assert.equal(getUrl, "https://signed.example.com/GetObjectCommand/get");
    assert.equal(calls[1].commandName, "GetObjectCommand");
    assert.equal(calls[1].opts.expiresIn, 180);
    assert.equal(calls[1].input.ResponseContentDisposition, 'attachment; filename="report.pdf"');
    assert.equal(calls[1].input.ResponseContentType, "application/pdf");
});

test("listAllParts paginates via IsTruncated and NextPartNumberMarker and preserves quoted ETags", async () => {
    const markers = [];
    const adapter = createS3StorageAdapter({
        client: {
            async send(cmd) {
                markers.push(cmd.input.PartNumberMarker ?? null);
                if (!cmd.input.PartNumberMarker) {
                    return {
                        IsTruncated: true,
                        NextPartNumberMarker: 2,
                        Parts: [
                            { PartNumber: 2, Size: 100, ETag: '"etag-2"', ChecksumSHA256: "sha2" },
                            { PartNumber: 1, Size: 100, ETag: '"etag-1"' },
                        ],
                    };
                }
                return {
                    IsTruncated: false,
                    Parts: [{ PartNumber: 3, Size: 50, ETag: '"etag-3"' }],
                };
            },
        },
    });

    const parts = await adapter.listAllParts({ bucket: "b", key: "k", uploadId: "up-1" });
    assert.deepEqual(markers, [null, "2"]);
    assert.equal(parts.length, 3);
    assert.deepEqual(
        parts.map((p) => ({ partNumber: p.partNumber, size: p.size, eTag: p.eTag })),
        [
            { partNumber: 1, size: 100, eTag: '"etag-1"' },
            { partNumber: 2, size: 100, eTag: '"etag-2"' },
            { partNumber: 3, size: 50, eTag: '"etag-3"' },
        ],
    );
    assert.deepEqual(parts[1].checksums, { sha256: "sha2" });
});

test("completeMultipartUpload sorts parts ascending and preserves ETags", async () => {
    let capturedInput = null;
    const adapter = createS3StorageAdapter({
        client: {
            async send(cmd) {
                capturedInput = cmd.input;
                return { Bucket: "b", Key: "k", ETag: '"final-2"' };
            },
        },
    });

    const result = await adapter.completeMultipartUpload({
        bucket: "b",
        key: "k",
        uploadId: "up-1",
        parts: [
            { partNumber: 2, eTag: '"p2"' },
            { partNumber: 1, eTag: '"p1"' },
        ],
    });

    assert.equal(result.eTag, '"final-2"');
    assert.deepEqual(capturedInput.MultipartUpload.Parts, [
        { PartNumber: 1, ETag: '"p1"' },
        { PartNumber: 2, ETag: '"p2"' },
    ]);
});

test("abortMultipartUpload treats NoSuchUpload as idempotent", async () => {
    const adapter = createS3StorageAdapter({
        client: {
            async send() {
                const err = new Error("No such upload");
                err.name = "NoSuchUpload";
                throw err;
            },
        },
    });

    const result = await adapter.abortMultipartUpload({
        bucket: "b",
        key: "k",
        uploadId: "gone-upload",
    });
    assert.deepEqual(result, { aborted: true, alreadyGone: true });
});

test("headObject handles NotFound and getObjectStream returns body stream", async () => {
    let call = 0;
    const adapter = createS3StorageAdapter({
        client: {
            async send(cmd) {
                call += 1;
                if (cmd.constructor.name === "HeadObjectCommand" && call === 1) {
                    const err = new Error("Not Found");
                    err.name = "NotFound";
                    err.$metadata = { httpStatusCode: 404 };
                    throw err;
                }
                if (cmd.constructor.name === "HeadObjectCommand") {
                    return { ContentLength: 12, ETag: '"abc"', ContentType: "text/plain" };
                }
                return { Body: Readable.from([Buffer.from("hello "), Buffer.from("karna!")]) };
            },
        },
    });

    assert.deepEqual(await adapter.headObject({ bucket: "b", key: "k" }), { exists: false });
    assert.deepEqual(await adapter.headObject({ bucket: "b", key: "k" }), {
        exists: true,
        contentLength: 12,
        eTag: '"abc"',
        contentType: "text/plain",
        serverSideEncryption: null,
    });

    const stream = await adapter.getObjectStream({ bucket: "b", key: "k" });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString("utf8"), "hello karna!");
});

test("headObject falls back to prefix-scoped ListObjectsV2 on 403 and surfaces 403 when ListBucket is denied", async () => {
    const mk403 = () => {
        const err = new Error("Forbidden");
        err.name = "AccessDenied";
        err.$metadata = { httpStatusCode: 403 };
        return err;
    };

    // 403 on HeadObject + empty ListObjectsV2 -> exists: false
    let capturedListInput = null;
    const missingAdapter = createS3StorageAdapter({
        client: {
            async send(cmd) {
                if (cmd.constructor.name === "HeadObjectCommand") throw mk403();
                if (cmd.constructor.name === "ListObjectsV2Command") {
                    capturedListInput = cmd.input;
                    return { Contents: [] };
                }
                throw new Error("unexpected");
            },
        },
    });
    assert.deepEqual(
        await missingAdapter.headObject({ bucket: "b", key: "users/u1/files/f1/attempts/a1" }),
        { exists: false },
    );
    assert.deepEqual(capturedListInput, {
        Bucket: "b",
        Prefix: "users/u1/files/f1/attempts/a1",
        MaxKeys: 1,
    });

    // 403 on HeadObject + matching key in ListObjectsV2 -> exists: true
    const presentAdapter = createS3StorageAdapter({
        client: {
            async send(cmd) {
                if (cmd.constructor.name === "HeadObjectCommand") throw mk403();
                if (cmd.constructor.name === "ListObjectsV2Command") {
                    return {
                        Contents: [
                            { Key: "users/u1/files/f1/attempts/a1", Size: 2048, ETag: '"list-etag"' },
                        ],
                    };
                }
                throw new Error("unexpected");
            },
        },
    });
    assert.deepEqual(
        await presentAdapter.headObject({ bucket: "b", key: "users/u1/files/f1/attempts/a1" }),
        {
            exists: true,
            contentLength: 2048,
            eTag: '"list-etag"',
            contentType: null,
            serverSideEncryption: null,
        },
    );

    // 403 on both HeadObject and ListObjectsV2 -> rethrows 403
    const deniedAdapter = createS3StorageAdapter({
        client: {
            async send() {
                throw mk403();
            },
        },
    });
    await assert.rejects(
        deniedAdapter.headObject({ bucket: "b", key: "users/u1/files/f1/attempts/a1" }),
        (err) => err.$metadata?.httpStatusCode === 403,
    );
});

test("real S3Client presigns UploadPart without unsolicited CRC32 checksum query params", async () => {
    const prevKey = process.env.AWS_ACCESS_KEY_ID;
    const prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
    const prevSession = process.env.AWS_SESSION_TOKEN;
    const prevProfile = process.env.AWS_PROFILE;

    process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    delete process.env.AWS_SESSION_TOKEN;
    delete process.env.AWS_PROFILE;

    try {
        const adapter = createS3StorageAdapter({ region: "ap-south-1" });
        const putUrl = await adapter.getUploadPartPresignedUrl({
            bucket: "karna-user-storage-412807292894",
            key: "users/u1/files/f1/attempts/a1",
            uploadId: "up-offline-1",
            partNumber: 1,
            expiresIn: 900,
        });
        const parsedPut = new URL(putUrl);
        assert.equal(parsedPut.searchParams.get("X-Amz-SignedHeaders"), "host");
        assert.equal(parsedPut.searchParams.has("x-amz-checksum-crc32"), false);
        assert.equal(parsedPut.searchParams.has("x-amz-sdk-checksum-algorithm"), false);
        assert.equal(parsedPut.searchParams.get("partNumber"), "1");
        assert.equal(parsedPut.searchParams.get("uploadId"), "up-offline-1");

        const getUrl = await adapter.getDownloadPresignedUrl({
            bucket: "karna-user-storage-412807292894",
            key: "users/u1/files/f1/attempts/a1",
            expiresIn: 300,
            responseContentDisposition: 'attachment; filename="test.txt"',
            responseContentType: "text/plain",
        });
        const parsedGet = new URL(getUrl);
        assert.equal(parsedGet.searchParams.get("X-Amz-SignedHeaders"), "host");
        assert.equal(parsedGet.searchParams.get("response-content-type"), "text/plain");
    } finally {
        if (prevKey === undefined) delete process.env.AWS_ACCESS_KEY_ID;
        else process.env.AWS_ACCESS_KEY_ID = prevKey;
        if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
        else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
        if (prevSession === undefined) delete process.env.AWS_SESSION_TOKEN;
        else process.env.AWS_SESSION_TOKEN = prevSession;
        if (prevProfile === undefined) delete process.env.AWS_PROFILE;
        else process.env.AWS_PROFILE = prevProfile;
    }
});
