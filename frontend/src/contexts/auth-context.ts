import { createContext } from "react";
import type { BackendStatus } from "../services/apiClient";
import type { User } from "../types/app";

export interface AuthContextValue {
  user: User | null;
  demoEnabled: boolean;
  isLoading: boolean;
  error: string | null;
  backendStatus: BackendStatus;
  signIn(email: string, password: string): Promise<void>;
  register(email: string, password: string): Promise<void>;
  startDemo(): Promise<void>;
  signOut(): Promise<void>;
  retryBackend(): Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);
