import type { User } from "../types/app";
import { apiMutate, apiRequest } from "./apiClient";

interface AuthResponse {
  user: Omit<User, "name">;
}

interface SessionResponse {
  user: Omit<User, "name"> | null;
  demo?: { enabled?: boolean };
  sessionEnded?: string;
}

export interface SessionInfo {
  user: User | null;
  demoEnabled: boolean;
  sessionEnded: string | null;
}

export interface AuthService {
  getSession(): Promise<SessionInfo>;
  signIn(email: string, password: string): Promise<User>;
  register(email: string, password: string): Promise<User>;
  startDemo(): Promise<User>;
  signOut(): Promise<void>;
}

export const authService: AuthService = {
  async getSession() {
    const result = await apiRequest<SessionResponse>("/api/auth/me");
    return {
      user: result.user ? toUser(result.user) : null,
      demoEnabled: result.demo?.enabled ?? false,
      sessionEnded: result.sessionEnded ?? null,
    };
  },
  async signIn(email, password) {
    const result = await apiMutate<AuthResponse>("/api/auth/login", {
      email: normalizeEmail(email),
      password,
    });
    return toUser(result.user);
  },
  async register(email, password) {
    const result = await apiMutate<AuthResponse>("/api/auth/register", {
      email: normalizeEmail(email),
      password,
    });
    return toUser(result.user);
  },
  async startDemo() {
    const result = await apiMutate<AuthResponse>("/api/auth/demo");
    return toUser(result.user);
  },
  async signOut() {
    await apiMutate<void>("/api/auth/logout");
  },
};

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function toUser(user: AuthResponse["user"]): User {
  return {
    ...user,
    name: user.email.split("@")[0],
  };
}
