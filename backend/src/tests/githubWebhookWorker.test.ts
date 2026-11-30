import assert from "node:assert/strict";
import test from "node:test";
import { processGitHubWebhookJob } from "../jobs/githubWebhookWorker.js";
import type {
  WebhookDeliveryRecord,
  WebhookDeliveryStore,
} from "../services/githubWebhookDelivery.js";
import type { ParsedWebhookEvent } from "../services/githubWebhookEvent.js";

const event: ParsedWebhookEvent = {
  deliveryId: "323e4567-e89b-12d3-a456-426614174002",
  event: "installation",
  action: "deleted",
  installationId: "42",
  repositoryIds: [],
  addedRepositoryIds: [],
};

function record(
  status: WebhookDeliveryRecord["status"],
): WebhookDeliveryRecord {
  return {
    deliveryId: event.deliveryId,
    event: event.event,
    action: event.action ?? null,
    status,
    attempts: 1,
    error: null,
    updatedAt: new Date(),
  };
}

class FakeStore implements WebhookDeliveryStore {
  current: WebhookDeliveryRecord;
  processingClaims = 0;
  processed = 0;
  failures: string[] = [];
  allowClaim: boolean;

  constructor(status: WebhookDeliveryRecord["status"] = "pending") {
    this.current = record(status);
    this.allowClaim = true;
  }

  async claim(): Promise<{ claimed: boolean; record: WebhookDeliveryRecord }> {
    return { claimed: true, record: this.current };
  }

  async find(): Promise<WebhookDeliveryRecord | null> {
    return this.current;
  }

  async markProcessing(
    deliveryId: string,
    staleBefore: Date,
  ): Promise<boolean> {
    assert.equal(deliveryId, event.deliveryId);
    this.processingClaims += 1;
    if (!this.allowClaim) return false;
    if (
      this.current.status === "processing" &&
      this.current.updatedAt >= staleBefore
    ) {
      return false;
    }
    this.current = { ...this.current, status: "processing" };
    return true;
  }

  async markProcessed(): Promise<void> {
    this.processed += 1;
    this.current = { ...this.current, status: "processed" };
  }

  async markFailed(deliveryId: string, error: string): Promise<void> {
    this.failures.push(error);
    this.current = { ...this.current, status: "failed", error };
  }
}

test("marks a fresh delivery processed exactly once", async () => {
  const store = new FakeStore("pending");
  let processed = 0;

  const handled = await processGitHubWebhookJob(event, {
    deliveryStore: store,
    processEvent: async () => {
      processed += 1;
    },
  });

  assert.equal(handled, true);
  assert.equal(processed, 1);
  assert.equal(store.processed, 1);
  assert.equal(store.current.status, "processed");
});

test("does not process a fresh duplicate held by another worker", async () => {
  const store = new FakeStore("processing");
  store.current = { ...store.current, updatedAt: new Date() };
  let processed = 0;

  const handled = await processGitHubWebhookJob(event, {
    deliveryStore: store,
    processEvent: async () => {
      processed += 1;
    },
    staleProcessingMs: 60_000,
  });

  assert.equal(handled, false);
  assert.equal(processed, 0);
  assert.equal(store.processed, 0);
});

test("reclaims a delivery stuck in processing after the stale window", async () => {
  const store = new FakeStore("processing");
  store.current = {
    ...store.current,
    updatedAt: new Date(Date.now() - 60 * 60 * 1000),
  };
  let processed = 0;

  const handled = await processGitHubWebhookJob(event, {
    deliveryStore: store,
    processEvent: async () => {
      processed += 1;
    },
    staleProcessingMs: 60_000,
  });

  assert.equal(handled, true);
  assert.equal(processed, 1);
});

test("records a failure and propagates processing errors for retry", async () => {
  const store = new FakeStore("failed");

  await assert.rejects(
    processGitHubWebhookJob(event, {
      deliveryStore: store,
      processEvent: async () => {
        throw new Error("temporary database failure");
      },
    }),
    /temporary database failure/,
  );

  assert.deepEqual(store.failures, ["temporary database failure"]);
  assert.equal(store.processed, 0);
});
