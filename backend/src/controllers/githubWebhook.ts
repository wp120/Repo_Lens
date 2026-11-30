import type { RequestHandler } from "express";
import { readGitHubWebhookSecret } from "../config/githubApp.js";
import { enqueueGitHubWebhook } from "../jobs/githubWebhookQueue.js";
import {
  prismaWebhookDeliveryStore,
  type WebhookDeliveryStore,
} from "../services/githubWebhookDelivery.js";
import {
  isValidParsedWebhookEvent,
  parseGitHubWebhookPayload,
} from "../services/githubWebhookEvent.js";
import {
  parseGitHubWebhookHeaders,
  verifyGitHubWebhookSignature,
} from "../services/githubWebhookSignature.js";

export interface GitHubWebhookControllerDependencies {
  secret?: string;
  deliveryStore?: WebhookDeliveryStore;
  enqueue?: typeof enqueueGitHubWebhook;
}

const SUPPORTED_EVENTS = new Set([
  "installation",
  "installation_repositories",
  "github_app_authorization",
  "ping",
]);

/**
 * Signature verification is the only authentication for this endpoint: no
 * session, CSRF or GitHub User-Agent check is used.
 */
export function createGitHubWebhookController(
  dependencies: GitHubWebhookControllerDependencies = {},
): RequestHandler {
  const store = dependencies.deliveryStore ?? prismaWebhookDeliveryStore;
  const enqueue = dependencies.enqueue ?? enqueueGitHubWebhook;

  return async (request, response) => {
    let secret = dependencies.secret;
    if (!secret) {
      try {
        secret = readGitHubWebhookSecret();
      } catch {
        response
          .status(503)
          .json({ error: "GitHub webhook secret is not configured." });
        return;
      }
    }

    const rawBody = request.body;
    if (!Buffer.isBuffer(rawBody)) {
      response.status(400).json({ error: "A raw webhook body is required." });
      return;
    }
    const signature = request.headers["x-hub-signature-256"];
    if (!verifyGitHubWebhookSignature(rawBody, signature, secret)) {
      response.status(401).json({ error: "Invalid webhook signature." });
      return;
    }

    const headers = parseGitHubWebhookHeaders(
      request.headers as Record<string, unknown>,
    );
    if (!headers) {
      response.status(400).json({
        error: "Missing or malformed GitHub webhook delivery headers.",
      });
      return;
    }

    if (!SUPPORTED_EVENTS.has(headers.event)) {
      // Valid but irrelevant events are acknowledged without side effects.
      response.status(200).json({ status: "ignored" });
      return;
    }

    const parsed = parseGitHubWebhookPayload(
      rawBody,
      headers.deliveryId,
      headers.event,
    );
    if (
      !parsed.valid ||
      !parsed.event ||
      !isValidParsedWebhookEvent(headers.event, parsed.event)
    ) {
      response.status(400).json({ error: "Malformed webhook payload." });
      return;
    }

    let claim;
    try {
      claim = await store.claim({
        deliveryId: headers.deliveryId,
        event: headers.event,
        action: parsed.event.action,
      });
    } catch {
      response
        .status(503)
        .json({ error: "Could not record webhook delivery." });
      return;
    }
    if (claim.record.status === "processed") {
      response.status(200).json({ status: "duplicate" });
      return;
    }

    try {
      await enqueue(parsed.event);
    } catch {
      if (claim.claimed) {
        try {
          await store.markFailed(
            headers.deliveryId,
            "Webhook job could not be enqueued.",
          );
        } catch {
          // The next delivery retries; the row is still safe to re-enqueue.
        }
      }
      response.status(503).json({ error: "Could not schedule webhook work." });
      return;
    }

    response.status(202).json({ status: "queued" });
  };
}

export const githubWebhookController = createGitHubWebhookController();
