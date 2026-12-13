import { SESSION_EXPIRED_EVENT } from "../config/demo";

interface CsrfResponse {
  csrfToken: string;
}

const SESSION_EXEMPT_PATHS = new Set([
  "/api/auth/csrf",
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/demo",
  "/api/auth/me",
  "/api/auth/logout",
]);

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

export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${import.meta.env.VITE_API_URL ?? ""}${path}`, {
    ...init,
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...init.headers,
    },
  });

  if (response.status === 204) return undefined as T;
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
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
  return payload as T;
}

export async function apiMutate<T>(
  path: string,
  body?: Record<string, string>,
  method = "POST",
): Promise<T> {
  const { csrfToken } = await apiRequest<CsrfResponse>("/api/auth/csrf");
  return apiRequest<T>(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
