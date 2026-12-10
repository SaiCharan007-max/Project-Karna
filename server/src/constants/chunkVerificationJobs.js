// Job names on the "chunk-verification" queue.

// Added after each chunk finishes streaming: verify pending attempts only.
export const VERIFY_CHUNKS_JOB = "verify-chunks";

// Added once a minute by the job scheduler: the full recovery sweep
// (expired streams, pending attempts, stalled assemblies, orphaned temp files).
export const CHUNK_MAINTENANCE_JOB = "process-chunk-uploads";
