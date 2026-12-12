import assert from "node:assert/strict";
import type { Request, Response } from "express";
import test from "node:test";
import { createGitHubConnectionController } from "../controllers/githubConnection.js";
import { createGitHubConnectionService } from "../services/githubConnection.js";
import {
  GitHubOAuthError,
  verifyPkce,
  type GitHubTokenSet,
} from "../services/githubOAuthClient.js";
import { hashOAuthState } from "../services/githubOAuthRedis.js";
import { createTokenCipher } from "../services/tokenEncryption.js";
import {
  createFakeOAuthClient,
  FakeConnectionStore,
  FakeRefreshLock,
  FakeStateStore,
  makeConnectionRow,
  stateHashFor,
  testConfig,
  testKey,
} from "./githubOAuthTestHelpers.js";

interface Harness {
  service: ReturnType<typeof createGitHubConnectionService>;
  store: FakeConnectionStore;
  stateStore: FakeStateStore;
  lock: FakeRefreshLock;
  cipher: ReturnType<typeof createTokenCipher>;
  captured: {
    exchange: Array<{
      code: string;
      codeVerifier: string;
      redirectUri: string;
    }>;
    users: string[];
    refreshed: string[];
    revoked: string[];
  };
  errors: string[];
  setClock: (value: number) => void;
}

function harness(options: { clock?: number } = {}): Harness {
  let clock = options.clock ?? 1_000_000;
  const config = testConfig();
  const store = new FakeConnectionStore();
  const stateStore = new FakeStateStore(() => clock);
  const lock = new FakeRefreshLock();
  const cipher = createTokenCipher(testKey());
  const captured: Harness["captured"] = {
    exchange: [],
    users: [],
    refreshed: [],
    revoked: [],
  };
  const errors: string[] = [];
  const tokenSet = (): GitHubTokenSet => ({
    accessToken: "ghu_new-access",
    refreshToken: "ghr_new-refresh",
    accessTokenExpiresAt: new Date(clock + 8 * 60 * 60 * 1000),
    refreshTokenExpiresAt: new Date(clock + 180 * 24 * 60 * 60 * 1000),
  });
  const oauthClient = createFakeOAuthClient({
    exchange: async (input) => {
      captured.exchange.push(input);
      return tokenSet();
    },
    getUser: async (accessToken) => {
      captured.users.push(accessToken);
      return { id: 424242n, login: "hub-user" };
    },
    refresh: async (refreshToken) => {
      captured.refreshed.push(refreshToken);
      return tokenSet();
    },
    revoke: async (accessToken) => {
      captured.revoked.push(accessToken);
    },
  });

  return {
    service: createGitHubConnectionService({
      config,
      store,
      stateStore,
      oauthClient,
      cipher,
      lock,
      now: () => clock,
      sleep: async () => undefined,
      onError: (message) => errors.push(message),
    }),
    store,
    stateStore,
    lock,
    cipher,
    captured,
    errors,
    setClock: (value) => {
      clock = value;
    },
  };
}

test("successful connection consumes state, verifies PKCE, and stores encrypted credentials", async () => {
  const h = harness();
  const { authorizationUrl } = await h.service.startAuthorization("user-1");
  const params = new URL(authorizationUrl).searchParams;
  const state = params.get("state");
  const challenge = params.get("code_challenge");
  assert.ok(state);
  assert.ok(challenge);

  assert.equal(
    await h.service.completeAuthorization({ code: "the-code", state }),
    "connected",
  );

  assert.equal(h.stateStore.data.size, 0);
  assert.equal(h.captured.exchange.length, 1);
  assert.equal(h.captured.exchange[0].code, "the-code");
  assert.equal(h.captured.exchange[0].redirectUri, testConfig().callbackUrl);
  assert.ok(verifyPkce(h.captured.exchange[0].codeVerifier, challenge));
  assert.deepEqual(h.captured.users, ["ghu_new-access"]);

  const row = await h.store.findByUserId("user-1");
  assert.ok(row);
  assert.equal(row.githubUserId, 424242n);
  assert.equal(row.githubUsername, "hub-user");
  assert.equal(h.cipher.decrypt(row.accessTokenCiphertext), "ghu_new-access");
  assert.equal(h.cipher.decrypt(row.refreshTokenCiphertext), "ghr_new-refresh");

  const status = await h.service.getStatus("user-1");
  assert.equal(status.connected, true);
  assert.equal(status.username, "hub-user");
  assert.equal(JSON.stringify(status).includes("ghu_new-access"), false);
  assert.equal(JSON.stringify(status).includes("ghr_new-refresh"), false);
});

test("invalid, expired, and reused OAuth state never reaches the token exchange", async () => {
  const h = harness();
  assert.equal(
    await h.service.completeAuthorization({
      code: "code",
      state: "not-issued",
    }),
    "invalid_state",
  );
  assert.equal(h.captured.exchange.length, 0);

  const { authorizationUrl } = await h.service.startAuthorization("user-1");
  const state = new URL(authorizationUrl).searchParams.get("state");
  assert.ok(state);
  h.setClock(1_000_000 + 601_000);
  assert.equal(
    await h.service.completeAuthorization({ code: "code", state }),
    "invalid_state",
  );
  assert.equal(h.captured.exchange.length, 0);

  h.setClock(1_000_000);
  const secondUrl = new URL(
    (await h.service.startAuthorization("user-1")).authorizationUrl,
  );
  const reusableState = secondUrl.searchParams.get("state");
  assert.ok(reusableState);
  assert.equal(
    await h.service.completeAuthorization({
      code: "code",
      state: reusableState,
    }),
    "connected",
  );
  assert.equal(
    await h.service.completeAuthorization({
      code: "code",
      state: reusableState,
    }),
    "invalid_state",
  );
  assert.equal(h.captured.exchange.length, 1);
});

test("tampered PKCE challenge is rejected before token exchange", async () => {
  const h = harness();
  const state = "state-with-tampered-pkce";
  await h.stateStore.save(
    {
      userId: "user-1",
      stateHash: stateHashFor(state),
      codeVerifier: "original-verifier",
      codeChallenge: "wrong-challenge",
      redirectUri: testConfig().callbackUrl,
    },
    testConfig().stateTtlSeconds,
  );

  assert.equal(
    await h.service.completeAuthorization({ code: "code", state }),
    "failed",
  );
  assert.equal(h.captured.exchange.length, 0);
  assert.match(h.errors[0] ?? "", /PKCE/);
});

test("cancellation, GitHub errors, and missing codes consume state without exchanging", async () => {
  const h = harness();
  const cancelledState = "cancelled-state";
  const errorState = "github-error-state";
  const missingCodeState = "missing-code-state";
  for (const state of [cancelledState, errorState, missingCodeState]) {
    await h.stateStore.save(
      {
        userId: "user-1",
        stateHash: stateHashFor(state),
        codeVerifier: "original-verifier",
        codeChallenge: "unused",
        redirectUri: testConfig().callbackUrl,
      },
      testConfig().stateTtlSeconds,
    );
  }

  assert.equal(
    await h.service.completeAuthorization({
      code: "code",
      state: cancelledState,
      error: "access_denied",
    }),
    "cancelled",
  );
  assert.equal(h.stateStore.data.has(stateHashFor(cancelledState)), false);
  assert.equal(
    await h.service.completeAuthorization({
      code: "code",
      state: cancelledState,
      error: "access_denied",
    }),
    "invalid_state",
  );

  assert.equal(
    await h.service.completeAuthorization({
      code: "code",
      state: errorState,
      error: "server_error",
    }),
    "failed",
  );
  assert.equal(h.stateStore.data.has(stateHashFor(errorState)), false);

  assert.equal(
    await h.service.completeAuthorization({ state: missingCodeState }),
    "invalid_state",
  );
  assert.equal(h.stateStore.data.has(stateHashFor(missingCodeState)), false);
  assert.equal(h.captured.exchange.length, 0);
});

test("failed token exchange and failed identity lookup do not persist a connection", async () => {
  const exchangeFailure = harness();
  const failingClient = createFakeOAuthClient({
    exchange: async () => {
      throw new GitHubOAuthError("rejected", "token_exchange_failed", 400);
    },
  });
  const failingService = createGitHubConnectionService({
    config: testConfig(),
    store: exchangeFailure.store,
    stateStore: exchangeFailure.stateStore,
    oauthClient: failingClient,
    cipher: exchangeFailure.cipher,
  });
  await exchangeFailure.stateStore.save(
    {
      userId: "user-1",
      stateHash: hashOAuthState("code-failure-state"),
      codeVerifier: "valid-verifier",
      codeChallenge: "unused",
      redirectUri: testConfig().callbackUrl,
    },
    600,
  );
  assert.equal(
    await failingService.completeAuthorization({
      code: "code",
      state: "code-failure-state",
    }),
    "failed",
  );
  assert.equal(await exchangeFailure.store.findByUserId("user-1"), null);

  const identityFailure = harness();
  const identityState = "identity-failure-state";
  await identityFailure.stateStore.save(
    {
      userId: "user-1",
      stateHash: stateHashFor(identityState),
      codeVerifier: "valid-verifier",
      codeChallenge: "unused",
      redirectUri: testConfig().callbackUrl,
    },
    600,
  );
  const failingIdentityService = createGitHubConnectionService({
    config: testConfig(),
    store: identityFailure.store,
    stateStore: identityFailure.stateStore,
    oauthClient: createFakeOAuthClient({
      exchange: async () => ({
        accessToken: "ghu_access",
        refreshToken: "ghr_refresh",
        accessTokenExpiresAt: new Date(1_000_000 + 3_600_000),
        refreshTokenExpiresAt: new Date(1_000_000 + 100_000_000),
      }),
      getUser: async () => {
        throw new GitHubOAuthError("not found", "identity_unavailable", 502);
      },
    }),
    cipher: identityFailure.cipher,
  });
  assert.equal(
    await failingIdentityService.completeAuthorization({
      code: "code",
      state: identityState,
    }),
    "failed",
  );
  assert.equal(await identityFailure.store.findByUserId("user-1"), null);
});

test("the same GitHub identity cannot be linked to another RepoLens user", async () => {
  const h = harness();
  await h.store.upsertForUser("user-2", {
    githubUserId: 424242n,
    githubUsername: "existing-owner",
    accessTokenCiphertext: "other-access",
    refreshTokenCiphertext: "other-refresh",
    accessTokenExpiresAt: new Date(),
    refreshTokenExpiresAt: new Date(),
    status: "connected",
    connectedAt: new Date(),
  });

  const { authorizationUrl } = await h.service.startAuthorization("user-1");
  const state = new URL(authorizationUrl).searchParams.get("state");
  assert.ok(state);
  assert.equal(
    await h.service.completeAuthorization({ code: "code", state }),
    "failed",
  );
  assert.equal(await h.store.findByUserId("user-1"), null);
  assert.equal(
    (await h.store.findByUserId("user-2"))?.githubUsername,
    "existing-owner",
  );
});

test("disconnect revokes and removes only the initiating user's association", async () => {
  const store = new FakeConnectionStore([
    makeConnectionRow({
      id: "connection-a",
      userId: "user-a",
      githubUserId: 111n,
      githubUsername: "alice",
      accessTokenCiphertext: "placeholder-a",
    }),
    makeConnectionRow({
      id: "connection-b",
      userId: "user-b",
      githubUserId: 222n,
      githubUsername: "bob",
      accessTokenCiphertext: "placeholder-b",
    }),
  ]);
  const cipher = createTokenCipher(testKey());
  for (const [id, token] of [
    ["connection-a", "ghu_alice"],
    ["connection-b", "ghu_bob"],
  ] as const) {
    const row = store.rows.get(id);
    assert.ok(row);
    row.accessTokenCiphertext = cipher.encrypt(token);
  }
  const revoked: string[] = [];
  const service = createGitHubConnectionService({
    config: testConfig(),
    store,
    cipher,
    oauthClient: createFakeOAuthClient({
      revoke: async (token) => {
        revoked.push(token);
      },
    }),
    onError: () => undefined,
  });

  await service.disconnect("user-a");
  assert.equal(await store.findByUserId("user-a"), null);
  assert.ok(await store.findByUserId("user-b"));
  assert.deepEqual(store.deletedUserIds, ["user-a"]);
  assert.equal(revoked.length, 1);
});

test("disconnect succeeds when GitHub reports an already-revoked token", async () => {
  const cipher = createTokenCipher(testKey());
  const store = new FakeConnectionStore([
    makeConnectionRow({ accessTokenCiphertext: cipher.encrypt("ghu_revoked") }),
  ]);
  const service = createGitHubConnectionService({
    config: testConfig(),
    store,
    cipher,
    oauthClient: createFakeOAuthClient({
      revoke: async () => {
        throw new GitHubOAuthError("already revoked", "revocation_unavailable");
      },
    }),
    onError: () => undefined,
  });

  await service.disconnect("user-1");
  assert.equal(await store.findByUserId("user-1"), null);
});

class FakeResponse {
  statusCode = 200;
  body: unknown = null;
  location = "";
  ended = false;

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(body: unknown): this {
    this.body = body;
    return this;
  }

  redirect(code: number, url: string): this {
    this.statusCode = code;
    this.location = url;
    return this;
  }

  end(): this {
    this.ended = true;
    return this;
  }
}

function controllerHarness() {
  const calls = {
    start: [] as string[],
    complete: [] as unknown[],
    status: [] as string[],
    disconnect: [] as string[],
  };
  const controller = createGitHubConnectionController(
    {
      async startAuthorization(userId) {
        calls.start.push(userId);
        return { authorizationUrl: "https://github.com/login/oauth/authorize" };
      },
      async completeAuthorization(input) {
        calls.complete.push(input);
        if (input.error === "access_denied") return "cancelled";
        if (input.state === "bad") return "invalid_state";
        return "connected";
      },
      async getStatus(userId) {
        calls.status.push(userId);
        return {
          connected: false,
          status: null,
          username: null,
          connectedAt: null,
          accessTokenExpiresAt: null,
          installations: [],
        };
      },
      async disconnect(userId) {
        calls.disconnect.push(userId);
      },
      async getValidAccessToken() {
        return "unused";
      },
    },
    "http://127.0.0.1:5173",
  );
  const next = (error?: unknown) => {
    throw error ?? new Error("next called");
  };
  return { controller, calls, next };
}

test("unauthenticated connect, status, and disconnect requests are rejected", async () => {
  const { controller, calls, next } = controllerHarness();
  for (const handler of [
    controller.start,
    controller.status,
    controller.disconnect,
  ]) {
    const response = new FakeResponse();
    await handler(
      { session: {} } as unknown as Request,
      response as unknown as Response,
      next,
    );
    assert.equal(response.statusCode, 401);
  }
  assert.equal(calls.start.length, 0);
  assert.equal(calls.status.length, 0);
  assert.equal(calls.disconnect.length, 0);
});

test("connect returns the authorization URL to API clients instead of redirecting", async () => {
  const { controller, calls, next } = controllerHarness();
  const response = new FakeResponse();
  await controller.start(
    {
      session: { userId: "user-a" },
      get: (name: string) =>
        name === "accept" ? "application/json" : undefined,
    } as unknown as Request,
    response as unknown as Response,
    next,
  );
  assert.equal(response.statusCode, 200);
  assert.equal(response.location, "");
  assert.deepEqual(response.body, {
    authorizationUrl: "https://github.com/login/oauth/authorize",
  });
  assert.deepEqual(calls.start, ["user-a"]);
});

test("authenticated disconnect uses the session user and returns 204", async () => {
  const { controller, calls, next } = controllerHarness();
  const response = new FakeResponse();
  await controller.disconnect(
    { session: { userId: "user-a" } } as unknown as Request,
    response as unknown as Response,
    next,
  );
  assert.equal(response.statusCode, 204);
  assert.equal(response.ended, true);
  assert.deepEqual(calls.disconnect, ["user-a"]);
});

test("callback maps connection outcomes to frontend redirects", async () => {
  const { controller, calls, next } = controllerHarness();
  for (const [query, expected] of [
    [{ code: "code", state: "state" }, "connected"],
    [{ error: "access_denied" }, "cancelled"],
    [{ code: "code", state: "bad" }, "invalid"],
  ] as const) {
    const response = new FakeResponse();
    await controller.callback(
      { query } as unknown as Request,
      response as unknown as Response,
      next,
    );
    assert.equal(
      response.location,
      `http://127.0.0.1:5173/settings?github=${expected}`,
    );
  }
  assert.equal(calls.complete.length, 3);
});

test("a valid access token is reused without refreshing", async () => {
  const h = harness();
  await h.store.upsertForUser("user-1", {
    githubUserId: 424242n,
    githubUsername: "hub-user",
    accessTokenCiphertext: h.cipher.encrypt("ghu_current"),
    refreshTokenCiphertext: h.cipher.encrypt("ghr_current"),
    accessTokenExpiresAt: new Date(1_000_000 + 3_600_000),
    refreshTokenExpiresAt: new Date(1_000_000 + 100_000_000),
    status: "connected",
    connectedAt: new Date(1_000_000),
  });

  assert.equal(await h.service.getValidAccessToken("user-1"), "ghu_current");
  assert.equal(h.captured.refreshed.length, 0);
  assert.equal(h.lock.acquireCalls, 0);
});

test("expired access token is refreshed with rotation and serialized by a lock", async () => {
  const h = harness();
  await h.store.upsertForUser("user-1", {
    githubUserId: 424242n,
    githubUsername: "hub-user",
    accessTokenCiphertext: h.cipher.encrypt("ghu_expired"),
    refreshTokenCiphertext: h.cipher.encrypt("ghr_original"),
    accessTokenExpiresAt: new Date(1_000_000 - 1_000),
    refreshTokenExpiresAt: new Date(1_000_000 + 100_000_000),
    status: "connected",
    connectedAt: new Date(1_000_000),
  });

  const accessToken = await h.service.getValidAccessToken("user-1");
  assert.equal(accessToken, "ghu_new-access");
  assert.deepEqual(h.captured.refreshed, ["ghr_original"]);
  assert.equal(h.lock.acquireCalls, 1);
  assert.equal(h.lock.releaseCalls, 1);

  const row = await h.store.findByUserId("user-1");
  assert.ok(row);
  assert.equal(h.cipher.decrypt(row.accessTokenCiphertext), "ghu_new-access");
  assert.equal(h.cipher.decrypt(row.refreshTokenCiphertext), "ghr_new-refresh");
  assert.equal(
    row.accessTokenExpiresAt.getTime(),
    1_000_000 + 8 * 60 * 60 * 1000,
  );
});

test("a contended refresh re-reads the rotated token instead of refreshing twice", async () => {
  const h = harness();
  await h.store.upsertForUser("user-1", {
    githubUserId: 424242n,
    githubUsername: "hub-user",
    accessTokenCiphertext: h.cipher.encrypt("ghu_expired"),
    refreshTokenCiphertext: h.cipher.encrypt("ghr_original"),
    accessTokenExpiresAt: new Date(1_000_000 - 1_000),
    refreshTokenExpiresAt: new Date(1_000_000 + 100_000_000),
    status: "connected",
    connectedAt: new Date(1_000_000),
  });
  h.lock.forceContended = true;

  const service = createGitHubConnectionService({
    config: testConfig(),
    store: h.store,
    cipher: h.cipher,
    lock: h.lock,
    oauthClient: createFakeOAuthClient({
      refresh: async () => {
        throw new Error("Must not refresh while contended");
      },
    }),
    now: () => 1_000_000,
    sleep: async () => {
      const row = await h.store.findByUserId("user-1");
      assert.ok(row);
      await h.store.updateTokens(row.id, {
        accessTokenCiphertext: h.cipher.encrypt("ghu_rotated_by_other_request"),
        refreshTokenCiphertext: h.cipher.encrypt("ghr_rotated"),
        accessTokenExpiresAt: new Date(1_000_000 + 3_600_000),
        refreshTokenExpiresAt: new Date(1_000_000 + 100_000_000),
        status: "connected",
      });
    },
  });

  assert.equal(
    await service.getValidAccessToken("user-1"),
    "ghu_rotated_by_other_request",
  );
  assert.equal(h.captured.refreshed.length, 0);
  assert.equal(h.lock.acquireCalls, 1);
});

test("expired and revoked refresh tokens mark the connection as needing reconnection", async () => {
  const expired = harness();
  await expired.store.upsertForUser("user-1", {
    githubUserId: 424242n,
    githubUsername: "hub-user",
    accessTokenCiphertext: expired.cipher.encrypt("ghu_expired"),
    refreshTokenCiphertext: expired.cipher.encrypt("ghr_expired"),
    accessTokenExpiresAt: new Date(1_000_000 - 1_000),
    refreshTokenExpiresAt: new Date(1_000_000 - 1_000),
    status: "connected",
    connectedAt: new Date(1_000_000),
  });
  await assert.rejects(
    expired.service.getValidAccessToken("user-1"),
    (error: unknown) =>
      error instanceof GitHubOAuthError &&
      error.code === "reconnection_required",
  );
  assert.equal(expired.captured.refreshed.length, 0);
  assert.equal(
    (await expired.service.getStatus("user-1")).status,
    "reconnection_required",
  );

  const revoked = harness();
  await revoked.store.upsertForUser("user-1", {
    githubUserId: 424242n,
    githubUsername: "hub-user",
    accessTokenCiphertext: revoked.cipher.encrypt("ghu_expired"),
    refreshTokenCiphertext: revoked.cipher.encrypt("ghr_revoked"),
    accessTokenExpiresAt: new Date(1_000_000 - 1_000),
    refreshTokenExpiresAt: new Date(1_000_000 + 100_000_000),
    status: "connected",
    connectedAt: new Date(1_000_000),
  });
  const revokedService = createGitHubConnectionService({
    config: testConfig(),
    store: revoked.store,
    cipher: revoked.cipher,
    lock: revoked.lock,
    oauthClient: createFakeOAuthClient({
      refresh: async () => {
        throw new GitHubOAuthError("revoked", "refresh_token_expired", 401);
      },
    }),
    now: () => 1_000_000,
    onError: () => undefined,
  });
  await assert.rejects(
    revokedService.getValidAccessToken("user-1"),
    (error: unknown) =>
      error instanceof GitHubOAuthError &&
      error.code === "reconnection_required",
  );
  assert.equal(
    (await revokedService.getStatus("user-1")).status,
    "reconnection_required",
  );
  assert.equal(revoked.lock.releaseCalls, 1);
});

test("connection status never exposes credentials and rejects another user's access", async () => {
  const h = harness();
  await h.store.upsertForUser("user-a", {
    githubUserId: 424242n,
    githubUsername: "alice",
    accessTokenCiphertext: h.cipher.encrypt("ghu_alice"),
    refreshTokenCiphertext: h.cipher.encrypt("ghr_alice"),
    accessTokenExpiresAt: new Date(1_000_000 + 100_000),
    refreshTokenExpiresAt: new Date(1_000_000 + 100_000_000),
    status: "connected",
    connectedAt: new Date(1_000_000),
  });

  const status = await h.service.getStatus("user-a");
  assert.equal(status.username, "alice");
  assert.equal(JSON.stringify(status).includes("ghu_alice"), false);
  assert.equal(JSON.stringify(status).includes("ghr_alice"), false);
  assert.equal((await h.service.getStatus("user-b")).connected, false);
  await assert.rejects(
    h.service.getValidAccessToken("user-b"),
    (error: unknown) =>
      error instanceof GitHubOAuthError && error.code === "connection_required",
  );
});

test("GitHub token expiries come from the token response, not hardcoded values", async () => {
  const h = harness();
  await h.store.upsertForUser("user-1", {
    githubUserId: 424242n,
    githubUsername: "hub-user",
    accessTokenCiphertext: h.cipher.encrypt("ghu_expired"),
    refreshTokenCiphertext: h.cipher.encrypt("ghr_original"),
    accessTokenExpiresAt: new Date(1_000_000 - 1_000),
    refreshTokenExpiresAt: new Date(1_000_000 + 100_000_000),
    status: "connected",
    connectedAt: new Date(1_000_000),
  });

  const customTokens: GitHubTokenSet = {
    accessToken: "ghu_custom",
    refreshToken: "ghr_custom",
    accessTokenExpiresAt: new Date(1_000_000 + 42_000),
    refreshTokenExpiresAt: new Date(1_000_000 + 99_000),
  };
  const service = createGitHubConnectionService({
    config: testConfig(),
    store: h.store,
    cipher: h.cipher,
    lock: h.lock,
    oauthClient: createFakeOAuthClient({
      refresh: async () => customTokens,
    }),
    now: () => 1_000_000,
  });

  assert.equal(await service.getValidAccessToken("user-1"), "ghu_custom");
  const row = await h.store.findByUserId("user-1");
  assert.equal(row?.accessTokenExpiresAt.getTime(), 1_000_000 + 42_000);
  assert.equal(row?.refreshTokenExpiresAt.getTime(), 1_000_000 + 99_000);
});
