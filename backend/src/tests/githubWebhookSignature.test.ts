import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  parseGitHubWebhookHeaders,
  verifyGitHubWebhookSignature,
} from "../services/githubWebhookSignature.js";

const SECRET = "webhook-secret";
const BODY = Buffer.from('{"action":"deleted"}', "utf8");

function signature(body: Buffer, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

test("accepts a correctly signed raw body", () => {
  assert.equal(
    verifyGitHubWebhookSignature(BODY, signature(BODY), SECRET),
    true,
  );
});

test("rejects wrong secrets, altered bodies and malformed headers", () => {
  assert.equal(
    verifyGitHubWebhookSignature(BODY, signature(BODY, "wrong"), SECRET),
    false,
  );
  assert.equal(
    verifyGitHubWebhookSignature(
      Buffer.from('{"action":"suspend"}'),
      signature(BODY),
      SECRET,
    ),
    false,
  );
  for (const header of [
    undefined,
    "sha1=abcdef",
    "sha256=not-hex",
    `SHA256=${signature(BODY).slice(7)}`,
    `${signature(BODY)} `,
  ]) {
    assert.equal(
      verifyGitHubWebhookSignature(BODY, header, SECRET),
      false,
      `unexpectedly accepted ${String(header)}`,
    );
  }
});

test("accepts uppercase hex digests", () => {
  const header = `sha256=${signature(BODY).slice(7).toUpperCase()}`;
  assert.equal(verifyGitHubWebhookSignature(BODY, header, SECRET), true);
});

test("requires a UUID delivery ID and a non-empty event", () => {
  const deliveryId = "123e4567-e89b-12d3-a456-426614174000";
  assert.deepEqual(
    parseGitHubWebhookHeaders({
      "x-github-event": "installation",
      "x-github-delivery": deliveryId,
    }),
    { event: "installation", deliveryId },
  );
  assert.deepEqual(
    parseGitHubWebhookHeaders({
      "x-github-event": ["installation"],
      "x-github-delivery": [deliveryId],
    }),
    { event: "installation", deliveryId },
  );

  for (const headers of [
    { "x-github-event": "installation" },
    { "x-github-delivery": deliveryId },
    { "x-github-event": "installation", "x-github-delivery": "not-a-uuid" },
    { "x-github-event": "  ", "x-github-delivery": deliveryId },
  ]) {
    assert.equal(parseGitHubWebhookHeaders(headers), null);
  }
});
