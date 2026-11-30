import { Queue } from "bullmq";
import { createRedisConnection } from "../config/redis.js";
import type { ParsedWebhookEvent } from "../services/githubWebhookEvent.js";

export type GitHubWebhookJob = ParsedWebhookEvent;

let webhookQueue: Queue<GitHubWebhookJob> | undefined;

export function getGitHubWebhookQueue(): Queue<GitHubWebhookJob> {
  webhookQueue ??= new Queue<GitHubWebhookJob>("github-webhook", {
    connection: createRedisConnection({
      connectTimeout: 10_000,
      retryStrategy: (attempt) =>
        attempt > 3 ? null : Math.min(attempt * 250, 1000),
    }),
  });
  return webhookQueue;
}

/** The delivery ID is the job ID, so duplicate deliveries cannot double-enqueue. */
export function enqueueGitHubWebhook(job: GitHubWebhookJob): Promise<void> {
  return getGitHubWebhookQueue()
    .add("delivery", job, {
      jobId: `delivery-${job.deliveryId}`,
      attempts: 3,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: 100,
      removeOnFail: 100,
    })
    .then(() => undefined);
}

export async function closeGitHubWebhookQueue(): Promise<void> {
  await webhookQueue?.close();
  webhookQueue = undefined;
}
