import { Queue } from "bullmq";
import { createRedisConnection } from "../config/redis.js";
import { logProcessMemory } from "../services/memoryLog.js";

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

const embeddingJobAttempts = positiveIntegerEnv(
  "REPOLENS_CHUNK_EMBEDDING_ATTEMPTS",
  3,
);
const embeddingBackoffMs = positiveIntegerEnv(
  "REPOLENS_CHUNK_EMBEDDING_BACKOFF_MS",
  1000,
);

export interface ChunkEmbeddingJob {
  branchIndexId: string;
  ingestionAttempt: number;
  processingToken: string;
  commitSha: string;
  chunkIds: string[];
}

let chunkEmbeddingQueue: Queue<ChunkEmbeddingJob> | undefined;
let chunkEmbeddingQueueReady: Promise<void> | undefined;
let chunkEmbeddingBatchIndex = 0;

export function enqueueChunkEmbeddings(
  job: ChunkEmbeddingJob,
): Promise<void> {
  if (job.chunkIds.length === 0) {
    return Promise.resolve();
  }

  const firstInitialization = chunkEmbeddingQueue === undefined;
  const addContext = {
    batchIndex: chunkEmbeddingBatchIndex + 1,
    chunkCount: job.chunkIds.length,
    branchIndexId: job.branchIndexId,
    ingestionAttempt: job.ingestionAttempt,
    firstInitialization,
  };

  const run = async (): Promise<void> => {
    if (!chunkEmbeddingQueue) {
      const queueCreateContext = {
        firstInitialization: true,
        queueName: "chunk-embedding",
      };
      logProcessMemory("embedding:queue:create:before", queueCreateContext);
      chunkEmbeddingQueue = new Queue<ChunkEmbeddingJob>("chunk-embedding", {
        connection: createRedisConnection({
          connectTimeout: 10_000,
          retryStrategy: (attempt) =>
            attempt > 3 ? null : Math.min(attempt * 250, 1000),
        }),
      });
      logProcessMemory("embedding:queue:create:after", queueCreateContext);

      chunkEmbeddingQueueReady = (async () => {
        logProcessMemory("embedding:queue:waitUntilReady:before", queueCreateContext);
        await chunkEmbeddingQueue!.waitUntilReady();
        logProcessMemory("embedding:queue:waitUntilReady:after", queueCreateContext);
      })().catch((error: unknown) => {
        // Allow a later attempt to observe/init the same queue object state explicitly;
        // queue creation itself is unchanged, only readiness tracking is reset.
        chunkEmbeddingQueueReady = undefined;
        throw error;
      });
    }

    const queue = chunkEmbeddingQueue;
    await chunkEmbeddingQueueReady;

    logProcessMemory("embedding:queue:add:before", addContext);
    await queue.add("embed-batch", job, {
      jobId: `chunk-${job.branchIndexId}-${job.ingestionAttempt}-${job.processingToken}-${job.chunkIds[0]}`,
      attempts: embeddingJobAttempts,
      backoff: {
        type: "exponential",
        delay: embeddingBackoffMs,
      },
      removeOnComplete: 100,
      removeOnFail: 100,
    });
    chunkEmbeddingBatchIndex = addContext.batchIndex;
    logProcessMemory("embedding:queue:add:after", addContext);
  };

  return run().catch(async (error: unknown) => {
    const queue = chunkEmbeddingQueue;
    if (queue) {
      // Preserve existing failure behavior: clear singleton and close failed queue.
      chunkEmbeddingQueue = undefined;
      chunkEmbeddingQueueReady = undefined;
      try {
        await queue.close();
      } catch (closeError) {
        console.error("Could not close failed chunk-embedding queue", {
          error:
            closeError instanceof Error
              ? closeError.message
              : "Unknown queue close error",
        });
      }
    }
    throw error;
  });
}

export async function closeChunkEmbeddingQueue(): Promise<void> {
  await chunkEmbeddingQueue?.close();
  chunkEmbeddingQueue = undefined;
  chunkEmbeddingQueueReady = undefined;
}
