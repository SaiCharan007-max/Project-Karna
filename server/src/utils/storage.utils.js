import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const FILE_PATTERNS = {
    uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    uploading: /^(\d+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.uploading$/i,
    part: /^(\d+)\.part$/,
    assemblyTemp: /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.tmp$/i,
    normalTemp: /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.tmp$/i,
};

// Resolved dynamically from process.cwd() so isolated test directories work cleanly.
export const storagePath = (...segments) =>
    path.join(process.cwd(), "storage", ...segments);

export const statIfExists = async (filePath) => {
    try {
        return await fs.promises.stat(filePath);
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
    }
};

export const readDirectory = async (directoryPath) => {
    try {
        return await fs.promises.readdir(directoryPath, { withFileTypes: true });
    } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
    }
};

export const hashFile = async (filePath) => {
    const hash = crypto.createHash("sha256");
    let size = 0;

    for await (const chunk of fs.createReadStream(filePath)) {
        hash.update(chunk);
        size += chunk.length;
    }

    return {
        size,
        hash: hash.digest("hex"),
    };
};

export const verifyFile = async (filePath, expectedSize, expectedHash) => {
    const stats = await statIfExists(filePath);

    if (!stats || !stats.isFile()) {
        return { exists: Boolean(stats), isValid: false, size: 0, hash: null };
    }

    const actual = await hashFile(filePath);

    return {
        exists: true,
        isValid: actual.size === Number(expectedSize) && actual.hash === expectedHash,
        ...actual,
    };
};
