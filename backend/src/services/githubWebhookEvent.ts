export interface ParsedWebhookEvent {
  deliveryId: string;
  event: string;
  action?: string;
  installationId?: string;
  githubUserId?: string;
  senderLogin?: string;
  repositoryIds: string[];
  addedRepositoryIds: string[];
  repositorySelection?: string;
  previousRepositorySelection?: string;
}

export interface ParsedWebhookPayloadResult {
  event: ParsedWebhookEvent | null;
  /** False when the body is not a JSON object GitHub could have sent. */
  valid: boolean;
}

/**
 * Requires the identity and action fields Phase 7 needs for a supported event.
 * Malformed deliveries are rejected before any durable side effect.
 */
export function isValidParsedWebhookEvent(
  event: string,
  parsed: ParsedWebhookEvent,
): boolean {
  if (event === "ping") return true;
  if (!parsed.action) return false;
  if (!parsed.installationId) return false;
  if (event === "github_app_authorization") {
    return parsed.action === "revoked" && Boolean(parsed.githubUserId);
  }
  return true;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numericId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  if (
    typeof value === "string" &&
    /^\d+$/.test(value.trim()) &&
    value !== "0"
  ) {
    return value.trim();
  }
  return undefined;
}

function repositoryIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    const id = numericId(record(entry)?.id);
    if (id) ids.push(id);
  }
  return [...new Set(ids)];
}

/**
 * Converts a signed webhook body into the minimal fields Phase 7 needs.
 * Complete payloads are never persisted.
 */
export function parseGitHubWebhookPayload(
  rawBody: Buffer,
  deliveryId: string,
  event: string,
): ParsedWebhookPayloadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { event: null, valid: false };
  }
  const body = record(parsed);
  if (!body) return { event: null, valid: false };

  const installation = record(body.installation);
  const sender = record(body.sender);
  const changes = record(body.changes);
  const selectionChange = record(changes?.repository_selection);
  const action = typeof body.action === "string" ? body.action : undefined;

  return {
    valid: true,
    event: {
      deliveryId,
      event,
      action,
      installationId: numericId(installation?.id),
      githubUserId: numericId(sender?.id),
      senderLogin:
        typeof sender?.login === "string"
          ? sender.login.slice(0, 255)
          : undefined,
      repositoryIds: repositoryIds(body.repositories_removed),
      addedRepositoryIds: repositoryIds(body.repositories_added),
      repositorySelection:
        typeof installation?.repository_selection === "string"
          ? installation.repository_selection
          : undefined,
      previousRepositorySelection:
        typeof selectionChange?.from === "string"
          ? selectionChange.from
          : undefined,
    },
  };
}
