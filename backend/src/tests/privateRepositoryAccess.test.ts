import assert from "node:assert/strict";
import test from "node:test";
import { fakeFetch, makeConnectionRow } from "./githubOAuthTestHelpers.js";
import type { GithubConnectionRow } from "../services/githubConnection.js";
import type { GithubAppInstallationRow } from "../services/githubAppInstallation.js";
import { GitHubAppTokenError } from "../services/githubAppInstallationToken.js";
import {
  GitHubRepositoryError,
  type GitHubRepositoryMetadata,
} from "../services/githubRepository.js";
import {
  authorizePrivateRepository,
  PrivateRepositoryAccessError,
} from "../services/privateRepositoryAccess.js";
import {
  resolveRepositoryForUser,
  type RepositoryResolution,
} from "../services/repositoryResolution.js";
import { initiateRepositoryIngestion } from "../services/ingestionFlow.js";
import type { IngestionStore } from "../services/ingestionFlow.js";
import type { IngestionJob } from "../jobs/ingestionQueue.js";

const REPO_URL = "https://github.com/acme/private-repo";
const REPO_ID = 777;
const USER_ID = "user-1";
const CONNECTION_ID = "connection-1";
const PERMISSIONS = { contents: "read", metadata: "read" };

const repository: GitHubRepositoryMetadata = {
  githubRepoId: BigInt(REPO_ID),
  owner: "acme",
  name: "private-repo",
  htmlUrl: REPO_URL,
  defaultBranch: "main",
  branchName: "main",
};

function installationRow(
  overrides: Partial<GithubAppInstallationRow> = {},
): GithubAppInstallationRow {
  const now = new Date();
  return {
    id: "installation-row-1",
    installationId: 101n,
    userId: USER_ID,
    githubConnectionId: CONNECTION_ID,
    githubUserId: 123n,
    accountId: 456n,
    accountLogin: "acme",
    accountType: "Organization",
    repositorySelection: "selected",
    permissions: PERMISSIONS,
    githubCreatedAt: now,
    githubUpdatedAt: now,
    suspendedAt: null,
    suspendedBy: null,
    isSuspended: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

interface HarnessOptions {
  connection?: GithubConnectionRow | null;
  installations?: GithubAppInstallationRow[];
  accessibleInstallationIds?: string[];
  visibleRepoIds?: Record<string, number[]>;
  permissions?: Record<string, string>;
  tokenErrors?: Record<string, Error>;
  repoMetadataStatus?: number;
  reposListingStatus?: number;
  fetchError?: Error;
}

function harness(options: HarnessOptions = {}) {
  const connection =
    options.connection === undefined
      ? makeConnectionRow({ id: CONNECTION_ID, userId: USER_ID })
      : options.connection;
  const installations = options.installations ?? [installationRow()];
  const accessible = new Set(
    options.accessibleInstallationIds ??
      installations.map((row) => row.installationId.toString()),
  );
  const visibleRepoIds =
    options.visibleRepoIds ??
    Object.fromEntries(
      installations
        .filter((row) => accessible.has(row.installationId.toString()))
        .map((row) => [`ghs_${row.installationId.toString()}`, [111, REPO_ID]]),
    );
  const tokenCalls: string[] = [];
  const repoRequests: string[] = [];
  const listingRequests: string[] = [];
  const queries: Array<{ userId: string; connectionId: string }> = [];

  const fetcher = options.fetchError
    ? ((async () => {
        throw options.fetchError;
      }) as typeof fetch)
    : fakeFetch(async (url, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        const authorization = headers?.Authorization ?? "";
        if (String(url).includes("/installation/repositories")) {
          listingRequests.push(authorization);
          if (options.reposListingStatus) {
            return {
              status: options.reposListingStatus,
              body: { message: "rate limited" },
            };
          }
          const token = authorization.replace("Bearer ", "");
          const ids = visibleRepoIds[token] ?? [];
          return {
            body: {
              total_count: ids.length,
              repositories: ids.map((id) => ({ id })),
            },
          };
        }
        if (String(url).includes("/branches/")) {
          return { body: { name: "main" } };
        }
        if (String(url).includes("/repos/acme/private-repo")) {
          repoRequests.push(authorization);
          if (options.repoMetadataStatus) {
            return {
              status: options.repoMetadataStatus,
              body: { message: "denied" },
            };
          }
          // No Authorization header must never succeed for a private repo.
          if (!authorization.startsWith("Bearer ghs_")) {
            return { status: 404, body: { message: "Not Found" } };
          }
          return {
            body: {
              id: REPO_ID,
              name: "private-repo",
              full_name: "acme/private-repo",
              html_url: REPO_URL,
              default_branch: "main",
              private: true,
            },
          };
        }
        return { status: 404, body: { message: "Not Found" } };
      });

  return {
    fetcher,
    installations,
    tokenCalls,
    repoRequests,
    listingRequests,
    queries,
    dependencies: {
      connectionStore: {
        async findByUserId(userId: string) {
          return connection?.userId === userId ? connection : null;
        },
      },
      installationStore: {
        async findByUserAndConnection(userId: string, connectionId: string) {
          queries.push({ userId, connectionId });
          return installations.filter(
            (row) =>
              row.userId === userId && row.githubConnectionId === connectionId,
          );
        },
      },
      tokenService: {
        async getInstallationTokenDetails(
          installationId: bigint | number | string,
        ) {
          const id = installationId.toString();
          tokenCalls.push(id);
          if (options.tokenErrors?.[id]) throw options.tokenErrors[id];
          return {
            token: `ghs_${id}`,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000),
            permissions: options.permissions ?? PERMISSIONS,
          };
        },
      },
      installationAccessibility: async (row: GithubAppInstallationRow) =>
        accessible.has(row.installationId.toString()),
      fetcher,
    },
  };
}

async function expectAccessError(
  promise: Promise<unknown>,
  reason: string,
  statusCode: number,
): Promise<PrivateRepositoryAccessError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof PrivateRepositoryAccessError,
    `expected PrivateRepositoryAccessError, got ${String(caught)}`,
  );
  assert.equal(caught.reason, reason);
  assert.equal(caught.statusCode, statusCode);
  return caught;
}

test("public repositories resolve without any GitHub connection or installation", async () => {
  let authorizeCalls = 0;
  const resolution = await resolveRepositoryForUser(
    "https://github.com/o/p",
    USER_ID,
    {
      resolvePublic: async () => repository,
      authorizePrivate: async () => {
        authorizeCalls += 1;
        throw new Error("public resolution must not authorize privately");
      },
      connectionStore: {
        async findByUserId() {
          throw new Error(
            "public resolution must not query GitHub connections",
          );
        },
      },
    },
  );

  assert.deepEqual(resolution, { repository, authorization: null });
  assert.equal(authorizeCalls, 0);
});

test("a private repository without a connected GitHub account is rejected", async () => {
  const h = harness({ connection: null });
  const error = await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, h.dependencies),
    "connection_required",
    400,
  );
  assert.match(error.message, /Connect your GitHub account/);
  assert.equal(h.tokenCalls.length, 0);
  assert.equal(h.queries.length, 0);
});

test("a private repository without a GitHub App installation is rejected", async () => {
  const h = harness({ installations: [] });
  const error = await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, h.dependencies),
    "installation_required",
    403,
  );
  assert.match(error.message, /install the RepoLens GitHub App/i);
  assert.equal(h.tokenCalls.length, 0);
});

test("a private repository is authorized through a verified installation", async () => {
  const h = harness();
  const result = await authorizePrivateRepository(
    REPO_URL,
    USER_ID,
    h.dependencies,
  );

  assert.equal(result.installationId, 101n);
  assert.equal(result.repository.githubRepoId, BigInt(REPO_ID));
  assert.deepEqual(h.tokenCalls, ["101"]);
  assert.deepEqual(h.repoRequests, ["Bearer ghs_101"]);
  assert.deepEqual(h.listingRequests, ["Bearer ghs_101"]);
  assert.deepEqual(h.queries, [
    { userId: USER_ID, connectionId: CONNECTION_ID },
  ]);
  const serialized = JSON.stringify(result, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  assert.equal(serialized.includes("ghs_"), false);
});

test("personal and organization installations are both supported", async () => {
  for (const accountType of ["User", "Organization"] as const) {
    const h = harness({
      installations: [
        installationRow({
          id: `row-${accountType}`,
          installationId: accountType === "User" ? 301n : 302n,
          accountType,
          accountLogin: "acme",
        }),
      ],
    });
    const result = await authorizePrivateRepository(
      REPO_URL,
      USER_ID,
      h.dependencies,
    );
    assert.equal(result.installationId, accountType === "User" ? 301n : 302n);
  }
});

test("multiple installations are tried until one can access the repository", async () => {
  const h = harness({
    installations: [
      installationRow({
        id: "row-1",
        installationId: 401n,
        repositorySelection: "all",
      }),
      installationRow({
        id: "row-2",
        installationId: 402n,
        repositorySelection: "selected",
      }),
    ],
    accessibleInstallationIds: ["401", "402"],
    visibleRepoIds: { ghs_401: [], ghs_402: [999, REPO_ID] },
  });

  const result = await authorizePrivateRepository(
    REPO_URL,
    USER_ID,
    h.dependencies,
  );
  assert.equal(result.installationId, 402n);
  assert.deepEqual(h.tokenCalls, ["401", "402"]);
});

test("a selected-repository installation can authorize a selected repository", async () => {
  const h = harness({
    visibleRepoIds: { ghs_101: [111, REPO_ID, 222] },
  });
  const result = await authorizePrivateRepository(
    REPO_URL,
    USER_ID,
    h.dependencies,
  );
  assert.equal(result.installationId, 101n);
});

test("an installation without access to the repository is rejected with guidance", async () => {
  const h = harness({ visibleRepoIds: { ghs_101: [42] } });
  const error = await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, h.dependencies),
    "repository_not_accessible",
    403,
  );
  assert.match(
    error.message,
    /install or reconfigure the RepoLens GitHub App/i,
  );
});

test("suspended and invalid installations are skipped, never used", async () => {
  const suspended = harness({
    installations: [
      installationRow({ isSuspended: true, suspendedAt: new Date() }),
    ],
  });
  await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, suspended.dependencies),
    "installation_suspended",
    403,
  );
  assert.deepEqual(suspended.tokenCalls, []);

  const uninstalled = harness({
    tokenErrors: {
      "101": new GitHubAppTokenError(
        "The GitHub App installation no longer exists.",
        "installation_not_found",
        404,
      ),
    },
  });
  await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, uninstalled.dependencies),
    "installation_unavailable",
    403,
  );
  assert.deepEqual(uninstalled.tokenCalls, ["101"]);
});

test("installations from another RepoLens user or connection are never usable", async () => {
  const h = harness({
    installations: [
      installationRow({
        id: "other-user",
        userId: "user-2",
        installationId: 999n,
      }),
      installationRow({
        id: "other-connection",
        githubConnectionId: "connection-2",
        installationId: 998n,
      }),
    ],
  });
  await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, h.dependencies),
    "installation_required",
    403,
  );
  assert.deepEqual(h.queries, [
    { userId: USER_ID, connectionId: CONNECTION_ID },
  ]);
  assert.equal(h.tokenCalls.length, 0);
});

test("missing required repository permissions blocks authorization", async () => {
  const h = harness({ permissions: { contents: "none", metadata: "read" } });
  const error = await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, h.dependencies),
    "insufficient_permissions",
    403,
  );
  assert.match(error.message, /Contents: read/);
  assert.equal(h.repoRequests.length, 0);
});

test("GitHub API rate limits and temporary failures are distinct from authorization failures", async () => {
  const limited = harness({ reposListingStatus: 429 });
  const limitedError = await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, limited.dependencies),
    "temporary",
    503,
  );
  assert.match(limitedError.message, /try again/i);

  const network = harness({ fetchError: new Error("socket hang up") });
  await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, network.dependencies),
    "temporary",
    503,
  );

  const tokenRateLimit = harness({
    tokenErrors: {
      "101": new GitHubAppTokenError("rate limited", "rate_limited", 503),
    },
  });
  await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, tokenRateLimit.dependencies),
    "temporary",
    503,
  );
});

test("a repository hidden from the installation is not treated as publicly accessible", async () => {
  const h = harness({ repoMetadataStatus: 404 });
  const error = await expectAccessError(
    authorizePrivateRepository(REPO_URL, USER_ID, h.dependencies),
    "repository_not_accessible",
    403,
  );
  assert.doesNotMatch(error.message, /public repository/i);
});

class FakeIngestionStore implements IngestionStore {
  async findBranchIndex(): Promise<null> {
    return null;
  }
  async attachUser(): Promise<void> {}
  async acceptIngestion() {
    return {
      state: "accepted" as const,
      branch: {
        id: "branch-1",
        repositoryId: "repo-1",
        branchName: "main",
        status: "queued",
        attempt: 1,
      },
    };
  }
  async markEnqueueFailed(): Promise<void> {}
}

test("authorized installation context reaches the job payload without any access token", async () => {
  const jobs: IngestionJob[] = [];
  const resolution: RepositoryResolution = {
    repository,
    authorization: { installationId: "101" },
  };
  const result = await initiateRepositoryIngestion(REPO_URL, USER_ID, {
    store: new FakeIngestionStore(),
    queue: async (job) => {
      jobs.push(job);
    },
    resolve: async () => resolution,
    checkLimits: async () => undefined,
    lifetimeLimit: 5,
  });

  assert.equal(result.authorization?.installationId, "101");
  assert.equal(jobs.length, 1);
  assert.deepEqual(Object.keys(jobs[0]).sort(), [
    "attempt",
    "branchIndexId",
    "branchName",
    "githubInstallationId",
    "processingToken",
    "repositoryId",
  ]);
  assert.equal(jobs[0].githubInstallationId, "101");
  assert.match(
    jobs[0].processingToken ?? "",
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  const serialized = JSON.stringify(jobs[0]);
  for (const secretPrefix of ["ghs_", "ghu_", "gho_", "ghr_", "eyJ", "-----BEGIN"]) {
    assert.equal(serialized.includes(secretPrefix), false);
  }
});

test("unified resolution only enters private authorization for private/inaccessible repos", async () => {
  const h = harness();
  let privateCalls = 0;
  const authorized = await resolveRepositoryForUser(REPO_URL, USER_ID, {
    ...h.dependencies,
    resolvePublic: async () => {
      throw new GitHubRepositoryError(
        "not publicly accessible",
        404,
        "private_or_inaccessible",
      );
    },
    authorizePrivate: async (url, userId) => {
      privateCalls += 1;
      return authorizePrivateRepository(url, userId, h.dependencies);
    },
  });
  assert.equal(privateCalls, 1);
  assert.deepEqual(authorized.authorization, { installationId: "101" });
  assert.equal(authorized.repository.githubRepoId, BigInt(REPO_ID));

  const temporaryCalls = { count: 0 };
  await assert.rejects(
    resolveRepositoryForUser(REPO_URL, USER_ID, {
      ...h.dependencies,
      resolvePublic: async () => {
        throw new GitHubRepositoryError("rate limited", 503, "temporary");
      },
      authorizePrivate: async () => {
        temporaryCalls.count += 1;
        throw new Error("must not authorize");
      },
    }),
    /rate limited/,
  );
  assert.equal(temporaryCalls.count, 0);
});
