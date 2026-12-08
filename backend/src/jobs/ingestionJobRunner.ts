import "../config/loadEnv.js";
import { prisma } from "../database/prisma.js";
import { closeChunkEmbeddingQueue } from "./chunkEmbeddingQueue.js";
import type { IngestionJob } from "./ingestionQueue.js";
import { isPermanentGitHubAuthorizationError } from "../services/githubInstallationFetch.js";
import { processIngestionJob, processIngestionFile } from "./ingestionWorker.js";
import type { IndexableFileEntry } from "../services/githubIngestionLimits.js";

type RunnerPayload =
  | { kind?: "job"; job: IngestionJob; jobId?: string }
  | {
      kind: "file";
      job: IngestionJob;
      jobId?: string;
      processingToken: string;
      commitSha: string;
      file: IndexableFileEntry;
      cumulativeBytesBeforeFile: number;
    };

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<unknown> {
  const raw = (await readStdin()).trim();
  if (!raw) {
    throw new Error("Missing ingestion runner payload.");
  }
  const payload = JSON.parse(raw) as RunnerPayload | IngestionJob;

  if (typeof payload === "object" && payload !== null && "kind" in payload && payload.kind === "file") {
    const p = payload as Extract<RunnerPayload, { kind: "file" }>;
    const result = await processIngestionFile(
      p.job,
      p.processingToken,
      p.commitSha,
      p.file,
      p.cumulativeBytesBeforeFile,
      undefined,
      p.jobId,
    );
    return { ok: true, ...result };
  }

  const jobData =
    typeof payload === "object" && payload !== null && "job" in payload
      ? (payload as { job: IngestionJob }).job
      : (payload as IngestionJob);
  const jobId =
    typeof payload === "object" && payload !== null && "jobId" in payload && typeof (payload as { jobId?: unknown }).jobId === "string"
      ? (payload as { jobId: string }).jobId
      : undefined;
  await processIngestionJob(jobData, undefined, jobId);
  return { ok: true };
}

main()
  .then((result) => {
    process.send?.(result ?? { ok: true });
  })
  .catch((error: unknown) => {
    const message =
      error instanceof Error ? error.message : "Unknown repository ingestion failure.";
    const unrecoverable = isPermanentGitHubAuthorizationError(error);
    console.error("[ingestion-job-runner] failed", { message, unrecoverable });
    process.send?.({ ok: false, unrecoverable, message });
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled([closeChunkEmbeddingQueue(), prisma.$disconnect()]);
    // Ensure the child exits so the OS reclaims native/WASM memory.
    setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
  });
