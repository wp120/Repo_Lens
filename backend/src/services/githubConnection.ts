import {
  getGitHubOAuthConfig,
  type GitHubOAuthConfig,
} from "../config/githubOAuth.js";
import { prisma } from "../database/prisma.js";
import {
  createGitHubOAuthClient,
  generateOAuthState,
  generatePkcePair,
  GitHubOAuthError,
  verifyPkce,
  verifyStateHash,
  type GitHubOAuthClient,
  type GitHubTokenSet,
} from "./githubOAuthClient.js";
import {
  createRedisOAuthStateStore,
  createRedisRefreshLock,
  createRefreshLockToken,
  getOAuthRedis,
  hashOAuthState,
  refreshLockKey,
  type OAuthRedis,
  type OAuthStateStore,
  type RefreshLock,
} from "./githubOAuthRedis.js";
import type {
  UserInstallationReader,
  UserInstallationSummary,
} from "./githubAppInstallationStatus.js";
import { createTokenCipher, type TokenCipher } from "./tokenEncryption.js";

const TOKEN_EXPIRY_SKEW_MS = 60_000;
const REFRESH_LOCK_TTL_MS = 30_000;
const REFRESH_WAIT_MS = 100;
const REFRESH_WAIT_ATTEMPTS = 20;

export interface GithubConnectionRow {
  id: string;
  userId: string;
  githubUserId: bigint;
  githubUsername: string;
  accessTokenCiphertext: string;
  refreshTokenCiphertext: string;
  accessTokenExpiresAt: Date;
  refreshTokenExpiresAt: Date;
  status: string;
  connectedAt: Date;
  updatedAt: Date;
}

export interface StoredConnectionValues {
  githubUserId: bigint;
  githubUsername: string;
  accessTokenCiphertext: string;
  refreshTokenCiphertext: string;
  accessTokenExpiresAt: Date;
  refreshTokenExpiresAt: Date;
  status: string;
  connectedAt: Date;
}

export interface StoredTokenValues {
  accessTokenCiphertext: string;
  refreshTokenCiphertext: string;
  accessTokenExpiresAt: Date;
  refreshTokenExpiresAt: Date;
  status: string;
}

export interface GithubConnectionStore {
  findByUserId(userId: string): Promise<GithubConnectionRow | null>;
  findById(id: string): Promise<GithubConnectionRow | null>;
  upsertForUser(
    userId: string,
    values: StoredConnectionValues,
  ): Promise<GithubConnectionRow>;
  updateTokens(
    id: string,
    values: StoredTokenValues,
  ): Promise<GithubConnectionRow>;
  markReconnectionRequired(id: string): Promise<void>;
  /** Phase 7: revoked OAuth grants are disconnected and cannot be refreshed. */
  markRevoked?(id: string): Promise<void>;
  deleteForUser(userId: string): Promise<void>;
}

export const prismaGithubConnectionStore: GithubConnectionStore = {
  findByUserId(userId) {
    return prisma.githubConnection.findUnique({ where: { userId } });
  },
  findById(id) {
    return prisma.githubConnection.findUnique({ where: { id } });
  },
  upsertForUser(userId, values) {
    return prisma.githubConnection.upsert({
      where: { userId },
      create: { userId, ...values },
      update: values,
    });
  },
  updateTokens(id, values) {
    return prisma.githubConnection.update({ where: { id }, data: values });
  },
  async markReconnectionRequired(id) {
    await prisma.githubConnection.update({
      where: { id },
      data: {
        status: "reconnection_required",
        accessTokenCiphertext: "",
        refreshTokenCiphertext: "",
      },
    });
  },
  async markRevoked(id) {
    await prisma.githubConnection.update({
      where: { id },
      data: {
        status: "revoked",
        accessTokenCiphertext: "",
        refreshTokenCiphertext: "",
      },
    });
  },
  async deleteForUser(userId) {
    await prisma.githubConnection.deleteMany({ where: { userId } });
  },
};

export type AuthorizationOutcome =
  "connected" | "cancelled" | "invalid_state" | "failed";

export type PublicInstallationStatus = UserInstallationSummary;

export interface PublicConnectionStatus {
  connected: boolean;
  status: "connected" | "reconnection_required" | "revoked" | null;
  username: string | null;
  connectedAt: string | null;
  accessTokenExpiresAt: string | null;
  installations: PublicInstallationStatus[];
}

export interface GitHubConnectionService {
  startAuthorization(userId: string): Promise<{ authorizationUrl: string }>;
  completeAuthorization(input: {
    code?: string | null;
    state?: string | null;
    error?: string | null;
  }): Promise<AuthorizationOutcome>;
  getStatus(userId: string): Promise<PublicConnectionStatus>;
  disconnect(userId: string): Promise<void>;
  getValidAccessToken(userId: string): Promise<string>;
}

export interface GitHubConnectionServiceDependencies {
  config?: GitHubOAuthConfig;
  store?: GithubConnectionStore;
  stateStore?: OAuthStateStore;
  oauthClient?: GitHubOAuthClient;
  fetcher?: typeof fetch;
  cipher?: TokenCipher;
  redis?: OAuthRedis;
  lock?: RefreshLock;
  installationReader?: UserInstallationReader;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onError?: (message: string) => void;
}

export function createGitHubConnectionService(
  dependencies: GitHubConnectionServiceDependencies = {},
): GitHubConnectionService {
  const config = (): GitHubOAuthConfig =>
    dependencies.config ?? getGitHubOAuthConfig();
  const store = (): GithubConnectionStore =>
    dependencies.store ?? prismaGithubConnectionStore;
  const stateStore = (): OAuthStateStore =>
    dependencies.stateStore ??
    createRedisOAuthStateStore(dependencies.redis ?? getOAuthRedis());
  const lock = (): RefreshLock =>
    dependencies.lock ??
    createRedisRefreshLock(dependencies.redis ?? getOAuthRedis());
  const cipher = (): TokenCipher => dependencies.cipher ?? createTokenCipher();
  const client = (): GitHubOAuthClient =>
    dependencies.oauthClient ??
    createGitHubOAuthClient({
      config: config(),
      fetcher: dependencies.fetcher,
      now: dependencies.now,
    });
  const now = dependencies.now ?? Date.now;
  const sleep =
    dependencies.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const onError =
    dependencies.onError ??
    ((message: string) => console.error(`GitHub connection: ${message}`));

  return {
    async startAuthorization(userId) {
      const state = generateOAuthState();
      const { codeVerifier, codeChallenge } = generatePkcePair();
      await stateStore().save(
        {
          userId,
          stateHash: hashOAuthState(state),
          codeVerifier,
          codeChallenge,
          redirectUri: config().callbackUrl,
        },
        config().stateTtlSeconds,
      );

      return {
        authorizationUrl: client().buildAuthorizationUrl({
          state,
          codeChallenge,
        }),
      };
    },

    async completeAuthorization({ code, state, error }) {
      // Consume state for every callback that carries one, including
      // cancellations and errors, so it can never be replayed later.
      if (!state) {
        if (error) return error === "access_denied" ? "cancelled" : "failed";
        return "invalid_state";
      }

      const record = await stateStore().consume(hashOAuthState(state));
      if (!record || !verifyStateHash(state, record.stateHash)) {
        return "invalid_state";
      }
      if (error) {
        return error === "access_denied" ? "cancelled" : "failed";
      }
      if (!code) return "invalid_state";

      if (!verifyPkce(record.codeVerifier, record.codeChallenge)) {
        onError("PKCE verification failed for a GitHub callback.");
        return "failed";
      }

      try {
        const tokens: GitHubTokenSet = await client().exchangeAuthorizationCode(
          {
            code,
            codeVerifier: record.codeVerifier,
            redirectUri: record.redirectUri,
          },
        );
        const identity = await client().getAuthenticatedUser(
          tokens.accessToken,
        );

        await store().upsertForUser(record.userId, {
          githubUserId: identity.id,
          githubUsername: identity.login,
          accessTokenCiphertext: cipher().encrypt(tokens.accessToken),
          refreshTokenCiphertext: cipher().encrypt(tokens.refreshToken),
          accessTokenExpiresAt: tokens.accessTokenExpiresAt,
          refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
          status: "connected",
          connectedAt: new Date(now()),
        });
        return "connected";
      } catch (caught) {
        onError(`Connection failed: ${errorName(caught)}`);
        return "failed";
      }
    },

    async getStatus(userId) {
      const connection = await store().findByUserId(userId);
      if (!connection) {
        return {
          connected: false,
          status: null,
          username: null,
          connectedAt: null,
          accessTokenExpiresAt: null,
          installations: [],
        };
      }

      const installations = dependencies.installationReader
        ? await dependencies.installationReader.listForUser(userId)
        : [];
      return {
        connected: connection.status === "connected",
        status:
          connection.status === "connected"
            ? "connected"
            : connection.status === "revoked"
              ? "revoked"
              : "reconnection_required",
        username: connection.githubUsername,
        connectedAt: connection.connectedAt.toISOString(),
        accessTokenExpiresAt: connection.accessTokenExpiresAt.toISOString(),
        installations,
      };
    },

    async disconnect(userId) {
      const connection = await store().findByUserId(userId);
      if (!connection) return;

      if (connection.accessTokenCiphertext) {
        try {
          const accessToken = cipher().decrypt(
            connection.accessTokenCiphertext,
          );
          await client().revokeAuthorization(accessToken);
        } catch (caught) {
          onError(`Revocation failed: ${errorName(caught)}`);
        }
      }

      await store().deleteForUser(userId);
    },

    async getValidAccessToken(userId) {
      const connection = await store().findByUserId(userId);
      if (!connection || connection.status !== "connected") {
        throw new GitHubOAuthError(
          "Connect a GitHub account before using this feature.",
          "connection_required",
          400,
        );
      }
      if (
        now() <
        connection.accessTokenExpiresAt.getTime() - TOKEN_EXPIRY_SKEW_MS
      ) {
        return cipher().decrypt(connection.accessTokenCiphertext);
      }
      return refreshAccessToken(
        connection.id,
        store,
        lock,
        cipher,
        client,
        now,
        sleep,
      );
    },
  };
}

async function refreshAccessToken(
  connectionId: string,
  store: () => GithubConnectionStore,
  lock: () => RefreshLock,
  cipher: () => TokenCipher,
  client: () => GitHubOAuthClient,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<string> {
  const key = refreshLockKey(connectionId);
  const lockToken = createRefreshLockToken();
  const acquired = await lock().acquire(key, lockToken, REFRESH_LOCK_TTL_MS);

  if (!acquired) {
    // Another request owns the refresh. Re-read the row instead of rotating
    // the same refresh token a second time.
    for (let attempt = 0; attempt < REFRESH_WAIT_ATTEMPTS; attempt += 1) {
      await sleep(REFRESH_WAIT_MS);
      const current = await store().findById(connectionId);
      if (!current) break;
      if (current.status !== "connected") break;
      if (
        now() <
        current.accessTokenExpiresAt.getTime() - TOKEN_EXPIRY_SKEW_MS
      ) {
        return cipher().decrypt(current.accessTokenCiphertext);
      }
    }
    throw new GitHubOAuthError(
      "A GitHub token refresh is already in progress.",
      "refresh_in_progress",
      409,
    );
  }

  try {
    const current = await store().findById(connectionId);
    if (!current || current.status !== "connected") {
      throw new GitHubOAuthError(
        "The GitHub connection must be reconnected.",
        "reconnection_required",
        401,
      );
    }
    if (now() < current.accessTokenExpiresAt.getTime() - TOKEN_EXPIRY_SKEW_MS) {
      return cipher().decrypt(current.accessTokenCiphertext);
    }
    if (now() >= current.refreshTokenExpiresAt.getTime()) {
      await store().markReconnectionRequired(current.id);
      throw new GitHubOAuthError(
        "The GitHub connection must be reconnected.",
        "reconnection_required",
        401,
      );
    }

    let tokens: GitHubTokenSet;
    try {
      tokens = await client().refreshAccessTokens(
        cipher().decrypt(current.refreshTokenCiphertext),
      );
    } catch (caught) {
      if (
        caught instanceof GitHubOAuthError &&
        caught.code === "refresh_token_expired"
      ) {
        await store().markReconnectionRequired(current.id);
        throw new GitHubOAuthError(
          "The GitHub connection must be reconnected.",
          "reconnection_required",
          401,
        );
      }
      throw caught;
    }

    const updated = await store().updateTokens(current.id, {
      accessTokenCiphertext: cipher().encrypt(tokens.accessToken),
      refreshTokenCiphertext: cipher().encrypt(tokens.refreshToken),
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
      status: "connected",
    });
    return cipher().decrypt(updated.accessTokenCiphertext);
  } finally {
    await lock().release(key, lockToken);
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}
