import { getIngestionQueue, type IngestionJob } from "./ingestionQueue.js";
import {
  getChunkEmbeddingQueue,
  type ChunkEmbeddingJob,
} from "./chunkEmbeddingQueue.js";

export interface CancellableJob<T> {
  id?: string;
  data: T;
  getState(): Promise<string>;
  remove(): Promise<void>;
}

export interface CancellableQueue<T> {
  getJobs(states: string[]): Promise<Array<CancellableJob<T>>>;
}

export interface IngestionCancellationDependencies {
  getIngestionQueue?: () => CancellableQueue<IngestionJob>;
  getEmbeddingQueue?: () => CancellableQueue<ChunkEmbeddingJob>;
}

export interface CancellationScope {
  branchIndexIds: readonly string[];
  /** Only jobs using this installation are canceled. */
  installationId?: bigint | string;
}

export interface CancellationResult {
  removed: number;
  /** Active jobs cannot be removed; they stop through durable revocation checks. */
  active: number;
  errors: number;
}

function normalizeInstallationId(value: unknown): string | undefined {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return value.trim().replace(/^0+(?=\d)/, "");
  }
  return undefined;
}

function matchesInstallation(
  jobInstallationId: unknown,
  scopeInstallationId: string | undefined,
): boolean {
  if (!scopeInstallationId) return true;
  return normalizeInstallationId(jobInstallationId) === scopeInstallationId;
}

/**
 * Removes waiting/delayed/paused ingestion and embedding jobs for the revoked
 * scope. Active jobs are deliberately left alone: BullMQ cannot stop a running
 * processor, so workers perform durable revocation checks at their checkpoints.
 */
export async function cancelIngestionJobs(
  scope: CancellationScope,
  dependencies: IngestionCancellationDependencies = {},
): Promise<CancellationResult> {
  const branches = new Set(scope.branchIndexIds);
  const scopeInstallationId = normalizeInstallationId(scope.installationId);
  const result: CancellationResult = { removed: 0, active: 0, errors: 0 };
  if (branches.size === 0) return result;

  const ingestionQueue = (
    dependencies.getIngestionQueue ??
    (() => getIngestionQueue() as unknown as CancellableQueue<IngestionJob>)
  )();
  const embeddingQueue = (
    dependencies.getEmbeddingQueue ??
    (() =>
      getChunkEmbeddingQueue() as unknown as CancellableQueue<ChunkEmbeddingJob>)
  )();

  const pendingStates = ["waiting", "delayed", "paused"];
  const removePending = async <T>(
    jobs: Array<CancellableJob<T>>,
    branchIndexId: (data: T) => string,
    installationId: (data: T) => unknown,
  ): Promise<void> => {
    for (const job of jobs) {
      if (!branches.has(branchIndexId(job.data))) continue;
      if (!matchesInstallation(installationId(job.data), scopeInstallationId)) {
        continue;
      }
      try {
        await job.remove();
        result.removed += 1;
      } catch {
        result.errors += 1;
      }
    }
  };

  const [ingestionPending, ingestionActive, embeddingPending, embeddingActive] =
    await Promise.all([
      ingestionQueue.getJobs(pendingStates),
      ingestionQueue.getJobs(["active"]),
      embeddingQueue.getJobs(pendingStates),
      embeddingQueue.getJobs(["active"]),
    ]);

  await removePending(
    ingestionPending,
    (data) => data.branchIndexId,
    (data) => data.githubInstallationId,
  );
  await removePending(
    embeddingPending,
    (data) => data.branchIndexId,
    (data) => data.githubInstallationId,
  );

  result.active = [
    ...ingestionActive.filter(
      (job) =>
        branches.has(job.data.branchIndexId) &&
        matchesInstallation(job.data.githubInstallationId, scopeInstallationId),
    ),
    ...embeddingActive.filter(
      (job) =>
        branches.has(job.data.branchIndexId) &&
        matchesInstallation(job.data.githubInstallationId, scopeInstallationId),
    ),
  ].length;

  return result;
}
