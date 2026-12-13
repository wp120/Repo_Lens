import { createContext } from "react";
import type { User } from "../types/app";

export interface AuthContextValue {
  user: User | null;
  demoEnabled: boolean;
  isLoading: boolean;
  error: string | null;
  signIn(email: string, password: string): Promise<void>;
  register(email: string, password: string): Promise<void>;
  startDemo(): Promise<void>;
  signOut(): Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);
