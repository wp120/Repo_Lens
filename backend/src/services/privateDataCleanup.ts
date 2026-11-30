import { prisma as defaultPrisma } from "../database/prisma.js";
import { Prisma } from "../generated/prisma/client.js";
import { hasRemainingAuthorization } from "./githubRevocation.js";

const BRANCH_BATCH_SIZE = 50;
const ACCESS_BATCH_SIZE = 200;

export type RemainingAuthorizationCheck = (
  userId: string,
  githubRepoId: bigint,
) => Promise<boolean>;

export interface PrivateDataCleanupDependencies {
  prisma?: typeof defaultPrisma;
  hasAuthorization?: RemainingAuthorizationCheck;
}

export interface PrivateCleanupResult {
  branchesInspected: number;
  branchesCleaned: number;
  retainedForOtherUser: boolean;
}

/**
 * Deletes private source-code artifacts for one RepoLens user/repository only
 * after no valid authorization remains. Repository rows, ingestion history,
 * conversations and citations are preserved; public repositories are untouched.
 */
export async function cleanupRevokedPrivateRepository(
  input: { userId: string; githubRepoId: bigint },
  dependencies: PrivateDataCleanupDependencies = {},
): Promise<PrivateCleanupResult> {
  const db = dependencies.prisma ?? defaultPrisma;
  const result: PrivateCleanupResult = {
    branchesInspected: 0,
    branchesCleaned: 0,
    retainedForOtherUser: false,
  };

  const repository = await db.repository.findUnique({
    where: { githubRepoId: input.githubRepoId },
    include: {
      branchIndexes: {
        select: {
          id: true,
          userAccess: { select: { userId: true } },
        },
      },
    },
  });
  if (!repository || !repository.isPrivate) return result;

  const affected = repository.branchIndexes.filter((branch) =>
    branch.userAccess.some((access) => access.userId === input.userId),
  );
  result.branchesInspected = affected.length;
  if (affected.length === 0) return result;
  const branchIds = affected.map((branch) => branch.id);

  // Remove only this user's access. Retrieval and conversation routes check
  // this row, so the user loses indexed-code access immediately.
  for (let index = 0; index < branchIds.length; index += ACCESS_BATCH_SIZE) {
    const batch = branchIds.slice(index, index + ACCESS_BATCH_SIZE);
    await db.userBranchAccess.deleteMany({
      where: { userId: input.userId, branchIndexId: { in: batch } },
    });
  }

  const remaining = await db.userBranchAccess.findMany({
    where: { branchIndexId: { in: branchIds } },
    select: { userId: true },
  });
  const otherUserIds = [
    ...new Set(
      remaining
        .map((access) => access.userId)
        .filter((id) => id !== input.userId),
    ),
  ];

  const authorized: RemainingAuthorizationCheck =
    dependencies.hasAuthorization ??
    ((userId, githubRepoId) =>
      hasRemainingAuthorization({ userId, githubRepoId }));
  for (const otherUserId of otherUserIds) {
    if (await authorized(otherUserId, input.githubRepoId)) {
      // Shared branch rows still serve an authorized user; keep their content.
      result.retainedForOtherUser = true;
      return result;
    }
  }

  // Idempotent and batched: deleting a chunk also removes its embedding and
  // generated search_vector row. Invalidate staged structure and tokens too.
  for (let index = 0; index < branchIds.length; index += BRANCH_BATCH_SIZE) {
    const batch = branchIds.slice(index, index + BRANCH_BATCH_SIZE);
    await db.codeChunk.deleteMany({
      where: { branchIndexId: { in: batch } },
    });
    await db.branchIndex.updateMany({
      where: { id: { in: batch } },
      data: {
        status: "revoked",
        repositoryFilePaths: Prisma.DbNull,
        pendingRepositoryFilePaths: Prisma.DbNull,
        publishedCommitSha: null,
        processingToken: null,
        lastError: "GitHub authorization revoked; private code data removed.",
      },
    });
    result.branchesCleaned += batch.length;
  }

  return result;
}
