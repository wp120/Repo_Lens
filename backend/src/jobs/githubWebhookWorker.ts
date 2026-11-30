import { UnrecoverableError, Worker, type Job } from "bullmq";
import { createRedisConnection } from "../config/redis.js";
import {
  prismaWebhookDeliveryStore,
  type WebhookDeliveryStore,
} from "../services/githubWebhookDelivery.js";
import { processGitHubWebhookEvent } from "../services/githubWebhookProcessor.js";
import type { GitHubWebhookJob } from "./githubWebhookQueue.js";

export interface WebhookWorkerDependencies {
  deliveryStore?: WebhookDeliveryStore;
  processEvent?: typeof processGitHubWebhookEvent;
  /** Reclaim a delivery stuck in `processing` after a worker crash. */
  staleProcessingMs?: number;
}

export async function processGitHubWebhookJob(
  jobData: GitHubWebhookJob,
  dependencies: WebhookWorkerDependencies = {},
): Promise<boolean> {
  const store = dependencies.deliveryStore ?? prismaWebhookDeliveryStore;
  const staleBefore = new Date(
    Date.now() - (dependencies.staleProcessingMs ?? 10 * 60 * 1000),
  );
  if (!(await store.markProcessing(jobData.deliveryId, staleBefore))) {
    return false;
  }
  try {
    await (dependencies.processEvent ?? processGitHubWebhookEvent)(jobData);
    await store.markProcessed(jobData.deliveryId);
    return true;
  } catch (error) {
    await store.markFailed(
      jobData.deliveryId,
      error instanceof Error
        ? error.message
        : "Unknown webhook processing error",
    );
    throw error;
  }
}

let webhookWorker: Worker<GitHubWebhookJob> | undefined;

export function startGitHubWebhookWorker(
  dependencies: WebhookWorkerDependencies = {},
): Worker<GitHubWebhookJob> {
  if (webhookWorker) return webhookWorker;
  webhookWorker = new Worker<GitHubWebhookJob>(
    "github-webhook",
    async (job: Job<GitHubWebhookJob>) => {
      try {
        await processGitHubWebhookJob(job.data, dependencies);
      } catch (error) {
        // Validation and permanent processing errors must not retry forever.
        if (error instanceof TypeError || error instanceof SyntaxError) {
          throw new UnrecoverableError(error.message);
        }
        throw error;
      }
    },
    {
      connection: createRedisConnection({
        connectTimeout: 10_000,
        retryStrategy: (attempt) =>
          attempt > 3 ? null : Math.min(attempt * 250, 1000),
      }),
      concurrency: 2,
      lockDuration: 300_000,
    },
  );
  webhookWorker.on("error", (error) => {
    console.error("GitHub webhook worker error", { error: error.message });
  });
  return webhookWorker;
}

export async function closeGitHubWebhookWorker(): Promise<void> {
  await webhookWorker?.close();
  webhookWorker = undefined;
}

/** Used by the API process to close a worker created by the same process. */
export function hasGitHubWebhookWorker(): boolean {
  return webhookWorker !== undefined;
}
