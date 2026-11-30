import {
  getGitHubAppConfig,
  type GitHubAppConfig,
} from "../config/githubApp.js";
import { GitHubOAuthError } from "./githubOAuthClient.js";
import {
  createGitHubConnectionService,
  prismaGithubConnectionStore,
  type GitHubConnectionService,
  type GithubConnectionStore,
} from "./githubConnection.js";
import {
  findAccessibleInstallation,
  prismaGithubAppInstallationStore,
  type GithubAppInstallationRow,
  type GithubAppInstallationStore,
} from "./githubAppInstallation.js";
import {
  getGitHubAppInstallationTokenService,
  GitHubAppTokenError,
  type GitHubAppInstallationTokenService,
  type GitHubInstallationToken,
} from "./githubAppInstallationToken.js";
import {
  getGitHubJson,
  GitHubRepositoryError,
  parseGitHubRepositoryUrl,
  resolveGitHubRepositoryWithToken,
  type GitHubRepositoryMetadata,
} from "./githubRepository.js";

const REPOSITORIES_PAGE_SIZE = 100;
const MAX_REPOSITORIES_PAGES = 100;

export type PrivateRepositoryAccessErrorCode =
  | "connection_required"
  | "installation_required"
  | "installation_suspended"
  | "installation_unavailable"
  | "repository_not_accessible"
  | "insufficient_permissions"
  | "temporary";

/** Extends the repository error so existing submission routes map its status. */
export class PrivateRepositoryAccessError extends GitHubRepositoryError {
  constructor(
    message: string,
    statusCode: number,
    readonly reason: PrivateRepositoryAccessErrorCode,
  ) {
    super(message, statusCode, "private_or_inaccessible");
    this.name = "PrivateRepositoryAccessError";
  }
}

export interface AuthorizedPrivateRepository {
  installationId: bigint;
  repository: GitHubRepositoryMetadata;
}

export interface PrivateRepositoryAccessDependencies {
  connectionStore?: Pick<GithubConnectionStore, "findByUserId">;
  installationStore?: Pick<
    GithubAppInstallationStore,
    "findByUserAndConnection"
  >;
  tokenService?: Pick<
    GitHubAppInstallationTokenService,
    "getInstallationTokenDetails"
  >;
  connectionService?: Pick<GitHubConnectionService, "getValidAccessToken">;
  /** Re-checks that the installation is still visible to this user's OAuth account. */
  installationAccessibility?: (
    installation: GithubAppInstallationRow,
  ) => Promise<boolean>;
  config?: GitHubAppConfig;
  fetcher?: typeof fetch;
}

type FailureReason =
  | "suspended"
  | "uninstalled"
  | "inaccessible"
  | "not_accessible"
  | "insufficient_permissions"
  | "invalid_response";

/**
 * Authorizes a private repository against the installations belonging to the
 * authenticated RepoLens user. The submitted URL is only a selector: existence,
 * identity, access and permissions are established through GitHub's API using
 * a token minted by the Phase 4 service.
 */
export async function authorizePrivateRepository(
  url: string,
  userId: string,
  dependencies: PrivateRepositoryAccessDependencies = {},
): Promise<AuthorizedPrivateRepository> {
  // Validates the URL before any account or GitHub lookup.
  parseGitHubRepositoryUrl(url);

  const connectionStore = (): Pick<GithubConnectionStore, "findByUserId"> =>
    dependencies.connectionStore ?? prismaGithubConnectionStore;
  const installationStore = () =>
    dependencies.installationStore ?? prismaGithubAppInstallationStore;
  const tokenService = () =>
    dependencies.tokenService ?? getGitHubAppInstallationTokenService();
  const connectionService = () =>
    dependencies.connectionService ?? createGitHubConnectionService();
  const fetcher = dependencies.fetcher ?? fetch;
  const config = (): GitHubAppConfig =>
    dependencies.config ?? getGitHubAppConfig();

  const connection = await connectionStore().findByUserId(userId);
  if (!connection || connection.status !== "connected") {
    throw connectionRequired();
  }

  // Never use an installation ID supplied by the client, and never cross a
  // connection boundary: both the RepoLens user and the connection must match.
  const installations = await installationStore().findByUserAndConnection(
    userId,
    connection.id,
  );
  if (installations.length === 0) {
    throw new PrivateRepositoryAccessError(
      "No RepoLens GitHub App installation is connected to your GitHub account. Install the RepoLens GitHub App with access to this repository, then try again.",
      403,
      "installation_required",
    );
  }

  const accessibility =
    dependencies.installationAccessibility ??
    (async (installation: GithubAppInstallationRow) => {
      const accessToken = await connectionService().getValidAccessToken(userId);
      return (
        (await findAccessibleInstallation({
          config: config(),
          accessToken,
          installationId: installation.installationId,
          fetcher,
        })) !== null
      );
    });

  const failures = new Set<FailureReason>();
  let temporaryFailure = false;

  for (const installation of installations) {
    if (
      installation.isSuspended ||
      installation.suspendedAt ||
      !isActiveInstallation(installation)
    ) {
      failures.add("suspended");
      continue;
    }

    try {
      const stillAccessible = await accessibility(installation);
      if (!stillAccessible) {
        failures.add("uninstalled");
        continue;
      }
    } catch (error) {
      if (
        error instanceof GitHubOAuthError &&
        (error.code === "connection_required" ||
          error.code === "reconnection_required")
      ) {
        throw connectionRequired();
      }
      if (isTemporaryError(error)) {
        temporaryFailure = true;
        continue;
      }
      failures.add("inaccessible");
      continue;
    }

    let token: GitHubInstallationToken;
    try {
      // An unscoped token is required first: the repository ID is only known
      // after GitHub itself confirms the repository through this installation.
      token = await tokenService().getInstallationTokenDetails(
        installation.installationId,
      );
    } catch (error) {
      if (classifyTokenError(error, failures)) temporaryFailure = true;
      continue;
    }

    if (!hasRequiredPermissions(token.permissions)) {
      failures.add("insufficient_permissions");
      continue;
    }

    let repository: GitHubRepositoryMetadata;
    try {
      repository = await resolveGitHubRepositoryWithToken(
        url,
        token.token,
        fetcher,
      );
    } catch (error) {
      if (
        error instanceof GitHubRepositoryError &&
        (error.code === "not_found" || error.code === "branch_not_found")
      ) {
        failures.add("not_accessible");
        continue;
      }
      if (isTemporaryError(error)) {
        temporaryFailure = true;
        continue;
      }
      failures.add("invalid_response");
      continue;
    }

    try {
      const accessible = await installationContainsRepository(
        repository.githubRepoId,
        token.token,
        fetcher,
      );
      if (!accessible) {
        failures.add("not_accessible");
        continue;
      }
    } catch (error) {
      if (isTemporaryError(error)) temporaryFailure = true;
      else failures.add("not_accessible");
      continue;
    }

    // Authorization context for Phase 6: only the installation ID is returned.
    // The token itself never leaves this function.
    return { installationId: installation.installationId, repository };
  }

  throw summarizeFailures(failures, temporaryFailure);
}

function connectionRequired(): PrivateRepositoryAccessError {
  return new PrivateRepositoryAccessError(
    "This repository is not publicly accessible. Connect your GitHub account in Settings, then install the RepoLens GitHub App with access to this repository.",
    400,
    "connection_required",
  );
}

/**
 * Phase 7: a database row can remain after uninstall/suspend. Only an active,
 * non-uninstalled row may authorize access. The optional read keeps older test
 * fixtures and pre-Phase-7 rows working.
 */
export function isActiveInstallation(
  installation: GithubAppInstallationRow,
): boolean {
  const row = installation as GithubAppInstallationRow & {
    isActive?: boolean;
    uninstalledAt?: Date | null;
  };
  return row.isActive !== false && !row.uninstalledAt;
}

export function hasRequiredPermissions(
  permissions: Record<string, string>,
): boolean {
  const contents = permissions.contents;
  if (contents !== "read" && contents !== "write") return false;
  const metadata = permissions.metadata;
  return metadata === undefined || metadata === "read" || metadata === "write";
}

/**
 * Enumerates repositories visible to the installation token instead of
 * trusting `repository_selection = all`, which does not grant access to every
 * repository of every account.
 */
export async function installationContainsRepository(
  githubRepoId: bigint,
  token: string,
  fetcher: typeof fetch,
): Promise<boolean> {
  for (let page = 1; page <= MAX_REPOSITORIES_PAGES; page += 1) {
    const url = new URL("https://api.github.com/installation/repositories");
    url.searchParams.set("per_page", String(REPOSITORIES_PAGE_SIZE));
    url.searchParams.set("page", String(page));

    const payload = await getGitHubJson<{
      total_count?: unknown;
      repositories?: unknown;
    }>(url.toString(), fetcher, token);
    if (!Array.isArray(payload.repositories)) {
      throw new GitHubRepositoryError(
        "GitHub returned an invalid installation repository listing.",
        502,
        "temporary",
      );
    }

    for (const entry of payload.repositories) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { id?: unknown }).id === "number" &&
        BigInt((entry as { id: number }).id) === githubRepoId
      ) {
        return true;
      }
    }

    const totalCount = payload.total_count;
    if (
      payload.repositories.length < REPOSITORIES_PAGE_SIZE ||
      (typeof totalCount === "number" &&
        page * REPOSITORIES_PAGE_SIZE >= totalCount)
    ) {
      return false;
    }
  }
  return false;
}

function classifyTokenError(
  error: unknown,
  failures: Set<FailureReason>,
): boolean {
  if (!(error instanceof GitHubAppTokenError)) return isTemporaryError(error);
  switch (error.code) {
    case "installation_suspended":
      failures.add("suspended");
      return false;
    case "installation_not_found":
      failures.add("uninstalled");
      return false;
    case "installation_inaccessible":
    case "invalid_installation":
      failures.add("inaccessible");
      return false;
    default:
      return true;
  }
}

function isTemporaryError(error: unknown): boolean {
  if (error instanceof GitHubRepositoryError) {
    return (
      error.code === "temporary" ||
      error.code === "invalid_response" ||
      error.statusCode >= 500
    );
  }
  if (error instanceof GitHubAppTokenError) {
    return !(
      error.code === "installation_suspended" ||
      error.code === "installation_not_found" ||
      error.code === "installation_inaccessible" ||
      error.code === "invalid_installation"
    );
  }
  // Unexpected errors (network failures, OAuth lookup failures) are treated as
  // temporary rather than as proof that the repository is inaccessible.
  return true;
}

function summarizeFailures(
  failures: Set<FailureReason>,
  temporaryFailure: boolean,
): PrivateRepositoryAccessError {
  if (temporaryFailure) {
    return new PrivateRepositoryAccessError(
      "GitHub could not be reached while checking repository access. Please try again in a moment.",
      503,
      "temporary",
    );
  }
  if (failures.has("suspended")) {
    return new PrivateRepositoryAccessError(
      "The RepoLens GitHub App installation is suspended. Restore it in GitHub Settings and try again.",
      403,
      "installation_suspended",
    );
  }
  if (failures.has("uninstalled")) {
    return new PrivateRepositoryAccessError(
      "The RepoLens GitHub App installation was uninstalled. Install it again with access to this repository and try again.",
      403,
      "installation_unavailable",
    );
  }
  if (failures.has("insufficient_permissions")) {
    return new PrivateRepositoryAccessError(
      "The RepoLens GitHub App installation is missing the repository permissions required for indexing (Contents: read). Update the installation in GitHub Settings and try again.",
      403,
      "insufficient_permissions",
    );
  }
  return new PrivateRepositoryAccessError(
    "No RepoLens GitHub App installation can access this repository. Connect GitHub, then install or reconfigure the RepoLens GitHub App with access to this repository.",
    403,
    failures.has("not_accessible") || failures.has("inaccessible")
      ? "repository_not_accessible"
      : "installation_unavailable",
  );
}
