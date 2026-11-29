import { apiMutate, apiRequest } from "./apiClient";

export interface GitHubConnectionStatus {
  connected: boolean;
  status: "connected" | "reconnection_required" | null;
  username: string | null;
  connectedAt: string | null;
  accessTokenExpiresAt: string | null;
}

export const githubIntegrationService = {
  status(): Promise<GitHubConnectionStatus> {
    return apiRequest<GitHubConnectionStatus>(
      "/api/integrations/github/status",
    );
  },

  connectUrl(): string {
    const base = import.meta.env.VITE_API_URL ?? "";
    return `${base}/api/integrations/github/connect`;
  },

  disconnect(): Promise<void> {
    return apiMutate<void>("/api/integrations/github", undefined, "DELETE");
  },
};
