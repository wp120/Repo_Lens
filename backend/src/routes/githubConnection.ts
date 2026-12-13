import { Router } from "express";
import { githubAppInstallationController } from "../controllers/githubAppInstallation.js";
import { githubConnectionController } from "../controllers/githubConnection.js";
import { requireCsrf } from "../middleware/csrf.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireNonDemo } from "../middleware/requireNonDemo.js";

export const githubConnectionRouter = Router();

githubConnectionRouter.get(
  "/connect",
  requireAuth,
  requireNonDemo,
  githubConnectionController.start,
);
githubConnectionRouter.get("/callback", githubConnectionController.callback);
githubConnectionRouter.get(
  "/install",
  requireAuth,
  requireNonDemo,
  githubAppInstallationController.start,
);
githubConnectionRouter.get("/setup", githubAppInstallationController.callback);
githubConnectionRouter.get(
  "/status",
  requireAuth,
  githubConnectionController.status,
);
githubConnectionRouter.delete(
  "/",
  requireAuth,
  requireCsrf,
  requireNonDemo,
  githubConnectionController.disconnect,
);
