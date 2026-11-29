import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  createGitHubOAuthClient,
  generateOAuthState,
  generatePkcePair,
  GitHubOAuthError,
  verifyPkce,
  verifyStateHash,
} from "../services/githubOAuthClient.js";
import { fakeFetch, testConfig } from "./githubOAuthTestHelpers.js";

test("authorization URL uses the GitHub App web flow with PKCE and offline_access", () => {
  const config = testConfig();
  const client = createGitHubOAuthClient({ config });
  const state = generateOAuthState();
  const { codeChallenge } = generatePkcePair();

  const url = new URL(client.buildAuthorizationUrl({ state, codeChallenge }));

  assert.equal(url.origin + url.pathname, config.authorizeUrl);
  assert.equal(url.searchParams.get("client_id"), config.clientId);
  assert.equal(url.searchParams.get("redirect_uri"), config.callbackUrl);
  assert.equal(url.searchParams.get("state"), state);
  assert.equal(url.searchParams.get("code_challenge"), codeChallenge);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("scope"), "offline_access");
  assert.equal(url.searchParams.get("client_secret"), null);
});

test("PKCE verifier and state hashes match only their originals", () => {
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const state = generateOAuthState();

  assert.equal(generateOAuthState().length, 43);
  assert.equal(verifyPkce(codeVerifier, codeChallenge), true);
  assert.equal(verifyPkce("wrong-verifier", codeChallenge), false);
  assert.equal(verifyStateHash(state, requireHash(state)), true);
  assert.equal(verifyStateHash(state, requireHash("other-state")), false);
});

function requireHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

test("token exchange sends the verifier and redirect URI and reads expiries from GitHub", async () => {
  const config = testConfig();
  let requestBody = "";
  const fetcher = fakeFetch((_url, init) => {
    requestBody = String(init?.body ?? "");
    return {
      body: {
        access_token: "ghu_access",
        refresh_token: "ghr_refresh",
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
        token_type: "bearer",
        scope: "",
      },
    };
  });
  const client = createGitHubOAuthClient({ config, fetcher, now: () => 1_000 });

  const tokens = await client.exchangeAuthorizationCode({
    code: "auth-code",
    codeVerifier: "original-verifier",
    redirectUri: config.callbackUrl,
  });

  const body = new URLSearchParams(requestBody);
  assert.equal(body.get("code"), "auth-code");
  assert.equal(body.get("code_verifier"), "original-verifier");
  assert.equal(body.get("redirect_uri"), config.callbackUrl);
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("client_secret"), config.clientSecret);
  assert.equal(tokens.accessToken, "ghu_access");
  assert.equal(tokens.refreshToken, "ghr_refresh");
  assert.equal(
    tokens.accessTokenExpiresAt.toISOString(),
    new Date(1_000 + 28800_000).toISOString(),
  );
  assert.equal(
    tokens.refreshTokenExpiresAt.toISOString(),
    new Date(1_000 + 15897600_000).toISOString(),
  );
});

test("failed token exchange and PKCE mismatch are reported without tokens", async () => {
  const fetcher = fakeFetch(() => ({
    status: 400,
    body: { error: "bad_verification_code", error_description: "invalid" },
  }));
  const client = createGitHubOAuthClient({ config: testConfig(), fetcher });

  await assert.rejects(
    client.exchangeAuthorizationCode({
      code: "code",
      codeVerifier: "wrong-verifier",
      redirectUri: "http://127.0.0.1:3001/api/integrations/github/callback",
    }),
    (error: unknown) =>
      error instanceof GitHubOAuthError &&
      error.code === "token_exchange_failed" &&
      error.statusCode === 400,
  );
});

test("identity retrieval uses the access token and validates the numeric GitHub ID", async () => {
  let authorization = "";
  const fetcher = fakeFetch((url, init) => {
    assert.equal(url, "https://api.github.com/user");
    authorization = String(
      (init?.headers as Record<string, string>).Authorization ?? "",
    );
    return { body: { id: "987654321", login: "octocat" } };
  });
  const client = createGitHubOAuthClient({ config: testConfig(), fetcher });

  const identity = await client.getAuthenticatedUser("ghu_access");
  assert.equal(identity.id, 987654321n);
  assert.equal(identity.login, "octocat");
  assert.equal(authorization, "Bearer ghu_access");
});

test("identity retrieval fails for invalid or unauthorized responses", async () => {
  const unauthorized = createGitHubOAuthClient({
    config: testConfig(),
    fetcher: fakeFetch(() => ({ status: 401, body: { message: "bad" } })),
  });
  await assert.rejects(
    unauthorized.getAuthenticatedUser("expired"),
    (error: unknown) =>
      error instanceof GitHubOAuthError &&
      error.code === "identity_unavailable",
  );

  const malformed = createGitHubOAuthClient({
    config: testConfig(),
    fetcher: fakeFetch(() => ({ body: { login: "octocat" } })),
  });
  await assert.rejects(
    malformed.getAuthenticatedUser("ghu_access"),
    (error: unknown) =>
      error instanceof GitHubOAuthError &&
      error.code === "identity_unavailable",
  );
});

test("refresh rotates tokens and uses GitHub-provided expiry values", async () => {
  let requestBody = "";
  const fetcher = fakeFetch((_url, init) => {
    requestBody = String(init?.body ?? "");
    return {
      body: {
        access_token: "ghu_next",
        refresh_token: "ghr_next",
        expires_in: 100,
        refresh_token_expires_in: 200,
      },
    };
  });
  const client = createGitHubOAuthClient({
    config: testConfig(),
    fetcher,
    now: () => 5_000,
  });

  const tokens = await client.refreshAccessTokens("ghr_previous");
  const body = new URLSearchParams(requestBody);
  assert.equal(body.get("grant_type"), "refresh_token");
  assert.equal(body.get("refresh_token"), "ghr_previous");
  assert.equal(tokens.accessToken, "ghu_next");
  assert.equal(tokens.accessTokenExpiresAt.getTime(), 5_000 + 100_000);
  assert.equal(tokens.refreshTokenExpiresAt.getTime(), 5_000 + 200_000);
});

test("expired or revoked refresh tokens are distinguishable", async () => {
  const client = createGitHubOAuthClient({
    config: testConfig(),
    fetcher: fakeFetch(() => ({
      status: 400,
      body: { error: "bad_refresh_token" },
    })),
  });

  await assert.rejects(
    client.refreshAccessTokens("ghr_expired"),
    (error: unknown) =>
      error instanceof GitHubOAuthError &&
      error.code === "refresh_token_expired" &&
      error.statusCode === 401,
  );
});

test("revocation uses app credentials and treats already-revoked grants as success", async () => {
  let authorization = "";
  let method = "";
  const fetcher = fakeFetch((_url, init) => {
    authorization = String(
      (init?.headers as Record<string, string>).Authorization ?? "",
    );
    method = String(init?.method ?? "");
    return { status: 404, body: {} };
  });
  const config = testConfig();
  const client = createGitHubOAuthClient({ config, fetcher });

  await client.revokeAuthorization("ghu_revoked");
  assert.equal(method, "DELETE");
  assert.equal(
    authorization,
    `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
  );
});
