import express from 'express';
import healthRoutes from './routes/health.routes.js';
import fileRoutes from './routes/files.routes.js';
import fileRetrievalRoutes from './routes/fileRetrieval.routes.js';
import chunksRoutes from './routes/chunks.routes.js';
import cors from 'cors';
import bodyParser from 'body-parser';
import errorHandler from './middleware/errorHandler.js';
import requireAuth from './middleware/auth.middleware.js';

export const createApp = ({ authenticate = requireAuth } = {}) => {
    const app = express();
    const allowedOrigins = process.env.FRONTEND_URL
        ? process.env.FRONTEND_URL.split(",").map((origin) => origin.trim()).filter(Boolean)
        : true;

    app.use(
        cors({
            origin: allowedOrigins,
            allowedHeaders: [
                "Content-Type",
                "Authorization",
                "Idempotency-Key",
                "X-Chunk-Hash",
                "expected-size",
                "expected-hash",
                "Range",
            ],
            exposedHeaders: [
                "Content-Disposition",
                "Content-Length",
                "Content-Type",
                "Content-Range",
                "Accept-Ranges",
            ],
        }),
    );
    app.use(bodyParser.json());

    app.use("/", healthRoutes);
    app.use("/files", authenticate, fileRoutes, chunksRoutes, fileRetrievalRoutes);

    app.use(errorHandler);

    return app;
};

const app = createApp();

export default app;
