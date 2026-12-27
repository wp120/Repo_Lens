import { ingestionLimits } from "../config/ingestionLimits.js";
import { prisma } from "../database/prisma.js";
import { getGitHubJson, GitHubRepositoryError } from "./githubRepository.js";

const VISIBILITY_CACHE_TTL_MS = 15 * 60 * 1000;
const VISIBILITY_CONCURRENCY = 5;

export type RepositoryVisibility = "private" | "public" | "unknown";

export interface ConversationRepository {
  githubRepoId: string;
  owner: string;
  name: string;
}

export interface OverviewStatsStore {
  listConversationRepositories(userId: string): Promise<ConversationRepository[]>;
  countReadyBranches(userId: string): Promise<number>;
  countConversations(userId: string): Promise<number>;
  countIngestions(userId: string): Promise<number>;
}

export interface OverviewStats {
  repositories: {
    total: number;
    private: number;
    public: number;
    unknown: number;
  };
  usage: {
    readyBranches: number;
    conversations: number;
    ingestionsUsed: number;
    ingestionLimit: number;
    ingestionsRemaining: number;
  };
  limits: typeof ingestionLimits;
}

export interface OverviewStatsDependencies {
  store?: OverviewStatsStore;
  fetcher?: typeof fetch;
  now?: () => number;
}

export const prismaOverviewStatsStore: OverviewStatsStore = {
  async listConversationRepositories(userId) {
    const records = await prisma.userBranchAccess.findMany({
      where: { userId, branchIndex: { status: "ready" } },
      select: {
        branchIndex: {
          select: {
            repository: {
              select: { githubRepoId: true, owner: true, name: true },
            },
          },
        },
      },
    });
    const unique = new Map<string, ConversationRepository>();
    for (const record of records) {
      const repository = record.branchIndex.repository;
      const githubRepoId = repository.githubRepoId.toString();
      if (!unique.has(githubRepoId)) {
        unique.set(githubRepoId, {
          githubRepoId,
          owner: repository.owner,
          name: repository.name,
        });
      }
    }
    return [...unique.values()];
  },
  countReadyBranches(userId) {
    return prisma.userBranchAccess.count({
      where: { userId, branchIndex: { status: "ready" } },
    });
  },
  countConversations(userId) {
    return prisma.conversation.count({ where: { userId } });
  },
  countIngestions(userId) {
    return prisma.userBranchIngestion.count({ where: { userId } });
  },
};

type CacheEntry = { visibility: "private" | "public"; expiresAt: number };
const visibilityCache = new Map<string, CacheEntry>();

export async function getOverviewStats(
  userId: string,
  dependencies: OverviewStatsDependencies = {},
): Promise<OverviewStats> {
  const store = dependencies.store ?? prismaOverviewStatsStore;
  const fetcher = dependencies.fetcher ?? fetch;
  const now = dependencies.now ?? Date.now;

  const [listedRepositories, readyBranches, conversations, ingestionsUsed] =
    await Promise.all([
      store.listConversationRepositories(userId),
      store.countReadyBranches(userId),
      store.countConversations(userId),
      store.countIngestions(userId),
    ]);

  const uniqueRepositories = new Map<string, ConversationRepository>();
  for (const repository of listedRepositories) {
    if (!uniqueRepositories.has(repository.githubRepoId)) {
      uniqueRepositories.set(repository.githubRepoId, repository);
    }
  }
  const repositories = [...uniqueRepositories.values()];

  const visibilities = await resolveVisibilities(repositories, fetcher, now);
  let privateCount = 0;
  let publicCount = 0;
  let unknownCount = 0;
  for (const visibility of visibilities) {
    if (visibility === "private") privateCount += 1;
    else if (visibility === "public") publicCount += 1;
    else unknownCount += 1;
  }

  const ingestionLimit = ingestionLimits.lifetimeIngestionsPerUser;
  return {
    repositories: {
      total: repositories.length,
      private: privateCount,
      public: publicCount,
      unknown: unknownCount,
    },
    usage: {
      readyBranches,
      conversations,
      ingestionsUsed,
      ingestionLimit,
      ingestionsRemaining: Math.max(0, ingestionLimit - ingestionsUsed),
    },
    limits: ingestionLimits,
  };
}

async function resolveVisibilities(
  repositories: ConversationRepository[],
  fetcher: typeof fetch,
  now: () => number,
): Promise<RepositoryVisibility[]> {
  const results: RepositoryVisibility[] = new Array(repositories.length).fill("unknown");
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < repositories.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await getRepositoryVisibility(
        repositories[index],
        fetcher,
        now,
      );
    }
  }

  const workerCount = Math.min(VISIBILITY_CONCURRENCY, repositories.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/**
 * Checks GitHub's public repository metadata for a repo the user already has
 * conversation access to. A 404 means the repo is not publicly visible; since
 * access was authorized through a GitHub App installation, treat it as private.
 */
export async function getRepositoryVisibility(
  repository: ConversationRepository,
  fetcher: typeof fetch,
  now: () => number,
): Promise<RepositoryVisibility> {
  const cached = visibilityCache.get(repository.githubRepoId);
  if (cached && cached.expiresAt > now()) return cached.visibility;

  const url = `https://api.github.com/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
  try {
    const payload = await getGitHubJson<{ private?: unknown }>(url, fetcher);
    if (typeof payload.private !== "boolean") return "unknown";
    const visibility = payload.private ? "private" : "public";
    visibilityCache.set(repository.githubRepoId, {
      visibility,
      expiresAt: now() + VISIBILITY_CACHE_TTL_MS,
    });
    return visibility;
  } catch (error) {
    if (
      error instanceof GitHubRepositoryError &&
      error.code === "not_found"
    ) {
      visibilityCache.set(repository.githubRepoId, {
        visibility: "private",
        expiresAt: now() + VISIBILITY_CACHE_TTL_MS,
      });
      return "private";
    }
    return "unknown";
  }
}
