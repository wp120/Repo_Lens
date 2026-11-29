import { createHash, randomBytes } from "node:crypto";
import type { GitHubOAuthConfig } from "../config/githubOAuth.js";
import type {
  GithubConnectionRow,
  GithubConnectionStore,
  StoredConnectionValues,
  StoredTokenValues,
} from "../services/githubConnection.js";
import type {
  GitHubIdentity,
  GitHubOAuthClient,
  GitHubTokenSet,
} from "../services/githubOAuthClient.js";
import type {
  OAuthStateRecord,
  OAuthStateStore,
  RefreshLock,
} from "../services/githubOAuthRedis.js";

export function testConfig(
  overrides: Partial<GitHubOAuthConfig> = {},
): GitHubOAuthConfig {
  return {
    clientId: "Iv1.test-client",
    clientSecret: "test-client-secret",
    callbackUrl: "http://127.0.0.1:3001/api/integrations/github/callback",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    apiRoot: "https://api.github.com",
    apiVersion: "2022-11-28",
    stateTtlSeconds: 600,
    ...overrides,
  };
}

export function testKey(): Buffer {
  return randomBytes(32);
}

export interface FakeFetchResult {
  status?: number;
  body?: unknown;
}

export type FakeFetchHandler = (
  url: string,
  init?: RequestInit,
) => FakeFetchResult | Promise<FakeFetchResult>;

export function fakeFetch(handler: FakeFetchHandler): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const result = await handler(String(input), init);
    const body =
      result.body === undefined
        ? null
        : typeof result.body === "string"
          ? result.body
          : JSON.stringify(result.body);
    return new Response(body, {
      status: result.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

export class FakeStateStore implements OAuthStateStore {
  readonly data = new Map<
    string,
    { record: OAuthStateRecord; expiresAt: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  async save(record: OAuthStateRecord, ttlSeconds: number): Promise<void> {
    this.data.set(record.stateHash, {
      record,
      expiresAt: this.now() + ttlSeconds * 1000,
    });
  }

  async consume(stateHash: string): Promise<OAuthStateRecord | null> {
    const entry = this.data.get(stateHash);
    if (!entry) return null;
    this.data.delete(stateHash);
    if (entry.expiresAt <= this.now()) return null;
    return entry.record;
  }
}

export function makeConnectionRow(
  overrides: Partial<GithubConnectionRow> = {},
): GithubConnectionRow {
  const now = Date.now();
  return {
    id: "connection-1",
    userId: "user-1",
    githubUserId: 123n,
    githubUsername: "octocat",
    accessTokenCiphertext: "encrypted-access",
    refreshTokenCiphertext: "encrypted-refresh",
    accessTokenExpiresAt: new Date(now + 60 * 60 * 1000),
    refreshTokenExpiresAt: new Date(now + 30 * 24 * 60 * 60 * 1000),
    status: "connected",
    connectedAt: new Date(now),
    updatedAt: new Date(now),
    ...overrides,
  };
}

export class FakeConnectionStore implements GithubConnectionStore {
  readonly rows = new Map<string, GithubConnectionRow>();
  upsertCalls = 0;
  updateCalls = 0;
  readonly deletedUserIds: string[] = [];
  upsertError: Error | null = null;
  onBeforeTokenUpdate: (() => void) | null = null;

  constructor(rows: GithubConnectionRow[] = []) {
    for (const row of rows) this.rows.set(row.id, row);
  }

  async findByUserId(userId: string): Promise<GithubConnectionRow | null> {
    return [...this.rows.values()].find((row) => row.userId === userId) ?? null;
  }

  async findById(id: string): Promise<GithubConnectionRow | null> {
    return this.rows.get(id) ?? null;
  }

  async upsertForUser(
    userId: string,
    values: StoredConnectionValues,
  ): Promise<GithubConnectionRow> {
    this.upsertCalls += 1;
    if (this.upsertError) throw this.upsertError;
    const duplicate = [...this.rows.values()].find(
      (row) =>
        row.userId !== userId && row.githubUserId === values.githubUserId,
    );
    if (duplicate) throw new Error("Unique constraint failed");

    const existing = await this.findByUserId(userId);
    const row: GithubConnectionRow = existing
      ? { ...existing, ...values, id: existing.id }
      : {
          ...values,
          id: `connection-${this.rows.size + 1}`,
          userId,
          updatedAt: new Date(),
        };
    this.rows.set(row.id, row);
    return row;
  }

  async updateTokens(
    id: string,
    values: StoredTokenValues,
  ): Promise<GithubConnectionRow> {
    this.updateCalls += 1;
    this.onBeforeTokenUpdate?.();
    const current = this.rows.get(id);
    if (!current) throw new Error("Connection not found");
    const updated = { ...current, ...values, updatedAt: new Date() };
    this.rows.set(id, updated);
    return updated;
  }

  async markReconnectionRequired(id: string): Promise<void> {
    const current = this.rows.get(id);
    if (!current) return;
    this.rows.set(id, {
      ...current,
      status: "reconnection_required",
      accessTokenCiphertext: "",
      refreshTokenCiphertext: "",
    });
  }

  async deleteForUser(userId: string): Promise<void> {
    this.deletedUserIds.push(userId);
    for (const [id, row] of this.rows) {
      if (row.userId === userId) this.rows.delete(id);
    }
  }
}

export interface FakeOAuthClientOptions {
  authorizeUrl?: (input: { state: string; codeChallenge: string }) => string;
  exchange?: (input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }) => GitHubTokenSet | Promise<GitHubTokenSet>;
  getUser?: (accessToken: string) => GitHubIdentity | Promise<GitHubIdentity>;
  refresh?: (refreshToken: string) => GitHubTokenSet | Promise<GitHubTokenSet>;
  revoke?: (accessToken: string) => void | Promise<void>;
}

export function fakeTokenSet(
  overrides: Partial<GitHubTokenSet> = {},
): GitHubTokenSet {
  const now = Date.now();
  return {
    accessToken: "ghu_new-access",
    refreshToken: "ghr_new-refresh",
    accessTokenExpiresAt: new Date(now + 8 * 60 * 60 * 1000),
    refreshTokenExpiresAt: new Date(now + 180 * 24 * 60 * 60 * 1000),
    ...overrides,
  };
}

export function createFakeOAuthClient(
  options: FakeOAuthClientOptions = {},
): GitHubOAuthClient {
  return {
    buildAuthorizationUrl: ({ state, codeChallenge }) =>
      options.authorizeUrl?.({ state, codeChallenge }) ??
      `https://github.com/login/oauth/authorize?state=${state}&code_challenge=${codeChallenge}`,
    exchangeAuthorizationCode: async (input) => {
      if (!options.exchange) throw new Error("Unexpected token exchange");
      return options.exchange(input);
    },
    getAuthenticatedUser: async (accessToken) => {
      if (!options.getUser) throw new Error("Unexpected identity lookup");
      return options.getUser(accessToken);
    },
    refreshAccessTokens: async (refreshToken) => {
      if (!options.refresh) throw new Error("Unexpected token refresh");
      return options.refresh(refreshToken);
    },
    revokeAuthorization: async (accessToken) => {
      await options.revoke?.(accessToken);
    },
  };
}

export class FakeRefreshLock implements RefreshLock {
  readonly held = new Set<string>();
  acquireCalls = 0;
  releaseCalls = 0;
  forceContended = false;

  async acquire(key: string): Promise<boolean> {
    this.acquireCalls += 1;
    if (this.forceContended || this.held.has(key)) return false;
    this.held.add(key);
    return true;
  }

  async release(key: string): Promise<void> {
    this.releaseCalls += 1;
    this.held.delete(key);
  }
}

export function stateHashFor(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}
