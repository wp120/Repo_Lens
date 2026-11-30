import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubAppConfig } from "../config/githubApp.js";
import { createGitHubAppInstallationTokenService } from "../services/githubAppInstallationToken.js";
import {
  createRedisGitHubAppTokenCache,
  installationTokenCacheKey,
  scopeKeyPart,
  type CachedGitHubAppToken,
  type GitHubAppTokenRedis,
} from "../services/githubAppInstallationTokenRedis.js";

const APP_ID = 12345n;
const config: GitHubAppConfig = {
  appId: APP_ID,
  appSlug: "repolens",
  installBaseUrl: "https://github.com/apps",
  apiRoot: "https://api.github.com",
  apiVersion: "2022-11-28",
  stateTtlSeconds: 600,
  privateKey: undefined,
};

const cached: CachedGitHubAppToken = {
  tokenCiphertext: "encrypted",
  expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  permissions: { contents: "read" },
};

class FakeRedis {
  readonly data = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<"OK"> {
    this.data.set(key, value);
    return "OK";
  }

  async keys(pattern: string): Promise<string[]> {
    const prefix = pattern.slice(0, -1);
    return [...this.data.keys()].filter((key) => key.startsWith(prefix));
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (this.data.delete(key)) deleted += 1;
    }
    return deleted;
  }
}

test("scoped invalidation removes only the revoked repository's cache keys", async () => {
  const redis = new FakeRedis();
  const cache = createRedisGitHubAppTokenCache(
    redis as unknown as GitHubAppTokenRedis,
  );
  const broad = installationTokenCacheKey(APP_ID, 42n);
  const scoped = installationTokenCacheKey(APP_ID, 42n, [5], {
    contents: "read",
  });
  const otherScope = installationTokenCacheKey(APP_ID, 42n, [6]);
  const otherInstallation = installationTokenCacheKey(APP_ID, 43n, [5]);

  for (const key of [broad, scoped, otherScope, otherInstallation]) {
    await cache.write(key, cached, 60_000);
  }

  const removed = await cache.invalidateInstallation?.(APP_ID, 42n, [5]);

  assert.equal(removed, 1);
  assert.equal(await cache.read(scoped), null);
  assert.notEqual(await cache.read(broad), null);
  assert.notEqual(await cache.read(otherScope), null);
  assert.notEqual(await cache.read(otherInstallation), null);
});

test("unscoped invalidation removes every cached token for the installation", async () => {
  const redis = new FakeRedis();
  const cache = createRedisGitHubAppTokenCache(
    redis as unknown as GitHubAppTokenRedis,
  );
  const keys = [
    installationTokenCacheKey(APP_ID, 42n),
    installationTokenCacheKey(APP_ID, 42n, [5], { contents: "read" }),
    installationTokenCacheKey(APP_ID, 43n),
  ];
  for (const key of keys) await cache.write(key, cached, 60_000);

  const removed = await cache.invalidateInstallation?.(APP_ID, 42n);

  assert.equal(removed, 2);
  assert.equal(await cache.read(keys[0]), null);
  assert.equal(await cache.read(keys[1]), null);
  assert.notEqual(await cache.read(keys[2]), null);
});

test("token service forwards invalidation with the configured app ID", async () => {
  const calls: Array<{
    appId: bigint;
    installationId: bigint;
    repositoryIds: readonly (number | bigint)[];
  }> = [];
  const service = createGitHubAppInstallationTokenService({
    config,
    cache: {
      read: async () => null,
      write: async () => undefined,
      async invalidateInstallation(appId, installationId, repositoryIds) {
        calls.push({
          appId,
          installationId,
          repositoryIds: repositoryIds ?? [],
        });
        return 1;
      },
    },
  });

  await service.invalidateInstallationTokens?.("42", [5]);

  assert.deepEqual(calls, [
    { appId: APP_ID, installationId: 42n, repositoryIds: [5] },
  ]);
  assert.match(scopeKeyPart([5]), /^[a-f0-9]{64}$/);
});
