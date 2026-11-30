import { prisma as defaultPrisma } from "../database/prisma.js";
import { cancelIngestionJobs } from "../jobs/ingestionCancellation.js";
import {
  getGitHubAppInstallationTokenService,
  type GitHubAppInstallationTokenService,
} from "./githubAppInstallationToken.js";
import { prismaGithubConnectionStore } from "./githubConnection.js";
import {
  hasRemainingAuthorization,
  listInstallationRepositoryIds,
  normalizeInstallationId,
  type RevocationDependencies,
} from "./githubRevocation.js";
import type { ParsedWebhookEvent } from "./githubWebhookEvent.js";
import { cleanupRevokedPrivateRepository } from "./privateDataCleanup.js";

type TokenService = Pick<
  GitHubAppInstallationTokenService,
  "getInstallationTokenDetails" | "invalidateInstallationTokens"
>;

export interface WebhookProcessorDependencies {
  prisma?: typeof defaultPrisma;
  tokenService?: TokenService;
  repositoryAccessChecker?: RevocationDependencies["repositoryAccessChecker"];
  fetcher?: typeof fetch;
  cancelJobs?: typeof cancelIngestionJobs;
  cleanup?: typeof cleanupRevokedPrivateRepository;
  markConnectionRevoked?: (connectionId: string) => Promise<void>;
  hasAuthorization?: (userId: string, githubRepoId: bigint) => Promise<boolean>;
  now?: () => Date;
}

function toBigIntIds(values: readonly string[]): bigint[] {
  const ids: bigint[] = [];
  for (const value of values) {
    try {
      const id = BigInt(value);
      if (id > 0n) ids.push(id);
    } catch {
      // Ignore malformed IDs from otherwise valid payloads.
    }
  }
  return [...new Set(ids)];
}

/**
 * Applies a verified, de-duplicated webhook event. Every operation is
 * idempotent: repeated deliveries re-mark the same state and re-run only
 * guarded cleanup.
 */
export async function processGitHubWebhookEvent(
  event: ParsedWebhookEvent,
  dependencies: WebhookProcessorDependencies = {},
): Promise<void> {
  const db = dependencies.prisma ?? defaultPrisma;
  const tokenService =
    dependencies.tokenService ?? getGitHubAppInstallationTokenService();
  const cancelJobs = dependencies.cancelJobs ?? cancelIngestionJobs;
  const cleanup = dependencies.cleanup ?? cleanupRevokedPrivateRepository;
  const now = dependencies.now ?? (() => new Date());

  const invalidate = async (
    installationId: bigint,
    repositoryIds: bigint[] = [],
  ): Promise<void> => {
    try {
      await tokenService.invalidateInstallationTokens?.(
        installationId,
        repositoryIds.map((id) => Number(id)),
      );
    } catch {
      // Cache eviction failure must not block persistent revocation.
    }
  };

  const privateRepoIdsForUser = async (userId: string): Promise<bigint[]> => {
    // Installation repository rows marked private cover private ingests started
    // before the repository-level is_private column existed. Webhook-only rows
    // stay public so public repository data is never cleaned up.
    const installations = await db.githubAppInstallation.findMany({
      where: { userId },
      select: { id: true },
    });
    const installationRepoIds =
      installations.length === 0
        ? []
        : (
            await db.githubInstallationRepository.findMany({
              where: {
                installationRefId: { in: installations.map((row) => row.id) },
                isPrivate: true,
              },
              select: { githubRepoId: true },
            })
          ).map((row) => row.githubRepoId);

    if (installationRepoIds.length > 0) {
      await db.repository.updateMany({
        where: { githubRepoId: { in: installationRepoIds } },
        data: { isPrivate: true },
      });
    }

    const rows = await db.repository.findMany({
      where: {
        OR: [
          {
            isPrivate: true,
            branchIndexes: { some: { userAccess: { some: { userId } } } },
          },
          { githubRepoId: { in: installationRepoIds } },
        ],
      },
      select: { githubRepoId: true },
    });
    return [...new Set(rows.map((row) => row.githubRepoId))];
  };

  const branchIdsForRepos = async (repoIds: bigint[]): Promise<string[]> => {
    if (repoIds.length === 0) return [];
    const branches = await db.branchIndex.findMany({
      where: { repository: { githubRepoId: { in: repoIds } } },
      select: { id: true },
    });
    return branches.map((branch) => branch.id);
  };

  const revokeRepositories = async (input: {
    userId: string;
    repositoryIds: bigint[];
    installationId?: bigint;
  }): Promise<void> => {
    const branchIds = await branchIdsForRepos(input.repositoryIds);
    await cancelJobs({
      branchIndexIds: branchIds,
      installationId: input.installationId,
    });
    for (const githubRepoId of input.repositoryIds) {
      const remaining = dependencies.hasAuthorization
        ? await dependencies.hasAuthorization(input.userId, githubRepoId)
        : await hasRemainingAuthorization(
            {
              userId: input.userId,
              githubRepoId,
              excludeInstallationId: input.installationId,
            },
            {
              prisma: db,
              tokenService: dependencies.tokenService,
              repositoryAccessChecker: dependencies.repositoryAccessChecker,
              fetcher: dependencies.fetcher,
            },
          );
      if (!remaining) {
        await cleanup({ userId: input.userId, githubRepoId }, { prisma: db });
      }
    }
  };

  if (event.event === "installation") {
    const installationId = normalizeInstallationId(event.installationId ?? "");
    if (installationId === null) return;
    const installation = await db.githubAppInstallation.findUnique({
      where: { installationId },
      select: { id: true, userId: true, uninstalledAt: true },
    });
    if (!installation) return;

    if (event.action === "deleted") {
      await db.githubAppInstallation.update({
        where: { installationId },
        data: {
          isActive: false,
          isSuspended: false,
          suspendedAt: null,
          suspendedBy: null,
          uninstalledAt: now(),
        },
      });
      await invalidate(installationId);
      await revokeRepositories({
        userId: installation.userId,
        repositoryIds: await privateRepoIdsForUser(installation.userId),
        installationId,
      });
      return;
    }

    if (event.action === "suspend") {
      await db.githubAppInstallation.update({
        where: { installationId },
        data: {
          isActive: false,
          isSuspended: true,
          suspendedAt: now(),
          suspendedBy: event.senderLogin ?? null,
        },
      });
      await invalidate(installationId);
      await revokeRepositories({
        userId: installation.userId,
        repositoryIds: await privateRepoIdsForUser(installation.userId),
        installationId,
      });
      return;
    }

    if (event.action === "unsuspend") {
      await db.githubAppInstallation.update({
        where: { installationId },
        data: {
          isActive: installation.uninstalledAt ? false : true,
          isSuspended: false,
          suspendedAt: null,
          suspendedBy: null,
        },
      });
      // Canceled jobs are intentionally not restarted.
      return;
    }

    // Other installation actions do not revoke access.
    return;
  }

  if (event.event === "installation_repositories") {
    const installationId = normalizeInstallationId(event.installationId ?? "");
    if (installationId === null) return;
    const installation = await db.githubAppInstallation.findUnique({
      where: { installationId },
      select: { id: true, userId: true },
    });
    if (!installation) return;

    let removedIds = toBigIntIds(event.repositoryIds);
    if (
      event.action === "removed" &&
      removedIds.length === 0 &&
      event.repositorySelection === "selected" &&
      event.previousRepositorySelection === "all"
    ) {
      // GitHub sends an empty repositories_removed when repository_selection
      // changes from all to selected. Reconcile against actual access.
      const accessible = await listInstallationRepositoryIds(installationId, {
        prisma: db,
        tokenService: dependencies.tokenService,
        repositoryAccessChecker: dependencies.repositoryAccessChecker,
        fetcher: dependencies.fetcher,
      });
      const known = await privateRepoIdsForUser(installation.userId);
      removedIds = known.filter((id) => !accessible.has(id.toString()));
    }

    if (event.action === "added") {
      for (const githubRepoId of toBigIntIds(event.addedRepositoryIds)) {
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
            isPrivate: false,
          },
          // A webhook never changes whether private code was ingested here.
          update: { isAccessible: true },
        });
      }
      if (event.repositorySelection) {
        await db.githubAppInstallation.update({
          where: { installationId },
          data: { repositorySelection: event.repositorySelection },
        });
      }
      return;
    }

    if (event.action !== "removed") return;

    for (const githubRepoId of removedIds) {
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
          isAccessible: false,
          isPrivate: false,
        },
        update: { isAccessible: false },
      });
    }
    if (event.repositorySelection) {
      await db.githubAppInstallation.update({
        where: { installationId },
        data: { repositorySelection: event.repositorySelection },
      });
    }
    await invalidate(installationId, removedIds);
    await revokeRepositories({
      userId: installation.userId,
      repositoryIds: removedIds,
      installationId,
    });
    return;
  }

  if (
    event.event === "github_app_authorization" &&
    event.action === "revoked"
  ) {
    const githubUserId = normalizeInstallationId(event.githubUserId ?? "");
    if (githubUserId === null) return;
    const connection = await db.githubConnection.findUnique({
      where: { githubUserId },
      select: { id: true, userId: true },
    });
    if (!connection) return;

    const markRevoked =
      dependencies.markConnectionRevoked ??
      prismaGithubConnectionStore.markRevoked?.bind(
        prismaGithubConnectionStore,
      );
    if (markRevoked) await markRevoked(connection.id);
    const installations = await db.githubAppInstallation.findMany({
      where: { githubConnectionId: connection.id },
      select: { installationId: true },
    });
    for (const installation of installations) {
      await invalidate(installation.installationId);
    }

    const repositoryIds = await privateRepoIdsForUser(connection.userId);
    const branchIds = await branchIdsForRepos(repositoryIds);
    for (const installation of installations) {
      await cancelJobs({
        branchIndexIds: branchIds,
        installationId: installation.installationId,
      });
    }
    for (const githubRepoId of repositoryIds) {
      await cleanup(
        { userId: connection.userId, githubRepoId },
        { prisma: db },
      );
    }
  }
}
