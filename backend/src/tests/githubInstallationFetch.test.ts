import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import type { GitHubAppConfig } from "../config/githubApp.js";
import {
  createGitHubAppInstallationTokenClient,
  createGitHubAppInstallationTokenService,
  GitHubAppTokenError,
  type GitHubAppInstallationTokenService,
} from "../services/githubAppInstallationToken.js";
import {
  installationTokenCacheKey,
  type CachedGitHubAppToken,
  type GitHubAppTokenCache,
} from "../services/githubAppInstallationTokenRedis.js";
import {
  createInstallationFetch,
  INGESTION_TOKEN_PERMISSIONS,
  isPermanentGitHubAuthorizationError,
} from "../services/githubInstallationFetch.js";
import { checkGitHubIngestionLimits } from "../services/githubIngestionLimits.js";
import { getGitHubJson, GitHubRepositoryError } from "../services/githubRepository.js";
import { createTokenCipher } from "../services/tokenEncryption.js";
import {
  fakeFetch,
  FakeRefreshLock,
  type FakeFetchHandler,
} from "./githubOAuthTestHelpers.js";

const APP_ID = 12345n;
const INSTALLATION_ID = 987654n;
const REPOSITORY_ID = 456n;
const NOW = 1_700_000_000_000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const SKEW_MS = 5 * 60 * 1000;
const COMMIT_SHA = "a".repeat(40);

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function appConfig(): GitHubAppConfig {
  return {
    appId: APP_ID,
    appSlug: "repolens",
    installBaseUrl: "https://github.com/apps",
    apiRoot: "https://api.github.com",
    apiVersion: "2022-11-28",
    stateTtlSeconds: 600,
    privateKey: PEM,
  };
}

class MemoryTokenCache implements GitHubAppTokenCache {
  readonly data = new Map<string, CachedGitHubAppToken>();

  async read(key: string): Promise<CachedGitHubAppToken | null> {
    return this.data.get(key) ?? null;
  }

  async write(key: string, record: CachedGitHubAppToken): Promise<void> {
    this.data.set(key, record);
  }
}

interface ApiCall {
  url: string;
  authorization: string | null;
  redirect: string | undefined;
}

interface ApiResponse {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

async function rejection(promise: Promise<unknown>): Promise<GitHubRepositoryError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof GitHubRepositoryError);
    return error;
  }
  assert.fail("Expected a GitHubRepositoryError");
}

interface HarnessOptions {
  /** Supply a fake token service instead of the real Phase 4 service. */
  tokenService?: Pick<GitHubAppInstallationTokenService, "getInstallationToken">;
  apiFetch?: typeof fetch;
  mintResponse?: (mintNumber: number, now: number) => Record<string, unknown>;
  apiResponse?: (
    url: string,
    call: ApiCall,
    mintCount: number,
  ) => ApiResponse;
}

function validApiResponse(url: string): ApiResponse {
  if (/\/branches\//.test(url)) {
    return { body: { commit: { sha: COMMIT_SHA } } };
  }
  if (/\/git\/trees\//.test(url)) {
    return { body: { truncated: false, tree: [] } };
  }
  return { body: { size: 10 } };
}

function createHarness(options: HarnessOptions = {}) {
  let now = NOW;
  let mintCount = 0;
  const cache = new MemoryTokenCache();
  const apiCalls: ApiCall[] = [];
  const mintBodies: unknown[] = [];
  const tokenCalls: Array<{
    installationId: unknown;
    repositoryIds: unknown;
    permissions: unknown;
  }> = [];

  const tokenFetch: FakeFetchHandler = (_url, init) => {
    mintCount += 1;
    mintBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
    const tokenNumber = mintCount;
    return {
      body:
        options.mintResponse?.(tokenNumber, now) ?? {
          token: `ghs_minted_${tokenNumber}`,
          expires_at: new Date(now + ONE_HOUR_MS).toISOString(),
          expires_in: 3600,
          permissions: { contents: "read", metadata: "read" },
        },
    };
  };

  const config = appConfig();
  const realService = createGitHubAppInstallationTokenService({
    config,
    client: createGitHubAppInstallationTokenClient({
      config,
      fetcher: fakeFetch(tokenFetch),
      now: () => now,
      sleep: async () => undefined,
    }),
    cache,
    lock: new FakeRefreshLock(),
    cipher: createTokenCipher(randomBytes(32)),
    now: () => now,
    sleep: async () => undefined,
    onError: () => undefined,
  });

  const tokenService =
    options.tokenService ??
    {
      async getInstallationToken(installationId, repositoryIds, permissions) {
        tokenCalls.push({ installationId, repositoryIds, permissions });
        return realService.getInstallationToken(
          installationId,
          repositoryIds,
          permissions,
        );
      },
    };

  const defaultApiFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const call: ApiCall = {
      url: String(input),
      authorization: headers.get("authorization"),
      redirect: init?.redirect as string | undefined,
    };
    apiCalls.push(call);
    const response = options.apiResponse?.(call.url, call, mintCount) ??
      validApiResponse(call.url);
    return new Response(
      response.body === undefined ? null : JSON.stringify(response.body),
      {
        status: response.status ?? 200,
        headers: {
          "Content-Type": "application/json",
          ...response.headers,
        },
      },
    );
  };

  const installationFetch = createInstallationFetch({
    installationId: INSTALLATION_ID,
    repositoryId: REPOSITORY_ID,
    tokenService,
    fetcher: options.apiFetch ?? defaultApiFetch,
  });

  return {
    installationFetch,
    apiCalls,
    mintBodies,
    tokenCalls,
    cache,
    mintCount: () => mintCount,
    cacheKey: (scope: readonly (number | bigint)[] = [REPOSITORY_ID]) =>
      installationTokenCacheKey(APP_ID, INSTALLATION_ID, scope, {
        ...INGESTION_TOKEN_PERMISSIONS,
      }),
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
    now: () => now,
  };
}

test("installation requests reuse one cached token for every GitHub call", async () => {
  const h = createHarness();

  await checkGitHubIngestionLimits(
    "sample",
    "repo",
    "main",
    undefined,
    h.installationFetch,
  );

  assert.equal(h.mintCount(), 1);
  assert.equal(h.apiCalls.length, 3);
  assert.deepEqual(
    h.apiCalls.map((call) => call.authorization),
    ["Bearer ghs_minted_1", "Bearer ghs_minted_1", "Bearer ghs_minted_1"],
  );
  assert.ok(h.cache.data.has(h.cacheKey()));
});

test("a near-expiry token is renewed mid-ingestion without restarting the check", async () => {
  const h = createHarness({
    apiResponse: (url, call) => {
      const response = validApiResponse(url);
      // The branch request happens after the first token has been cached.
      // Advance the clock so that token is inside the five-minute refresh
      // window before the tree request.
      if (/\/branches\//.test(url)) h.advance(ONE_HOUR_MS - SKEW_MS + 1000);
      return { ...response, body: response.body };
    },
  });

  await checkGitHubIngestionLimits(
    "sample",
    "repo",
    "main",
    undefined,
    h.installationFetch,
  );

  assert.equal(h.mintCount(), 2);
  assert.deepEqual(
    h.apiCalls.map((call) => call.authorization),
    ["Bearer ghs_minted_1", "Bearer ghs_minted_1", "Bearer ghs_minted_2"],
  );
  assert.equal(h.apiCalls.length, 3, "the check completed in one pass");
});

test("token requests are repository-scoped and request only contents:read", async () => {
  const h = createHarness();

  await getGitHubJson(
    "https://api.github.com/repos/sample/repo",
    h.installationFetch,
  );

  assert.equal(h.tokenCalls.length, 1);
  assert.equal(String(h.tokenCalls[0].installationId), String(INSTALLATION_ID));
  assert.deepEqual(h.tokenCalls[0].repositoryIds, [Number(REPOSITORY_ID)]);
  assert.deepEqual(h.tokenCalls[0].permissions, { contents: "read" });
  assert.deepEqual(h.mintBodies[0], {
    repository_ids: [Number(REPOSITORY_ID)],
    permissions: { contents: "read" },
  });
});

test("installation requests never inherit the global GITHUB_TOKEN or caller credentials", async () => {
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "ghs_global_token";
  try {
    const h = createHarness();
    await getGitHubJson(
      "https://api.github.com/repos/sample/repo",
      h.installationFetch,
      "ghs_explicit_token",
    );

    assert.equal(h.apiCalls[0].authorization, "Bearer ghs_minted_1");
    assert.equal(
      h.apiCalls[0].authorization?.includes("ghs_global_token"),
      false,
    );
    assert.equal(h.apiCalls[0].authorization?.includes("ghs_explicit_token"), false);

    const withCallerHeader = createHarness();
    await withCallerHeader.installationFetch(
      "https://api.github.com/repos/sample/repo",
      { headers: { Authorization: "Bearer ghs_caller_token" } },
    );
    assert.equal(withCallerHeader.apiCalls[0].authorization, "Bearer ghs_minted_1");
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
});

test("installation credentials are pinned to api.github.com and redirects are disabled", async () => {
  const h = createHarness();

  await assert.rejects(
    h.installationFetch("https://evil.example.com/repos/sample/repo"),
    (error: unknown) =>
      error instanceof GitHubRepositoryError &&
      error.message.includes("non-GitHub URL"),
  );
  assert.equal(h.mintCount(), 0);

  const redirectHarness = createHarness({
    apiResponse: () => ({
      status: 302,
      body: {},
      headers: { Location: "https://evil.example.com/token" },
    }),
  });
  await assert.rejects(
    getGitHubJson(
      "https://api.github.com/repos/sample/repo",
      redirectHarness.installationFetch,
    ),
    GitHubRepositoryError,
  );
  assert.equal(redirectHarness.apiCalls[0].redirect, "error");
  assert.equal(
    redirectHarness.apiCalls.some((call) => call.url.includes("evil.example.com")),
    false,
  );
});

test("a 401 response is treated as permanent loss of authorization", async () => {
  const h = createHarness({
    apiResponse: () => ({ status: 401, body: { message: "Bad credentials" } }),
  });

  const error = await rejection(
    getGitHubJson(
      "https://api.github.com/repos/sample/repo",
      h.installationFetch,
    ),
  );
  assert.equal(error.code, "installation_access_denied");
  assert.equal(isPermanentGitHubAuthorizationError(error), true);
});

test("installation suspension is classified as a permanent failure", async () => {
  const suspended = new GitHubAppTokenError(
    "This installation is suspended.",
    "installation_suspended",
    403,
  );
  const h = createHarness({
    tokenService: {
      async getInstallationToken() {
        throw suspended;
      },
    },
  });

  const error = await rejection(
    h.installationFetch("https://api.github.com/repos/sample/repo"),
  );
  assert.equal(error.code, "installation_access_denied");
  assert.equal(isPermanentGitHubAuthorizationError(error), true);
  assert.equal(error.message.includes("ghs_"), false);
});

test("a 404 response is treated as removed repository access", async () => {
  const h = createHarness({
    apiResponse: () => ({ status: 404, body: { message: "Not Found" } }),
  });

  const error = await rejection(
    getGitHubJson(
      "https://api.github.com/repos/sample/repo",
      h.installationFetch,
    ),
  );
  assert.equal(error.code, "installation_access_lost");
  assert.equal(isPermanentGitHubAuthorizationError(error), true);
  assert.match(error.message, /no longer accessible/i);
});

test("rate limits and server errors remain temporary and retryable", async () => {
  const temporary: Array<{
    status: number;
    headers: Record<string, string>;
  }> = [
    { status: 429, headers: { "retry-after": "1" } },
    { status: 403, headers: { "x-ratelimit-remaining": "0" } },
    { status: 503, headers: {} },
  ];
  for (const response of temporary) {
    const h = createHarness({
      apiResponse: () => ({ ...response, body: { message: "Temporary" } }),
    });
    const error = await rejection(
      getGitHubJson(
        "https://api.github.com/repos/sample/repo",
        h.installationFetch,
      ),
    );
    assert.equal(error.code, "temporary");
    assert.equal(isPermanentGitHubAuthorizationError(error), false);
  }
});
