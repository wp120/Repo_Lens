import { SESSION_EXPIRED_EVENT } from "../config/demo";

interface CsrfResponse {
  csrfToken: string;
}

export type BackendStatus = "waking" | "ready" | "unavailable";

const SESSION_EXEMPT_PATHS = new Set([
  "/api/auth/csrf",
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/demo",
  "/api/auth/me",
  "/api/auth/logout",
]);

const SESSION_PATH = "/api/auth/me";
const CSRF_PATH = "/api/auth/csrf";
const WAKE_TIMEOUT_MS = readDurationEnv("VITE_WAKE_TIMEOUT_MS", 90_000);
const WAKE_RETRY_INTERVAL_MS = readDurationEnv(
  "VITE_WAKE_RETRY_INTERVAL_MS",
  2_500,
);
const WAKE_ATTEMPT_TIMEOUT_MS = readDurationEnv(
  "VITE_WAKE_ATTEMPT_TIMEOUT_MS",
  20_000,
);

const BACKEND_STARTING_MESSAGE =
  "The server is starting up. Please try again in a moment.";
const BACKEND_UNAVAILABLE_MESSAGE =
  "RepoLens couldn't be reached. The server may still be starting up — please try again.";

let backendStatus: BackendStatus = "waking";
const statusListeners = new Set<(status: BackendStatus) => void>();
let wakePromise: Promise<void> | null = null;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly payload: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class BackendUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BackendUnavailableError";
  }
}

export function isBackendUnavailable(
  reason: unknown,
): reason is BackendUnavailableError {
  return reason instanceof BackendUnavailableError;
}

export function getBackendStatus(): BackendStatus {
  return backendStatus;
}

export function subscribeBackendStatus(
  listener: (status: BackendStatus) => void,
): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function retryBackendWakeup(): Promise<void> {
  return wakeBackend();
}

export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const timeoutMs =
    path === SESSION_PATH || path === CSRF_PATH
      ? WAKE_ATTEMPT_TIMEOUT_MS
      : undefined;

  try {
    return await rawApiRequest<T>(path, init, timeoutMs);
  } catch (reason) {
    if (!isBackendUnavailable(reason)) throw reason;

    if (method === "GET") {
      await wakeBackend();
      return rawApiRequest<T>(path, init, timeoutMs);
    }

    // Never replay state-changing requests automatically: the first attempt may
    // have already reached the server before the response was lost.
    // Wake the service with a GET so the UI shows the loading screen while it starts.
    void wakeBackend().catch(() => {});
    throw new BackendUnavailableError(BACKEND_STARTING_MESSAGE, {
      cause: reason,
    });
  }
}

export async function apiMutate<T>(
  path: string,
  body?: Record<string, string>,
  method = "POST",
): Promise<T> {
  const { csrfToken } = await apiRequest<CsrfResponse>(CSRF_PATH);
  return apiRequest<T>(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

/**
 * Share one retry loop across all callers while a sleeping Render service wakes.
 * GET /api/auth/me is the probe: it triggers the cold start and also answers
 * the session check, so no extra health-check endpoint is needed.
 */
function wakeBackend(): Promise<void> {
  if (wakePromise) return wakePromise;
  setBackendStatus("waking");

  const startedAt = Date.now();
  wakePromise = (async () => {
    while (Date.now() - startedAt < WAKE_TIMEOUT_MS) {
      const remainingMs = WAKE_TIMEOUT_MS - (Date.now() - startedAt);
      if (remainingMs < 1_000) break;

      try {
        await rawApiRequest<unknown>(
          SESSION_PATH,
          {},
          Math.min(WAKE_ATTEMPT_TIMEOUT_MS, remainingMs),
        );
        setBackendStatus("ready");
        return;
      } catch (reason) {
        // A structured API error (e.g. 401 or 500 JSON) means the server is up.
        if (!isBackendUnavailable(reason)) {
          setBackendStatus("ready");
          return;
        }
      }
      await delay(
        Math.min(
          WAKE_RETRY_INTERVAL_MS,
          WAKE_TIMEOUT_MS - (Date.now() - startedAt),
        ),
      );
    }
    setBackendStatus("unavailable");
    throw new BackendUnavailableError(BACKEND_UNAVAILABLE_MESSAGE);
  })().finally(() => {
    wakePromise = null;
  });

  return wakePromise;
}

function setBackendStatus(status: BackendStatus): void {
  if (backendStatus === status) return;
  backendStatus = status;
  for (const listener of statusListeners) listener(status);
}

async function rawApiRequest<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs?: number,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${import.meta.env.VITE_API_URL ?? ""}${path}`, {
      ...init,
      cache: "no-store",
      credentials: "include",
      signal:
        timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : init.signal,
      headers: {
        Accept: "application/json",
        ...init.headers,
      },
    });
  } catch (reason) {
    if (isNetworkOrTimeoutFailure(reason, timeoutMs !== undefined)) {
      throw new BackendUnavailableError(BACKEND_STARTING_MESSAGE, {
        cause: reason,
      });
    }
    throw reason;
  }

  if (response.status === 204) {
    setBackendStatus("ready");
    return undefined as T;
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    // Render's proxy returns 502/503/504 (often HTML without CORS headers)
    // while a sleeping service is starting or being redeployed.
    if (
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504 ||
      (response.status >= 500 && payload === null)
    ) {
      throw new BackendUnavailableError(BACKEND_STARTING_MESSAGE);
    }
    // A structured error response means the server is up, even when it is 401/500.
    setBackendStatus("ready");
    const message =
      typeof payload === "object" &&
      payload !== null &&
      "error" in payload &&
      typeof payload.error === "string"
        ? payload.error
        : "The request could not be completed.";
    if (response.status === 401 && !SESSION_EXEMPT_PATHS.has(path)) {
      window.dispatchEvent(
        new CustomEvent(SESSION_EXPIRED_EVENT, { detail: { message } }),
      );
    }
    throw new ApiError(message, response.status, payload);
  }
  setBackendStatus("ready");
  return payload as T;
}

function isNetworkOrTimeoutFailure(
  reason: unknown,
  withTimeout: boolean,
): boolean {
  if (reason instanceof TypeError) return true;
  return (
    withTimeout &&
    reason instanceof DOMException &&
    reason.name === "TimeoutError"
  );
}

function delay(ms: number): Promise<void> {
  const waitMs = Math.max(0, ms);
  return new Promise((resolve) => setTimeout(resolve, waitMs));
}

function readDurationEnv(name: string, fallback: number): number {
  const raw = import.meta.env[name];
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
