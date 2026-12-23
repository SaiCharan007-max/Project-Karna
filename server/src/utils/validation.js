import AppError from "./AppError.js";

export const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

export const isValidUuid = (value) =>
    typeof value === "string" && UUID_PATTERN.test(value);

export const isValidSha256 = (value) =>
    typeof value === "string" && SHA256_PATTERN.test(value);

export const assertValidUuid = (value, label = "ID") => {
    if (!isValidUuid(value)) {
        throw new AppError(`Invalid ${label}`, 400);
    }
};

export const validateFileName = (
    fileName,
    {
        nonStringMessage = "fileName is required",
        invalidMessage = "Invalid fileName",
    } = {},
) => {
    if (typeof fileName !== "string") {
        throw new AppError(nonStringMessage, 400);
    }
    const trimmed = fileName.trim();
    if (
        !trimmed ||
        trimmed.length > 255 ||
        trimmed === "." ||
        trimmed === ".." ||
        /[\\/\0]/.test(trimmed)
    ) {
        throw new AppError(invalidMessage, 400);
    }
    return trimmed;
};

export const buildContentDisposition = (dispositionType, filename) => {
    const safeFallback = filename.replace(/["\\\r\n]/g, "_");
    const encoded = encodeURIComponent(filename).replace(
        /['()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `${dispositionType}; filename="${safeFallback}"; filename*=UTF-8''${encoded}`;
};
