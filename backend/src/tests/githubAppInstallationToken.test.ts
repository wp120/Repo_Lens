import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  readGitHubAppConfig,
  type GitHubAppConfig,
} from "../config/githubApp.js";
import {
  createAppJwtSigner,
  createGitHubAppInstallationTokenClient,
  createGitHubAppInstallationTokenService,
  GitHubAppTokenError,
} from "../services/githubAppInstallationToken.js";
import {
  installationTokenCacheKey,
  normalizeRepositoryIds,
  type CachedGitHubAppToken,
  type GitHubAppTokenCache,
} from "../services/githubAppInstallationTokenRedis.js";
import {
  createTokenCipher,
  type TokenCipher,
} from "../services/tokenEncryption.js";
import type { RefreshLock } from "../services/githubOAuthRedis.js";
import {
  FakeRefreshLock,
  fakeFetch,
  type FakeFetchHandler,
} from "./githubOAuthTestHelpers.js";

const NOW = 1_700_000_000_000;
const INSTALLATION_ID = 987654n;
const APP_ID = 12345n;
const ONE_HOUR_MS = 60 * 60 * 1000;
const SKEW_MS = 5 * 60 * 1000;

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
// .env files commonly store PEMs with literal "\n" escapes.
const ESCAPED_PEM = JSON.stringify(PEM).slice(1, -1);

function appConfig(overrides: Partial<GitHubAppConfig> = {}): GitHubAppConfig {
  return {
    appId: APP_ID,
    appSlug: "repolens",
    installBaseUrl: "https://github.com/apps",
    apiRoot: "https://api.github.com",
    apiVersion: "2022-11-28",
    stateTtlSeconds: 600,
    privateKey: PEM,
    ...overrides,
  };
}

function tokenPayload(
  expiresAtMs: number,
  token = "ghs_installation",
): Record<string, unknown> {
  return {
    token,
    expires_at: new Date(expiresAtMs).toISOString(),
    expires_in: 3600,
    permissions: { contents: "read", metadata: "read" },
  };
}

class FakeTokenCache implements GitHubAppTokenCache {
  readonly data = new Map<string, CachedGitHubAppToken>();
  readonly writes: Array<{ key: string; ttlMs: number }> = [];
  readError: Error | null = null;
  writeError: Error | null = null;

  async read(key: string): Promise<CachedGitHubAppToken | null> {
    if (this.readError) throw this.readError;
    return this.data.get(key) ?? null;
  }

  async write(
    key: string,
    record: CachedGitHubAppToken,
    ttlMs: number,
  ): Promise<void> {
    this.writes.push({ key, ttlMs });
    if (this.writeError) throw this.writeError;
    this.data.set(key, record);
  }

  seed(
    key: string,
    cipher: TokenCipher,
    token: string,
    expiresAtMs: number,
  ): void {
    this.data.set(key, {
      tokenCiphertext: cipher.encrypt(token),
      expiresAt: new Date(expiresAtMs).toISOString(),
      permissions: { contents: "read" },
    });
  }
}

/** Forces contended callers to wait on the cache until the mint has written. */
class CoordinatingCache extends FakeTokenCache {
  blockReads = false;
  private waiters: Array<() => void> = [];

  override async read(key: string): Promise<CachedGitHubAppToken | null> {
    if (this.blockReads && this.data.size === 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    return super.read(key);
  }

  override async write(
    key: string,
    record: CachedGitHubAppToken,
    ttlMs: number,
  ): Promise<void> {
    await super.write(key, record, ttlMs);
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }
}

class ThrowingAcquireLock implements RefreshLock {
  async acquire(): Promise<boolean> {
    throw new Error("LOCK_UNAVAILABLE");
  }
  async release(): Promise<void> {}
}

class ThrowingReleaseLock implements RefreshLock {
  async acquire(): Promise<boolean> {
    return true;
  }
  async release(): Promise<void> {
    throw new Error("RELEASE_FAILED");
  }
}

interface HarnessOptions {
  config?: Partial<GitHubAppConfig>;
  cache?: GitHubAppTokenCache;
  lock?: RefreshLock;
  cipher?: TokenCipher;
  fetchHandler?: FakeFetchHandler;
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  onError?: (message: string) => void;
}

function harness(options: HarnessOptions = {}) {
  const config = appConfig(options.config);
  const cache = options.cache ?? new FakeTokenCache();
  const lock = options.lock ?? new FakeRefreshLock();
  const cipher = options.cipher ?? createTokenCipher(randomBytes(32));
  const errors: string[] = [];
  const calls: Array<{
    url: string;
    authorization: string | null;
    body: unknown;
  }> = [];
  const handler: FakeFetchHandler =
    options.fetchHandler ?? (() => ({ body: tokenPayload(NOW + ONE_HOUR_MS) }));
  const fetcher =
    options.fetcher ??
    fakeFetch(async (url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({
        url: String(url),
        authorization: headers?.Authorization ?? null,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return handler(url, init);
    });
  const service = createGitHubAppInstallationTokenService({
    config,
    client: createGitHubAppInstallationTokenClient({
      config,
      fetcher,
      now: () => NOW,
      sleep: async () => undefined,
    }),
    cache,
    lock,
    cipher,
    now: () => NOW,
    sleep: options.sleep ?? (async () => undefined),
    onError: (message) => {
      errors.push(message);
      options.onError?.(message);
    },
  });
  return {
    service,
    config,
    cache: cache as FakeTokenCache,
    lock: lock as FakeRefreshLock,
    cipher,
    calls,
    errors,
  };
}

function cacheKey(scope: readonly (number | bigint)[] = []): string {
  return installationTokenCacheKey(APP_ID, INSTALLATION_ID, scope);
}

function verifyJwt(authorization: string | null): {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
} {
  assert.ok(authorization, "authorization header is required");
  assert.ok(authorization.startsWith("Bearer "));
  const jwt = authorization.slice("Bearer ".length);
  const parts = jwt.split(".");
  assert.equal(parts.length, 3);
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  assert.ok(
    createVerify("RSA-SHA256")
      .update(`${encodedHeader}.${encodedPayload}`)
      .verify(publicKey, Buffer.from(encodedSignature, "base64url")),
  );
  return {
    header: JSON.parse(Buffer.from(encodedHeader, "base64url").toString()),
    claims: JSON.parse(Buffer.from(encodedPayload, "base64url").toString()),
  };
}

test("generates an RS256 App JWT, requests a repository-scoped token, and caches it encrypted", async () => {
  const h = harness();
  const scope = [456n, 123, 456];

  const token = await h.service.getInstallationToken(INSTALLATION_ID, scope);

  assert.equal(token, "ghs_installation");
  assert.equal(h.calls.length, 1);
  assert.equal(
    h.calls[0].url,
    "https://api.github.com/app/installations/987654/access_tokens",
  );
  assert.deepEqual(h.calls[0].body, {
    repository_ids: [123, 456],
  });

  const { header, claims } = verifyJwt(h.calls[0].authorization);
  assert.equal(header.alg, "RS256");
  assert.equal(header.typ, "JWT");
  assert.equal(claims.iss, "12345");
  assert.equal(Number(claims.exp) - Number(claims.iat), 540);
  assert.ok(Number(claims.iat) < Math.floor(NOW / 1000));

  const key = cacheKey([123, 456]);
  assert.equal(h.cache.writes.length, 1);
  assert.equal(h.cache.writes[0].key, key);
  assert.equal(h.cache.writes[0].ttlMs, ONE_HOUR_MS - SKEW_MS);
  const cached = await h.cache.read(key);
  assert.ok(cached);
  assert.equal(h.cipher.decrypt(cached.tokenCiphertext), token);
  assert.deepEqual(cached.permissions, {
    contents: "read",
    metadata: "read",
  });
  assert.equal(
    JSON.stringify([...h.cache.data.values()]).includes(token),
    false,
  );
});

test("returns a valid cached token without calling GitHub", async () => {
  const h = harness();
  h.cache.seed(cacheKey(), h.cipher, "ghs_cached", NOW + 30 * 60 * 1000);

  assert.equal(
    await h.service.getInstallationToken(INSTALLATION_ID),
    "ghs_cached",
  );
  assert.equal(h.calls.length, 0);
  assert.equal(h.cache.writes.length, 0);
});

test("regenerates a token that is nearing expiry", async () => {
  const h = harness();
  // Inside the five-minute safety window, so the cached token must not be used.
  h.cache.seed(cacheKey(), h.cipher, "ghs_near_expiry", NOW + 4 * 60 * 1000);

  assert.equal(
    await h.service.getInstallationToken(INSTALLATION_ID),
    "ghs_installation",
  );
  assert.equal(h.calls.length, 1);
  assert.equal(h.cache.writes.length, 1);
});

test("never falls back to a near-expiry token when generation fails", async () => {
  const h = harness({
    fetchHandler: () => ({ status: 503, body: { message: "down" } }),
  });
  h.cache.seed(cacheKey(), h.cipher, "ghs_near_expiry", NOW + 60 * 1000);

  await assert.rejects(
    h.service.getInstallationToken(INSTALLATION_ID),
    (error: unknown) =>
      error instanceof GitHubAppTokenError && error.code === "api_unavailable",
  );
});

test("concurrent callers share one minted token across processes", async () => {
  const cache = new CoordinatingCache();
  let mintCount = 0;
  const h = harness({
    cache,
    // Contended callers sleep before polling; arm the cache gate there so all
    // initial reads and the owner's recheck stay unblocked.
    sleep: async () => {
      cache.blockReads = true;
    },
    fetchHandler: async () => {
      mintCount += 1;
      await new Promise<void>((resolve) => setImmediate(resolve));
      return { body: tokenPayload(NOW + ONE_HOUR_MS) };
    },
  });

  const tokens = await Promise.all(
    Array.from({ length: 6 }, () =>
      h.service.getInstallationToken(INSTALLATION_ID),
    ),
  );

  assert.deepEqual(tokens, Array(6).fill("ghs_installation"));
  assert.equal(mintCount, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.cache.writes.length, 1);
  assert.equal(h.lock.acquireCalls, 6);
  assert.equal((h.lock as FakeRefreshLock).releaseCalls, 1);
});

test("a caller that acquires the lock rechecks the cache before minting", async () => {
  const cache = new FakeTokenCache();
  const cipher = createTokenCipher(randomBytes(32));
  const key = cacheKey();
  const seedingLock: RefreshLock = {
    async acquire() {
      // Simulates another process populating the cache after this caller
      // acquired the lock.
      cache.seed(key, cipher, "ghs_other_process", NOW + ONE_HOUR_MS);
      return true;
    },
    async release() {},
  };
  const h = harness({ cache, lock: seedingLock, cipher });

  assert.equal(
    await h.service.getInstallationToken(INSTALLATION_ID),
    "ghs_other_process",
  );
  assert.equal(h.calls.length, 0);
  assert.equal(h.cache.writes.length, 0);
});

test("different repository scopes never share a cached token", async () => {
  const h = harness({
    fetchHandler: (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        repository_ids?: number[];
      };
      const repositoryId = body.repository_ids?.[0];
      return {
        body: tokenPayload(
          NOW + ONE_HOUR_MS,
          repositoryId ? `ghs_${repositoryId}` : "ghs_installation",
        ),
      };
    },
  });

  const first = await h.service.getInstallationToken(INSTALLATION_ID, [11]);
  const second = await h.service.getInstallationToken(INSTALLATION_ID, [22]);
  const firstAgain = await h.service.getInstallationToken(INSTALLATION_ID, [
    11n,
  ]);
  const unscoped = await h.service.getInstallationToken(INSTALLATION_ID);

  assert.equal(first, "ghs_11");
  assert.equal(second, "ghs_22");
  assert.equal(firstAgain, first);
  assert.equal(unscoped, "ghs_installation");
  assert.equal(h.calls.length, 3);
  assert.equal(h.cache.data.size, 3);
  assert.notEqual(cacheKey([11]), cacheKey([22]));
  assert.deepEqual(normalizeRepositoryIds([7n, 7, 3, 0, -1]), [3, 7]);
});

test("permanent installation and authorization failures are not retried", async () => {
  const cases: Array<{
    status: number;
    body: unknown;
    code: string;
  }> = [
    {
      status: 404,
      body: { message: "Not Found" },
      code: "installation_not_found",
    },
    {
      status: 403,
      body: { message: "This installation has been suspended." },
      code: "installation_suspended",
    },
    {
      status: 403,
      body: { message: "Resource not accessible by integration" },
      code: "installation_inaccessible",
    },
    {
      status: 401,
      body: { message: "Bad credentials" },
      code: "app_authentication_failed",
    },
    {
      status: 422,
      body: { message: "Invalid installation id" },
      code: "invalid_installation",
    },
  ];

  for (const entry of cases) {
    const h = harness({
      fetchHandler: () => ({ status: entry.status, body: entry.body }),
    });
    await assert.rejects(
      h.service.getInstallationToken(INSTALLATION_ID),
      (error: unknown) =>
        error instanceof GitHubAppTokenError && error.code === entry.code,
      `expected ${entry.code}`,
    );
    assert.equal(h.calls.length, 1, `${entry.code} must not be retried`);
    assert.equal(h.cache.writes.length, 0);
  }

  const invalidId = harness();
  await assert.rejects(
    invalidId.service.getInstallationToken("not-an-id"),
    (error: unknown) =>
      error instanceof GitHubAppTokenError &&
      error.code === "invalid_installation",
  );
  assert.equal(invalidId.calls.length, 0);
});

test("temporary GitHub failures are classified and retried once", async () => {
  let attempts = 0;
  const network = harness({
    fetcher: (async () => {
      attempts += 1;
      throw new Error("socket hang up");
    }) as typeof fetch,
  });
  await assert.rejects(
    network.service.getInstallationToken(INSTALLATION_ID),
    (error: unknown) =>
      error instanceof GitHubAppTokenError &&
      error.code === "api_unavailable" &&
      error.statusCode === 503,
  );
  assert.equal(attempts, 2);
  assert.equal(network.cache.writes.length, 0);

  let rateLimited = 0;
  const limited = harness({
    fetcher: (async () => {
      rateLimited += 1;
      return new Response(
        JSON.stringify({ message: "API rate limit exceeded" }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "x-ratelimit-remaining": "0",
          },
        },
      );
    }) as typeof fetch,
  });
  await assert.rejects(
    limited.service.getInstallationToken(INSTALLATION_ID),
    (error: unknown) =>
      error instanceof GitHubAppTokenError && error.code === "rate_limited",
  );
  assert.equal(rateLimited, 2);
});

test("Redis read, write, acquire and release failures are handled safely", async () => {
  const readFailure = new FakeTokenCache();
  readFailure.readError = new Error("READ_TIMEOUT");
  const stillMints = harness({ cache: readFailure });
  assert.equal(
    await stillMints.service.getInstallationToken(INSTALLATION_ID),
    "ghs_installation",
  );
  assert.ok(
    stillMints.errors.some((message) => message.includes("cache read failed")),
  );

  const writeFailure = new FakeTokenCache();
  writeFailure.writeError = new Error("WRITE_TIMEOUT");
  const returnsFreshToken = harness({ cache: writeFailure });
  assert.equal(
    await returnsFreshToken.service.getInstallationToken(INSTALLATION_ID),
    "ghs_installation",
  );
  assert.ok(
    returnsFreshToken.errors.some((message) =>
      message.includes("cache write failed"),
    ),
  );

  const lockFailure = harness({ lock: new ThrowingAcquireLock() });
  await assert.rejects(
    lockFailure.service.getInstallationToken(INSTALLATION_ID),
    (error: unknown) =>
      error instanceof GitHubAppTokenError &&
      error.code === "cache_unavailable",
  );
  assert.equal(lockFailure.calls.length, 0);

  const releaseFailure = harness({ lock: new ThrowingReleaseLock() });
  assert.equal(
    await releaseFailure.service.getInstallationToken(INSTALLATION_ID),
    "ghs_installation",
  );
  assert.ok(
    releaseFailure.errors.some((message) =>
      message.includes("lock release failed"),
    ),
  );
  assert.equal(
    releaseFailure.errors.some((message) =>
      message.includes("ghs_installation"),
    ),
    false,
  );
});

test("App JWT signing validates credentials and accepts escaped PEM newlines", async () => {
  assert.throws(
    () => createAppJwtSigner("not-a-private-key"),
    (error: unknown) =>
      error instanceof GitHubAppTokenError && error.code === "configuration",
  );

  const jwt = createAppJwtSigner(ESCAPED_PEM)({
    iat: Math.floor(NOW / 1000) - 60,
    exp: Math.floor(NOW / 1000) + 480,
    iss: "12345",
  });
  const [encodedHeader, encodedPayload, encodedSignature] = jwt.split(".");
  assert.ok(
    createVerify("RSA-SHA256")
      .update(`${encodedHeader}.${encodedPayload}`)
      .verify(publicKey, Buffer.from(encodedSignature, "base64url")),
  );

  const config = readGitHubAppConfig({
    GITHUB_APP_ID: "12345",
    GITHUB_APP_SLUG: "repolens",
    GITHUB_APP_PRIVATE_KEY: `  ${ESCAPED_PEM}  `,
  });
  assert.equal(config.privateKey, ESCAPED_PEM);

  const missingKey = harness({ config: { privateKey: undefined } });
  await assert.rejects(
    missingKey.service.getInstallationToken(INSTALLATION_ID),
    (error: unknown) =>
      error instanceof GitHubAppTokenError && error.code === "configuration",
  );
  assert.equal(missingKey.calls.length, 0);
});

test("token details expose the permissions GitHub granted for authorization checks", async () => {
  const h = harness();
  const details = await h.service.getInstallationTokenDetails(INSTALLATION_ID);

  assert.equal(details.token, "ghs_installation");
  assert.equal(details.expiresAt.getTime(), NOW + ONE_HOUR_MS);
  assert.deepEqual(details.permissions, {
    contents: "read",
    metadata: "read",
  });

  h.cache.seed(cacheKey(), h.cipher, "ghs_cached", NOW + 30 * 60 * 1000);
  const cached = await h.service.getInstallationTokenDetails(INSTALLATION_ID);
  assert.equal(cached.token, "ghs_cached");
  assert.deepEqual(cached.permissions, { contents: "read" });
});

test("the standalone client exposes the full token response", async () => {
  const client = createGitHubAppInstallationTokenClient({
    config: appConfig(),
    fetcher: fakeFetch(() => ({ body: tokenPayload(NOW + ONE_HOUR_MS) })),
    now: () => NOW,
    sleep: async () => undefined,
  });
  const token = await client.createInstallationAccessToken(INSTALLATION_ID, []);

  assert.equal(token.token, "ghs_installation");
  assert.equal(token.expiresAt.getTime(), NOW + ONE_HOUR_MS);
  assert.deepEqual(token.permissions, { contents: "read", metadata: "read" });
});
