import {
  GitHubRepositoryError,
  resolveGitHubRepository,
  type GitHubRepositoryMetadata,
} from "./githubRepository.js";
import {
  authorizePrivateRepository,
  type PrivateRepositoryAccessDependencies,
} from "./privateRepositoryAccess.js";

/** Non-secret authorization context handed to ingestion and, later, Phase 6. */
export interface RepositoryAuthorization {
  installationId: string;
}

export interface RepositoryResolution {
  repository: GitHubRepositoryMetadata;
  authorization: RepositoryAuthorization | null;
}

export type RepositoryResolutionDependencies = {
  resolvePublic?: (url: string) => Promise<GitHubRepositoryMetadata>;
  authorizePrivate?: (
    url: string,
    userId: string,
  ) => Promise<{
    installationId: bigint;
    repository: GitHubRepositoryMetadata;
  }>;
} & PrivateRepositoryAccessDependencies;

export type RepositoryResolver = (
  url: string,
  userId: string,
) => Promise<RepositoryResolution>;

/**
 * Keeps the public flow first and unchanged. Only a repository that GitHub
 * reports as not publicly accessible is handed to private authorization.
 */
export async function resolveRepositoryForUser(
  url: string,
  userId: string,
  dependencies: RepositoryResolutionDependencies = {},
): Promise<RepositoryResolution> {
  const resolvePublic = dependencies.resolvePublic ?? resolveGitHubRepository;
  try {
    return { repository: await resolvePublic(url), authorization: null };
  } catch (error) {
    if (!(
      error instanceof GitHubRepositoryError &&
      error.code === "private_or_inaccessible"
    )) {
      throw error;
    }
  }

  const authorize =
    dependencies.authorizePrivate ??
    ((privateUrl: string, privateUserId: string) =>
      authorizePrivateRepository(privateUrl, privateUserId, dependencies));
  const authorized = await authorize(url, userId);
  return {
    repository: authorized.repository,
    authorization: {
      installationId: authorized.installationId.toString(),
    },
  };
}

/** Allows existing service tests to keep passing a plain metadata resolver. */
export function normalizeRepositoryResolution(
  value: GitHubRepositoryMetadata | RepositoryResolution,
): RepositoryResolution {
  if ("repository" in value) return value;
  return { repository: value, authorization: null };
}
