import { createPrivateKey, createSign } from "node:crypto";
import {
  getGitHubAppConfig,
  type GitHubAppConfig,
} from "../config/githubApp.js";
import {
  createRedisRefreshLock,
  createRefreshLockToken,
  getOAuthRedis,
  type OAuthRedis,
  type RefreshLock,
} from "./githubOAuthRedis.js";
import {
  createRedisGitHubAppTokenCache,
  installationTokenCacheKey,
  installationTokenLockKey,
  normalizeRepositoryIds,
  type CachedGitHubAppToken,
  type GitHubAppTokenCache,
} from "./githubAppInstallationTokenRedis.js";
import { createTokenCipher, type TokenCipher } from "./tokenEncryption.js";

// GitHub rejects App JWTs with a lifetime over ten minutes. Issue a short JWT
// with a one-minute clock-skew allowance in the past.
const JWT_TTL_SECONDS = 540;
const JWT_IAT_SKEW_SECONDS = 60;

// Installation tokens live roughly an hour; treat them as unusable five
// minutes early so long-running work never depends on a token at its edge.
const TOKEN_EXPIRY_SKEW_MS = 5 * 60 * 1000;
const LOCK_TTL_MS = 30_000;
const WAIT_MS = 100;
const WAIT_ATTEMPTS = 20;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_TEMPORARY_RETRIES = 1;
const RETRY_DELAY_MS = 250;

export type GitHubAppTokenErrorCode =
  | "configuration"
  | "invalid_installation"
  | "installation_not_found"
  | "installation_suspended"
  | "installation_inaccessible"
  | "app_authentication_failed"
  | "rate_limited"
  | "api_unavailable"
  | "invalid_response"
  | "cache_unavailable"
  | "token_generation_in_progress";

const RETRYABLE_CODES = new Set<GitHubAppTokenErrorCode>([
  "rate_limited",
  "api_unavailable",
  "invalid_response",
]);

export class GitHubAppTokenError extends Error {
  constructor(
    message: string,
    readonly code: GitHubAppTokenErrorCode,
    readonly statusCode: number = 502,
  ) {
    super(message);
    this.name = "GitHubAppTokenError";
  }
}

export interface GitHubInstallationToken {
  token: string;
  expiresAt: Date;
  permissions: Record<string, string>;
}

export interface GitHubAppJwtClaims {
  iat: number;
  exp: number;
  iss: string;
}

export type GitHubAppJwtSigner = (claims: GitHubAppJwtClaims) => string;

export interface GitHubAppTokenClient {
  createInstallationAccessToken(
    installationId: bigint,
    repositoryIds: readonly (number | bigint)[],
    permissions?: Record<string, string>,
  ): Promise<GitHubInstallationToken>;
}

export interface GitHubAppTokenClientDependencies {
  config?: GitHubAppConfig;
  signJwt?: GitHubAppJwtSigner;
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface GitHubAppInstallationTokenService {
  /**
   * Returns a token that is known to be usable for at least the expiry skew
   * window. Callers never see a cached token that is about to expire.
   */
  getInstallationToken(
    installationId: bigint | number | string,
    repositoryIds?: readonly (number | bigint)[],
    permissions?: Record<string, string>,
  ): Promise<string>;
  /** Same token lookup, including the permissions GitHub granted to it. */
  getInstallationTokenDetails(
    installationId: bigint | number | string,
    repositoryIds?: readonly (number | bigint)[],
    permissions?: Record<string, string>,
  ): Promise<GitHubInstallationToken>;
  /**
   * Phase 7: evicts cached credentials after uninstall/suspend or repository
   * removal. Returns the number of cache keys removed when supported.
   */
  invalidateInstallationTokens?(
    installationId: bigint | number | string,
    repositoryIds?: readonly (number | bigint)[],
  ): Promise<number>;
}

export interface GitHubAppInstallationTokenServiceDependencies {
  config?: GitHubAppConfig;
  client?: GitHubAppTokenClient;
  cache?: GitHubAppTokenCache;
  lock?: RefreshLock;
  cipher?: TokenCipher;
  fetcher?: typeof fetch;
  signJwt?: GitHubAppJwtSigner;
  redis?: OAuthRedis;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onError?: (message: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

function parseInstallationId(value: bigint | number | string): bigint | null {
  if (typeof value === "bigint") return value > 0n ? value : null;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed) || trimmed === "0") return null;
  return BigInt(trimmed);
}

/** Accept both a real PEM and the escaped newlines commonly stored in .env. */
function normalizePrivateKey(value: string | undefined): string {
  const pem = (value ?? "")
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .trim();
  if (
    !/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(pem) ||
    !/-----END (?:RSA )?PRIVATE KEY-----/.test(pem)
  ) {
    throw new GitHubAppTokenError(
      "GITHUB_APP_PRIVATE_KEY is missing or is not a PEM private key.",
      "configuration",
      500,
    );
  }
  return pem;
}

export function createAppJwtSigner(
  privateKey: string | undefined,
): GitHubAppJwtSigner {
  const pem = normalizePrivateKey(privateKey);
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new GitHubAppTokenError(
      "GITHUB_APP_PRIVATE_KEY could not be parsed.",
      "configuration",
      500,
    );
  }
  if (key.asymmetricKeyType !== "rsa" && key.asymmetricKeyType !== "rsa-pss") {
    throw new GitHubAppTokenError(
      "GITHUB_APP_PRIVATE_KEY must be an RSA private key.",
      "configuration",
      500,
    );
  }

  return ({ iat, exp, iss }) => {
    const encodedHeader = Buffer.from(
      JSON.stringify({ alg: "RS256", typ: "JWT" }),
    ).toString("base64url");
    const encodedPayload = Buffer.from(
      JSON.stringify({ iat, exp, iss }),
    ).toString("base64url");
    const input = `${encodedHeader}.${encodedPayload}`;
    const signature = createSign("RSA-SHA256")
      .update(input)
      .sign(key)
      .toString("base64url");
    return `${input}.${signature}`;
  };
}

function parseTokenPayload(
  payload: unknown,
  now: () => number,
): GitHubInstallationToken {
  if (!isRecord(payload)) {
    throw new GitHubAppTokenError(
      "GitHub returned an invalid installation token response.",
      "invalid_response",
    );
  }
  const token =
    typeof payload.token === "string" && payload.token.length > 0
      ? payload.token
      : null;
  const rawExpiry =
    typeof payload.expires_at === "string" ? payload.expires_at : null;
  const permissions = parsePermissions(payload.permissions);
  const expiresAtMs = rawExpiry ? Date.parse(rawExpiry) : Number.NaN;
  if (
    !token ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= now() ||
    !permissions
  ) {
    throw new GitHubAppTokenError(
      "GitHub did not return a usable installation token.",
      "invalid_response",
    );
  }
  return { token, expiresAt: new Date(expiresAtMs), permissions };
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

function classifyHttpError(
  status: number,
  payload: unknown,
  getHeader: (name: string) => string | null,
): GitHubAppTokenError {
  const message =
    isRecord(payload) && typeof payload.message === "string"
      ? payload.message.toLowerCase()
      : "";
  const rateLimitedByHeaders =
    getHeader("x-ratelimit-remaining") === "0" ||
    getHeader("retry-after") !== null;

  if (status === 401) {
    return new GitHubAppTokenError(
      "GitHub rejected the GitHub App JWT.",
      "app_authentication_failed",
      401,
    );
  }
  if (status === 404) {
    return new GitHubAppTokenError(
      "The GitHub App installation no longer exists.",
      "installation_not_found",
      404,
    );
  }
  if (status === 400 || status === 422) {
    return new GitHubAppTokenError(
      "GitHub rejected the installation token request.",
      "invalid_installation",
      400,
    );
  }
  if (status === 403 || status === 429) {
    if (message.includes("suspended")) {
      return new GitHubAppTokenError(
        "The GitHub App installation is suspended.",
        "installation_suspended",
        403,
      );
    }
    if (
      status === 429 ||
      rateLimitedByHeaders ||
      message.includes("rate limit") ||
      message.includes("abuse detection")
    ) {
      return new GitHubAppTokenError(
        "GitHub is rate limiting installation token requests.",
        "rate_limited",
        503,
      );
    }
    return new GitHubAppTokenError(
      "The GitHub App installation is not accessible.",
      "installation_inaccessible",
      403,
    );
  }
  if (status >= 500) {
    return new GitHubAppTokenError(
      "GitHub could not issue an installation token.",
      "api_unavailable",
      503,
    );
  }
  return new GitHubAppTokenError(
    "GitHub could not issue an installation token.",
    "api_unavailable",
    502,
  );
}

export function createGitHubAppInstallationTokenClient(
  dependencies: GitHubAppTokenClientDependencies = {},
): GitHubAppTokenClient {
  const config = (): GitHubAppConfig =>
    dependencies.config ?? getGitHubAppConfig();
  const fetcher = dependencies.fetcher ?? fetch;
  const now = dependencies.now ?? Date.now;
  const sleep =
    dependencies.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const signer = (): GitHubAppJwtSigner =>
    dependencies.signJwt ?? createAppJwtSigner(config().privateKey);

  return {
    async createInstallationAccessToken(
      installationId,
      repositoryIds,
      permissions,
    ) {
      const scope = normalizeRepositoryIds(repositoryIds);
      const body: Record<string, unknown> = {};
      if (scope.length > 0) body.repository_ids = scope;
      if (permissions && Object.keys(permissions).length > 0) {
        body.permissions = permissions;
      }
      let lastError: GitHubAppTokenError | null = null;

      // Only temporary failures are retried. Authorization failures are
      // permanent for this installation/credential pair and fail immediately.
      for (let attempt = 0; attempt <= MAX_TEMPORARY_RETRIES; attempt += 1) {
        try {
          const iat = Math.floor(now() / 1000) - JWT_IAT_SKEW_SECONDS;
          const jwt = signer()({
            iat,
            exp: iat + JWT_TTL_SECONDS,
            iss: config().appId.toString(),
          });
          const url = `${config().apiRoot}/app/installations/${installationId.toString()}/access_tokens`;

          let response: Response;
          try {
            response = await fetcher(url, {
              method: "POST",
              headers: {
                Accept: "application/json",
                Authorization: `Bearer ${jwt}`,
                "Content-Type": "application/json",
                "User-Agent": "RepoLens",
                "X-GitHub-Api-Version": config().apiVersion,
              },
              // GitHub expects numeric repository IDs here; a full
              // "owner/repo" string in `repositories` is rejected. Callers
              // may also narrow the granted permissions.
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
          } catch {
            throw new GitHubAppTokenError(
              "Could not reach GitHub to issue an installation token.",
              "api_unavailable",
              503,
            );
          }

          if (!response.ok) {
            const payload: unknown = await response.json().catch(() => null);
            throw classifyHttpError(
              response.status,
              payload,
              (name) => response.headers?.get(name) ?? null,
            );
          }

          const payload: unknown = await response.json().catch(() => null);
          return parseTokenPayload(payload, now);
        } catch (caught) {
          const error =
            caught instanceof GitHubAppTokenError
              ? caught
              : new GitHubAppTokenError(
                  "GitHub installation token request failed.",
                  "api_unavailable",
                  503,
                );
          if (!RETRYABLE_CODES.has(error.code)) throw error;
          lastError = error;
          if (attempt < MAX_TEMPORARY_RETRIES) await sleep(RETRY_DELAY_MS);
        }
      }
      throw (
        lastError ??
        new GitHubAppTokenError(
          "GitHub installation token request failed.",
          "api_unavailable",
          503,
        )
      );
    },
  };
}

export function createGitHubAppInstallationTokenService(
  dependencies: GitHubAppInstallationTokenServiceDependencies = {},
): GitHubAppInstallationTokenService {
  const config = (): GitHubAppConfig =>
    dependencies.config ?? getGitHubAppConfig();
  const client = (): GitHubAppTokenClient =>
    dependencies.client ??
    createGitHubAppInstallationTokenClient({
      config: config(),
      fetcher: dependencies.fetcher,
      signJwt: dependencies.signJwt,
      now: dependencies.now,
      sleep: dependencies.sleep,
    });
  const cache = (): GitHubAppTokenCache =>
    dependencies.cache ??
    createRedisGitHubAppTokenCache(dependencies.redis ?? getOAuthRedis());
  const lock = (): RefreshLock =>
    dependencies.lock ??
    createRedisRefreshLock(dependencies.redis ?? getOAuthRedis());
  const cipher = (): TokenCipher => dependencies.cipher ?? createTokenCipher();
  const now = dependencies.now ?? Date.now;
  const sleep =
    dependencies.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const onError =
    dependencies.onError ??
    ((message: string) =>
      console.error(`GitHub App installation token: ${message}`));

  async function readUsableToken(
    key: string,
    readCache: () => GitHubAppTokenCache,
  ): Promise<GitHubInstallationToken | null> {
    let stored: CachedGitHubAppToken | null;
    try {
      stored = await readCache().read(key);
    } catch (caught) {
      // Redis being down must not hand out a token, but it also must not stop
      // a fresh token from being minted under the (also Redis-backed) lock.
      onError(`Token cache read failed: ${errorName(caught)}`);
      return null;
    }
    if (!stored) return null;

    const expiresAtMs = Date.parse(stored.expiresAt);
    if (
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs - now() <= TOKEN_EXPIRY_SKEW_MS
    ) {
      return null;
    }
    try {
      return {
        token: cipher().decrypt(stored.tokenCiphertext),
        expiresAt: new Date(expiresAtMs),
        permissions: stored.permissions,
      };
    } catch (caught) {
      onError(`Cached token could not be decrypted: ${errorName(caught)}`);
      return null;
    }
  }

  async function mintAndCache(
    installationId: bigint,
    scope: readonly number[],
    permissions: Record<string, string> | undefined,
    key: string,
    writeCache: () => GitHubAppTokenCache,
  ): Promise<GitHubInstallationToken> {
    const token = await client().createInstallationAccessToken(
      installationId,
      scope,
      permissions,
    );
    const ttlMs = token.expiresAt.getTime() - now() - TOKEN_EXPIRY_SKEW_MS;
    if (ttlMs <= 0) {
      throw new GitHubAppTokenError(
        "GitHub issued an installation token that is already near expiry.",
        "invalid_response",
        502,
      );
    }
    try {
      await writeCache().write(
        key,
        {
          tokenCiphertext: cipher().encrypt(token.token),
          expiresAt: token.expiresAt.toISOString(),
          permissions: token.permissions,
        },
        Math.floor(ttlMs),
      );
    } catch (caught) {
      // A cache write failure must not discard a valid freshly minted token.
      onError(`Token cache write failed: ${errorName(caught)}`);
    }
    return token;
  }

  async function resolveToken(
    installationId: bigint | number | string,
    repositoryIds: readonly (number | bigint)[],
    permissions: Record<string, string> | undefined,
  ): Promise<GitHubInstallationToken> {
    const id = parseInstallationId(installationId);
    if (id === null) {
      throw new GitHubAppTokenError(
        "Invalid GitHub App installation ID.",
        "invalid_installation",
        400,
      );
    }
    const scope = normalizeRepositoryIds(repositoryIds);
    const cacheKey = installationTokenCacheKey(
      config().appId,
      id,
      scope,
      permissions,
    );
    const cached = await readUsableToken(cacheKey, cache);
    if (cached) return cached;

    const lockKey = installationTokenLockKey(cacheKey);
    const lockToken = createRefreshLockToken();
    let acquired: boolean;
    try {
      acquired = await lock().acquire(lockKey, lockToken, LOCK_TTL_MS);
    } catch (caught) {
      onError(`Token lock acquire failed: ${errorName(caught)}`);
      throw new GitHubAppTokenError(
        "The installation token cache is unavailable.",
        "cache_unavailable",
        503,
      );
    }

    if (!acquired) {
      // Another process owns the mint. Poll the shared cache rather than
      // creating a second token for the same installation and scope.
      for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt += 1) {
        await sleep(WAIT_MS);
        const shared = await readUsableToken(cacheKey, cache);
        if (shared) return shared;
      }
      throw new GitHubAppTokenError(
        "An installation token is being generated by another request.",
        "token_generation_in_progress",
        409,
      );
    }

    try {
      // The cache may have been populated while waiting for the lock.
      const rechecked = await readUsableToken(cacheKey, cache);
      if (rechecked) return rechecked;
      return await mintAndCache(id, scope, permissions, cacheKey, cache);
    } finally {
      try {
        await lock().release(lockKey, lockToken);
      } catch (caught) {
        // The lock has a TTL, so a failed release cannot deadlock callers.
        onError(`Token lock release failed: ${errorName(caught)}`);
      }
    }
  }

  return {
    async getInstallationTokenDetails(
      installationId,
      repositoryIds = [],
      permissions,
    ) {
      return resolveToken(installationId, repositoryIds, permissions);
    },
    async getInstallationToken(
      installationId,
      repositoryIds = [],
      permissions,
    ) {
      return (await resolveToken(installationId, repositoryIds, permissions))
        .token;
    },
    async invalidateInstallationTokens(installationId, repositoryIds = []) {
      const id = parseInstallationId(installationId);
      if (id === null) return 0;
      const invalidate = cache().invalidateInstallation;
      if (!invalidate) return 0;
      return invalidate.call(cache(), config().appId, id, repositoryIds);
    },
  };
}

let defaultService: GitHubAppInstallationTokenService | null = null;

/** Shared service for backend components (including long-running jobs). */
export function getGitHubAppInstallationTokenService(): GitHubAppInstallationTokenService {
  defaultService ??= createGitHubAppInstallationTokenService();
  return defaultService;
}
