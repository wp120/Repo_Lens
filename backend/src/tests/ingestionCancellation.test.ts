import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelIngestionJobs,
  type CancellableJob,
  type CancellableQueue,
} from "../jobs/ingestionCancellation.js";
import type { ChunkEmbeddingJob } from "../jobs/chunkEmbeddingQueue.js";
import type { IngestionJob } from "../jobs/ingestionQueue.js";

class FakeJob<T> implements CancellableJob<T> {
  removed = false;

  constructor(
    readonly data: T,
    readonly jobState: string,
    readonly failRemove = false,
  ) {}

  async getState(): Promise<string> {
    return this.jobState;
  }

  async remove(): Promise<void> {
    if (this.failRemove) throw new Error("redis unavailable");
    this.removed = true;
  }
}

class FakeQueue<T> implements CancellableQueue<T> {
  readonly requestedStates: string[][] = [];

  constructor(readonly jobs: Array<FakeJob<T>>) {}

  async getJobs(states: string[]): Promise<Array<CancellableJob<T>>> {
    this.requestedStates.push(states);
    return this.jobs.filter((job) => states.includes(job.jobState));
  }
}

function ingestionJob(
  branchIndexId: string,
  installationId?: string,
): IngestionJob {
  return {
    branchIndexId,
    repositoryId: "repo-1",
    branchName: "main",
    attempt: 1,
    githubInstallationId: installationId,
  };
}

function embeddingJob(
  branchIndexId: string,
  installationId?: string,
): ChunkEmbeddingJob {
  return {
    branchIndexId,
    ingestionAttempt: 1,
    processingToken: "token",
    commitSha: "a".repeat(40),
    chunkIds: ["chunk-1"],
    githubInstallationId: installationId,
  };
}

test("removes only pending jobs in the revoked branch and installation", async () => {
  const ingestion = new FakeQueue([
    new FakeJob(ingestionJob("branch-1", "42"), "waiting"),
    new FakeJob(ingestionJob("branch-1", "42"), "delayed"),
    new FakeJob(ingestionJob("branch-1", "42"), "active"),
    new FakeJob(ingestionJob("branch-1", "43"), "waiting"),
    new FakeJob(ingestionJob("branch-2", "42"), "waiting"),
    new FakeJob(ingestionJob("branch-1", "42"), "paused", true),
  ]);
  const embedding = new FakeQueue([
    new FakeJob(embeddingJob("branch-1", "42"), "waiting"),
    new FakeJob(embeddingJob("branch-1", "43"), "waiting"),
    new FakeJob(embeddingJob("branch-1", "42"), "active"),
  ]);

  const result = await cancelIngestionJobs(
    { branchIndexIds: ["branch-1"], installationId: "42" },
    {
      getIngestionQueue: () => ingestion,
      getEmbeddingQueue: () => embedding,
    },
  );

  assert.deepEqual(result, { removed: 3, active: 2, errors: 1 });
  assert.deepEqual(
    ingestion.jobs.map((job) => job.removed),
    [true, true, false, false, false, false],
  );
  assert.deepEqual(
    embedding.jobs.map((job) => job.removed),
    [true, false, false],
  );
  assert.deepEqual(ingestion.requestedStates, [
    ["waiting", "delayed", "paused"],
    ["active"],
  ]);
});

test("cancels every installation when no installation filter is supplied", async () => {
  const ingestion = new FakeQueue([
    new FakeJob(ingestionJob("branch-1", "42"), "waiting"),
    new FakeJob(ingestionJob("branch-1", "99"), "waiting"),
  ]);
  const embedding = new FakeQueue([
    new FakeJob(embeddingJob("branch-1"), "delayed"),
  ]);

  const result = await cancelIngestionJobs(
    { branchIndexIds: ["branch-1"] },
    {
      getIngestionQueue: () => ingestion,
      getEmbeddingQueue: () => embedding,
    },
  );

  assert.deepEqual(result, { removed: 3, active: 0, errors: 0 });
});

test("returns immediately for an empty scope", async () => {
  const queue = new FakeQueue<FakeJob<IngestionJob>["data"]>([]);
  let called = false;

  const result = await cancelIngestionJobs(
    { branchIndexIds: [] },
    {
      getIngestionQueue: () => {
        called = true;
        return queue;
      },
    },
  );

  assert.deepEqual(result, { removed: 0, active: 0, errors: 0 });
  assert.equal(called, false);
});
