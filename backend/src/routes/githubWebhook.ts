import express, { Router } from "express";
import { githubWebhookController } from "../controllers/githubWebhook.js";

/**
 * Mounted before the application's `express.json` middleware. GitHub signs
 * the exact bytes it sent, so the body parser here must produce a Buffer that
 * has never been parsed or re-serialized.
 */
export const githubWebhookRouter = Router();

githubWebhookRouter.post(
  "/",
  express.raw({ type: "*/*", limit: "1mb" }),
  githubWebhookController,
);
