// Producer connections fail fast when Redis is unavailable so HTTP chunk uploads
// never hang waiting on ioredis's offline buffer.
export const createProducerConnectionOptions = (url = process.env.REDIS_URL) => ({
    url,
    connectTimeout: 2000,
    commandTimeout: 2000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
});

// Worker connections follow BullMQ's blocking requirements (BZPOPMIN needs
// maxRetriesPerRequest: null and offline queueing during reconnects).
export const createWorkerConnectionOptions = (url = process.env.REDIS_URL) => ({
    url,
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectTimeout: 5000,
});
