# Background jobs

BullMQ and Redis are used for two stages of indexing:

- `repository-ingestion` resolves a commit, parses source files, stages chunks,
  and enqueues embedding batches.
- `chunk-embedding` generates and stores embeddings. Once every staged chunk is
  complete, the batch worker finalizes and publishes the branch index.
  Embedding jobs retry up to three times with exponential backoff by default;
  `REPOLENS_CHUNK_EMBEDDING_ATTEMPTS` and
  `REPOLENS_CHUNK_EMBEDDING_BACKOFF_MS` override the attempt count and initial
  delay.

The pre-ingestion MVP limits are centralized in `src/config/ingestionLimits.ts`
and can be overridden with positive integer environment variables:

| Variable                              | Default | Meaning                                                            |
| ------------------------------------- | ------: | ------------------------------------------------------------------ |
| `REPOLENS_LIFETIME_INGESTION_LIMIT`   |       5 | Distinct branch ingestions initiated by a user over their lifetime |
| `REPOLENS_MAX_REPOSITORY_SIZE_KB`     |  102400 | GitHub repository size in KB                                       |
| `REPOLENS_MAX_INDEXABLE_FILES`        |     500 | Tracked source files in a branch                                   |
| `REPOLENS_MAX_INDEXABLE_SOURCE_BYTES` | 5242880 | Combined GitHub-reported size of tracked source files              |
| `REPOLENS_MAX_FILE_SIZE_BYTES`        |  262144 | Maximum allowed size in bytes for an individual indexable file     |
| `REPOLENS_MAX_CHUNK_CHARS`            |    2500 | Maximum character length of a code chunk                           |
| `REPOLENS_MAX_TOKENS_PER_CHUNK`       |    2000 | Maximum estimated tokens in a code chunk                           |
| `REPOLENS_EMBEDDING_BATCH_SIZE`       |      50 | Chunks included in each embedding job                              |
| `REPOLENS_MIN_CHUNK_CHARS`            |     500 | Minimum character threshold before combining small units           |
| `REPOLENS_TARGET_CHUNK_CHARS`         |    1800 | Target character length when combining small units                 |
| `REPOLENS_CHUNK_OVERLAP_LINES`        |       3 | Line overlap for bounded fallback line-based chunking              |

These are the code fallbacks used when a variable is unset. The repository-root
`.env.example` raises the local file limits to 10,000 indexable files,
52,428,800 source bytes, and 1,048,576 bytes per file. Set the variables
explicitly in deployment so effective limits do not depend on which file is
present.

Start the stages locally with
`npm run dev:ingestion-worker --workspace=backend` and
`npm run dev:embedding-worker --workspace=backend`. Compiled deployments use
the matching `npm run start:* --workspace=backend` commands.

GitHub tree truncation triggers a non-recursive traversal fallback; if the repository
cannot be completely and reliably validated, ingestion fails closed. The indexing
worker repeats applicable file, individual file, and content limits while processing.
