import "./loadEnv.js";

export class GitHubOAuthConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubOAuthConfigurationError";
  }
}

export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
  authorizeUrl: string;
  tokenUrl: string;
  apiRoot: string;
  apiVersion: string;
  stateTtlSeconds: number;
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

export function readGitHubOAuthConfig(
  env: Record<string, string | undefined> = process.env,
): GitHubOAuthConfig {
  const clientId = env.GITHUB_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_CLIENT_SECRET?.trim();
  if (!clientId)
    throw new GitHubOAuthConfigurationError(
      "GITHUB_CLIENT_ID must be configured.",
    );
  if (!clientSecret)
    throw new GitHubOAuthConfigurationError(
      "GITHUB_CLIENT_SECRET must be configured.",
    );

  const callbackUrl = env.GITHUB_OAUTH_CALLBACK_URL?.trim();
  if (!callbackUrl) {
    throw new GitHubOAuthConfigurationError(
      "GITHUB_OAUTH_CALLBACK_URL must be configured.",
    );
  }

  let parsedCallback: URL;
  try {
    parsedCallback = new URL(callbackUrl);
  } catch {
    throw new GitHubOAuthConfigurationError(
      "GITHUB_OAUTH_CALLBACK_URL must be an absolute URL.",
    );
  }
  if (
    parsedCallback.protocol !== "https:" &&
    !(
      parsedCallback.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(parsedCallback.hostname)
    )
  ) {
    throw new GitHubOAuthConfigurationError(
      "GITHUB_OAUTH_CALLBACK_URL must use HTTPS, except for local development.",
    );
  }

  return {
    clientId,
    clientSecret,
    callbackUrl,
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    apiRoot: "https://api.github.com",
    apiVersion: "2022-11-28",
    stateTtlSeconds: positiveInteger(
      env.GITHUB_OAUTH_STATE_TTL_SECONDS,
      "GITHUB_OAUTH_STATE_TTL_SECONDS",
      600,
    ),
  };
}

let cachedConfig: GitHubOAuthConfig | null = null;

export function getGitHubOAuthConfig(): GitHubOAuthConfig {
  cachedConfig ??= readGitHubOAuthConfig();
  return cachedConfig;
}
