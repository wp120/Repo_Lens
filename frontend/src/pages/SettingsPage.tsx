import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Icon } from "../components/Icon";
import { DEMO_RESTRICTED_MESSAGE } from "../config/demo";
import { useAuth } from "../hooks/useAuth";
import { ApiError } from "../services/apiClient";
import {
  githubIntegrationService,
  type GitHubConnectionStatus,
  type GitHubInstallationStatus,
} from "../services/githubIntegrationService";

const RESULT_MESSAGES: Record<string, string> = {
  connected: "GitHub account connected.",
  cancelled: "GitHub authorization was cancelled.",
  invalid:
    "The GitHub authorization request was invalid or expired. Try again.",
  failed: "The GitHub connection could not be completed. Try again.",
  error: "The GitHub connection could not be completed. Try again.",
};

const INSTALL_RESULT_MESSAGES: Record<string, string> = {
  installed: "GitHub App installed successfully.",
  suspended:
    "The GitHub App installation is suspended. Contact your GitHub administrator to resume it.",
  pending_approval:
    "Installation requested. An organization administrator must approve it before it becomes active.",
  cancelled: "GitHub App installation was cancelled.",
  invalid_state:
    "The installation request was invalid or expired. Start the installation again.",
  not_connected:
    "Connect your GitHub account before installing the GitHub App.",
  account_changed:
    "The connected GitHub account changed during installation. Reconnect GitHub and try again.",
  inaccessible:
    "That installation is not accessible to the connected GitHub identity. Ask an administrator for access or choose a different account.",
  verification_failed:
    "GitHub App installation could not be verified. Start the installation again.",
  conflict:
    "That GitHub App installation is already associated with a different RepoLens account.",
  failed: "GitHub App installation could not be completed. Try again.",
};

function installNoticeVariant(result: string): string {
  if (result === "installed") return "success";
  if (result === "suspended" || result === "pending_approval") return "pending";
  return "error";
}

const DISCONNECTED: GitHubConnectionStatus = {
  connected: false,
  status: null,
  username: null,
  connectedAt: null,
  accessTokenExpiresAt: null,
  installations: [],
};

function formatConnectedAt(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : `Connected ${date.toLocaleDateString()}`;
}

function formatInstallation(installation: GitHubInstallationStatus): string {
  const accountType =
    installation.accountType === "Organization" ? "organization" : "personal";
  return `@${installation.accountLogin} (${accountType})`;
}

function installOutcomeMessage(reason: unknown): string | null {
  if (!(reason instanceof ApiError)) return null;
  const payload = reason.payload;
  const outcome =
    typeof payload === "object" && payload !== null && "outcome" in payload
      ? (payload as { outcome?: unknown }).outcome
      : undefined;
  if (typeof outcome !== "string") return null;
  return INSTALL_RESULT_MESSAGES[outcome] ?? null;
}

export function SettingsPage() {
  const [searchParams] = useSearchParams();
  const { user, demoEnabled } = useAuth();
  const demoRestricted = Boolean(user?.isDemo && demoEnabled);
  const result = searchParams.get("github");
  const installResult = searchParams.get("install");
  const [status, setStatus] = useState<GitHubConnectionStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState<{
    title: string;
    message: string;
  } | null>(null);
  const [pendingAction, setPendingAction] = useState<
    "connect" | "install" | null
  >(null);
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

  async function startGitHubFlow(flow: "connect" | "install") {
    if (demoRestricted) {
      setActionError({ title: "Demo mode", message: DEMO_RESTRICTED_MESSAGE });
      return;
    }
    setActionError(null);
    setPendingAction(flow);
    try {
      const url =
        flow === "connect"
          ? await githubIntegrationService.authorizationUrl()
          : await githubIntegrationService.installationUrl();
      window.location.assign(url);
    } catch (reason) {
      setPendingAction(null);
      setActionError({
        title:
          flow === "connect"
            ? "Could not start GitHub authorization"
            : "Could not start GitHub App installation",
        message:
          installOutcomeMessage(reason) ??
          (reason instanceof Error
            ? reason.message
            : "The request could not be completed."),
      });
    }
  }

  async function handleDisconnect() {
    if (demoRestricted) {
      setActionError({ title: "Demo mode", message: DEMO_RESTRICTED_MESSAGE });
      return;
    }
    if (!window.confirm("Disconnect your GitHub account?")) return;
    setActionError(null);
    setDisconnecting(true);
    try {
      await githubIntegrationService.disconnect();
      setStatus(DISCONNECTED);
    } catch (reason) {
      setActionError({
        title: "Could not disconnect GitHub",
        message:
          reason instanceof Error
            ? reason.message
            : "Could not disconnect GitHub.",
      });
    } finally {
      setDisconnecting(false);
    }
  }

  const needsReconnection = status?.status === "reconnection_required";
  const showConnection = Boolean(status?.connected || needsReconnection);
  const installations = status?.installations ?? [];
  const activeInstallations = installations.filter(
    (installation) => !installation.suspended,
  );
  const suspendedInstallations = installations.filter(
    (installation) => installation.suspended,
  );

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

        {demoRestricted && (
          <div className="settings-notice pending" role="status">
            {DEMO_RESTRICTED_MESSAGE}
          </div>
        )}

        {result && RESULT_MESSAGES[result] && (
          <div
            className={`settings-notice ${result === "connected" ? "success" : "error"}`}
            role={result === "connected" ? "status" : "alert"}
          >
            {RESULT_MESSAGES[result]}
          </div>
        )}
        {installResult && INSTALL_RESULT_MESSAGES[installResult] && (
          <div
            className={`settings-notice ${installNoticeVariant(installResult)}`}
            role={installResult === "installed" ? "status" : "alert"}
          >
            {INSTALL_RESULT_MESSAGES[installResult]}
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
            <strong>{actionError.title}</strong>
            <span>{actionError.message}</span>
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
                {!needsReconnection && activeInstallations.length > 0 && (
                  <span className="installation-summary">
                    GitHub App installed on{" "}
                    {activeInstallations.map(formatInstallation).join(", ")}
                  </span>
                )}
                {!needsReconnection && suspendedInstallations.length > 0 && (
                  <span className="installation-suspended">
                    GitHub App suspended on{" "}
                    {suspendedInstallations.map(formatInstallation).join(", ")}
                  </span>
                )}
              </div>
            </div>
            <div className="settings-actions">
              {needsReconnection ? (
                <>
                  <button
                    className="button-primary"
                    disabled={pendingAction !== null}
                    onClick={() => void startGitHubFlow("connect")}
                    type="button"
                  >
                    <Icon name="github" />
                    {pendingAction === "connect"
                      ? "Redirecting…"
                      : "Reconnect GitHub"}
                  </button>
                  <span className="settings-empty">
                    Reconnect GitHub before installing the GitHub App.
                  </span>
                </>
              ) : activeInstallations.length > 0 ? (
                <button
                  className="button-secondary"
                  disabled={pendingAction !== null}
                  onClick={() => void startGitHubFlow("install")}
                  type="button"
                >
                  <Icon name="external" />
                  {pendingAction === "install"
                    ? "Redirecting…"
                    : "Manage installation"}
                </button>
              ) : (
                <button
                  className="button-primary"
                  disabled={pendingAction !== null}
                  onClick={() => void startGitHubFlow("install")}
                  type="button"
                >
                  <Icon name="external" />
                  {pendingAction === "install"
                    ? "Redirecting…"
                    : "Install GitHub App"}
                </button>
              )}
              <button
                className="button-secondary"
                disabled={isDisconnecting || pendingAction !== null}
                onClick={() => void handleDisconnect()}
                type="button"
              >
                {isDisconnecting ? "Disconnecting…" : "Disconnect"}
              </button>
            </div>
          </div>
        ) : (
          <div className="integration-row">
            <p className="settings-empty">
              No GitHub account connected. Connect it before installing the
              GitHub App.
            </p>
            <div className="settings-actions">
              <button
                className="button-primary"
                disabled={pendingAction !== null}
                onClick={() => void startGitHubFlow("connect")}
                type="button"
              >
                <Icon name="github" />
                {pendingAction === "connect"
                  ? "Redirecting…"
                  : "Connect GitHub"}
              </button>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
