import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  getGitHubOAuthConfig,
  type GitHubOAuthConfig,
} from "../config/githubOAuth.js";

export interface GitHubTokenSet {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: Date;
  refreshTokenExpiresAt: Date;
}

export interface GitHubIdentity {
  id: bigint;
  login: string;
}

export type GitHubOAuthErrorCode =
  | "token_exchange_failed"
  | "identity_unavailable"
  | "refresh_token_expired"
  | "revocation_unavailable"
  | "connection_required"
  | "reconnection_required"
  | "refresh_in_progress";

export class GitHubOAuthError extends Error {
  constructor(
    message: string,
    readonly code: GitHubOAuthErrorCode,
    readonly statusCode: number = 502,
  ) {
    super(message);
    this.name = "GitHubOAuthError";
  }
}

export interface GitHubOAuthClient {
  buildAuthorizationUrl(input: {
    state: string;
    codeChallenge: string;
  }): string;
  exchangeAuthorizationCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<GitHubTokenSet>;
  getAuthenticatedUser(accessToken: string): Promise<GitHubIdentity>;
  refreshAccessTokens(refreshToken: string): Promise<GitHubTokenSet>;
  revokeAuthorization(accessToken: string): Promise<void>;
}

export interface GitHubOAuthClientDependencies {
  config?: GitHubOAuthConfig;
  fetcher?: typeof fetch;
  now?: () => number;
}

export function generateOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
} {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

export function verifyPkce(
  codeVerifier: string,
  codeChallenge: string,
): boolean {
  return safeStringEqual(
    createHash("sha256").update(codeVerifier).digest("base64url"),
    codeChallenge,
  );
}

export function verifyStateHash(state: string, expectedHash: string): boolean {
  return safeStringEqual(
    createHash("sha256").update(state).digest("hex"),
    expectedHash,
  );
}

function safeStringEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function requiredString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function parseGitHubUserId(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value) && value !== "0") {
    return BigInt(value);
  }
  return null;
}

function readTokenSet(payload: unknown, now: () => number): GitHubTokenSet {
  if (typeof payload !== "object" || payload === null) {
    throw new GitHubOAuthError(
      "GitHub returned an invalid token response.",
      "token_exchange_failed",
    );
  }
  const record = payload as Record<string, unknown>;
  const accessToken = requiredString(record.access_token);
  const refreshToken = requiredString(record.refresh_token);
  const expiresIn = positiveInteger(record.expires_in);
  const refreshExpiresIn = positiveInteger(record.refresh_token_expires_in);
  if (
    !accessToken ||
    !refreshToken ||
    expiresIn === null ||
    refreshExpiresIn === null
  ) {
    throw new GitHubOAuthError(
      "GitHub did not return an expiring token pair.",
      "token_exchange_failed",
    );
  }

  return {
    accessToken,
    refreshToken,
    accessTokenExpiresAt: new Date(now() + expiresIn * 1000),
    refreshTokenExpiresAt: new Date(now() + refreshExpiresIn * 1000),
  };
}

function githubHeaders(config: GitHubOAuthConfig, accessToken?: string) {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": "RepoLens",
    "X-GitHub-Api-Version": config.apiVersion,
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
  };
}

export function createGitHubOAuthClient(
  dependencies: GitHubOAuthClientDependencies = {},
): GitHubOAuthClient {
  const config = () => dependencies.config ?? getGitHubOAuthConfig();
  const fetcher = dependencies.fetcher ?? fetch;
  const now = dependencies.now ?? Date.now;

  return {
    buildAuthorizationUrl({ state, codeChallenge }) {
      const params = new URLSearchParams({
        client_id: config().clientId,
        redirect_uri: config().callbackUrl,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "offline_access",
      });
      return `${config().authorizeUrl}?${params.toString()}`;
    },

    async exchangeAuthorizationCode({ code, codeVerifier, redirectUri }) {
      const body = new URLSearchParams({
        client_id: config().clientId,
        client_secret: config().clientSecret,
        code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      });

      let response: Response;
      try {
        response = await fetcher(config().tokenUrl, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "RepoLens",
          },
          body: body.toString(),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        throw new GitHubOAuthError(
          "Could not reach GitHub to complete the connection.",
          "token_exchange_failed",
          503,
        );
      }

      const payload: unknown = await response.json().catch(() => null);
      if (
        typeof payload === "object" &&
        payload !== null &&
        "error" in payload &&
        typeof payload.error === "string"
      ) {
        throw new GitHubOAuthError(
          "GitHub rejected the authorization code.",
          "token_exchange_failed",
          400,
        );
      }
      if (!response.ok) {
        throw new GitHubOAuthError(
          "GitHub could not complete the authorization.",
          "token_exchange_failed",
          502,
        );
      }
      return readTokenSet(payload, now);
    },

    async getAuthenticatedUser(accessToken) {
      let response: Response;
      try {
        response = await fetcher(`${config().apiRoot}/user`, {
          headers: githubHeaders(config(), accessToken),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        throw new GitHubOAuthError(
          "Could not reach GitHub to verify your account.",
          "identity_unavailable",
          503,
        );
      }
      if (!response.ok) {
        throw new GitHubOAuthError(
          "GitHub account information could not be retrieved.",
          "identity_unavailable",
          502,
        );
      }

      const payload: unknown = await response.json().catch(() => null);
      if (typeof payload !== "object" || payload === null) {
        throw new GitHubOAuthError(
          "GitHub returned an invalid account response.",
          "identity_unavailable",
        );
      }
      const record = payload as Record<string, unknown>;
      const id = parseGitHubUserId(record.id);
      const login = requiredString(record.login);
      if (!id || !login) {
        throw new GitHubOAuthError(
          "GitHub did not return a usable account identity.",
          "identity_unavailable",
        );
      }
      return { id, login };
    },

    async refreshAccessTokens(refreshToken) {
      const body = new URLSearchParams({
        client_id: config().clientId,
        client_secret: config().clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      });

      let response: Response;
      try {
        response = await fetcher(config().tokenUrl, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "RepoLens",
          },
          body: body.toString(),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        throw new GitHubOAuthError(
          "Could not reach GitHub to refresh the connection.",
          "token_exchange_failed",
          503,
        );
      }

      const payload: unknown = await response.json().catch(() => null);
      const errorCode =
        typeof payload === "object" &&
        payload !== null &&
        "error" in payload &&
        typeof payload.error === "string"
          ? payload.error
          : null;
      if (errorCode === "bad_refresh_token" || response.status === 401) {
        throw new GitHubOAuthError(
          "GitHub authorization must be renewed.",
          "refresh_token_expired",
          401,
        );
      }
      if (!response.ok) {
        throw new GitHubOAuthError(
          "GitHub could not refresh the connection.",
          "token_exchange_failed",
          502,
        );
      }
      return readTokenSet(payload, now);
    },

    async revokeAuthorization(accessToken) {
      const credentials = Buffer.from(
        `${config().clientId}:${config().clientSecret}`,
      ).toString("base64");

      let response: Response;
      try {
        response = await fetcher(
          `${config().apiRoot}/applications/${encodeURIComponent(config().clientId)}/grant`,
          {
            method: "DELETE",
            headers: {
              Accept: "application/json",
              Authorization: `Basic ${credentials}`,
              "Content-Type": "application/json",
              "User-Agent": "RepoLens",
              "X-GitHub-Api-Version": config().apiVersion,
            },
            body: JSON.stringify({ access_token: accessToken }),
            signal: AbortSignal.timeout(10_000),
          },
        );
      } catch {
        throw new GitHubOAuthError(
          "Could not reach GitHub to revoke the authorization.",
          "revocation_unavailable",
          503,
        );
      }

      // A missing or already-revoked grant is the desired end state.
      if (response.ok || response.status === 404 || response.status === 422) {
        return;
      }
      throw new GitHubOAuthError(
        "GitHub could not revoke the authorization.",
        "revocation_unavailable",
        502,
      );
    },
  };
}
