import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * GitHub's `X-Hub-Signature-256` is `sha256=<hex HMAC of the raw body>`.
 * The comparison is constant-time and a malformed header is never treated as
 * a signature. The user agent is deliberately ignored.
 */
export function verifyGitHubWebhookSignature(
  rawBody: Buffer,
  header: unknown,
  secret: string,
): boolean {
  if (typeof header !== "string") return false;
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(header);
  if (!match) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const received = Buffer.from(match[1], "hex");
  if (received.length !== expected.length) return false;
  return timingSafeEqual(expected, received);
}

const DELIVERY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GitHubWebhookHeaders {
  event: string;
  deliveryId: string;
}

function singleHeader(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

/** Validates the delivery headers GitHub requires on every webhook POST. */
export function parseGitHubWebhookHeaders(
  headers: Record<string, unknown>,
): GitHubWebhookHeaders | null {
  const event = singleHeader(headers["x-github-event"])?.trim();
  const deliveryId = singleHeader(headers["x-github-delivery"])?.trim();
  if (!event || event.length > 64) return null;
  if (!deliveryId || !DELIVERY_ID_PATTERN.test(deliveryId)) return null;
  return { event, deliveryId };
}
