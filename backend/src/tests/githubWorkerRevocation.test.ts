import assert from "node:assert/strict";
import { UnrecoverableError } from "bullmq";
import test from "node:test";
import {
  processChunkEmbeddingJob,
  type ChunkEmbeddingWorkerDependencies,
} from "../jobs/chunkEmbeddingWorker.js";
import {
  processIngestionJob,
  workerFailureError,
  type IngestionWorkerDependencies,
} from "../jobs/ingestionWorker.js";
import { IngestionRevokedError } from "../services/githubRevocation.js";

test("ingestion stops before GitHub calls and clears staged work when revoked", async () => {
  const branch = {
    id: "branch-1",
    repositoryId: "repo-1",
    branchName: "main",
    status: "ingesting",
    ingestionAttempt: 1,
    processingToken: "token-1",
    repository: { owner: "acme", name: "private", githubRepoId: 99n },
  };
  const failed: unknown[][] = [];
  let githubCalls = 0;

  const deps = {
    prisma: {
      branchIndex: {
        findUnique: async () => branch,
        updateMany: async () => ({ count: 1 }),
      },
    },
    chunkStore: {
      failIngestion: async (...args: unknown[]) => {
        failed.push(args);
        return true;
      },
      stageRepositoryFilePaths: async () => undefined,
      stageChunks: async () => undefined,
    },
    resolveCommit: async () => {
      githubCalls += 1;
      return "a".repeat(40);
    },
    fetchTree: async () => {
      githubCalls += 1;
      throw new Error("should not fetch");
    },
    fetchContent: async () => {
      githubCalls += 1;
      throw new Error("should not fetch");
    },
    chunker: async () => [],
    embedder: async () => [],
    recordInstallation: async () => undefined,
    assertAuthorized: async () => {
      throw new IngestionRevokedError();
    },
  } as unknown as IngestionWorkerDependencies;

  await assert.rejects(
    processIngestionJob(
      {
        branchIndexId: "branch-1",
        repositoryId: "repo-1",
        branchName: "main",
        attempt: 1,
        githubInstallationId: "42",
        processingToken: "token-1",
      },
      deps,
    ),
    IngestionRevokedError,
  );

  assert.equal(githubCalls, 0);
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0], [
    "branch-1",
    1,
    "token-1",
    "GitHub authorization was revoked for this ingestion.",
  ]);
  assert.ok(
    workerFailureError(new IngestionRevokedError()) instanceof
      UnrecoverableError,
  );
});

test("staged embedding batch is not embedded or published after revocation", async () => {
  const branch = {
    id: "branch-1",
    ingestionAttempt: 1,
    processingToken: "token-1",
    status: "ingesting",
    repository: { githubRepoId: 99n },
  };
  const failed: unknown[][] = [];
  let embedCalls = 0;

  const deps = {
    prisma: {
      branchIndex: { findUnique: async () => branch },
    },
    chunkStore: {
      failIngestion: async (...args: unknown[]) => {
        failed.push(args);
        return true;
      },
    },
    fetchChunkBatch: async () => [],
    embedder: async () => {
      embedCalls += 1;
      return [];
    },
    assertAuthorized: async () => {
      throw new IngestionRevokedError();
    },
  } as unknown as ChunkEmbeddingWorkerDependencies;

  await assert.rejects(
    processChunkEmbeddingJob(
      {
        branchIndexId: "branch-1",
        ingestionAttempt: 1,
        processingToken: "token-1",
        commitSha: "a".repeat(40),
        chunkIds: ["chunk-1"],
        githubInstallationId: "42",
      },
      deps,
    ),
    IngestionRevokedError,
  );

  assert.equal(embedCalls, 0);
  assert.equal(failed.length, 1);
});
