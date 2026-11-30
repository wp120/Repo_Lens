import { Queue } from "bullmq";
import { createRedisConnection } from "../config/redis.js";

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

const ingestionJobAttempts = positiveIntegerEnv(
  "REPOLENS_INGESTION_ATTEMPTS",
  3,
);
const ingestionBackoffMs = positiveIntegerEnv(
  "REPOLENS_INGESTION_BACKOFF_MS",
  1000,
);

/** Bounded retries for temporary GitHub/network failures. */
export const ingestionRetryOptions = {
  attempts: ingestionJobAttempts,
  backoff: {
    type: "exponential" as const,
    delay: ingestionBackoffMs,
  },
};

export interface IngestionJob {
  branchIndexId: string;
  repositoryId: string;
  branchName: string;
  attempt: number;
  /** Installation ID for Phase 6 to mint its own token. Never an access token. */
  githubInstallationId?: string;
  /**
   * Non-secret ownership nonce shared with the terminal failure handler so it
   * can clean up staged data without affecting a newer attempt. It is not a
   * GitHub credential.
   */
  processingToken?: string;
}

let ingestionQueue: Queue<IngestionJob> | undefined;

/** Shared queue instance so webhook revocation can inspect/cancel its jobs. */
export function getIngestionQueue(): Queue<IngestionJob> {
  ingestionQueue ??= new Queue<IngestionJob>("repository-ingestion", {
    connection: createRedisConnection({
      connectTimeout: 10_000,
      retryStrategy: (attempt) =>
        attempt > 3 ? null : Math.min(attempt * 250, 1000),
    }),
  });
  return ingestionQueue;
}

export function enqueueIngestion(job: IngestionJob): Promise<void> {
  const queue = getIngestionQueue();
  return queue
    .add("index-branch", job, {
      jobId: `branch-${job.branchIndexId}-${job.attempt}`,
      attempts: ingestionRetryOptions.attempts,
      backoff: ingestionRetryOptions.backoff,
      removeOnComplete: 100,
      removeOnFail: 100,
    })
    .then(() => undefined)
    .catch(async (error: unknown) => {
      if (ingestionQueue === queue) {
        ingestionQueue = undefined;
        try {
          await queue.close();
        } catch (closeError) {
          console.error("Could not close failed ingestion queue", {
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

export async function closeIngestionQueue(): Promise<void> {
  await ingestionQueue?.close();
  ingestionQueue = undefined;
}
