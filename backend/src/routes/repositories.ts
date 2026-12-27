import { Router } from "express";
import {
  getRepositoryStats,
  listRepositories,
  initiateIngestion,
  resolveRepository,
} from "../controllers/repositories.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/csrf.js";
import { requireNonDemo } from "../middleware/requireNonDemo.js";

export const repositoriesRouter = Router();

repositoriesRouter.use(requireAuth);
repositoriesRouter.get("/", listRepositories);
repositoriesRouter.get("/stats", getRepositoryStats);
repositoriesRouter.post(
  "/resolve",
  requireCsrf,
  requireNonDemo,
  resolveRepository,
);
repositoriesRouter.post(
  "/ingest",
  requireCsrf,
  requireNonDemo,
  initiateIngestion,
);
