import { Icon } from "./Icon";

export function ServerWakeupScreen({
  unavailable,
  onRetry,
}: {
  unavailable: boolean;
  onRetry: () => void;
}) {
  return (
    <main
      className="route-loading server-wakeup"
      aria-live="polite"
      role={unavailable ? "alert" : "status"}
    >
      <div className="server-wakeup-card">
        <div className="server-wakeup-brand">
          <span className="app-brand-mark">
            <Icon name="code" />
          </span>
          <span>RepoLens</span>
        </div>
        {unavailable ? (
          <>
            <h1>Couldn't reach the server</h1>
            <p>
              RepoLens is still starting up or temporarily unavailable. Please
              try again.
            </p>
            <button
              className="button-primary server-wakeup-retry"
              onClick={onRetry}
              type="button"
            >
              Try again
            </button>
          </>
        ) : (
          <>
            <span className="spinner" />
            <h1>Waking up RepoLens…</h1>
            <p>
              The server is starting up after being idle. This usually takes up
              to a minute.
            </p>
          </>
        )}
      </div>
    </main>
  );
}
