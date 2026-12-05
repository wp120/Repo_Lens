function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

export const ingestionLimits = {
  lifetimeIngestionsPerUser: positiveInteger(
    "REPOLENS_LIFETIME_INGESTION_LIMIT",
    5,
  ),
  repositorySizeKb: positiveInteger("REPOLENS_MAX_REPOSITORY_SIZE_KB", 102400),
  indexableFileCount: positiveInteger("REPOLENS_MAX_INDEXABLE_FILES", 500),
  indexableSourceBytes: positiveInteger("REPOLENS_MAX_INDEXABLE_SOURCE_BYTES", 5242880),
  maxFileSizeBytes: positiveInteger("REPOLENS_MAX_FILE_SIZE_BYTES", 262144),
  maxChunkChars: positiveInteger("REPOLENS_MAX_CHUNK_CHARS", 2500),
  maxTokensPerChunk: positiveInteger("REPOLENS_MAX_TOKENS_PER_CHUNK", 2000),
  embeddingBatchSize: positiveInteger("REPOLENS_EMBEDDING_BATCH_SIZE", 50),
  minChunkChars: positiveInteger("REPOLENS_MIN_CHUNK_CHARS", 500),
  targetChunkChars: positiveInteger("REPOLENS_TARGET_CHUNK_CHARS", 1800),
  chunkOverlapLines: positiveInteger("REPOLENS_CHUNK_OVERLAP_LINES", 3),
};
