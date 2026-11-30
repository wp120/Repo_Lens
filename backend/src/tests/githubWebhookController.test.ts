import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import test from "node:test";
import { createGitHubWebhookController } from "../controllers/githubWebhook.js";
import type {
  WebhookDeliveryRecord,
  WebhookDeliveryStore,
} from "../services/githubWebhookDelivery.js";
import type { ParsedWebhookEvent } from "../services/githubWebhookEvent.js";

const SECRET = "controller-secret";
const DELIVERY_ID = "223e4567-e89b-12d3-a456-426614174001";

class FakeResponse {
  statusCode = 200;
  body: unknown = null;

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(body: unknown): this {
    this.body = body;
    return this;
  }
}

class FakeDeliveryStore implements WebhookDeliveryStore {
  record: WebhookDeliveryRecord | null = null;
  claims = 0;
  processedMarks = 0;
  failedMarks = 0;

  constructor(status: WebhookDeliveryRecord["status"] | null = null) {
    if (status) {
      this.record = {
        deliveryId: DELIVERY_ID,
        event: "installation",
        action: "deleted",
        status,
        attempts: 1,
        error: null,
        updatedAt: new Date(),
      };
    }
  }

  async claim(input: {
    deliveryId: string;
    event: string;
    action?: string;
  }): Promise<{ claimed: boolean; record: WebhookDeliveryRecord }> {
    this.claims += 1;
    if (this.record) return { claimed: false, record: this.record };
    this.record = {
      deliveryId: input.deliveryId,
      event: input.event,
      action: input.action ?? null,
      status: "pending",
      attempts: 0,
      error: null,
      updatedAt: new Date(),
    };
    return { claimed: true, record: this.record };
  }

  async find(deliveryId: string): Promise<WebhookDeliveryRecord | null> {
    return this.record?.deliveryId === deliveryId ? this.record : null;
  }

  async markProcessing(): Promise<boolean> {
    return true;
  }

  async markProcessed(): Promise<void> {
    this.processedMarks += 1;
    if (this.record) this.record.status = "processed";
  }

  async markFailed(): Promise<void> {
    this.failedMarks += 1;
  }
}

function signedRequest(input: {
  rawBody?: Buffer;
  event?: string;
  deliveryId?: string | null;
  signature?: string | null;
  userAgent?: string;
}): { request: Request; response: FakeResponse } {
  const rawBody =
    input.rawBody ??
    Buffer.from(
      JSON.stringify({
        action: "deleted",
        installation: { id: 42, repository_selection: "all" },
        sender: { id: 7, login: "octocat" },
      }),
      "utf8",
    );
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-event": input.event ?? "installation",
    "x-github-delivery": input.deliveryId ?? DELIVERY_ID,
    "user-agent": input.userAgent ?? "GitHub-Hookshot/fake",
  };
  if (input.signature !== null) {
    headers["x-hub-signature-256"] =
      input.signature ??
      `sha256=${createHmac("sha256", SECRET).update(rawBody).digest("hex")}`;
  }
  const request = { body: rawBody, headers } as unknown as Request;
  return { request, response: new FakeResponse() };
}

async function invoke(
  handler: ReturnType<typeof createGitHubWebhookController>,
  request: Request,
  response: FakeResponse,
): Promise<void> {
  await handler(
    request,
    response as unknown as Response,
    (() => undefined) as NextFunction,
  );
}

test("queues a valid signed delivery and records its metadata", async () => {
  const store = new FakeDeliveryStore();
  const enqueued: ParsedWebhookEvent[] = [];
  const controller = createGitHubWebhookController({
    secret: SECRET,
    deliveryStore: store,
    enqueue: async (event) => {
      enqueued.push(event);
    },
  });
  const { request, response } = signedRequest({ userAgent: "curl/8.0" });

  await invoke(controller, request, response);

  assert.equal(response.statusCode, 202);
  assert.deepEqual(response.body, { status: "queued" });
  assert.equal(store.claims, 1);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].deliveryId, DELIVERY_ID);
  assert.equal(enqueued[0].event, "installation");
  assert.equal(enqueued[0].action, "deleted");
  assert.equal(enqueued[0].installationId, "42");
  assert.equal(enqueued[0].githubUserId, "7");
});

test("rejects unsigned or tampered deliveries before any side effect", async () => {
  const store = new FakeDeliveryStore();
  let enqueued = 0;
  const controller = createGitHubWebhookController({
    secret: SECRET,
    deliveryStore: store,
    enqueue: async () => {
      enqueued += 1;
    },
  });

  const missing = signedRequest({ signature: null });
  await invoke(controller, missing.request, missing.response);
  assert.equal(missing.response.statusCode, 401);

  const tampered = signedRequest({
    signature: `sha256=${"0".repeat(64)}`,
  });
  await invoke(controller, tampered.request, tampered.response);
  assert.equal(tampered.response.statusCode, 401);

  assert.equal(store.claims, 0);
  assert.equal(enqueued, 0);
});

test("rejects malformed headers and payloads after signature verification", async () => {
  const store = new FakeDeliveryStore();
  const controller = createGitHubWebhookController({
    secret: SECRET,
    deliveryStore: store,
    enqueue: async () => {
      throw new Error("should not enqueue");
    },
  });

  const badHeader = signedRequest({ deliveryId: "not-a-uuid" });
  await invoke(controller, badHeader.request, badHeader.response);
  assert.equal(badHeader.response.statusCode, 400);
  assert.equal(store.claims, 0);

  const badJson = signedRequest({ rawBody: Buffer.from("{not json") });
  await invoke(controller, badJson.request, badJson.response);
  assert.equal(badJson.response.statusCode, 400);
  assert.equal(store.claims, 0);

  const missingIdentity = signedRequest({
    rawBody: Buffer.from('{"action":"deleted"}'),
  });
  await invoke(controller, missingIdentity.request, missingIdentity.response);
  assert.equal(missingIdentity.response.statusCode, 400);
  assert.equal(store.claims, 0);
});

test("acknowledges processed duplicates without re-enqueueing", async () => {
  const store = new FakeDeliveryStore("processed");
  let enqueued = 0;
  const controller = createGitHubWebhookController({
    secret: SECRET,
    deliveryStore: store,
    enqueue: async () => {
      enqueued += 1;
    },
  });
  const { request, response } = signedRequest({});

  await invoke(controller, request, response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { status: "duplicate" });
  assert.equal(enqueued, 0);
});

test("acknowledges signed but unsupported events without side effects", async () => {
  const store = new FakeDeliveryStore();
  let enqueued = 0;
  const controller = createGitHubWebhookController({
    secret: SECRET,
    deliveryStore: store,
    enqueue: async () => {
      enqueued += 1;
    },
  });
  const { request, response } = signedRequest({ event: "push" });

  await invoke(controller, request, response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { status: "ignored" });
  assert.equal(store.claims, 0);
  assert.equal(enqueued, 0);
});
