import cors from "cors";
import express from "express";
import { getFrontendOrigin, sessionMiddleware } from "./config/session.js";
import { authRouter } from "./routes/auth.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { healthRouter } from "./routes/health.js";
import { repositoriesRouter } from "./routes/repositories.js";
import { conversationsRouter } from "./routes/conversations.js";
import { githubConnectionRouter } from "./routes/githubConnection.js";
import { githubWebhookRouter } from "./routes/githubWebhook.js";

export const app = express();

app.disable("x-powered-by");
if (process.env.NODE_ENV === "production") app.set("trust proxy", 1);
app.use(
  cors({
    origin: getFrontendOrigin(),
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "X-CSRF-Token",
      "X-Hub-Signature-256",
      "X-GitHub-Event",
      "X-GitHub-Delivery",
    ],
  }),
);
// Must precede express.json: webhook signatures cover the original raw bytes.
app.use("/api/integrations/github/webhook", githubWebhookRouter);
app.use(express.json({ limit: "16kb" }));
app.use(sessionMiddleware);
app.use("/api/health", healthRouter);
app.use("/api/auth", authRouter);
app.use("/api/repositories", repositoriesRouter);
app.use("/api/conversations", conversationsRouter);
app.use("/api/integrations/github", githubConnectionRouter);
app.use(errorHandler);
