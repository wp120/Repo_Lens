import type { ErrorRequestHandler } from "express";
import { GitHubOAuthConfigurationError } from "../config/githubOAuth.js";

export const errorHandler: ErrorRequestHandler = (
  error,
  _request,
  response,
  next,
) => {
  if (response.headersSent) {
    next(error);
    return;
  }

  if (isBadRequestError(error)) {
    response.status(error.status).json({ error: error.message });
    return;
  }

  // Configuration messages are static and contain no credentials, so they can
  // be logged verbatim. Other errors stay redacted to avoid leaking secrets.
  if (error instanceof GitHubOAuthConfigurationError) {
    console.error(`GitHub OAuth configuration error: ${error.message}`);
    response.status(500).json({ error: "Server configuration is incomplete." });
    return;
  }

  console.error("Unhandled request error:", getErrorName(error));
  response.status(500).json({ error: "Internal server error" });
};

function isBadRequestError(
  error: unknown,
): error is Error & { status: 400 | 413 } {
  return (
    error instanceof Error &&
    "status" in error &&
    (error.status === 400 || error.status === 413)
  );
}

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}
