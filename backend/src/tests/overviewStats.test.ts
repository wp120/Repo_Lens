import assert from "node:assert/strict";
import test from "node:test";
import {
  getOverviewStats,
  type ConversationRepository,
  type OverviewStatsStore,
} from "../services/overviewStats.js";

function fakeStore(input: {
  repositories: ConversationRepository[];
  readyBranches?: number;
  conversations?: number;
  ingestions?: number;
}): OverviewStatsStore {
  return {
    async listConversationRepositories() {
      return input.repositories;
    },
    async countReadyBranches() {
      return input.readyBranches ?? input.repositories.length;
    },
    async countConversations() {
      return input.conversations ?? 0;
    },
    async countIngestions() {
      return input.ingestions ?? 0;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("counts conversation-capable repos by visibility and reports usage and limits", async () => {
  const repositories: ConversationRepository[] = [
    { githubRepoId: "1001", owner: "acme", name: "public-repo" },
    { githubRepoId: "1001", owner: "acme", name: "public-repo" },
    { githubRepoId: "1002", owner: "acme", name: "private-repo" },
    { githubRepoId: "1003", owner: "acme", name: "hidden-repo" },
  ];
  const requested: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("/public-repo")) return jsonResponse({ private: false });
    if (url.endsWith("/private-repo")) return jsonResponse({ private: true });
    return jsonResponse({ message: "Not Found" }, 404);
  };

  const stats = await getOverviewStats("user-1", {
    store: fakeStore({
      repositories,
      readyBranches: 5,
      conversations: 12,
      ingestions: 2,
    }),
    fetcher,
    now: () => 1_000_000,
  });

  assert.equal(stats.repositories.total, 3);
  assert.equal(stats.repositories.public, 1);
  assert.equal(stats.repositories.private, 2);
  assert.equal(stats.repositories.unknown, 0);
  assert.equal(requested.length, 3);
  assert.equal(stats.usage.readyBranches, 5);
  assert.equal(stats.usage.conversations, 12);
  assert.equal(stats.usage.ingestionsUsed, 2);
  assert.equal(stats.usage.ingestionLimit, stats.limits.lifetimeIngestionsPerUser);
  assert.equal(
    stats.usage.ingestionsRemaining,
    stats.limits.lifetimeIngestionsPerUser - 2,
  );
});

test("marks repos as unknown when GitHub is rate limited and retries on next request", async () => {
  const repository: ConversationRepository = {
    githubRepoId: "2001",
    owner: "acme",
    name: "rate-limited",
  };
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ message: "rate limited" }, 403);
    return jsonResponse({ private: false });
  };
  const dependencies = {
    store: fakeStore({ repositories: [repository] }),
    fetcher,
    now: () => 1_000_000,
  };

  const first = await getOverviewStats("user-2", dependencies);
  assert.equal(first.repositories.unknown, 1);
  assert.equal(first.repositories.public, 0);

  const second = await getOverviewStats("user-2", dependencies);
  assert.equal(second.repositories.public, 1);
  assert.equal(second.repositories.unknown, 0);
  assert.equal(calls, 2);
});

test("caches known visibility across requests", async () => {
  const repository: ConversationRepository = {
    githubRepoId: "3001",
    owner: "acme",
    name: "cached-repo",
  };
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    return jsonResponse({ private: true });
  };
  const dependencies = {
    store: fakeStore({ repositories: [repository] }),
    fetcher,
    now: () => 1_000_000,
  };

  const first = await getOverviewStats("user-3", dependencies);
  const second = await getOverviewStats("user-3", dependencies);
  assert.equal(first.repositories.private, 1);
  assert.equal(second.repositories.private, 1);
  assert.equal(calls, 1);
});
