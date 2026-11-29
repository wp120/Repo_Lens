import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Icon } from "../components/Icon";
import {
  githubIntegrationService,
  type GitHubConnectionStatus,
} from "../services/githubIntegrationService";

const RESULT_MESSAGES: Record<string, string> = {
  connected: "GitHub account connected.",
  cancelled: "GitHub authorization was cancelled.",
  invalid:
    "The GitHub authorization request was invalid or expired. Try again.",
  error: "The GitHub connection could not be completed. Try again.",
};

const DISCONNECTED: GitHubConnectionStatus = {
  connected: false,
  status: null,
  username: null,
  connectedAt: null,
  accessTokenExpiresAt: null,
};

function formatConnectedAt(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : `Connected ${date.toLocaleDateString()}`;
}

export function SettingsPage() {
  const [searchParams] = useSearchParams();
  const result = searchParams.get("github");
  const [status, setStatus] = useState<GitHubConnectionStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [isDisconnecting, setDisconnecting] = useState(false);

  useEffect(() => {
    let active = true;
    githubIntegrationService
      .status()
      .then((current) => {
        if (active) setStatus(current);
      })
      .catch((reason: unknown) => {
        if (active) {
          setLoadError(
            reason instanceof Error
              ? reason.message
              : "Could not load the GitHub connection status.",
          );
        }
      })
      .finally(() => {
        if (active) setStatus((current) => current ?? DISCONNECTED);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleDisconnect() {
    if (!window.confirm("Disconnect your GitHub account?")) return;
    setActionError("");
    setDisconnecting(true);
    try {
      await githubIntegrationService.disconnect();
      setStatus(DISCONNECTED);
    } catch (reason) {
      setActionError(
        reason instanceof Error
          ? reason.message
          : "Could not disconnect GitHub.",
      );
    } finally {
      setDisconnecting(false);
    }
  }

  const needsReconnection = status?.status === "reconnection_required";
  const showConnection = Boolean(status?.connected || needsReconnection);

  return (
    <main className="settings-page">
      <header className="settings-header">
        <p className="eyebrow">Workspace</p>
        <h1>Settings</h1>
        <p>
          Manage the external accounts connected to your RepoLens workspace.
        </p>
      </header>

      <section
        aria-labelledby="github-integration-title"
        className="settings-card"
      >
        <div className="settings-card-header">
          <span className="settings-card-icon">
            <Icon name="github" />
          </span>
          <div>
            <h2 id="github-integration-title">GitHub</h2>
            <p>Connect your GitHub account to authorize future integrations.</p>
          </div>
        </div>

        {result && RESULT_MESSAGES[result] && (
          <div
            className={`settings-notice ${result === "connected" ? "success" : "error"}`}
            role={result === "connected" ? "status" : "alert"}
          >
            {RESULT_MESSAGES[result]}
          </div>
        )}
        {loadError && (
          <div className="request-error" role="alert">
            <strong>Could not load connection status</strong>
            <span>{loadError}</span>
          </div>
        )}
        {actionError && (
          <div className="request-error" role="alert">
            <strong>Could not disconnect GitHub</strong>
            <span>{actionError}</span>
          </div>
        )}

        {!status ? (
          <p className="settings-loading">
            <span className="spinner-small" />
            Checking GitHub connection…
          </p>
        ) : showConnection ? (
          <div className="integration-row">
            <div className="integration-connected">
              <span
                className={`connection-dot ${needsReconnection ? "" : "connected"}`}
              />
              <div>
                <strong>GitHub: @{status.username}</strong>
                <span>
                  {needsReconnection ? "Reconnection required" : "Connected"}
                  {formatConnectedAt(status.connectedAt)
                    ? ` · ${formatConnectedAt(status.connectedAt)}`
                    : ""}
                </span>
              </div>
            </div>
            <div className="settings-actions">
              {needsReconnection && (
                <a
                  className="button-primary"
                  href={githubIntegrationService.connectUrl()}
                >
                  <Icon name="github" />
                  Reconnect GitHub
                </a>
              )}
              <button
                className="button-secondary"
                disabled={isDisconnecting}
                onClick={() => void handleDisconnect()}
                type="button"
              >
                {isDisconnecting ? "Disconnecting…" : "Disconnect"}
              </button>
            </div>
          </div>
        ) : (
          <div className="integration-row">
            <p className="settings-empty">No GitHub account connected.</p>
            <div className="settings-actions">
              <a
                className="button-primary"
                href={githubIntegrationService.connectUrl()}
              >
                <Icon name="github" />
                Connect GitHub
              </a>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
