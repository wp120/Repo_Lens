import "./config/loadEnv.js";
import { app } from "./app.js";
import { sessionRedis } from "./config/session.js";
import { prisma } from "./database/prisma.js";
import { closeIngestionQueue } from "./jobs/ingestionQueue.js";
import { closeChunkEmbeddingQueue } from "./jobs/chunkEmbeddingQueue.js";
import { closeVoyageRateLimiter } from "./services/voyageRateLimiter.js";
import {
  closeOAuthRedis,
  connectOAuthRedis,
} from "./services/githubOAuthRedis.js";
import { logProcessMemory } from "./services/memoryLog.js";
import { startWorkerHeartbeat, stopWorkerHeartbeat } from "./services/workerHeartbeat.js";

const port = Number(process.env.PORT ?? 3001);

await sessionRedis.connect();
await connectOAuthRedis();
logProcessMemory("process:start", { component: "api-server" });
startWorkerHeartbeat();
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`RepoLens API listening on http://0.0.0.0:${port}`);
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[api-server] shutting down", { signal });
  stopWorkerHeartbeat();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  await Promise.allSettled([
    sessionRedis.quit(),
    prisma.$disconnect(),
    closeIngestionQueue(),
    closeChunkEmbeddingQueue(),
    closeVoyageRateLimiter(),
    closeOAuthRedis(),
  ]);
  process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void shutdown(signal);
  });
}
