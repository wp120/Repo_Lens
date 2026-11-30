import assert from "node:assert/strict";
import test from "node:test";
import type { prisma as PrismaClient } from "../database/prisma.js";
import { Prisma } from "../generated/prisma/client.js";
import { cleanupRevokedPrivateRepository } from "../services/privateDataCleanup.js";

interface TestBranch {
  id: string;
  status: string;
  userAccess: Array<{ userId: string }>;
  deleted?: boolean;
  updated?: Record<string, unknown>;
}

interface Harness {
  prisma: typeof PrismaClient;
  branches: TestBranch[];
  chunkDeletions: string[][];
}

function harness(input: {
  isPrivate: boolean;
  branches: TestBranch[];
  remainingAccess?: Array<{ userId: string; branchIndexId: string }>;
}): Harness {
  const branches = input.branches;
  const chunkDeletions: string[][] = [];
  let access =
    input.remainingAccess ??
    branches.flatMap((branch) =>
      branch.userAccess.map((row) => ({
        userId: row.userId,
        branchIndexId: branch.id,
      })),
    );

  const prisma = {
    repository: {
      findUnique: async () => ({
        id: "repo-row-1",
        githubRepoId: 99n,
        isPrivate: input.isPrivate,
        branchIndexes: branches,
      }),
    },
    userBranchAccess: {
      deleteMany: async (args: {
        where: { userId: string; branchIndexId: { in: string[] } };
      }) => {
        access = access.filter(
          (row) =>
            !(
              row.userId === args.where.userId &&
              args.where.branchIndexId.in.includes(row.branchIndexId)
            ),
        );
        return { count: 1 };
      },
      findMany: async () => access.map((row) => ({ userId: row.userId })),
    },
    codeChunk: {
      deleteMany: async (args: {
        where: { branchIndexId: { in: string[] } };
      }) => {
        chunkDeletions.push(args.where.branchIndexId.in);
        return { count: 2 };
      },
    },
    branchIndex: {
      updateMany: async (args: {
        where: { id: { in: string[] } };
        data: Record<string, unknown>;
      }) => {
        for (const branch of branches) {
          if (args.where.id.in.includes(branch.id)) {
            branch.updated = args.data;
          }
        }
        return { count: args.where.id.in.length };
      },
    },
  } as unknown as typeof PrismaClient;

  return { prisma, branches, chunkDeletions };
}

test("deletes private chunks and structure only for the unauthorized user", async () => {
  const h = harness({
    isPrivate: true,
    branches: [
      { id: "branch-1", status: "ready", userAccess: [{ userId: "user-1" }] },
      { id: "branch-2", status: "ready", userAccess: [{ userId: "user-2" }] },
    ],
  });

  const result = await cleanupRevokedPrivateRepository(
    { userId: "user-1", githubRepoId: 99n },
    { prisma: h.prisma, hasAuthorization: async () => false },
  );

  assert.deepEqual(result, {
    branchesInspected: 1,
    branchesCleaned: 1,
    retainedForOtherUser: false,
  });
  assert.deepEqual(h.chunkDeletions, [["branch-1"]]);
  assert.deepEqual(h.branches[0].updated, {
    status: "revoked",
    repositoryFilePaths: Prisma.DbNull,
    pendingRepositoryFilePaths: Prisma.DbNull,
    publishedCommitSha: null,
    processingToken: null,
    lastError: "GitHub authorization revoked; private code data removed.",
  });
  assert.equal(h.branches[1].updated, undefined);
});

test("keeps shared private content while another user remains authorized", async () => {
  const h = harness({
    isPrivate: true,
    branches: [
      {
        id: "branch-1",
        status: "ready",
        userAccess: [{ userId: "user-1" }, { userId: "user-2" }],
      },
    ],
  });

  const result = await cleanupRevokedPrivateRepository(
    { userId: "user-1", githubRepoId: 99n },
    { prisma: h.prisma, hasAuthorization: async () => true },
  );

  assert.equal(result.retainedForOtherUser, true);
  assert.equal(result.branchesCleaned, 0);
  assert.deepEqual(h.chunkDeletions, []);
  assert.equal(h.branches[0].updated, undefined);
});

test("never treats a public repository as revocable private data", async () => {
  const h = harness({
    isPrivate: false,
    branches: [
      { id: "branch-1", status: "ready", userAccess: [{ userId: "user-1" }] },
    ],
  });

  const result = await cleanupRevokedPrivateRepository(
    { userId: "user-1", githubRepoId: 99n },
    { prisma: h.prisma, hasAuthorization: async () => false },
  );

  assert.deepEqual(result, {
    branchesInspected: 0,
    branchesCleaned: 0,
    retainedForOtherUser: false,
  });
  assert.deepEqual(h.chunkDeletions, []);
  assert.equal(h.branches[0].updated, undefined);
});
