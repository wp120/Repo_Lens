import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  DEMO_SESSION_EXPIRED_MESSAGE,
  SESSION_EXPIRED_EVENT,
} from "../config/demo";
import { authService } from "../services/authService";
import { AuthContext } from "./auth-context";
import type { User } from "../types/app";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [demoEnabled, setDemoEnabled] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    authService
      .getSession()
      .then((session) => {
        if (!active) return;
        setUser(session.user);
        setDemoEnabled(session.demoEnabled);
        if (session.sessionEnded === "demo_expired") {
          setError(DEMO_SESSION_EXPIRED_MESSAGE);
        }
      })
      .catch((reason: unknown) => {
        if (active) setError(toErrorMessage(reason));
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    function handleSessionExpired(event: Event) {
      const detail = (event as CustomEvent<{ message?: string }>).detail;
      setUser(null);
      setError(
        detail?.message ||
          "Your session has ended. Sign in again to continue.",
      );
    }

    window.addEventListener(SESSION_EXPIRED_EVENT, handleSessionExpired);
    return () => {
      window.removeEventListener(SESSION_EXPIRED_EVENT, handleSessionExpired);
    };
  }, []);

  const authenticate = useCallback(async (operation: () => Promise<User>) => {
    setError(null);
    setIsLoading(true);
    try {
      setUser(await operation());
    } catch (reason) {
      const message = toErrorMessage(reason);
      setError(message);
      throw reason instanceof Error
        ? reason
        : new Error(message, { cause: reason });
    } finally {
      setIsLoading(false);
    }
  }, []);

  const signIn = useCallback(
    (email: string, password: string) =>
      authenticate(() => authService.signIn(email, password)),
    [authenticate],
  );

  const register = useCallback(
    (email: string, password: string) =>
      authenticate(() => authService.register(email, password)),
    [authenticate],
  );

  const startDemo = useCallback(
    () => authenticate(() => authService.startDemo()),
    [authenticate],
  );

  const signOut = useCallback(async () => {
    setError(null);
    setIsLoading(true);
    try {
      await authService.signOut();
      setUser(null);
    } catch (reason) {
      const message = toErrorMessage(reason);
      setError(message);
      throw reason instanceof Error
        ? reason
        : new Error(message, { cause: reason });
    } finally {
      setIsLoading(false);
    }
  }, []);

  const value = useMemo(
    () => ({
      user,
      demoEnabled,
      isLoading,
      error,
      signIn,
      register,
      startDemo,
      signOut,
    }),
    [
      user,
      demoEnabled,
      isLoading,
      error,
      signIn,
      register,
      startDemo,
      signOut,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

function toErrorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : "Something went wrong.";
}
