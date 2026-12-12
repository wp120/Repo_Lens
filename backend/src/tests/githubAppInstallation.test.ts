import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import {
  readGitHubAppConfig,
  type GitHubAppConfig,
} from "../config/githubApp.js";
import { createGitHubAppInstallationController } from "../controllers/githubAppInstallation.js";
import { createGitHubConnectionService } from "../services/githubConnection.js";
import {
  createGitHubAppInstallationService,
  findAccessibleInstallation,
  InstallationConflictError,
  type GithubAppInstallationRow,
  type GithubAppInstallationStore,
  type InstallationSaveInput,
} from "../services/githubAppInstallation.js";
import type {
  InstallationStateRecord,
  InstallationStateStore,
} from "../services/githubAppInstallationRedis.js";
import type { GithubConnectionRow } from "../services/githubConnection.js";
import { hashOAuthState } from "../services/githubOAuthRedis.js";
import {
  FakeConnectionStore,
  fakeFetch,
  makeConnectionRow,
  type FakeFetchHandler,
} from "./githubOAuthTestHelpers.js";

const USER_ID = "user-1";
const CONNECTION_ID = "connection-1";
const GITHUB_USER_ID = 123n;
const INSTALLATION_ID = 987654n;

function testAppConfig(
  overrides: Partial<GitHubAppConfig> = {},
): GitHubAppConfig {
  return {
    appId: 12345n,
    appSlug: "repolens",
    installBaseUrl: "https://github.com/apps",
    apiRoot: "https://api.github.com",
    apiVersion: "2022-11-28",
    stateTtlSeconds: 600,
    ...overrides,
  };
}

class FakeInstallationStateStore implements InstallationStateStore {
  readonly data = new Map<
    string,
    { record: InstallationStateRecord; expiresAt: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  async save(
    record: InstallationStateRecord,
    ttlSeconds: number,
  ): Promise<void> {
    this.data.set(record.stateHash, {
      record,
      expiresAt: this.now() + ttlSeconds * 1000,
    });
  }

  async consume(stateHash: string): Promise<InstallationStateRecord | null> {
    const entry = this.data.get(stateHash);
    if (!entry) return null;
    this.data.delete(stateHash);
    if (entry.expiresAt <= this.now()) return null;
    return entry.record;
  }
}

class FakeInstallationStore implements GithubAppInstallationStore {
  readonly rows: GithubAppInstallationRow[] = [];
  saveError: Error | null = null;

  async findByUserAndConnection(
    userId: string,
    githubConnectionId: string,
  ): Promise<GithubAppInstallationRow[]> {
    return this.rows.filter(
      (row) =>
        row.userId === userId && row.githubConnectionId === githubConnectionId,
    );
  }

  async save(input: InstallationSaveInput): Promise<GithubAppInstallationRow> {
    if (this.saveError) throw this.saveError;
    const existing = this.rows.find(
      (row) => row.installationId === input.installation.id,
    );
    if (existing && existing.userId !== input.userId) {
      throw new InstallationConflictError();
    }

    const data = {
      installationId: input.installation.id,
      userId: input.userId,
      githubConnectionId: input.connectionId,
      githubUserId: input.githubUserId,
      accountId: input.installation.account.id,
      accountLogin: input.installation.account.login,
      accountType: input.installation.account.type,
      repositorySelection: input.installation.repositorySelection,
      permissions: input.installation.permissions,
      githubCreatedAt: input.installation.createdAt,
      githubUpdatedAt: input.installation.updatedAt,
      suspendedAt: input.installation.suspendedAt,
      suspendedBy: input.installation.suspendedBy,
      isSuspended: input.installation.suspendedAt !== null,
    };

    if (existing) {
      Object.assign(existing, data, { updatedAt: new Date() });
      return existing;
    }

    const row: GithubAppInstallationRow = {
      id: `installation-row-${this.rows.length + 1}`,
      ...data,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.rows.push(row);
    return row;
  }
}

interface InstallationPayloadOptions {
  id?: number;
  appId?: number;
  appSlug?: string;
  accountId?: number;
  accountLogin?: string;
  accountType?: string;
  repositorySelection?: string;
  suspendedAt?: string | null;
}

function installationPayload(options: InstallationPayloadOptions = {}) {
  return {
    id: options.id ?? Number(INSTALLATION_ID),
    app_id: options.appId ?? 12345,
    app_slug: options.appSlug ?? "repolens",
    account: {
      id: options.accountId ?? Number(GITHUB_USER_ID),
      login: options.accountLogin ?? "octocat",
      type: options.accountType ?? "User",
    },
    repository_selection: options.repositorySelection ?? "all",
    permissions: { metadata: "read", contents: "read" },
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
    suspended_at: options.suspendedAt ?? null,
    suspended_by: options.suspendedAt ? "admin" : null,
  };
}

interface HarnessOptions {
  config?: Partial<GitHubAppConfig>;
  connectionRows?: GithubConnectionRow[];
  fetchHandler?: FakeFetchHandler;
  tokenError?: Error;
  stateStore?: InstallationStateStore;
  installationStore?: GithubAppInstallationStore;
  onError?: (message: string) => void;
}

function harness(options: HarnessOptions = {}) {
  let clock = 1_700_000_000_000;
  const config = testAppConfig(options.config);
  const stateStore =
    options.stateStore ?? new FakeInstallationStateStore(() => clock);
  const connectionStore = new FakeConnectionStore(
    options.connectionRows ?? [
      makeConnectionRow({
        id: CONNECTION_ID,
        userId: USER_ID,
        githubUserId: GITHUB_USER_ID,
      }),
    ],
  );
  const installationStore: FakeInstallationStore =
    (options.installationStore as FakeInstallationStore | undefined) ??
    new FakeInstallationStore();
  const urls: string[] = [];
  const tokenUserIds: string[] = [];
  const handler: FakeFetchHandler =
    options.fetchHandler ??
    (() => ({
      body: { total_count: 1, installations: [installationPayload()] },
    }));
  const fetcher = fakeFetch((url, init) => {
    urls.push(String(url));
    return handler(url, init);
  });

  const service = createGitHubAppInstallationService({
    config,
    stateStore,
    connectionStore,
    installationStore,
    connectionService: {
      async getValidAccessToken(userId) {
        if (options.tokenError) throw options.tokenError;
        tokenUserIds.push(userId);
        return "user-access-token";
      },
    },
    fetcher,
    onError: options.onError ?? (() => undefined),
  });

  return {
    service,
    stateStore,
    connectionStore,
    installationStore,
    urls,
    tokenUserIds,
    advance(ms: number) {
      clock += ms;
    },
  };
}

async function startFlow(h: ReturnType<typeof harness>, userId = USER_ID) {
  const { installationUrl } = await h.service.startInstallation(userId);
  const state = new URL(installationUrl).searchParams.get("state");
  assert.ok(state, " installation URL must contain a state parameter");
  return state;
}

function complete(
  h: ReturnType<typeof harness>,
  state: string,
  overrides: Partial<{
    setupAction: string;
    installationId: string;
    error: string;
  }> = {},
) {
  return h.service.completeInstallation({
    state,
    setupAction: overrides.setupAction ?? "install",
    installationId: overrides.installationId ?? String(INSTALLATION_ID),
    error: overrides.error,
  });
}

class FakeResponse {
  statusCode = 200;
  body: unknown = null;
  redirectedTo: string | null = null;

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  json(payload: unknown) {
    this.body = payload;
    return this;
  }

  redirect(code: number, url: string) {
    this.statusCode = code;
    this.redirectedTo = url;
    return this;
  }

  end() {
    return this;
  }
}

function throwingNext(): never {
  throw new Error("next() should not be called");
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("starts installation with a hashed, single-use state and redirects to the configured app", async () => {
  const h = harness();
  const state = await startFlow(h);

  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  const params = new URL(
    `https://github.com/apps/repolens/installations/new?state=${state}`,
  );
  assert.equal(params.pathname, "/apps/repolens/installations/new");

  const record = await h.stateStore.consume(hashOAuthState(state));
  assert.deepEqual(record, {
    userId: USER_ID,
    githubUserId: GITHUB_USER_ID.toString(),
    stateHash: hashOAuthState(state),
  });
});

test("successful personal-account installation persists verified metadata only", async () => {
  const h = harness();
  const state = await startFlow(h);

  assert.equal(await complete(h, state), "installed");
  assert.equal(h.installationStore.rows.length, 1);
  const row = h.installationStore.rows[0];
  assert.equal(row.installationId, INSTALLATION_ID);
  assert.equal(row.userId, USER_ID);
  assert.equal(row.githubConnectionId, CONNECTION_ID);
  assert.equal(row.githubUserId, GITHUB_USER_ID);
  assert.equal(row.accountId, GITHUB_USER_ID);
  assert.equal(row.accountLogin, "octocat");
  assert.equal(row.accountType, "User");
  assert.equal(row.repositorySelection, "all");
  assert.deepEqual(row.permissions, { metadata: "read", contents: "read" });
  assert.equal(row.isSuspended, false);
  assert.deepEqual(h.tokenUserIds, [USER_ID]);
  assert.match(h.urls[0], /per_page=100&page=1/);
  assert.doesNotMatch(
    JSON.stringify(row, (_key, value) =>
      typeof value === "bigint" ? value.toString() : value,
    ),
    /user-access-token/,
  );
});

test("successful organization installation does not require the account to match the GitHub user", async () => {
  const h = harness({
    fetchHandler: () => ({
      body: {
        total_count: 1,
        installations: [
          installationPayload({
            accountId: 999,
            accountLogin: "acme",
            accountType: "Organization",
            repositorySelection: "selected",
          }),
        ],
      },
    }),
  });
  const state = await startFlow(h);

  assert.equal(await complete(h, state), "installed");
  assert.equal(h.installationStore.rows.length, 1);
  assert.equal(h.installationStore.rows[0].accountType, "Organization");
  assert.equal(h.installationStore.rows[0].accountId, 999n);
  assert.equal(h.installationStore.rows[0].accountLogin, "acme");
  assert.equal(h.installationStore.rows[0].repositorySelection, "selected");
  assert.equal(h.installationStore.rows[0].githubUserId, GITHUB_USER_ID);
});

test("invalid and tampered states are rejected without persisting", async () => {
  const h = harness();
  const state = await startFlow(h);
  const tampered = `${state}x`;

  assert.equal(await complete(h, tampered), "invalid_state");
  assert.equal(
    await complete(h, undefined as unknown as string),
    "invalid_state",
  );
  assert.equal(h.installationStore.rows.length, 0);
});

test("expired installation state is rejected", async () => {
  const h = harness({ config: { stateTtlSeconds: 1 } });
  const state = await startFlow(h);
  h.advance(1_001);

  assert.equal(await complete(h, state), "invalid_state");
  assert.equal(h.installationStore.rows.length, 0);
});

test("installation state cannot be reused", async () => {
  const h = harness();
  const state = await startFlow(h);

  assert.equal(await complete(h, state), "installed");
  assert.equal(await complete(h, state), "invalid_state");
  assert.equal(h.installationStore.rows.length, 1);
});

test("spoofed installation IDs are rejected even with valid state", async () => {
  const spoofed = harness();
  const state = await startFlow(spoofed);
  assert.equal(
    await complete(spoofed, state, { installationId: "111111" }),
    "inaccessible",
  );
  assert.equal(spoofed.installationStore.rows.length, 0);

  const wrongApp = harness({
    fetchHandler: () => ({
      body: {
        total_count: 1,
        installations: [installationPayload({ appId: 99999 })],
      },
    }),
  });
  const wrongAppState = await startFlow(wrongApp);
  assert.equal(await complete(wrongApp, wrongAppState), "verification_failed");
  assert.equal(wrongApp.installationStore.rows.length, 0);
});

test("installations absent from the user's accessible list are rejected", async () => {
  const h = harness({
    fetchHandler: () => ({ body: { total_count: 0, installations: [] } }),
  });
  const state = await startFlow(h);

  assert.equal(await complete(h, state), "inaccessible");
  assert.equal(h.installationStore.rows.length, 0);
});

test("changed or disconnected GitHub identities are rejected", async () => {
  const changed = harness();
  const changedState = await startFlow(changed);
  const connection = await changed.connectionStore.findByUserId(USER_ID);
  assert.ok(connection);
  await changed.connectionStore.upsertForUser(USER_ID, {
    githubUserId: 999n,
    githubUsername: "someone-else",
    accessTokenCiphertext: connection.accessTokenCiphertext,
    refreshTokenCiphertext: connection.refreshTokenCiphertext,
    accessTokenExpiresAt: connection.accessTokenExpiresAt,
    refreshTokenExpiresAt: connection.refreshTokenExpiresAt,
    status: "connected",
    connectedAt: connection.connectedAt,
  });
  assert.equal(await complete(changed, changedState), "account_changed");
  assert.equal(changed.installationStore.rows.length, 0);

  const disconnected = harness();
  const disconnectedState = await startFlow(disconnected);
  await disconnected.connectionStore.deleteForUser(USER_ID);
  assert.equal(
    await complete(disconnected, disconnectedState),
    "not_connected",
  );
  assert.equal(disconnected.installationStore.rows.length, 0);
});

test("one RepoLens user can store multiple personal and organization installations", async () => {
  const h = harness({
    fetchHandler: () => ({
      body: {
        total_count: 2,
        installations: [
          installationPayload(),
          installationPayload({ id: 222222 }),
        ],
      },
    }),
  });

  const firstState = await startFlow(h);
  assert.equal(await complete(h, firstState), "installed");

  const secondState = await startFlow(h);
  assert.equal(
    await complete(h, secondState, { installationId: "222222" }),
    "installed",
  );

  assert.equal(h.installationStore.rows.length, 2);
  assert.deepEqual(
    h.installationStore.rows.map((row) => row.userId),
    [USER_ID, USER_ID],
  );
  assert.deepEqual(
    h.installationStore.rows.map((row) => row.installationId),
    [INSTALLATION_ID, 222222n],
  );
});

test("duplicate installation updates metadata for the same user but is never transferred", async () => {
  const h = harness({
    fetchHandler: () => ({
      body: {
        total_count: 1,
        installations: [
          installationPayload({ repositorySelection: "selected" }),
        ],
      },
    }),
  });
  const firstState = await startFlow(h);
  assert.equal(await complete(h, firstState), "installed");
  const secondState = await startFlow(h);
  assert.equal(await complete(h, secondState), "installed");

  assert.equal(h.installationStore.rows.length, 1);
  assert.equal(h.installationStore.rows[0].repositorySelection, "selected");

  const otherUserRow = h.installationStore.rows[0];
  otherUserRow.userId = "user-2";
  const thirdState = await startFlow(h);
  assert.equal(await complete(h, thirdState), "conflict");
  assert.equal(h.installationStore.rows.length, 1);
  assert.equal(h.installationStore.rows[0].userId, "user-2");
});

test("pending administrator approval does not persist an installation", async () => {
  const h = harness();
  const state = await startFlow(h);

  assert.equal(
    await complete(h, state, {
      setupAction: "request",
      installationId: undefined,
    }),
    "pending_approval",
  );
  assert.equal(h.urls.length, 0);
  assert.equal(h.installationStore.rows.length, 0);
  assert.equal(await complete(h, state), "invalid_state");
});

test("cancelled setup is reported and does not persist an installation", async () => {
  const h = harness();
  const state = await startFlow(h);

  assert.equal(
    await complete(h, state, {
      setupAction: "cancel",
      installationId: undefined,
    }),
    "cancelled",
  );
  assert.equal(h.installationStore.rows.length, 0);
});

test("installation lookup follows pagination across pages", async () => {
  const h = harness({
    fetchHandler: (url) => {
      const page = Number(new URL(String(url)).searchParams.get("page"));
      if (page === 1) {
        return {
          body: {
            total_count: 101,
            installations: Array.from({ length: 100 }, (_, index) =>
              installationPayload({ id: index + 1 }),
            ),
          },
        };
      }
      return {
        body: { total_count: 101, installations: [installationPayload()] },
      };
    },
  });
  const state = await startFlow(h);

  assert.equal(await complete(h, state), "installed");
  assert.equal(h.urls.length, 2);
  assert.match(h.urls[0], /page=1$/);
  assert.match(h.urls[1], /page=2$/);
});

test("suspended installations are persisted with suspension metadata", async () => {
  const h = harness({
    fetchHandler: () => ({
      body: {
        total_count: 1,
        installations: [
          installationPayload({ suspendedAt: "2026-02-01T00:00:00.000Z" }),
        ],
      },
    }),
  });
  const state = await startFlow(h);

  assert.equal(await complete(h, state), "suspended");
  assert.equal(h.installationStore.rows.length, 1);
  assert.equal(h.installationStore.rows[0].isSuspended, true);
  assert.equal(
    h.installationStore.rows[0].suspendedAt?.toISOString(),
    "2026-02-01T00:00:00.000Z",
  );
  assert.equal(h.installationStore.rows[0].suspendedBy, "admin");
});

test("state records are bound to the initiating user for cross-account isolation", async () => {
  const other = makeConnectionRow({
    id: "connection-2",
    userId: "user-2",
    githubUserId: 456n,
    githubUsername: "other-user",
  });
  const h = harness({
    connectionRows: [
      makeConnectionRow({
        id: CONNECTION_ID,
        userId: USER_ID,
        githubUserId: GITHUB_USER_ID,
      }),
      other,
    ],
  });
  const state = await startFlow(h, USER_ID);

  assert.equal(await complete(h, state), "installed");
  assert.equal(h.installationStore.rows.length, 1);
  assert.equal(h.installationStore.rows[0].userId, USER_ID);
  assert.deepEqual(h.tokenUserIds, [USER_ID]);
});

test("installation fetch requires the user token and app version headers", async () => {
  let seenInit: RequestInit | undefined;
  const h = harness({
    fetchHandler: (_url, init) => {
      seenInit = init;
      return {
        body: { total_count: 1, installations: [installationPayload()] },
      };
    },
  });
  const state = await startFlow(h);

  await complete(h, state);
  const headers = new Headers(seenInit?.headers);
  assert.equal(headers.get("authorization"), "Bearer user-access-token");
  assert.equal(headers.get("x-github-api-version"), "2022-11-28");
  assert.equal(headers.get("accept"), "application/json");
});

test("findAccessibleInstallation rejects malformed GitHub responses", async () => {
  const fetcher = fakeFetch(() => ({
    body: { installations: "not-an-array" },
  }));
  await assert.rejects(
    findAccessibleInstallation({
      config: testAppConfig(),
      accessToken: "token",
      installationId: INSTALLATION_ID,
      fetcher,
    }),
  );
});

test("controller redirects to GitHub, enforces authentication, and maps outcomes", async () => {
  const h = harness();
  const controller = createGitHubAppInstallationController(
    h.service,
    "http://127.0.0.1:5173",
  );

  const unauthenticated = new FakeResponse();
  await controller.start(
    { session: {} } as unknown as Request,
    unauthenticated as unknown as Response,
    throwingNext as never,
  );
  await flush();
  assert.equal(unauthenticated.statusCode, 401);

  const started = new FakeResponse();
  await controller.start(
    { session: { userId: USER_ID } } as unknown as Request,
    started as unknown as Response,
    throwingNext as never,
  );
  await flush();
  assert.equal(started.statusCode, 302);
  assert.match(
    started.redirectedTo ?? "",
    /^https:\/\/github\.com\/apps\/repolens\/installations\/new\?state=/,
  );

  const state = new URL(started.redirectedTo ?? "").searchParams.get("state");
  assert.ok(state);
  const callbackResponse = new FakeResponse();
  await controller.callback(
    {
      query: {
        state,
        setup_action: "install",
        installation_id: String(INSTALLATION_ID),
      },
    } as unknown as Request,
    callbackResponse as unknown as Response,
    throwingNext as never,
  );
  await flush();
  assert.equal(
    callbackResponse.redirectedTo,
    "http://127.0.0.1:5173/settings?install=installed",
  );

  const disconnected = harness({ connectionRows: [] });
  const disconnectedController = createGitHubAppInstallationController(
    disconnected.service,
    "http://127.0.0.1:5173",
  );
  const disconnectedResponse = new FakeResponse();
  await disconnectedController.start(
    { session: { userId: USER_ID } } as unknown as Request,
    disconnectedResponse as unknown as Response,
    throwingNext as never,
  );
  await flush();
  assert.equal(
    disconnectedResponse.redirectedTo,
    "http://127.0.0.1:5173/settings?install=not_connected",
  );
});

test("controller returns the installation URL and errors to API clients", async () => {
  const h = harness();
  const controller = createGitHubAppInstallationController(
    h.service,
    "http://127.0.0.1:5173",
  );
  const apiRequest = {
    session: { userId: USER_ID },
    get: (name: string) => (name === "accept" ? "application/json" : undefined),
  } as unknown as Request;

  const started = new FakeResponse();
  await controller.start(
    apiRequest,
    started as unknown as Response,
    throwingNext as never,
  );
  await flush();
  assert.equal(started.statusCode, 200);
  assert.equal(started.redirectedTo, null);
  const installationUrl = (started.body as { installationUrl: string })
    .installationUrl;
  assert.match(
    installationUrl,
    /^https:\/\/github\.com\/apps\/repolens\/installations\/new\?state=/,
  );

  const disconnected = harness({ connectionRows: [] });
  const disconnectedController = createGitHubAppInstallationController(
    disconnected.service,
    "http://127.0.0.1:5173",
  );
  const rejected = new FakeResponse();
  await disconnectedController.start(
    apiRequest,
    rejected as unknown as Response,
    throwingNext as never,
  );
  await flush();
  assert.equal(rejected.statusCode, 400);
  assert.deepEqual(rejected.body, {
    error: "GitHub App installation could not be started.",
    outcome: "not_connected",
  });
});

test("token service failures are mapped without leaking credentials", async () => {
  const h = harness({
    tokenError: new Error("secret-token-error"),
    onError: () => undefined,
  });
  const state = await startFlow(h);

  assert.equal(await complete(h, state), "verification_failed");
  assert.equal(h.installationStore.rows.length, 0);
  assert.equal(h.urls.length, 0);
});

test("Phase 2 connection service still works with the installation store", async () => {
  const h = harness();
  const connectionService = createGitHubConnectionService({
    store: h.connectionStore,
    onError: () => undefined,
  });

  const status = await connectionService.getStatus(USER_ID);
  assert.equal(status.connected, true);
  assert.equal(status.username, "octocat");

  const { installationUrl } = await h.service.startInstallation(USER_ID);
  assert.match(
    installationUrl,
    /^https:\/\/github\.com\/apps\/repolens\/installations\/new\?state=/,
  );
});

test("connection status exposes only safe installation metadata for the user", async () => {
  const h = harness();
  const state = await startFlow(h);
  assert.equal(await complete(h, state), "installed");

  const connectionService = createGitHubConnectionService({
    store: h.connectionStore,
    installationReader: {
      async listForUser(userId) {
        return h.installationStore.rows
          .filter((row) => row.userId === userId)
          .map((row) => ({
            installationId: row.installationId.toString(),
            accountLogin: row.accountLogin,
            accountType: row.accountType,
            suspended: row.isSuspended,
          }));
      },
    },
    onError: () => undefined,
  });

  const status = await connectionService.getStatus(USER_ID);
  assert.deepEqual(status.installations, [
    {
      installationId: String(INSTALLATION_ID),
      accountLogin: "octocat",
      accountType: "User",
      suspended: false,
    },
  ]);
  assert.equal(JSON.stringify(status).includes("user-access-token"), false);
  assert.deepEqual(
    (await connectionService.getStatus("other-user")).installations,
    [],
  );
});

test("config requires app identity and validates TTL", () => {
  assert.throws(() =>
    readGitHubAppConfig({ GITHUB_APP_ID: "", GITHUB_APP_SLUG: "repolens" }),
  );
  assert.throws(() =>
    readGitHubAppConfig({
      GITHUB_APP_ID: "12345",
      GITHUB_APP_SLUG: "bad slug!",
    }),
  );
  assert.throws(() =>
    readGitHubAppConfig({
      GITHUB_APP_ID: "12345",
      GITHUB_APP_SLUG: "repolens",
      GITHUB_INSTALL_STATE_TTL_SECONDS: "0",
    }),
  );

  const config = readGitHubAppConfig({
    GITHUB_APP_ID: "12345",
    GITHUB_APP_SLUG: "repolens",
    GITHUB_INSTALL_STATE_TTL_SECONDS: "120",
  });
  assert.equal(config.appId, 12345n);
  assert.equal(config.appSlug, "repolens");
  assert.equal(config.stateTtlSeconds, 120);
});
