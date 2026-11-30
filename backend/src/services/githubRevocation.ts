import { prisma as defaultPrisma } from "../database/prisma.js";
import {
  getGitHubAppInstallationTokenService,
  type GitHubAppInstallationTokenService,
} from "./githubAppInstallationToken.js";
import { getGitHubJson, GitHubRepositoryError } from "./githubRepository.js";
import {
  hasRequiredPermissions,
  installationContainsRepository,
} from "./privateRepositoryAccess.js";

const PAGE_SIZE = 100;
const MAX_PAGES = 100;

export type TokenService = Pick<
  GitHubAppInstallationTokenService,
  "getInstallationTokenDetails" | "invalidateInstallationTokens"
>;

export interface RevocationDependencies {
  prisma?: typeof defaultPrisma;
  tokenService?: TokenService;
  fetcher?: typeof fetch;
  /** Injected in tests; defaults to GitHub's paginated installation listing. */
  repositoryAccessChecker?: (context: {
    installationId: bigint;
    githubRepoId: bigint;
  }) => Promise<boolean>;
}

export class IngestionRevokedError extends Error {
  constructor(
    message = "GitHub authorization was revoked for this ingestion.",
  ) {
    super(message);
    this.name = "IngestionRevokedError";
  }
}

export function isIngestionRevokedError(error: unknown): boolean {
  return (
    error instanceof IngestionRevokedError ||
    (error instanceof GitHubRepositoryError &&
      (error.code === "installation_access_denied" ||
        error.code === "installation_access_lost"))
  );
}

export function normalizeInstallationId(
  value: bigint | number | string,
): bigint | null {
  try {
    if (typeof value === "bigint") return value > 0n ? value : null;
    if (typeof value === "number") {
      return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null;
    }
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed) || trimmed === "0") return null;
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

/**
 * Durable checkpoint used by workers before every authenticated GitHub request
 * and before staging/finalization. A stale database row can no longer authorize
 * an ingestion after uninstall, suspension, repository removal or OAuth
 * revocation.
 */
export async function assertIngestionAuthorized(
  context: {
    installationId: bigint | number | string;
    githubRepoId: bigint;
    branchIndexId?: string;
  },
  dependencies: RevocationDependencies = {},
): Promise<void> {
  const installationId = normalizeInstallationId(context.installationId);
  if (installationId === null) throw new IngestionRevokedError();
  const db = dependencies.prisma ?? defaultPrisma;

  const installation = await db.githubAppInstallation.findUnique({
    where: { installationId },
    include: { connection: true },
  });
  if (
    !installation ||
    !installation.isActive ||
    installation.isSuspended ||
    installation.uninstalledAt ||
    installation.connection.status !== "connected"
  ) {
    throw new IngestionRevokedError(
      "The GitHub App installation or OAuth connection is no longer active.",
    );
  }

  const repository = await db.githubInstallationRepository.findUnique({
    where: {
      installationRefId_githubRepoId: {
        installationRefId: installation.id,
        githubRepoId: context.githubRepoId,
      },
    },
    select: { isAccessible: true },
  });
  if (repository && !repository.isAccessible) {
    throw new IngestionRevokedError(
      "The installation no longer has access to this repository.",
    );
  }
}

/** Records the actual installation/repository dependency when ingestion starts. */
export async function recordInstallationRepository(
  installationId: bigint | number | string,
  githubRepoId: bigint,
  dependencies: RevocationDependencies = {},
): Promise<void> {
  const id = normalizeInstallationId(installationId);
  if (id === null) return;
  const db = dependencies.prisma ?? defaultPrisma;
  const installation = await db.githubAppInstallation.findUnique({
    where: { installationId: id },
    select: { id: true },
  });
  if (!installation) return;
  await db.githubInstallationRepository.upsert({
    where: {
      installationRefId_githubRepoId: {
        installationRefId: installation.id,
        githubRepoId,
      },
    },
    create: {
      installationRefId: installation.id,
      githubRepoId,
      isAccessible: true,
      isPrivate: true,
    },
    update: { isAccessible: true, isPrivate: true },
  });
}

/** GitHub's actual accessible repository IDs, including pagination. */
export async function listInstallationRepositoryIds(
  installationId: bigint,
  dependencies: RevocationDependencies = {},
): Promise<Set<string>> {
  const tokenService =
    dependencies.tokenService ?? getGitHubAppInstallationTokenService();
  const fetcher = dependencies.fetcher ?? fetch;
  const details =
    await tokenService.getInstallationTokenDetails(installationId);
  if (!hasRequiredPermissions(details.permissions)) return new Set();

  const accessible = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = new URL("https://api.github.com/installation/repositories");
    url.searchParams.set("per_page", String(PAGE_SIZE));
    url.searchParams.set("page", String(page));
    const payload = await getGitHubJson<{
      total_count?: unknown;
      repositories?: unknown;
    }>(url.toString(), fetcher, details.token);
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
        typeof (entry as { id?: unknown }).id === "number"
      ) {
        accessible.add(String((entry as { id: number }).id));
      }
    }
    const total = payload.total_count;
    if (
      payload.repositories.length < PAGE_SIZE ||
      (typeof total === "number" && page * PAGE_SIZE >= total)
    ) {
      break;
    }
  }
  return accessible;
}

/**
 * Returns true when another active installation of this RepoLens user still
 * has actual GitHub access to the repository. Errors are treated as
 * indeterminate (true) so a temporary GitHub failure never deletes content.
 */
export async function hasRemainingAuthorization(
  input: {
    userId: string;
    githubRepoId: bigint;
    excludeInstallationId?: bigint;
  },
  dependencies: RevocationDependencies = {},
): Promise<boolean> {
  const db = dependencies.prisma ?? defaultPrisma;
  const tokenService =
    dependencies.tokenService ?? getGitHubAppInstallationTokenService();
  const fetcher = dependencies.fetcher ?? fetch;
  const installations = await db.githubAppInstallation.findMany({
    where: {
      userId: input.userId,
      isActive: true,
      isSuspended: false,
      uninstalledAt: null,
      connection: { status: "connected" },
    },
    select: { installationId: true },
  });

  for (const installation of installations) {
    if (
      input.excludeInstallationId &&
      installation.installationId === input.excludeInstallationId
    ) {
      continue;
    }
    try {
      const accessible = dependencies.repositoryAccessChecker
        ? await dependencies.repositoryAccessChecker({
            installationId: installation.installationId,
            githubRepoId: input.githubRepoId,
          })
        : await (async () => {
            const details = await tokenService.getInstallationTokenDetails(
              installation.installationId,
            );
            if (!hasRequiredPermissions(details.permissions)) return false;
            return installationContainsRepository(
              input.githubRepoId,
              details.token,
              fetcher,
            );
          })();
      if (accessible) return true;
    } catch {
      // Indeterminate: keep data until a later, successful re-check.
      return true;
    }
  }
  return false;
}
