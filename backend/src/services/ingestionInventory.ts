import { randomUUID } from "node:crypto";
import { prisma } from "../database/prisma.js";
import { ingestionLimits } from "../config/ingestionLimits.js";
import { getGitHubJson, GitHubRepositoryError } from "./githubRepository.js";
import { isIndexableSourceFile } from "./githubIngestionLimits.js";

export interface InventoryLimits {
  indexableFileCount: number;
  indexableSourceBytes: number;
  maxFileSizeBytes?: number;
}

export interface InventorySummary {
  repositoryFilePathCount: number;
  indexableFileCount: number;
  indexableSourceBytes: number;
}

interface TreeEntry {
  type?: unknown;
  path?: unknown;
  size?: unknown;
  sha?: unknown;
}

interface TreeResponse {
  truncated?: unknown;
  tree?: unknown;
}

export interface IndexableInventoryRow {
  path: string;
  size: number;
  sha: string;
}

const PERSIST_BATCH_SIZE = 500;
const INDEXABLE_READ_BATCH = 200;

function isTreeEntry(entry: unknown): entry is TreeEntry {
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof (entry as { type?: unknown }).type === "string" &&
    typeof (entry as { path?: unknown }).path === "string"
  );
}

export interface InventoryDb {
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<unknown>;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

export async function stageRepositoryInventory(options: {
  owner: string;
  repository: string;
  commitSha: string;
  branchIndexId: string;
  ingestionAttempt: number;
  processingToken: string;
  limits?: InventoryLimits;
  fetcher?: typeof fetch;
  onBatch?: (summary: InventorySummary) => void;
  db?: InventoryDb;
}): Promise<InventorySummary> {
  const {
    owner,
    repository,
    commitSha,
    branchIndexId,
    ingestionAttempt,
    processingToken,
    limits = ingestionLimits,
    fetcher = fetch,
    onBatch,
    db = prisma as unknown as InventoryDb,
  } = options;

  const apiRoot = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;
  const maxFileBytes = limits.maxFileSizeBytes ?? ingestionLimits.maxFileSizeBytes;

  // Reset staged rows for this attempt (same owner only).
  await db.$executeRawUnsafe(
    `DELETE FROM branch_repository_files
     WHERE branch_index_id = $1::uuid
       AND ingestion_attempt = $2::int
       AND is_active = false
       AND EXISTS (
         SELECT 1 FROM branch_indexes bi
         WHERE bi.id = $1::uuid AND bi.ingestion_attempt = $2::int AND bi.processing_token = $3::uuid
       )`,
    branchIndexId,
    ingestionAttempt,
    processingToken,
  );

  const queue: Array<{ sha: string; prefix: string }> = [{ sha: commitSha, prefix: "" }];
  const visitedTrees = new Set<string>();
  let pending: Array<Record<string, unknown>> = [];
  let repositoryFilePathCount = 0;
  let indexableFileCount = 0;
  let indexableSourceBytes = 0;
  // Totals including rows buffered but not yet flushed (for limit enforcement).
  let seenRepositoryFilePathCount = 0;
  let seenIndexableFileCount = 0;
  let seenIndexableSourceBytes = 0;

  const flush = async () => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    const inserted = await insertInventoryBatch(db, branchIndexId, ingestionAttempt, processingToken, batch);
    repositoryFilePathCount += inserted.repositoryFilePathCount;
    indexableFileCount += inserted.indexableFileCount;
    indexableSourceBytes += inserted.indexableSourceBytes;
    // Reconcile seen totals with actually persisted totals (duplicates/conflicts are ignored).
    seenRepositoryFilePathCount = repositoryFilePathCount;
    seenIndexableFileCount = indexableFileCount;
    seenIndexableSourceBytes = indexableSourceBytes;
    onBatch?.({ repositoryFilePathCount, indexableFileCount, indexableSourceBytes });
  };

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visitedTrees.has(current.sha)) continue;
    visitedTrees.add(current.sha);

    const response = await getGitHubJson<TreeResponse>(
      `${apiRoot}/git/trees/${encodeURIComponent(current.sha)}`,
      fetcher,
    );

    if (response.truncated === true || !Array.isArray(response.tree) || !response.tree.every(isTreeEntry)) {
      throw new GitHubRepositoryError(
        "GitHub returned an incomplete branch file listing. Ingestion cannot be safely started.",
        503,
      );
    }

    for (const entry of response.tree) {
      const rawPath = entry.path;
      if (typeof rawPath !== "string" || rawPath.length === 0) continue;
      const fullPath = current.prefix ? `${current.prefix}/${rawPath}` : rawPath;

      if (entry.type === "tree") {
        if (typeof entry.sha !== "string" || !entry.sha) {
          throw new GitHubRepositoryError(
            "GitHub returned incomplete directory metadata. Ingestion cannot be safely started.",
            503,
          );
        }
        queue.push({ sha: entry.sha, prefix: fullPath });
        continue;
      }

      if (entry.type !== "blob") {
        // Skip symlinks/submodules/unknown non-blob entries.
        continue;
      }

      seenRepositoryFilePathCount += 1;
      const indexable = isIndexableSourceFile(fullPath);
      let sizeBytes: number | null = null;
      const blobSha = typeof entry.sha === "string" ? entry.sha : null;

      if (indexable) {
        if (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0) {
          throw new GitHubRepositoryError(
            "GitHub returned incomplete file-size information. Ingestion cannot be safely started.",
            503,
          );
        }
        if (entry.size > maxFileBytes) {
          throw new GitHubRepositoryError(
            "This repository contains files that exceed the supported individual file size limit.",
            413,
          );
        }
        if (!blobSha) {
          throw new GitHubRepositoryError(
            "GitHub returned incomplete file metadata. Ingestion cannot be safely started.",
            503,
          );
        }
        seenIndexableFileCount += 1;
        seenIndexableSourceBytes += entry.size;
        if (
          seenIndexableFileCount > limits.indexableFileCount ||
          seenIndexableSourceBytes > limits.indexableSourceBytes
        ) {
          throw new GitHubRepositoryError(
            "This branch exceeds the supported file count or source size limit.",
            413,
          );
        }
        sizeBytes = entry.size;
      }

      pending.push({
        id: randomUUID(),
        filePath: fullPath,
        blobSha,
        sizeBytes,
        isIndexable: indexable,
      });

      if (pending.length >= PERSIST_BATCH_SIZE) {
        await flush();
      }
    }

    // Release response payload reference before next fetch.
    (response as { tree?: unknown }).tree = undefined;
  }

  await flush();

  // Mark staged inventory as present for this attempt (used by finalize/failure guards).
  const marked = await db.$executeRawUnsafe(
    `UPDATE branch_indexes
     SET pending_repository_file_paths = $4::jsonb
     WHERE id = $1::uuid AND ingestion_attempt = $2::int AND processing_token = $3::uuid`,
    branchIndexId,
    ingestionAttempt,
    processingToken,
    JSON.stringify({ staged: true, repositoryFilePathCount, indexableFileCount, indexableSourceBytes }),
  );
  if (Number(marked) !== 1) {
    throw new Error("Ingestion execution no longer owns this branch.");
  }

  return { repositoryFilePathCount, indexableFileCount, indexableSourceBytes };
}

async function insertInventoryBatch(
  db: InventoryDb,
  branchIndexId: string,
  ingestionAttempt: number,
  processingToken: string,
  batch: Array<Record<string, unknown>>,
): Promise<InventorySummary> {
  if (batch.length === 0) return { repositoryFilePathCount: 0, indexableFileCount: 0, indexableSourceBytes: 0 };
  const params: unknown[] = [branchIndexId, ingestionAttempt, processingToken];
  const values: string[] = [];
  for (let i = 0; i < batch.length; i++) {
    const row = batch[i];
    const o = 3 + i * 5;
    values.push(`($${o + 1}::uuid,$1::uuid,$2::int,$${o + 2}::text,$${o + 3}::text,$${o + 4}::int,$${o + 5}::boolean)`);
    params.push(row.id, row.filePath, row.blobSha, row.sizeBytes, row.isIndexable);
  }

  const rows = await db.$queryRawUnsafe<Array<{ is_indexable: boolean; size_bytes: number | null }>>(
    `INSERT INTO branch_repository_files
      (id, branch_index_id, ingestion_attempt, file_path, blob_sha, size_bytes, is_indexable)
     SELECT v.id, v.branch_index_id, v.ingestion_attempt, v.file_path, v.blob_sha, v.size_bytes, v.is_indexable
     FROM (VALUES ${values.join(",")}) AS v(id, branch_index_id, ingestion_attempt, file_path, blob_sha, size_bytes, is_indexable)
     WHERE EXISTS (
       SELECT 1 FROM branch_indexes bi
       WHERE bi.id = $1::uuid AND bi.ingestion_attempt = $2::int AND bi.processing_token = $3::uuid
     )
     ON CONFLICT (branch_index_id, ingestion_attempt, file_path) DO NOTHING
     RETURNING is_indexable, size_bytes`,
    ...params,
  );

  // If ownership was lost, no rows may be inserted; detect by re-checking owner.
  if (rows.length === 0) {
    const owner = await db.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM branch_indexes WHERE id = $1::uuid AND ingestion_attempt = $2::int AND processing_token = $3::uuid`,
      branchIndexId,
      ingestionAttempt,
      processingToken,
    );
    if (owner.length === 0) {
      throw new Error("Ingestion execution no longer owns this branch.");
    }
    // Ownership exists but all rows conflicted (duplicates) - count nothing.
  }

  let repositoryFilePathCount = 0;
  let indexableFileCount = 0;
  let indexableSourceBytes = 0;
  for (const row of rows) {
    repositoryFilePathCount += 1;
    if (row.is_indexable) {
      indexableFileCount += 1;
      indexableSourceBytes += Number(row.size_bytes ?? 0);
    }
  }
  return { repositoryFilePathCount, indexableFileCount, indexableSourceBytes };
}

export async function* listIndexableInventory(
  branchIndexId: string,
  ingestionAttempt: number,
  batchSize: number = INDEXABLE_READ_BATCH,
  db: InventoryDb = prisma as unknown as InventoryDb,
): AsyncGenerator<IndexableInventoryRow[]> {
  let offset = 0;
  for (;;) {
    const rows = await db.$queryRawUnsafe<Array<{ file_path: string; blob_sha: string | null; size_bytes: number | null }>>(
      `SELECT file_path, blob_sha, size_bytes
       FROM branch_repository_files
       WHERE branch_index_id = $1::uuid
         AND ingestion_attempt = $2::int
         AND is_indexable = true
         AND is_active = false
       ORDER BY file_path ASC
       LIMIT $3::int OFFSET $4::int`,
      branchIndexId,
      ingestionAttempt,
      batchSize,
      offset,
    );
    if (rows.length === 0) return;
    yield rows.map((r) => ({
      path: r.file_path,
      size: Number(r.size_bytes ?? 0),
      sha: r.blob_sha ?? "",
    }));
    offset += rows.length;
    if (rows.length < batchSize) return;
  }
}
