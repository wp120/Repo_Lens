import { markInstallationFetch } from "./githubApiAuthMarker.js";
import {
  GitHubAppTokenError,
  getGitHubAppInstallationTokenService,
  type GitHubAppInstallationTokenService,
} from "./githubAppInstallationToken.js";
import { GitHubRepositoryError } from "./githubRepository.js";

/** Ingestion only needs repository contents; metadata is implicitly readable. */
export const INGESTION_TOKEN_PERMISSIONS: Record<string, string> = {
  contents: "read",
};

const GITHUB_API_HOST = "api.github.com";

export interface InstallationFetchContext {
  /** Server-authorized installation ID from the ingestion job. */
  installationId: string | bigint | number;
  /** Numeric repository ID from persisted repository metadata. */
  repositoryId: bigint | number | string;
  tokenService?: Pick<GitHubAppInstallationTokenService, "getInstallationToken">;
  fetcher?: typeof fetch;
}

/**
 * True for failures that mean the installation was removed, suspended, or
 * lost access to the repository. These are terminal for the current attempt.
 */
export function isPermanentGitHubAuthorizationError(error: unknown): boolean {
  return (
    error instanceof GitHubRepositoryError &&
    (error.code === "installation_access_denied" ||
      error.code === "installation_access_lost")
  );
}

function normalizeRepositoryId(value: InstallationFetchContext["repositoryId"]): number | null {
  let id: bigint;
  if (typeof value === "bigint") {
    id = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    id = BigInt(value);
  } else {
    if (!/^\d+$/.test(value.trim()) || value.trim() === "0") return null;
    id = BigInt(value.trim());
  }
  return id > 0n && id <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : null;
}

function classifyTokenError(error: unknown): GitHubRepositoryError {
  if (error instanceof GitHubRepositoryError) return error;
  if (error instanceof GitHubAppTokenError) {
    switch (error.code) {
      case "installation_suspended":
      case "installation_not_found":
      case "installation_inaccessible":
      case "invalid_installation":
      case "app_authentication_failed":
        return new GitHubRepositoryError(
          "The RepoLens GitHub App installation can no longer access this repository.",
          error.statusCode,
          "installation_access_denied",
        );
      case "rate_limited":
        return new GitHubRepositoryError(
          "GitHub is rate limiting installation token requests. Please try again later.",
          503,
          "temporary",
        );
      default:
        return new GitHubRepositoryError(
          "GitHub installation authentication is temporarily unavailable.",
          error.statusCode || 503,
          "temporary",
        );
    }
  }
  return new GitHubRepositoryError(
    "GitHub installation authentication failed.",
    503,
    "temporary",
  );
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL {
  if (typeof input === "string") return new URL(input);
  if (input instanceof URL) return new URL(input.href);
  return new URL(input.url);
}

/**
 * Prevents an installation token from being sent to a different host or to a
 * redirect destination. All ingestion API calls use api.github.com directly.
 */
function assertGitHubApiUrl(url: URL): void {
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== GITHUB_API_HOST ||
    url.port ||
    url.username ||
    url.password
  ) {
    throw new GitHubRepositoryError(
      "Refusing to send installation credentials to a non-GitHub URL.",
      502,
      "temporary",
    );
  }
}

function isRateLimitResponse(response: Response): boolean {
  return (
    response.headers.get("x-ratelimit-remaining") === "0" ||
    response.headers.get("retry-after") !== null
  );
}

function classifyResponse(response: Response): void {
  if (response.status === 401) {
    throw new GitHubRepositoryError(
      "The RepoLens GitHub App installation was rejected by GitHub.",
      401,
      "installation_access_denied",
    );
  }
  if (response.status === 403 && !isRateLimitResponse(response)) {
    throw new GitHubRepositoryError(
      "The RepoLens GitHub App installation can no longer access this repository.",
      403,
      "installation_access_denied",
    );
  }
  if (response.status === 404) {
    throw new GitHubRepositoryError(
      "This repository is no longer accessible to the authorized GitHub App installation.",
      404,
      "installation_access_lost",
    );
  }
}

/**
 * Builds a fetcher that asks the Phase 4 token service for a token on every
 * request. The service returns its cached token while valid and renews it
 * before expiry, so a long ingestion can transparently span several tokens.
 */
export function createInstallationFetch(
  context: InstallationFetchContext,
): typeof fetch {
  const repositoryId = normalizeRepositoryId(context.repositoryId);
  if (repositoryId === null) {
    throw new GitHubRepositoryError(
      "GitHub did not provide a usable numeric repository ID for this installation.",
      502,
      "installation_access_denied",
    );
  }
  const tokenService = context.tokenService ?? getGitHubAppInstallationTokenService();
  const baseFetch = context.fetcher ?? fetch;

  const wrapped = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url = requestUrl(input);
    assertGitHubApiUrl(url);

    let token: string;
    try {
      token = await tokenService.getInstallationToken(
        context.installationId,
        [repositoryId],
        INGESTION_TOKEN_PERMISSIONS,
      );
    } catch (error) {
      throw classifyTokenError(error);
    }
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new GitHubRepositoryError(
        "GitHub did not provide a usable installation token.",
        503,
        "temporary",
      );
    }

    const headers = new Headers(init?.headers);
    // Never propagate a caller-supplied credential; this fetcher owns auth.
    headers.delete("authorization");
    headers.set("Authorization", `Bearer ${token}`);

    let response: Response;
    try {
      response = await baseFetch(url.toString(), {
        ...init,
        headers,
        redirect: "error",
      });
    } catch (error) {
      if (error instanceof GitHubRepositoryError) throw error;
      throw new GitHubRepositoryError(
        "Could not reach GitHub. Please try again.",
        503,
        "temporary",
      );
    }

    classifyResponse(response);
    return response;
  }) as typeof fetch;

  return markInstallationFetch(wrapped);
}
