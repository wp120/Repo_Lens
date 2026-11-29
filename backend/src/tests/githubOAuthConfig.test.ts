import assert from "node:assert/strict";
import test from "node:test";
import {
  GitHubOAuthConfigurationError,
  readGitHubOAuthConfig,
} from "../config/githubOAuth.js";

const baseEnv = {
  GITHUB_CLIENT_ID: "Iv1.test-client",
  GITHUB_CLIENT_SECRET: "test-client-secret",
};

test("GitHub OAuth config requires an explicit callback URL", () => {
  assert.throws(
    () => readGitHubOAuthConfig(baseEnv),
    (error: unknown) =>
      error instanceof GitHubOAuthConfigurationError &&
      error.message.includes("GITHUB_OAUTH_CALLBACK_URL"),
  );
});

test("GitHub OAuth config accepts HTTPS and local HTTP callback URLs", () => {
  for (const callbackUrl of [
    "https://example.com/api/integrations/github/callback",
    "http://127.0.0.1:3001/api/integrations/github/callback",
  ]) {
    const config = readGitHubOAuthConfig({
      ...baseEnv,
      GITHUB_OAUTH_CALLBACK_URL: callbackUrl,
    });
    assert.equal(config.callbackUrl, callbackUrl);
    assert.equal(config.stateTtlSeconds, 600);
  }
});

test("GitHub OAuth config rejects non-local HTTP callback URLs and invalid TTLs", () => {
  assert.throws(
    () =>
      readGitHubOAuthConfig({
        ...baseEnv,
        GITHUB_OAUTH_CALLBACK_URL: "http://example.com/callback",
      }),
    GitHubOAuthConfigurationError,
  );
  assert.throws(
    () =>
      readGitHubOAuthConfig({
        ...baseEnv,
        GITHUB_OAUTH_CALLBACK_URL: "http://127.0.0.1:3001/callback",
        GITHUB_OAUTH_STATE_TTL_SECONDS: "0",
      }),
    (error: unknown) =>
      error instanceof GitHubOAuthConfigurationError &&
      error.message.includes("GITHUB_OAUTH_STATE_TTL_SECONDS"),
  );
});
