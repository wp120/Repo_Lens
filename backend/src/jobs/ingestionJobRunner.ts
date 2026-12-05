import "../config/loadEnv.js";
import { prisma } from "../database/prisma.js";
import { closeChunkEmbeddingQueue } from "./chunkEmbeddingQueue.js";
import type { IngestionJob } from "./ingestionQueue.js";
import { isPermanentGitHubAuthorizationError } from "../services/githubInstallationFetch.js";
import { processIngestionJob } from "./ingestionWorker.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const raw = (await readStdin()).trim();
  if (!raw) {
    throw new Error("Missing ingestion job payload.");
  }
  const jobData = JSON.parse(raw) as IngestionJob;
  await processIngestionJob(jobData);
}

main()
  .then(() => {
    process.send?.({ ok: true });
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
  });
