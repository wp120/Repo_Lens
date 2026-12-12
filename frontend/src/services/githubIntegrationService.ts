import { apiMutate, apiRequest } from "./apiClient";

export interface GitHubInstallationStatus {
  installationId: string;
  accountLogin: string;
  accountType: string;
  suspended: boolean;
}

export interface GitHubConnectionStatus {
  connected: boolean;
  status: "connected" | "reconnection_required" | null;
  username: string | null;
  connectedAt: string | null;
  accessTokenExpiresAt: string | null;
  installations: GitHubInstallationStatus[];
}

export const githubIntegrationService = {
  status(): Promise<GitHubConnectionStatus> {
    return apiRequest<GitHubConnectionStatus>(
      "/api/integrations/github/status",
    );
  },

  authorizationUrl(): Promise<string> {
    return apiRequest<{ authorizationUrl: string }>(
      "/api/integrations/github/connect",
    ).then(({ authorizationUrl }) => authorizationUrl);
  },

  installationUrl(): Promise<string> {
    return apiRequest<{ installationUrl: string }>(
      "/api/integrations/github/install",
    ).then(({ installationUrl }) => installationUrl);
  },

  disconnect(): Promise<void> {
    return apiMutate<void>("/api/integrations/github", undefined, "DELETE");
  },
};
