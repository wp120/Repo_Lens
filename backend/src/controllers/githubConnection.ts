import type { RequestHandler } from "express";
import { requestPrefersJson } from "../middleware/requestPrefersJson.js";
import { prismaUserInstallationReader } from "../services/githubAppInstallationStatus.js";
import {
  createGitHubConnectionService,
  type AuthorizationOutcome,
  type GitHubConnectionService,
} from "../services/githubConnection.js";

export interface GitHubConnectionController {
  start: RequestHandler;
  callback: RequestHandler;
  status: RequestHandler;
  disconnect: RequestHandler;
}

function queryString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function settingsRedirect(
  frontendOrigin: string,
  outcome: AuthorizationOutcome,
): string {
  const result = outcome === "invalid_state" ? "invalid" : outcome;
  return `${frontendOrigin}/settings?github=${result}`;
}

export function createGitHubConnectionController(
  service: GitHubConnectionService,
  frontendOrigin: string = process.env.FRONTEND_ORIGIN ??
    "http://127.0.0.1:5173",
): GitHubConnectionController {
  return {
    start(request, response, next) {
      const userId = request.session?.userId;
      if (!userId) {
        response.status(401).json({ error: "Authentication required." });
        return;
      }

      void service
        .startAuthorization(userId)
        .then(({ authorizationUrl }) => {
          if (requestPrefersJson(request)) {
            response.json({ authorizationUrl });
            return;
          }
          response.redirect(302, authorizationUrl);
        })
        .catch(next);
    },

    callback(request, response, next) {
      void service
        .completeAuthorization({
          code: queryString(request.query.code),
          state: queryString(request.query.state),
          error: queryString(request.query.error),
        })
        .then((outcome) =>
          response.redirect(302, settingsRedirect(frontendOrigin, outcome)),
        )
        .catch(next);
    },

    status(request, response, next) {
      const userId = request.session?.userId;
      if (!userId) {
        response.status(401).json({ error: "Authentication required." });
        return;
      }

      void service
        .getStatus(userId)
        .then((status) => response.json(status))
        .catch(next);
    },

    disconnect(request, response, next) {
      const userId = request.session?.userId;
      if (!userId) {
        response.status(401).json({ error: "Authentication required." });
        return;
      }

      void service
        .disconnect(userId)
        .then(() => response.status(204).end())
        .catch(next);
    },
  };
}

export const githubConnectionController = createGitHubConnectionController(
  createGitHubConnectionService({
    installationReader: prismaUserInstallationReader,
  }),
);
