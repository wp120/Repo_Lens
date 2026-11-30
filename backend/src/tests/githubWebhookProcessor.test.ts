import assert from "node:assert/strict";
import test from "node:test";
import type { prisma as PrismaClient } from "../database/prisma.js";
import type { CancellationScope } from "../jobs/ingestionCancellation.js";
import type { ParsedWebhookEvent } from "../services/githubWebhookEvent.js";
import { processGitHubWebhookEvent } from "../services/githubWebhookProcessor.js";

interface FakeInstallation {
  id: string;
  installationId: bigint;
  userId: string;
  githubConnectionId: string;
  isActive: boolean;
  isSuspended: boolean;
  uninstalledAt: Date | null;
  suspendedAt: Date | null;
  suspendedBy: string | null;
  repositorySelection: string;
}

interface FakeInstallationRepo {
  installationRefId: string;
  githubRepoId: bigint;
  isAccessible: boolean;
  isPrivate: boolean;
}

function state() {
  const installations: FakeInstallation[] = [
    {
      id: "installation-row-1",
      installationId: 42n,
      userId: "user-1",
      githubConnectionId: "connection-1",
      isActive: true,
      isSuspended: false,
      uninstalledAt: null,
      suspendedAt: null,
      suspendedBy: null,
      repositorySelection: "all",
    },
  ];
  const installationRepos: FakeInstallationRepo[] = [
    {
      installationRefId: "installation-row-1",
      githubRepoId: 11n,
      isAccessible: true,
      isPrivate: true,
    },
    {
      installationRefId: "installation-row-1",
      githubRepoId: 22n,
      isAccessible: true,
      isPrivate: false,
    },
  ];
  const repositories = [
    { githubRepoId: 11n, isPrivate: true },
    { githubRepoId: 22n, isPrivate: false },
  ];
  const branches = [
    { id: "branch-11", githubRepoId: 11n },
    { id: "branch-22", githubRepoId: 22n },
  ];
  const connections = [
    { id: "connection-1", githubUserId: 7n, userId: "user-1" },
  ];

  const prisma = {
    githubAppInstallation: {
      findUnique: async (args: { where: { installationId: bigint } }) =>
        installations.find(
          (row) => row.installationId === args.where.installationId,
        ) ?? null,
      findMany: async (args?: {
        where?: { userId?: string; githubConnectionId?: string };
      }) => {
        if (args?.where?.userId) {
          return installations.filter(
            (row) => row.userId === args.where?.userId,
          );
        }
        if (args?.where?.githubConnectionId) {
          return installations.filter(
            (row) => row.githubConnectionId === args.where?.githubConnectionId,
          );
        }
        return installations;
      },
      update: async (args: {
        where: { installationId: bigint };
        data: Partial<FakeInstallation>;
      }) => {
        const row = installations.find(
          (candidate) => candidate.installationId === args.where.installationId,
        );
        if (!row) throw new Error("installation not found");
        Object.assign(row, args.data);
        return row;
      },
    },
    githubInstallationRepository: {
      findMany: async (args?: {
        where?: {
          installationRefId?: { in?: string[] };
          isAccessible?: boolean;
          isPrivate?: boolean;
        };
      }) =>
        installationRepos.filter((row) => {
          const ids = args?.where?.installationRefId?.in;
          if (ids && !ids.includes(row.installationRefId)) return false;
          if (
            args?.where?.isAccessible !== undefined &&
            row.isAccessible !== args.where.isAccessible
          ) {
            return false;
          }
          if (
            args?.where?.isPrivate !== undefined &&
            row.isPrivate !== args.where.isPrivate
          ) {
            return false;
          }
          return true;
        }),
      upsert: async (args: {
        where: {
          installationRefId_githubRepoId: {
            installationRefId: string;
            githubRepoId: bigint;
          };
        };
        create: FakeInstallationRepo;
        update: Partial<FakeInstallationRepo>;
      }) => {
        const key = args.where.installationRefId_githubRepoId;
        let row = installationRepos.find(
          (candidate) =>
            candidate.installationRefId === key.installationRefId &&
            candidate.githubRepoId === key.githubRepoId,
        );
        if (!row) {
          row = args.create;
          installationRepos.push(row);
        } else {
          Object.assign(row, args.update);
        }
        return row;
      },
    },
    repository: {
      findMany: async (args: {
        where: { OR: Array<{ githubRepoId?: { in: bigint[] } }> };
      }) => {
        const installationIds =
          args.where.OR.find((clause) => clause.githubRepoId)?.githubRepoId
            ?.in ?? [];
        return repositories
          .filter(
            (row) =>
              (row.isPrivate &&
                !args.where.OR.some((clause) => clause.githubRepoId)) ||
              installationIds.includes(row.githubRepoId),
          )
          .map((row) => ({ githubRepoId: row.githubRepoId }));
      },
      updateMany: async (args: {
        where: { githubRepoId: { in: bigint[] } };
        data: { isPrivate?: boolean };
      }) => {
        let count = 0;
        for (const row of repositories) {
          if (args.where.githubRepoId.in.includes(row.githubRepoId)) {
            Object.assign(row, args.data);
            count += 1;
          }
        }
        return { count };
      },
    },
    branchIndex: {
      findMany: async (args: {
        where: { repository: { githubRepoId: { in: bigint[] } } };
      }) =>
        branches
          .filter((row) =>
            args.where.repository.githubRepoId.in.includes(row.githubRepoId),
          )
          .map((row) => ({ id: row.id })),
    },
    githubConnection: {
      findUnique: async (args: { where: { githubUserId: bigint } }) =>
        connections.find(
          (row) => row.githubUserId === args.where.githubUserId,
        ) ?? null,
    },
  } as unknown as typeof PrismaClient;

  return { prisma, installations, installationRepos, repositories, branches };
}

function harness(accessibleRepoIds: bigint[] = [22n]) {
  const s = state();
  const cancelCalls: CancellationScope[] = [];
  const cleanupCalls: string[] = [];
  const invalidations: Array<{ id: bigint; repos: bigint[] }> = [];
  const revokedConnections: string[] = [];
  const fetcher = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === "string" ? input : String(input);
    assert.match(url, /installation\/repositories/);
    return new Response(
      JSON.stringify({
        total_count: accessibleRepoIds.length,
        repositories: accessibleRepoIds.map((id) => ({ id: Number(id) })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const dependencies = {
    prisma: s.prisma,
    tokenService: {
      async getInstallationTokenDetails() {
        return {
          token: "ghs_test",
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          permissions: { contents: "read" },
        };
      },
      async invalidateInstallationTokens(
        installationId: bigint | number | string,
        repositoryIds: readonly (number | bigint)[] = [],
      ) {
        invalidations.push({
          id: BigInt(installationId),
          repos: repositoryIds.map((id) => BigInt(id)),
        });
        return repositoryIds.length;
      },
    },
    fetcher,
    cancelJobs: async (scope: CancellationScope) => {
      cancelCalls.push(scope);
      return { removed: 0, active: 0, errors: 0 };
    },
    cleanup: async (input: { githubRepoId: bigint }) => {
      cleanupCalls.push(input.githubRepoId.toString());
      return {
        branchesInspected: 1,
        branchesCleaned: 1,
        retainedForOtherUser: false,
      };
    },
    hasAuthorization: async () => false,
    markConnectionRevoked: async (connectionId: string) => {
      revokedConnections.push(connectionId);
    },
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  };

  return {
    ...s,
    dependencies,
    cancelCalls,
    cleanupCalls,
    invalidations,
    revokedConnections,
  };
}

function event(overrides: Partial<ParsedWebhookEvent>): ParsedWebhookEvent {
  return {
    deliveryId: "423e4567-e89b-12d3-a456-426614174003",
    event: "installation",
    action: "deleted",
    installationId: "42",
    repositoryIds: [],
    addedRepositoryIds: [],
    ...overrides,
  };
}

test("installation deleted marks state, invalidates tokens, cancels jobs and cleans private data", async () => {
  const h = harness();

  await processGitHubWebhookEvent(
    event({ senderLogin: "octocat" }),
    h.dependencies,
  );

  assert.equal(h.installations[0].isActive, false);
  assert.equal(
    h.installations[0].uninstalledAt?.toISOString(),
    "2026-01-01T00:00:00.000Z",
  );
  assert.deepEqual(h.invalidations, [{ id: 42n, repos: [] }]);
  assert.equal(h.cancelCalls.length, 1);
  assert.deepEqual(h.cancelCalls[0], {
    branchIndexIds: ["branch-11"],
    installationId: 42n,
  });
  assert.deepEqual(h.cleanupCalls, ["11"]);
});

test("suspend and unsuspend maintain durable active state", async () => {
  const h = harness();

  await processGitHubWebhookEvent(
    event({ action: "suspend", senderLogin: "admin" }),
    h.dependencies,
  );
  assert.equal(h.installations[0].isActive, false);
  assert.equal(h.installations[0].isSuspended, true);
  assert.equal(h.installations[0].suspendedBy, "admin");

  await processGitHubWebhookEvent(
    event({ action: "unsuspend" }),
    h.dependencies,
  );
  assert.equal(h.installations[0].isActive, true);
  assert.equal(h.installations[0].isSuspended, false);

  h.installations[0].uninstalledAt = new Date();
  await processGitHubWebhookEvent(
    event({ action: "unsuspend" }),
    h.dependencies,
  );
  assert.equal(h.installations[0].isActive, false);
});

test("repository removal marks access lost and cleans only the removed repository", async () => {
  const h = harness();

  await processGitHubWebhookEvent(
    event({
      event: "installation_repositories",
      action: "removed",
      repositoryIds: ["11"],
      repositorySelection: "selected",
    }),
    h.dependencies,
  );

  assert.equal(h.installationRepos[0].isAccessible, false);
  assert.equal(h.installationRepos[1].isAccessible, true);
  assert.equal(h.installations[0].repositorySelection, "selected");
  assert.deepEqual(h.invalidations, [{ id: 42n, repos: [11n] }]);
  assert.deepEqual(h.cleanupCalls, ["11"]);
});

test("repository addition records access without revoking anything", async () => {
  const h = harness();

  await processGitHubWebhookEvent(
    event({
      event: "installation_repositories",
      action: "added",
      repositoryIds: [],
      addedRepositoryIds: ["33"],
      repositorySelection: "selected",
    }),
    h.dependencies,
  );

  assert.equal(
    h.installationRepos.some(
      (row) => row.githubRepoId === 33n && row.isAccessible,
    ),
    true,
  );
  assert.equal(h.installations[0].repositorySelection, "selected");
  assert.deepEqual(h.invalidations, []);
  assert.deepEqual(h.cleanupCalls, []);
});

test("all-to-selected with empty removals reconciles actual repository access", async () => {
  const h = harness([22n]);

  await processGitHubWebhookEvent(
    event({
      event: "installation_repositories",
      action: "removed",
      repositoryIds: [],
      repositorySelection: "selected",
      previousRepositorySelection: "all",
    }),
    h.dependencies,
  );

  assert.equal(h.installationRepos[0].isAccessible, false);
  assert.deepEqual(h.invalidations, [{ id: 42n, repos: [11n] }]);
  assert.deepEqual(h.cleanupCalls, ["11"]);
});

test("OAuth authorization revocation disconnects, invalidates and cleans all private repositories", async () => {
  const h = harness();

  await processGitHubWebhookEvent(
    event({
      event: "github_app_authorization",
      action: "revoked",
      installationId: undefined,
      githubUserId: "7",
    }),
    h.dependencies,
  );

  assert.deepEqual(h.revokedConnections, ["connection-1"]);
  assert.deepEqual(h.invalidations, [{ id: 42n, repos: [] }]);
  assert.deepEqual(h.cleanupCalls, ["11"]);
  assert.equal(h.cancelCalls.length, 1);
});
