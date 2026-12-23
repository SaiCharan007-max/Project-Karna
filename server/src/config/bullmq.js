export const parseRedisUrlOptions = (url = process.env.REDIS_URL) => {
    if (!url) return {};
    const parsed = new URL(url);
    const opts = {
        host: parsed.hostname || "127.0.0.1",
        port: parsed.port ? Number(parsed.port) : 6379,
    };
    if (parsed.username) {
        opts.username = decodeURIComponent(parsed.username);
    }
    if (parsed.password) {
        opts.password = decodeURIComponent(parsed.password);
    }
    const dbPath = parsed.pathname?.replace(/^\//, "");
    if (dbPath && /^\d+$/.test(dbPath)) {
        opts.db = Number(dbPath);
    }
    if (parsed.protocol === "rediss:") {
        opts.tls = {};
    }
    return opts;
};

// Producer connections fail fast when Redis is unavailable so HTTP chunk uploads
// never hang waiting on ioredis's offline buffer.
export const createProducerConnectionOptions = (url = process.env.REDIS_URL) => ({
    ...parseRedisUrlOptions(url),
    connectTimeout: 2000,
    commandTimeout: 2000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
});

// Worker connections follow BullMQ's blocking requirements (BZPOPMIN needs
// maxRetriesPerRequest: null and offline queueing during reconnects).
export const createWorkerConnectionOptions = (url = process.env.REDIS_URL) => ({
    ...parseRedisUrlOptions(url),
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectTimeout: 5000,
});
