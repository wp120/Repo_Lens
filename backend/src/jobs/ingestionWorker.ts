import { UnrecoverableError, Worker, type Job } from "bullmq";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRedisConnection } from "../config/redis.js";
import { ingestionLimits } from "../config/ingestionLimits.js";
import { prisma as defaultPrisma } from "../database/prisma.js";
import { fetchBlobContent } from "../services/githubIngestionLimits.js";
import {
  listIndexableInventory,
  stageRepositoryInventory,
  type InventorySummary,
} from "../services/ingestionInventory.js";
import { logProcessMemory } from "../services/memoryLog.js";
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
import {
  prismaCodeChunkStore,
  IngestionOwnershipLostError,
  type CodeChunkStore,
  type StorableCodeChunk,
} from "../services/codeChunkStore.js";
import type { IngestionJob } from "./ingestionQueue.js";
import {
  enqueueChunkEmbeddings,
  type ChunkEmbeddingJob,
} from "./chunkEmbeddingQueue.js";

export interface IngestionWorkerDependencies {
  prisma: typeof defaultPrisma;
  chunkStore: CodeChunkStore;
  fileIsolation?: boolean;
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
  stageInventory: (options: {
    owner: string;
    repository: string;
    commitSha: string;
    branchIndexId: string;
    ingestionAttempt: number;
    processingToken: string;
    fetcher?: typeof fetch;
    onBatch?: (summary: InventorySummary) => void;
  }) => Promise<InventorySummary>;
  listIndexable: (
    branchIndexId: string,
    ingestionAttempt: number,
  ) => AsyncGenerator<import("../services/ingestionInventory.js").IndexableInventoryRow[]>;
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
  stageInventory: (options) => stageRepositoryInventory(options),
  listIndexable: (branchIndexId, ingestionAttempt) =>
    listIndexableInventory(branchIndexId, ingestionAttempt),
  fetchContent: (owner, repo, blobSha, fetcher) =>
    fetchBlobContent(owner, repo, blobSha, fetcher),
  chunker: (path, content, sha, cfg) =>
    chunkSourceFile(path, content, sha, cfg),
  embedder: (texts) => generateVoyageEmbeddings(texts),
};

function logMemory(stage: string, details: Record<string, unknown> = {}): void {
  logProcessMemory(stage, { component: "ingestion-worker", ...details });
}

export async function processIngestionJob(
  jobData: IngestionJob,
  deps: IngestionWorkerDependencies = defaultWorkerDependencies,
  jobId?: string,
): Promise<void> {
  const base = {
    branchIndexId: jobData.branchIndexId,
    attempt: jobData.attempt,
    jobId,
  };
  console.info("[ingestion-worker] job:start", base);
  logMemory("ingestion:job:start", base);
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
    const githubFetch = jobData.githubInstallationId
      ? (deps.createInstallationFetcher ?? createInstallationFetch)({
          installationId: jobData.githubInstallationId,
          repositoryId: branchIndex.repository.githubRepoId,
        })
      : undefined;

    // Resolve branch to specific commit SHA
    const commitSha = await deps.resolveCommit(
      branchIndex.repository.owner,
      branchIndex.repository.name,
      branchIndex.branchName,
      githubFetch,
    );
    logMemory("after:resolveCommit", { ...base, commitSha });

    // Stage complete repository inventory incrementally (bounded memory).
    const inventory = await deps.stageInventory({
      owner: branchIndex.repository.owner,
      repository: branchIndex.repository.name,
      commitSha,
      branchIndexId: branchIndex.id,
      ingestionAttempt: jobData.attempt,
      processingToken,
      fetcher: githubFetch,
      onBatch: (summary) => logMemory("inventory:batch", { ...base, ...summary }),
    });
    logMemory("after:stageInventory", {
      ...base,
      indexableFileCount: inventory.indexableFileCount,
      repositoryFilePathCount: inventory.repositoryFilePathCount,
    });

    if (!deps.enqueueBatchEmbeddings) {
      throw new Error("Chunk embedding enqueue function is not configured for ingestion.");
    }
    if (!deps.chunkStore.stageChunks) {
      throw new Error("Chunk staging is not configured for batch ingestion.");
    }

    let cumulativeBytes = 0;
    let stagedChunkCount = 0;
    let pendingBatchIds: string[] = [];
    const useFileChildProcess =
      deps === defaultWorkerDependencies &&
      process.env.REPOLENS_INGESTION_FILE_ISOLATION !== "0";

    const flushEmbeddingBatch = async (force: boolean): Promise<void> => {
      while (pendingBatchIds.length >= ingestionLimits.embeddingBatchSize || (force && pendingBatchIds.length > 0)) {
        const chunkIds = pendingBatchIds.slice(0, ingestionLimits.embeddingBatchSize);
        pendingBatchIds = pendingBatchIds.slice(chunkIds.length);
        await deps.enqueueBatchEmbeddings!({
          branchIndexId: branchIndex.id,
          ingestionAttempt: jobData.attempt,
          processingToken,
          commitSha,
          chunkIds,
        });
        console.info("Enqueued chunk embedding batch", {
          ...base,
          chunkCount: chunkIds.length,
          final: force && pendingBatchIds.length === 0,
        });
        logMemory(force && pendingBatchIds.length === 0 ? "embedding:batch-enqueued:final" : "embedding:batch-enqueued", {
          ...base,
          chunkCount: chunkIds.length,
          stagedChunkCount,
          pendingBatchIdsRemaining: pendingBatchIds.length,
          final: force && pendingBatchIds.length === 0,
        });
      }
    };

    let fileIndex = 0;
    for await (const batch of deps.listIndexable(branchIndex.id, jobData.attempt)) {
      for (const file of batch) {
        fileIndex += 1;
        logMemory("file:start", {
          ...base,
          file: file.path,
          fileSize: file.size,
          index: fileIndex,
          totalFiles: inventory.indexableFileCount,
        });

        if (useFileChildProcess) {
          const fileResult = await runIngestionFileInChild({
            kind: "file",
            job: jobData,
            jobId,
            processingToken,
            commitSha,
            file,
            cumulativeBytesBeforeFile: cumulativeBytes,
          });
          cumulativeBytes = fileResult.cumulativeBytes;
          stagedChunkCount += fileResult.chunkIds.length;
          // Phase 1: collect IDs only. Enqueue after the full file loop (Phase 2)
          // to avoid embedding/ingestion overlap on the 512MB instance.
          pendingBatchIds.push(...fileResult.chunkIds);
          logMemory("file:child-complete", {
            ...base,
            file: file.path,
            chunkCount: fileResult.chunkIds.length,
            stagedChunkCount,
          });
          continue;
        }

        if (file.size > ingestionLimits.maxFileSizeBytes) {
          throw new Error(`File ${file.path} (${file.size} bytes) exceeds individual file limit (${ingestionLimits.maxFileSizeBytes} bytes).`);
        }
        cumulativeBytes += file.size;
        if (cumulativeBytes > ingestionLimits.indexableSourceBytes) {
          throw new Error(`Cumulative source content exceeds limit (${ingestionLimits.indexableSourceBytes} bytes).`);
        }

        logMemory("file:fetch:before", { ...base, file: file.path, fileSize: file.size });
        const content = await deps.fetchContent(
          branchIndex.repository.owner,
          branchIndex.repository.name,
          file.sha,
          githubFetch,
        );
        logMemory("file:fetch:after", { ...base, file: file.path, contentChars: content.length });
        logMemory("file:fetched", { ...base, file: file.path, contentChars: content.length });

        logMemory("file:chunk:before", { ...base, file: file.path, contentChars: content.length });
        const chunks = await deps.chunker(file.path, content, commitSha, {
          maxChunkChars: ingestionLimits.maxChunkChars,
          minChunkChars: ingestionLimits.minChunkChars,
          targetChunkChars: ingestionLimits.targetChunkChars,
          maxTokensPerChunk: ingestionLimits.maxTokensPerChunk,
          chunkOverlapLines: ingestionLimits.chunkOverlapLines,
        });
        logMemory("file:chunk:after", { ...base, file: file.path, chunkCount: chunks.length });
        logMemory("file:chunked", { ...base, file: file.path, chunkCount: chunks.length });

        if (chunks.length === 0) {
          logMemory("file:skipped-empty", { ...base, file: file.path });
          continue;
        }

        const fileChunks: StorableCodeChunk[] = chunks.map((chunk) => ({
          ...chunk,
          id: stagedChunkId(branchIndex.id, jobData.attempt, chunk),
          embedding: [],
          branchIndexId: branchIndex.id,
          sourceBlobSha: file.sha,
        }));

        logMemory("file:stage-db:before", { ...base, file: file.path, chunkCount: fileChunks.length });
        await deps.chunkStore.stageChunks(branchIndex.id, jobData.attempt, processingToken, fileChunks);
        logMemory("file:stage-db:after", { ...base, file: file.path, chunkCount: fileChunks.length });
        for (const chunk of fileChunks) {
          if (!chunk.id) throw new Error("Staged chunk is missing its database ID.");
          pendingBatchIds.push(chunk.id);
        }
        stagedChunkCount += fileChunks.length;
        // Phase 1: collect IDs only. Enqueue after the full file loop (Phase 2)
        // to avoid embedding/ingestion overlap on the 512MB instance.
        logMemory("file:staged", { ...base, file: file.path, chunkCount: fileChunks.length, stagedChunkCount });
      }
      // Release batch reference before next DB fetch.
    }

    logMemory("ingestion:file-loop:after", {
      ...base,
      stagedChunkCount,
      pendingBatchIds: pendingBatchIds.length,
    });
    await flushEmbeddingBatch(true);
    console.info("Staged chunks for embedding", {
      ...base,
      commitSha,
      chunkCount: stagedChunkCount,
    });
    logMemory("embedding:batch-enqueued:after-final-flush", {
      ...base,
      stagedChunkCount,
      pendingBatchIds: pendingBatchIds.length,
    });

    if (stagedChunkCount === 0) {
      if (!deps.chunkStore.finalizeIngestion) {
        throw new Error("Ingestion finalization is not configured.");
      }
      await deps.chunkStore.finalizeIngestion(branchIndex.id, jobData.attempt, processingToken, commitSha);
      logMemory("ingestion:job:complete", { ...base, stagedChunkCount, finalized: "empty" });
      console.info("[ingestion-worker] job:complete", { ...base, stagedChunkCount, finalized: "empty" });
      return;
    }
    logMemory("ingestion:job:complete", { ...base, stagedChunkCount });
    console.info("[ingestion-worker] job:complete", { ...base, stagedChunkCount });
    return;
  } catch (error) {
    if (error instanceof IngestionOwnershipLostError) {
      return;
    }

    const errorMsg =
      error instanceof Error ? error.message : "Unknown ingestion failure";

    // Revocation, suspension and removed repository access are terminal for
    // this attempt. Fail it under the same attempt/processing-token guard used
    // by chunk staging so staged data is removed without touching a live index.
    if (isPermanentGitHubAuthorizationError(error)) {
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
  } finally {
    logMemory("ingestion:job:before-return", { ...base });
  }
}

/**
 * Maps a processing failure to the error BullMQ should see. Authorization
 * loss is non-retryable; every other failure keeps the configured backoff.
 */
export interface IngestionFileRunnerPayload {
  kind: "file";
  job: IngestionJob;
  jobId?: string;
  processingToken: string;
  commitSha: string;
  file: import("../services/githubIngestionLimits.js").IndexableFileEntry;
  cumulativeBytesBeforeFile: number;
}

export interface IngestionFileRunnerResult {
  chunkIds: string[];
  cumulativeBytes: number;
}

export async function processIngestionFile(
  jobData: IngestionJob,
  processingToken: string,
  commitSha: string,
  file: import("../services/githubIngestionLimits.js").IndexableFileEntry,
  cumulativeBytesBeforeFile: number,
  deps: IngestionWorkerDependencies = defaultWorkerDependencies,
  jobId?: string,
): Promise<IngestionFileRunnerResult> {
  const branchIndex = await deps.prisma.branchIndex.findUnique({
    where: { id: jobData.branchIndexId },
    include: { repository: true },
  });
  if (!branchIndex) {
    throw new Error(`BranchIndex ${jobData.branchIndexId} not found.`);
  }
  if (branchIndex.ingestionAttempt !== jobData.attempt) {
    throw new IngestionOwnershipLostError();
  }
  if (!deps.chunkStore.stageChunks) {
    throw new Error("Chunk staging is not configured for batch ingestion.");
  }

  const githubFetch = jobData.githubInstallationId
    ? (deps.createInstallationFetcher ?? createInstallationFetch)({
        installationId: jobData.githubInstallationId,
        repositoryId: branchIndex.repository.githubRepoId,
      })
    : undefined;

  const maxFileBytes = ingestionLimits.maxFileSizeBytes;
  const maxTotalBytes = ingestionLimits.indexableSourceBytes;
  if (file.size > maxFileBytes) {
    throw new Error(
      `File ${file.path} (${file.size} bytes) exceeds individual file limit (${maxFileBytes} bytes).`,
    );
  }
  const cumulativeBytes = cumulativeBytesBeforeFile + file.size;
  if (cumulativeBytes > maxTotalBytes) {
    throw new Error(
      `Cumulative source content exceeds limit (${maxTotalBytes} bytes).`,
    );
  }

  const base = { branchIndexId: branchIndex.id, attempt: jobData.attempt, jobId, file: file.path };
  logMemory("file:start", {
    ...base,
    fileSize: file.size,
  });
  logMemory("file:fetch:before", { ...base, fileSize: file.size });
  const content = await deps.fetchContent(
    branchIndex.repository.owner,
    branchIndex.repository.name,
    file.sha,
    githubFetch,
  );
  logMemory("file:fetch:after", { ...base, contentChars: content.length });
  logMemory("file:fetched", { ...base, contentChars: content.length });

  logMemory("file:chunk:before", { ...base, contentChars: content.length });
  const chunks = await deps.chunker(file.path, content, commitSha, {
    maxChunkChars: ingestionLimits.maxChunkChars,
    minChunkChars: ingestionLimits.minChunkChars,
    targetChunkChars: ingestionLimits.targetChunkChars,
    maxTokensPerChunk: ingestionLimits.maxTokensPerChunk,
    chunkOverlapLines: ingestionLimits.chunkOverlapLines,
  });
  logMemory("file:chunk:after", { ...base, chunkCount: chunks.length });
  logMemory("file:chunked", { ...base, chunkCount: chunks.length });

  if (chunks.length === 0) {
    logMemory("file:skipped-empty", { ...base });
    return { chunkIds: [], cumulativeBytes };
  }

  const fileChunks: StorableCodeChunk[] = chunks.map((chunk) => ({
    ...chunk,
    id: stagedChunkId(branchIndex.id, jobData.attempt, chunk),
    embedding: [],
    branchIndexId: branchIndex.id,
    sourceBlobSha: file.sha,
  }));

  logMemory("file:stage-db:before", { ...base, chunkCount: fileChunks.length });
  await deps.chunkStore.stageChunks(
    branchIndex.id,
    jobData.attempt,
    processingToken,
    fileChunks,
  );
  logMemory("file:stage-db:after", { ...base, chunkCount: fileChunks.length });
  const chunkIds: string[] = [];
  for (const chunk of fileChunks) {
    if (!chunk.id) throw new Error("Staged chunk is missing its database ID.");
    chunkIds.push(chunk.id);
  }
  logMemory("file:staged", {
    ...base,
    chunkCount: fileChunks.length,
    stagedChunkIdCount: chunkIds.length,
  });
  if (global.gc) {
    global.gc();
    logMemory("file:gc", { ...base });
  }
  return { chunkIds, cumulativeBytes };
}

export function workerFailureError(error: unknown): Error {
  if (isPermanentGitHubAuthorizationError(error)) {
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

interface IngestionRunnerResult {
  ok: boolean;
  unrecoverable?: boolean;
  message?: string;
  chunkIds?: string[];
  cumulativeBytes?: number;
}

function resolveIngestionRunner(): { command: string; args: string[] } {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const jsRunner = path.join(dir, "ingestionJobRunner.js");
  if (existsSync(jsRunner)) {
    return { command: process.execPath, args: [jsRunner] };
  }

  const tsRunner = path.join(dir, "ingestionJobRunner.ts");
  return {
    command: process.execPath,
    args: ["--import", "tsx", tsRunner],
  };
}

async function runIngestionRunner(
  payload: IngestionJob | IngestionFileRunnerPayload,
): Promise<IngestionRunnerResult> {
  const runner = resolveIngestionRunner();
  const isFile =
    typeof payload === "object" &&
    payload !== null &&
    "kind" in payload &&
    (payload as { kind?: unknown }).kind === "file";
  const filePayload = isFile ? (payload as IngestionFileRunnerPayload) : undefined;

  console.info("[ingestion-worker] spawning isolated ingestion process", {
    kind: isFile ? "file" : "job",
    branchIndexId: filePayload?.job.branchIndexId ?? (payload as IngestionJob).branchIndexId,
    attempt: filePayload?.job.attempt ?? (payload as IngestionJob).attempt,
    file: filePayload?.file.path,
    runner: path.basename(runner.args[runner.args.length - 1] ?? "unknown"),
  });

  return await new Promise<IngestionRunnerResult>((resolve, reject) => {
    const child = fork(runner.args[0], runner.args.slice(1), {
      execPath: runner.command,
      stdio: ["pipe", "inherit", "inherit", "ipc"],
      env: process.env,
    });

    let settled = false;
    let runnerResult: IngestionRunnerResult | undefined;

    child.on("message", (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "ok" in message &&
        typeof (message as { ok: unknown }).ok === "boolean"
      ) {
        runnerResult = message as IngestionRunnerResult;
      }
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });

    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      if (runnerResult) {
        resolve(runnerResult);
        return;
      }
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      reject(
        new Error(
          `Ingestion process exited before reporting result (code=${String(code)} signal=${String(signal)}).`,
        ),
      );
    });

    child.stdin?.on("error", (error) => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(error);
    });
    child.stdin?.end(JSON.stringify(payload));
  });
}

async function runIngestionJobInChild(jobData: IngestionJob): Promise<void> {
  const result = await runIngestionRunner(jobData);
  if (result.ok) return;
  const message = result.message?.trim() || "Repository ingestion failed.";
  if (result.unrecoverable) {
    throw new UnrecoverableError(message);
  }
  throw new Error(message);
}

async function runIngestionFileInChild(
  payload: IngestionFileRunnerPayload,
): Promise<IngestionFileRunnerResult> {
  const result = await runIngestionRunner(payload);
  if (!result.ok) {
    const message = result.message?.trim() || "Repository ingestion failed.";
    if (result.unrecoverable) {
      throw new UnrecoverableError(message);
    }
    throw new Error(message);
  }
  if (typeof result.cumulativeBytes !== "number" || !Array.isArray(result.chunkIds)) {
    throw new Error("File ingestion process exited without reporting a file result.");
  }
  return {
    chunkIds: result.chunkIds,
    cumulativeBytes: result.cumulativeBytes,
  };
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
  //
  // Deferred failures such as "job stalled more than allowable limit" are
  // reported as an UnrecoverableError without consuming the remaining retry
  // budget, so the attempt counter must not be used to decide whether they are
  // terminal. Otherwise the job is gone but the branch stays queued/ingesting
  // forever and the dashboard keeps showing it as pending.
  const attemptsMade = job.attemptsMade ?? 1;
  const configuredAttempts = job.opts?.attempts ?? 1;
  const isUnrecoverable =
    error instanceof UnrecoverableError || error.name === "UnrecoverableError";
  if (!isUnrecoverable && attemptsMade < configuredAttempts) {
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
    if (transitioned) {
      return;
    }
    // The ownership-guarded store only claims a branch that is currently
    // `ingesting` with this token. A job that stalled before it was ever
    // claimed is still `queued` (and has no token), so fall through to the
    // attempt-guarded update below instead of leaving it pending forever.
    console.info("Terminal ingestion failure did not own staged state", {
      branchIndexId: job.data.branchIndexId,
      attempt: job.data.attempt,
    });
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
         AND ingestion_attempt = $2::int
         AND status = 'failed'`,
      job.data.branchIndexId,
      job.data.attempt,
    );
  }
}

let ingestionWorker: Worker<IngestionJob> | undefined;

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

export function startIngestionWorker(
  deps: IngestionWorkerDependencies = defaultWorkerDependencies,
): Worker<IngestionJob> {
  if (ingestionWorker) return ingestionWorker;

  const concurrency = positiveIntegerEnv("REPOLENS_INGESTION_CONCURRENCY", 1);

  logProcessMemory("ingestion:worker:create:before", {
    queueName: "repository-ingestion",
    concurrency,
  });
  ingestionWorker = new Worker<IngestionJob>(
    "repository-ingestion",
    async (job: Job<IngestionJob>) => {
      console.info("[ingestion-worker] job:active", {
        jobId: job.id,
        branchIndexId: job.data.branchIndexId,
        attempt: job.data.attempt,
        repositoryId: job.data.repositoryId,
      });
      // Orchestrate ingestion in this worker process (lightweight) but run each
      // file's fetch/chunk/stage in a short-lived child process so native/WASM
      // memory is reclaimed by the OS after every file (critical on 512MB).
      // This keeps at most one extra process alive at a time.
      try {
        await processIngestionJob(job.data, deps, typeof job.id === "string" ? job.id : undefined);
        console.info("[ingestion-worker] job:returned", {
          jobId: job.id,
          branchIndexId: job.data.branchIndexId,
          attempt: job.data.attempt,
        });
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
      concurrency,
      lockDuration: 300_000,
    },
  );
  logProcessMemory("ingestion:worker:create:after", {
    queueName: "repository-ingestion",
    concurrency,
  });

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

