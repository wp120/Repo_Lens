import type { RequestHandler } from "express";
import { requestPrefersJson } from "../middleware/requestPrefersJson.js";
import {
  createGitHubAppInstallationService,
  InstallationFlowError,
  type GitHubAppInstallationService,
  type InstallationOutcome,
} from "../services/githubAppInstallation.js";

export interface GitHubAppInstallationController {
  start: RequestHandler;
  callback: RequestHandler;
}

function queryString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function settingsRedirect(
  frontendOrigin: string,
  outcome: InstallationOutcome,
): string {
  return `${frontendOrigin}/settings?install=${outcome}`;
}

export function createGitHubAppInstallationController(
  service: GitHubAppInstallationService,
  frontendOrigin: string = process.env.FRONTEND_ORIGIN ??
    "http://127.0.0.1:5173",
): GitHubAppInstallationController {
  return {
    start(request, response, next) {
      const userId = request.session?.userId;
      if (!userId) {
        response.status(401).json({ error: "Authentication required." });
        return;
      }

      void service
        .startInstallation(userId)
        .then(({ installationUrl }) => {
          if (requestPrefersJson(request)) {
            response.json({ installationUrl });
            return;
          }
          response.redirect(302, installationUrl);
        })
        .catch((error: unknown) => {
          if (error instanceof InstallationFlowError) {
            if (requestPrefersJson(request)) {
              response.status(error.outcome === "conflict" ? 409 : 400).json({
                error: "GitHub App installation could not be started.",
                outcome: error.outcome,
              });
              return;
            }
            response.redirect(
              302,
              settingsRedirect(frontendOrigin, error.outcome),
            );
            return;
          }
          next(error);
        });
    },

    callback(request, response, next) {
      void service
        .completeInstallation({
          state: queryString(request.query.state),
          setupAction: queryString(request.query.setup_action),
          installationId: queryString(request.query.installation_id),
          error: queryString(request.query.error),
        })
        .then((outcome) =>
          response.redirect(302, settingsRedirect(frontendOrigin, outcome)),
        )
        .catch(next);
    },
  };
}

export const githubAppInstallationController =
  createGitHubAppInstallationController(createGitHubAppInstallationService());
