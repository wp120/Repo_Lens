import assert from "node:assert/strict";
import test from "node:test";
import type { prisma as PrismaClient } from "../database/prisma.js";
import {
  assertIngestionAuthorized,
  hasRemainingAuthorization,
  IngestionRevokedError,
  isIngestionRevokedError,
  normalizeInstallationId,
  recordInstallationRepository,
} from "../services/githubRevocation.js";
import { GitHubRepositoryError } from "../services/githubRepository.js";

interface FakeInstallation {
  id: string;
  installationId: bigint;
  isActive: boolean;
  isSuspended: boolean;
  uninstalledAt: Date | null;
  suspendedAt: Date | null;
  connection: { status: string };
}

function fakePrisma(input: {
  installation?: FakeInstallation | null;
  otherInstallations?: Array<{ installationId: bigint }>;
  repository?: { isAccessible: boolean } | null;
}): typeof PrismaClient {
  return {
    githubAppInstallation: {
      findUnique: async () => input.installation ?? null,
      findMany: async () => input.otherInstallations ?? [],
    },
    githubInstallationRepository: {
      findUnique: async () => input.repository ?? null,
    },
  } as unknown as typeof PrismaClient;
}

function activeInstallation(): FakeInstallation {
  return {
    id: "installation-row-1",
    installationId: 42n,
    isActive: true,
    isSuspended: false,
    uninstalledAt: null,
    suspendedAt: null,
    connection: { status: "connected" },
  };
}

const context = {
  installationId: "42",
  githubRepoId: 99n,
  branchIndexId: "branch-1",
};

test("normalizes installation IDs safely", () => {
  assert.equal(normalizeInstallationId("0042"), 42n);
  assert.equal(normalizeInstallationId(42), 42n);
  assert.equal(normalizeInstallationId(42n), 42n);
  for (const value of ["", "0", "abc", -1, 1.5, 0n]) {
    assert.equal(normalizeInstallationId(value as never), null);
  }
});

test("authorizes an active installation with no recorded repository block", async () => {
  await assert.doesNotReject(
    assertIngestionAuthorized(context, {
      prisma: fakePrisma({ installation: activeInstallation() }),
    }),
  );
});

test("blocks revoked, suspended, uninstalled and disconnected installations", async () => {
  const variants: Array<(row: FakeInstallation) => void> = [
    (row) => {
      row.isActive = false;
    },
    (row) => {
      row.isSuspended = true;
    },
    (row) => {
      row.uninstalledAt = new Date();
    },
    (row) => {
      row.connection.status = "revoked";
    },
  ];

  for (const mutate of variants) {
    const installation = activeInstallation();
    mutate(installation);
    await assert.rejects(
      assertIngestionAuthorized(context, {
        prisma: fakePrisma({ installation }),
      }),
      IngestionRevokedError,
    );
  }

  await assert.rejects(
    assertIngestionAuthorized(context, {
      prisma: fakePrisma({ installation: null }),
    }),
    IngestionRevokedError,
  );
});

test("blocks a repository removed from the installation", async () => {
  await assert.rejects(
    assertIngestionAuthorized(context, {
      prisma: fakePrisma({
        installation: activeInstallation(),
        repository: { isAccessible: false },
      }),
    }),
    /no longer has access/,
  );
});

test("recognizes both durable and GitHub-derived revocation errors", () => {
  assert.equal(isIngestionRevokedError(new IngestionRevokedError()), true);
  assert.equal(
    isIngestionRevokedError(
      new GitHubRepositoryError("gone", 404, "installation_access_lost"),
    ),
    true,
  );
  assert.equal(
    isIngestionRevokedError(
      new GitHubRepositoryError("oops", 500, "temporary"),
    ),
    false,
  );
});

test("finds another authorized installation but keeps data on uncertainty", async () => {
  const prisma = fakePrisma({
    otherInstallations: [
      { installationId: 42n },
      { installationId: 43n },
      { installationId: 44n },
    ],
  });
  const checked: bigint[] = [];

  assert.equal(
    await hasRemainingAuthorization(
      { userId: "user-1", githubRepoId: 99n, excludeInstallationId: 42n },
      {
        prisma,
        repositoryAccessChecker: async ({ installationId, githubRepoId }) => {
          assert.equal(githubRepoId, 99n);
          checked.push(installationId);
          return installationId === 44n;
        },
      },
    ),
    true,
  );
  assert.deepEqual(checked, [43n, 44n]);

  assert.equal(
    await hasRemainingAuthorization(
      { userId: "user-1", githubRepoId: 99n },
      {
        prisma,
        repositoryAccessChecker: async () => false,
      },
    ),
    false,
  );

  assert.equal(
    await hasRemainingAuthorization(
      { userId: "user-1", githubRepoId: 99n },
      {
        prisma,
        repositoryAccessChecker: async () => {
          throw new Error("GitHub unavailable");
        },
      },
    ),
    true,
  );
});

test("records private installation repositories for later cleanup", async () => {
  let stored: { isAccessible: boolean; isPrivate: boolean } | null = null;
  const prisma = {
    githubAppInstallation: {
      findUnique: async () => ({ id: "installation-row-1" }),
    },
    githubInstallationRepository: {
      upsert: async ({
        create,
        update,
      }: {
        create: { isAccessible: boolean; isPrivate: boolean };
        update: { isAccessible: boolean; isPrivate: boolean };
      }) => {
        stored = { ...create, ...update };
        return stored;
      },
    },
  } as unknown as typeof PrismaClient;

  await recordInstallationRepository("42", 99n, { prisma });

  assert.deepEqual(stored, {
    installationRefId: "installation-row-1",
    githubRepoId: 99n,
    isAccessible: true,
    isPrivate: true,
  });
});
