import { UnrecoverableError, Worker, type Job } from "bullmq";
import { createHash, randomUUID } from "node:crypto";
import { createRedisConnection } from "../config/redis.js";
import { ingestionLimits } from "../config/ingestionLimits.js";
import { prisma as defaultPrisma } from "../database/prisma.js";
import {
  fetchRepositoryFiles,
  fetchBlobContent,
  type GitHubIngestionLimits,
  type RepositoryFileInventory,
} from "../services/githubIngestionLimits.js";
import {
  createInstallationFetch,
  isPermanentGitHubAuthorizationError,
} from "../services/githubInstallationFetch.js";
import {
  getGitHubJson,
  GitHubRepositoryError,
} from "../services/githubRepository.js";
import {
  chunkSourceFile,
  type CodeChunk,
  type ChunkerConfig,
} from "../services/codeChunker.js";
import { generateVoyageEmbeddings } from "../services/voyageEmbedding.js";
import { buildChunkEmbeddingText } from "../services/embeddingContext.js";
import {
  prismaCodeChunkStore,
  IngestionOwnershipLostError,
  type CodeChunkStore,
  type StorableCodeChunk,
} from "../services/codeChunkStore.js";
import type { IngestionJob } from "./ingestionQueue.js";
import { markInstallationFetch } from "../services/githubApiAuthMarker.js";
import {
  assertIngestionAuthorized,
  isIngestionRevokedError,
  normalizeInstallationId,
  recordInstallationRepository,
} from "../services/githubRevocation.js";
import {
  enqueueChunkEmbeddings,
  type ChunkEmbeddingJob,
} from "./chunkEmbeddingQueue.js";

export interface IngestionWorkerDependencies {
  prisma: typeof defaultPrisma;
  chunkStore: CodeChunkStore;
  enqueueBatchEmbeddings?: (job: ChunkEmbeddingJob) => Promise<void>;
  createInstallationFetcher?: (context: {
    installationId: string | bigint | number;
    repositoryId: bigint;
  }) => typeof fetch;
  resolveCommit: (
    owner: string,
    repo: string,
    branchName: string,
    fetcher?: typeof fetch,
  ) => Promise<string>;
  fetchTree: (
    owner: string,
    repo: string,
    commitSha: string,
    limits?: GitHubIngestionLimits,
    fetcher?: typeof fetch,
  ) => Promise<RepositoryFileInventory>;
  fetchContent: (
    owner: string,
    repo: string,
    blobSha: string,
    fetcher?: typeof fetch,
  ) => Promise<string>;
  chunker: (
    filePath: string,
    content: string,
    commitSha: string,
    config?: ChunkerConfig,
  ) => Promise<CodeChunk[]>;
  embedder: (texts: string[]) => Promise<number[][]>;
  /** Phase 7 revocation checkpoints; no-op for public jobs. */
  assertAuthorized?: (context: {
    installationId: bigint | number | string;
    githubRepoId: bigint;
    branchIndexId: string;
  }) => Promise<void>;
  recordInstallation?: (
    installationId: bigint | number | string,
    githubRepoId: bigint,
  ) => Promise<void>;
}

export async function resolveBranchCommit(
  owner: string,
  repo: string,
  branchName: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const apiRoot = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const branchData = await getGitHubJson<{ commit?: { sha?: unknown } }>(
    `${apiRoot}/branches/${encodeURIComponent(branchName)}`,
    fetcher,
  );

  const sha = branchData.commit?.sha;
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/i.test(sha)) {
    throw new GitHubRepositoryError(
      "GitHub did not provide a valid commit SHA for this branch.",
      502,
    );
  }
  return sha;
}

function stagedChunkId(
  branchIndexId: string,
  ingestionAttempt: number,
  chunk: CodeChunk,
): string {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        branchIndexId,
        ingestionAttempt,
        chunk.commitSha,
        chunk.filePath,
        chunk.startLine,
        chunk.endLine,
        chunk.content,
      ]),
    )
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const defaultWorkerDependencies: IngestionWorkerDependencies = {
  prisma: defaultPrisma,
  chunkStore: prismaCodeChunkStore,
  enqueueBatchEmbeddings: (job) => enqueueChunkEmbeddings(job),
  createInstallationFetcher: (context) => createInstallationFetch(context),
  resolveCommit: (owner, repo, branch, fetcher) =>
    resolveBranchCommit(owner, repo, branch, fetcher),
  fetchTree: (owner, repo, commitSha, limits, fetcher) =>
    fetchRepositoryFiles(owner, repo, commitSha, limits, fetcher),
  fetchContent: (owner, repo, blobSha, fetcher) =>
    fetchBlobContent(owner, repo, blobSha, fetcher),
  chunker: (path, content, sha, cfg) =>
    chunkSourceFile(path, content, sha, cfg),
  embedder: (texts) => generateVoyageEmbeddings(texts),
  assertAuthorized: (context) => assertIngestionAuthorized(context),
  recordInstallation: (installationId, githubRepoId) =>
    recordInstallationRepository(installationId, githubRepoId),
};

export async function processIngestionJob(
  jobData: IngestionJob,
  deps: IngestionWorkerDependencies = defaultWorkerDependencies,
): Promise<void> {
  // The enqueue-time token is reused across retries of this attempt. Legacy
  // jobs that lack it still get a per-execution token.
  const processingToken = jobData.processingToken ?? randomUUID();
  const branchIndex = await deps.prisma.branchIndex.findUnique({
    where: { id: jobData.branchIndexId },
    include: { repository: true },
  });

  if (!branchIndex) {
    console.warn(
      `BranchIndex ${jobData.branchIndexId} not found, skipping job.`,
    );
    return;
  }

  if (branchIndex.status === "ready") {
    console.info(
      `BranchIndex ${jobData.branchIndexId} is already ready, skipping.`,
    );
    return;
  }
  // Skip superseded attempts
  if (branchIndex.ingestionAttempt !== jobData.attempt) {
    console.info(
      `BranchIndex ${jobData.branchIndexId} attempt ${jobData.attempt} is superseded by attempt ${branchIndex.ingestionAttempt}, skipping.`,
    );
    return;
  }

  // Claiming an already-ingesting branch is how stalled BullMQ deliveries resume.
  const transition = await deps.prisma.branchIndex.updateMany({
    where: {
      id: jobData.branchIndexId,
      ingestionAttempt: jobData.attempt,
      status: { in: ["queued", "failed", "ingesting"] },
    },
    data: {
      status: "ingesting",
      lastError: null,
      processingToken,
    },
  });

  if (transition.count === 0) {
    return;
  }

  try {
    // A private job carries only the server-authorized installation ID. The
    // numeric repository ID comes from persisted metadata, never the payload.
    const installationId = jobData.githubInstallationId
      ? normalizeInstallationId(jobData.githubInstallationId)
      : null;
    const authorizationContext = installationId
      ? {
          installationId,
          githubRepoId: branchIndex.repository.githubRepoId,
          branchIndexId: branchIndex.id,
        }
      : null;

    const assertStillAuthorized = async (): Promise<void> => {
      if (authorizationContext && deps.assertAuthorized) {
        await deps.assertAuthorized(authorizationContext);
      }
    };

    let githubFetch: typeof fetch | undefined;
    if (installationId !== null && authorizationContext) {
      if (deps.recordInstallation) {
        await deps.recordInstallation(
          installationId,
          branchIndex.repository.githubRepoId,
        );
      }
      // Check before creating the fetcher and before every authenticated
      // request. The wrapper keeps the installation marker so credentials are
      // never replaced by GITHUB_TOKEN in the shared JSON helper.
      await assertStillAuthorized();
      const baseFetch = (
        deps.createInstallationFetcher ?? createInstallationFetch
      )({
        installationId: jobData.githubInstallationId!,
        repositoryId: branchIndex.repository.githubRepoId,
      });
      // Keep the fetcher identity stable; checkpoints are taken before each
      // authenticated operation below, and the marker prevents GITHUB_TOKEN
      // fallback inside the shared JSON helper.
      githubFetch = markInstallationFetch(baseFetch);
    }

    // Resolve branch to specific commit SHA
    const commitSha = await deps.resolveCommit(
      branchIndex.repository.owner,
      branchIndex.repository.name,
      branchIndex.branchName,
      githubFetch,
    );

    // Retrieve and validate complete file tree and limits
    await assertStillAuthorized();
    const inventory = await deps.fetchTree(
      branchIndex.repository.owner,
      branchIndex.repository.name,
      commitSha,
      ingestionLimits,
      githubFetch,
    );
    if (!deps.chunkStore.stageRepositoryFilePaths) {
      throw new Error("Repository structure staging is not configured.");
    }
    await assertStillAuthorized();
    await deps.chunkStore.stageRepositoryFilePaths(
      branchIndex.id,
      jobData.attempt,
      processingToken,
      inventory.repositoryFilePaths,
    );
    const files = inventory.indexableFiles;

    // Fetch eligible source files with size limits
    const maxFileBytes = ingestionLimits.maxFileSizeBytes;
    const maxTotalBytes = ingestionLimits.indexableSourceBytes;
    let cumulativeBytes = 0;
    const allChunks: StorableCodeChunk[] = [];

    for (const file of files) {
      if (file.size > maxFileBytes) {
        throw new Error(
          `File ${file.path} (${file.size} bytes) exceeds individual file limit (${maxFileBytes} bytes).`,
        );
      }
      cumulativeBytes += file.size;
      if (cumulativeBytes > maxTotalBytes) {
        throw new Error(
          `Cumulative source content exceeds limit (${maxTotalBytes} bytes).`,
        );
      }

      await assertStillAuthorized();
      const content = await deps.fetchContent(
        branchIndex.repository.owner,
        branchIndex.repository.name,
        file.sha,
        githubFetch,
      );

      const chunks = await deps.chunker(file.path, content, commitSha, {
        maxChunkChars: ingestionLimits.maxChunkChars,
        minChunkChars: ingestionLimits.minChunkChars,
        targetChunkChars: ingestionLimits.targetChunkChars,
        maxTokensPerChunk: ingestionLimits.maxTokensPerChunk,
        chunkOverlapLines: ingestionLimits.chunkOverlapLines,
      });

      for (const chunk of chunks) {
        allChunks.push({
          ...chunk,
          embedding: [],
          branchIndexId: branchIndex.id,
          sourceBlobSha: file.sha,
        });
      }
    }

    await assertStillAuthorized();
    if (deps.enqueueBatchEmbeddings) {
      for (const chunk of allChunks) {
        chunk.id ??= stagedChunkId(branchIndex.id, jobData.attempt, chunk);
      }
      if (!deps.chunkStore.stageChunks) {
        throw new Error("Chunk staging is not configured for batch ingestion.");
      }

      await deps.chunkStore.stageChunks(
        branchIndex.id,
        jobData.attempt,
        processingToken,
        allChunks,
      );
      console.info("Staged chunks for embedding", {
        branchIndexId: branchIndex.id,
        ingestionAttempt: jobData.attempt,
        commitSha,
        chunkCount: allChunks.length,
      });

      if (allChunks.length === 0) {
        if (!deps.chunkStore.finalizeIngestion) {
          throw new Error("Ingestion finalization is not configured.");
        }
        await deps.chunkStore.finalizeIngestion(
          branchIndex.id,
          jobData.attempt,
          processingToken,
          commitSha,
        );
      } else {
        for (
          let start = 0;
          start < allChunks.length;
          start += ingestionLimits.embeddingBatchSize
        ) {
          const batch = allChunks.slice(
            start,
            start + ingestionLimits.embeddingBatchSize,
          );
          const chunkIds = batch.map((chunk) => {
            if (!chunk.id) {
              throw new Error("Staged chunk is missing its database ID.");
            }
            return chunk.id;
          });

          await deps.enqueueBatchEmbeddings({
            githubInstallationId: jobData.githubInstallationId,
            branchIndexId: branchIndex.id,
            ingestionAttempt: jobData.attempt,
            processingToken,
            commitSha,
            chunkIds,
          });
          console.info("Enqueued chunk embedding batch", {
            branchIndexId: branchIndex.id,
            ingestionAttempt: jobData.attempt,
            chunkCount: chunkIds.length,
          });
        }
      }
      return;
    }

    // Generate embeddings in batches via Voyage AI
    if (allChunks.length > 0) {
      const texts = allChunks.map((c) => buildChunkEmbeddingText(c));
      const embeddings = await deps.embedder(texts);

      if (embeddings.length !== allChunks.length) {
        throw new Error(
          `Embedding count mismatch (expected ${allChunks.length}, got ${embeddings.length}).`,
        );
      }

      for (let i = 0; i < allChunks.length; i++) {
        allChunks[i].embedding = embeddings[i];
      }
    }

    // Store chunks and embeddings atomically
    await assertStillAuthorized();
    if (!deps.chunkStore.saveChunks) {
      throw new Error("Chunk persistence is not configured.");
    }
    await deps.chunkStore.saveChunks(
      branchIndex.id,
      jobData.attempt,
      processingToken,
      allChunks,
      commitSha,
    );

    const readyTransition = await deps.prisma.branchIndex.updateMany({
      where: {
        id: branchIndex.id,
        ingestionAttempt: jobData.attempt,
        status: "ingesting",
        processingToken,
      },
      data: {
        status: "ready",
        lastError: null,
        processingToken: null,
      },
    });
    if (readyTransition.count === 0) {
      return;
    }
  } catch (error) {
    if (error instanceof IngestionOwnershipLostError) {
      return;
    }

    const errorMsg =
      error instanceof Error ? error.message : "Unknown ingestion failure";

    // Revocation, suspension and removed repository access are terminal for
    // this attempt. Fail it under the same attempt/processing-token guard used
    // by chunk staging so staged data is removed without touching a live index.
    if (
      isPermanentGitHubAuthorizationError(error) ||
      isIngestionRevokedError(error)
    ) {
      try {
        await deps.chunkStore.failIngestion?.(
          branchIndex.id,
          jobData.attempt,
          processingToken,
          errorMsg,
        );
      } catch (cleanupError) {
        if (cleanupError instanceof IngestionOwnershipLostError) {
          return;
        }
        console.error(
          `Failed to clean up after authorization loss for branch ${branchIndex.id}:`,
          cleanupError,
        );
      }
      throw error;
    }

    try {
      if (!deps.enqueueBatchEmbeddings && deps.chunkStore.deleteBranchChunks) {
        await deps.chunkStore.deleteBranchChunks(
          branchIndex.id,
          jobData.attempt,
          processingToken,
        );
      }
    } catch (cleanupError) {
      if (cleanupError instanceof IngestionOwnershipLostError) {
        return;
      }
      console.error(
        `Failed to clean up chunks for branch ${branchIndex.id}:`,
        cleanupError,
      );
    }

    console.error(`Ingestion failed for branch ${branchIndex.id}:`, errorMsg);
    throw error;
  }
}

/**
 * Maps a processing failure to the error BullMQ should see. Authorization
 * loss is non-retryable; every other failure keeps the configured backoff.
 */
export function workerFailureError(error: unknown): Error {
  if (
    isPermanentGitHubAuthorizationError(error) ||
    isIngestionRevokedError(error)
  ) {
    return new UnrecoverableError(
      error instanceof Error
        ? error.message
        : "GitHub authorization was permanently lost.",
    );
  }
  return error instanceof Error
    ? error
    : new Error("Unknown repository ingestion failure.");
}

export async function handleIngestionJobFailure(
  job: Pick<Job<IngestionJob>, "data" | "getState"> &
    Partial<Pick<Job<IngestionJob>, "attemptsMade" | "opts">>,
  error: Error,
  db: IngestionWorkerDependencies["prisma"] = defaultPrisma,
  chunkStore: CodeChunkStore = prismaCodeChunkStore,
): Promise<void> {
  if ((await job.getState()) !== "failed") {
    return;
  }

  // BullMQ emits `failed` for every failed attempt. Only a terminal failure
  // may mark the branch failed and remove its staged data; intermediate
  // failures leave ownership intact for the next retry.
  const attemptsMade = job.attemptsMade ?? 1;
  const configuredAttempts = job.opts?.attempts ?? 1;
  if (attemptsMade < configuredAttempts) {
    return;
  }

  const failureMessage =
    error.message.trim() || "Repository ingestion failed after all retries.";

  if (job.data.processingToken && chunkStore.failIngestion) {
    const transitioned = await chunkStore.failIngestion(
      job.data.branchIndexId,
      job.data.attempt,
      job.data.processingToken,
      failureMessage,
    );
    if (!transitioned) {
      console.info("Ignoring stale terminal ingestion failure", {
        branchIndexId: job.data.branchIndexId,
        attempt: job.data.attempt,
      });
    }
    return;
  }

  const failed = await db.branchIndex.updateMany({
    where: {
      id: job.data.branchIndexId,
      ingestionAttempt: job.data.attempt,
      status: { not: "ready" },
    },
    data: {
      status: "failed",
      lastError: failureMessage.slice(0, 4000),
      processingToken: null,
    },
  });
  if (failed.count > 0) {
    await db.$executeRawUnsafe(
      `UPDATE branch_indexes
       SET pending_repository_file_paths = NULL
       WHERE id = $1::uuid
         AND ingestion_attempt = $2
         AND status = 'failed'`,
      job.data.branchIndexId,
      job.data.attempt,
    );
  }
}

let ingestionWorker: Worker<IngestionJob> | undefined;

export function startIngestionWorker(
  deps: IngestionWorkerDependencies = defaultWorkerDependencies,
): Worker<IngestionJob> {
  if (ingestionWorker) return ingestionWorker;

  ingestionWorker = new Worker<IngestionJob>(
    "repository-ingestion",
    async (job: Job<IngestionJob>) => {
      console.log(
        `Worker starting job for repoId: ${job.data.repositoryId}, branchId: ${job.data.branchIndexId}`,
      );
      try {
        await processIngestionJob(job.data, deps);
      } catch (error) {
        // Revocation, suspension and removed access will never recover on a
        // retry. Preserve the message for failure reporting but stop BullMQ
        // from retrying a job that cannot succeed.
        throw workerFailureError(error);
      }
    },
    {
      connection: createRedisConnection({
        connectTimeout: 10_000,
        retryStrategy: (attempt) =>
          attempt > 3 ? null : Math.min(attempt * 250, 1000),
      }),
      concurrency: 2,
      lockDuration: 300_000,
    },
  );

  ingestionWorker.on("failed", (job, err) => {
    console.error(
      `Job ${job?.id} failed for branchIndex ${job?.data?.branchIndexId}:`,
      err.message,
    );
    if (job) {
      void handleIngestionJobFailure(
        job,
        err,
        deps.prisma,
        deps.chunkStore,
      ).catch((failureError: unknown) => {
        console.error("Could not record terminal ingestion failure", {
          branchIndexId: job.data.branchIndexId,
          attempt: job.data.attempt,
          error:
            failureError instanceof Error
              ? failureError.message
              : "Unknown database error",
        });
      });
    }
  });

  return ingestionWorker;
}

export async function closeIngestionWorker(): Promise<void> {
  if (ingestionWorker) {
    await ingestionWorker.close();
    ingestionWorker = undefined;
  }
}
