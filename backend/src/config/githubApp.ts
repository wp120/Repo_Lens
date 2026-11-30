import "./loadEnv.js";
import { GitHubOAuthConfigurationError } from "./githubOAuth.js";

export interface GitHubAppConfig {
  appId: bigint;
  appSlug: string;
  installBaseUrl: string;
  apiRoot: string;
  apiVersion: string;
  stateTtlSeconds: number;
  // Optional because the installation flow does not need to sign JWTs.
  // Token management validates it when an installation token is requested.
  privateKey?: string;
}

function positiveInteger(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new GitHubOAuthConfigurationError(
      `${name} must be a positive integer.`,
    );
  }
  return parsed;
}

export function readGitHubAppConfig(
  env: Record<string, string | undefined> = process.env,
): GitHubAppConfig {
  const rawAppId = env.GITHUB_APP_ID?.trim();
  if (!rawAppId || !/^\d+$/.test(rawAppId) || rawAppId === "0") {
    throw new GitHubOAuthConfigurationError(
      "GITHUB_APP_ID must be a positive integer.",
    );
  }

  const appSlug = env.GITHUB_APP_SLUG?.trim();
  if (!appSlug || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(appSlug)) {
    throw new GitHubOAuthConfigurationError(
      "GITHUB_APP_SLUG must be a valid GitHub App slug.",
    );
  }

  return {
    appId: BigInt(rawAppId),
    appSlug,
    installBaseUrl: "https://github.com/apps",
    apiRoot: "https://api.github.com",
    apiVersion: "2022-11-28",
    stateTtlSeconds: positiveInteger(
      env.GITHUB_INSTALL_STATE_TTL_SECONDS,
      "GITHUB_INSTALL_STATE_TTL_SECONDS",
      600,
    ),
    privateKey: env.GITHUB_APP_PRIVATE_KEY?.trim() || undefined,
  };
}

/**
 * Phase 7 webhook secret. Kept separate from the App config so endpoints that
 * only verify signatures do not require installation settings to be present.
 */
export function readGitHubWebhookSecret(
  env: Record<string, string | undefined> = process.env,
): string {
  const secret = env.GITHUB_APP_WEBHOOK_SECRET?.trim();
  if (!secret) {
    throw new GitHubOAuthConfigurationError(
      "GITHUB_APP_WEBHOOK_SECRET must be set to verify GitHub webhook deliveries.",
    );
  }
  return secret;
}

let cachedConfig: GitHubAppConfig | null = null;

export function getGitHubAppConfig(): GitHubAppConfig {
  cachedConfig ??= readGitHubAppConfig();
  return cachedConfig;
}
