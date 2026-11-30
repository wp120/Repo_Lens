import "./config/loadEnv.js";
import { app } from "./app.js";
import { sessionRedis } from "./config/session.js";
import { prisma } from "./database/prisma.js";
import { closeIngestionQueue } from "./jobs/ingestionQueue.js";
import {
  startIngestionWorker,
  closeIngestionWorker,
} from "./jobs/ingestionWorker.js";
import {
  startChunkEmbeddingWorker,
  closeChunkEmbeddingWorker,
} from "./jobs/chunkEmbeddingWorker.js";
import { closeChunkEmbeddingQueue } from "./jobs/chunkEmbeddingQueue.js";
import { closeGitHubWebhookQueue } from "./jobs/githubWebhookQueue.js";
import {
  startGitHubWebhookWorker,
  closeGitHubWebhookWorker,
} from "./jobs/githubWebhookWorker.js";
import { closeVoyageRateLimiter } from "./services/voyageRateLimiter.js";
import {
  closeOAuthRedis,
  connectOAuthRedis,
} from "./services/githubOAuthRedis.js";

const port = Number(process.env.PORT ?? 3001);

await sessionRedis.connect();
await connectOAuthRedis();
startIngestionWorker();
startChunkEmbeddingWorker();
startGitHubWebhookWorker();
const server = app.listen(port, () => {
  console.log(`RepoLens API listening on http://localhost:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => {
      void Promise.all([
        sessionRedis.quit(),
        prisma.$disconnect(),
        closeIngestionQueue(),
        closeChunkEmbeddingQueue(),
        closeIngestionWorker(),
        closeChunkEmbeddingWorker(),
        closeGitHubWebhookWorker(),
        closeGitHubWebhookQueue(),
        closeVoyageRateLimiter(),
        closeOAuthRedis(),
      ]).finally(() => process.exit(0));
    });
  });
}
