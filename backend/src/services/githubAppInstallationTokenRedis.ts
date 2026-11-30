import { createHash } from "node:crypto";
import type { OAuthRedis } from "./githubOAuthRedis.js";

const TOKEN_PREFIX = "repolens:github:app:token:";
const LOCK_PREFIX = "repolens:github:app:token:lock:";

/** Cached values never contain the plain installation access token. */
export interface CachedGitHubAppToken {
  tokenCiphertext: string;
  expiresAt: string;
  permissions: Record<string, string>;
}

export interface GitHubAppTokenCache {
  read(key: string): Promise<CachedGitHubAppToken | null>;
  write(
    key: string,
    record: CachedGitHubAppToken,
    ttlMs: number,
  ): Promise<void>;
  /**
   * Phase 7: removes cached credentials for an installation. When repository
   * IDs are supplied, only tokens scoped to those repositories are removed.
   * Optional so injected test caches remain simple.
   */
  invalidateInstallation?(
    appId: bigint,
    installationId: bigint,
    repositoryIds?: readonly (number | bigint)[],
  ): Promise<number>;
}

export type GitHubAppTokenRedis = Pick<OAuthRedis, "get" | "set"> &
  Partial<Pick<OAuthRedis, "keys" | "del">>;

/**
 * GitHub's `repositories` parameter only accepts bare repository names, so
 * repository-scoped tokens are identified by numeric repository IDs instead.
 * Normalize, dedupe and sort them so the cache key is deterministic.
 */
export function normalizeRepositoryIds(
  scope: readonly (number | bigint)[] | undefined,
): number[] {
  if (!scope) return [];
  const ids = scope
    .map((value) => {
      if (typeof value === "bigint") {
        return value > 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(value)
          : Number.NaN;
      }
      return value;
    })
    .filter((value) => Number.isSafeInteger(value) && value > 0);
  return [...new Set(ids)].sort((left, right) => left - right);
}

export function scopeKeyPart(scope: readonly (number | bigint)[]): string {
  const ids = normalizeRepositoryIds(scope);
  if (ids.length === 0) return "all";
  return createHash("sha256").update(ids.join("\n")).digest("hex");
}

/**
 * The App, installation and requested repository scope all participate in the
 * key so that a broad token can never be served for a repository-scoped
 * request (or vice versa).
 */
function permissionsKeyPart(
  permissions: Record<string, string> | undefined,
): string {
  if (permissions === undefined) return "all";
  const entries = Object.entries(permissions).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  if (entries.length === 0) return "none";
  return createHash("sha256")
    .update(entries.map(([name, level]) => `${name}:${level}`).join("\n"))
    .digest("hex");
}

/**
 * `permissions` is part of the cache identity: a token minted with a narrower
 * permission set must never satisfy a request for a different one.
 */
export function installationTokenCacheKey(
  appId: bigint,
  installationId: bigint,
  scope: readonly (number | bigint)[] = [],
  permissions?: Record<string, string>,
): string {
  const permissionSuffix =
    permissions === undefined ? "" : `:perm:${permissionsKeyPart(permissions)}`;
  return `${TOKEN_PREFIX}${appId}:${installationId}:${scopeKeyPart(scope)}${permissionSuffix}`;
}

export function installationTokenLockKey(cacheKey: string): string {
  return `${LOCK_PREFIX}${createHash("sha256").update(cacheKey).digest("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePermissions(value: unknown): Record<string, string> | null {
  if (typeof value === "undefined") return {};
  if (!isRecord(value)) return null;
  const permissions: Record<string, string> = {};
  for (const [name, level] of Object.entries(value)) {
    if (typeof level !== "string") return null;
    permissions[name] = level;
  }
  return permissions;
}

export function createRedisGitHubAppTokenCache(
  redis: GitHubAppTokenRedis,
): GitHubAppTokenCache {
  return {
    async read(key) {
      const stored = await redis.get(key);
      if (!stored) return null;
      try {
        const parsed: unknown = JSON.parse(stored);
        if (
          !isRecord(parsed) ||
          typeof parsed.tokenCiphertext !== "string" ||
          typeof parsed.expiresAt !== "string" ||
          !parsePermissions(parsed.permissions)
        ) {
          return null;
        }
        return {
          tokenCiphertext: parsed.tokenCiphertext,
          expiresAt: parsed.expiresAt,
          permissions: parsePermissions(parsed.permissions) ?? {},
        };
      } catch {
        return null;
      }
    },

    async write(key, record, ttlMs) {
      await redis.set(key, JSON.stringify(record), "PX", ttlMs);
    },

    async invalidateInstallation(appId, installationId, repositoryIds) {
      if (!redis.keys || !redis.del) return 0;
      const scopes =
        repositoryIds && normalizeRepositoryIds(repositoryIds).length > 0
          ? normalizeRepositoryIds(repositoryIds).map((id) =>
              scopeKeyPart([id]),
            )
          : undefined;
      const patterns = scopes
        ? scopes.map(
            (scope) => `${TOKEN_PREFIX}${appId}:${installationId}:${scope}*`,
          )
        : [`${TOKEN_PREFIX}${appId}:${installationId}:*`];

      const keys = new Set<string>();
      for (const pattern of patterns) {
        for (const key of await redis.keys(pattern)) keys.add(key);
      }
      const all = [...keys];
      for (let index = 0; index < all.length; index += 500) {
        const batch = all.slice(index, index + 500);
        if (batch.length > 0) await redis.del(...batch);
      }
      return all.length;
    },
  };
}
