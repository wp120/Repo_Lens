import "./config/loadEnv.js";
import { prisma } from "./database/prisma.js";
import { closeChunkEmbeddingQueue } from "./jobs/chunkEmbeddingQueue.js";
import { closeChunkEmbeddingWorker, startChunkEmbeddingWorker } from "./jobs/chunkEmbeddingWorker.js";
import { logProcessMemory } from "./services/memoryLog.js";
import { closeVoyageRateLimiter } from "./services/voyageRateLimiter.js";
import { closeHttpServer, startWorkerHealthServer } from "./workerHealthServer.js";

const SERVICE_NAME = "embedding-worker";

logProcessMemory("process:start", { component: SERVICE_NAME });
const worker = startChunkEmbeddingWorker();
const healthServer = startWorkerHealthServer({
  serviceName: SERVICE_NAME,
  portEnvName: "EMBEDDING_WORKER_PORT",
  defaultPort: 3000,
  getStatus: () => ({ worker: worker.isRunning() ? "running" : "stopped" }),
});

let shuttingDown = false;
async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[${SERVICE_NAME}] shutting down`, { signal });
  try {
    await closeHttpServer(healthServer);
  } catch (error) {
    console.error(`[${SERVICE_NAME}] health server close failed`, { error: error instanceof Error ? error.message : String(error) });
  }
  await Promise.allSettled([
    closeChunkEmbeddingWorker(),
    closeChunkEmbeddingQueue(),
    closeVoyageRateLimiter(),
    prisma.$disconnect(),
  ]);
  process.exit(exitCode);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void shutdown(signal, 0);
  });
}

process.once("uncaughtException", (error) => {
  console.error(`[${SERVICE_NAME}] uncaught exception`, { error: error instanceof Error ? error.message : String(error) });
  void shutdown("uncaughtException", 1);
});
process.once("unhandledRejection", (reason) => {
  console.error(`[${SERVICE_NAME}] unhandled rejection`, { error: reason instanceof Error ? reason.message : String(reason) });
  void shutdown("unhandledRejection", 1);
});
