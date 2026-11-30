import {
  getGitHubAppConfig,
  type GitHubAppConfig,
} from "../config/githubApp.js";
import { prisma } from "../database/prisma.js";
import {
  createGitHubConnectionService,
  prismaGithubConnectionStore,
  type GithubConnectionStore,
  type GitHubConnectionService,
} from "./githubConnection.js";
import {
  generateOAuthState,
  GitHubOAuthError,
  verifyStateHash,
} from "./githubOAuthClient.js";
import {
  getOAuthRedis,
  hashOAuthState,
  type OAuthRedis,
} from "./githubOAuthRedis.js";
import {
  createRedisInstallationStateStore,
  type InstallationStateStore,
} from "./githubAppInstallationRedis.js";

const INSTALLATIONS_PAGE_SIZE = 100;
const MAX_INSTALLATION_PAGES = 100;

export type InstallationOutcome =
  | "installed"
  | "suspended"
  | "cancelled"
  | "pending_approval"
  | "invalid_state"
  | "not_connected"
  | "account_changed"
  | "inaccessible"
  | "verification_failed"
  | "conflict"
  | "failed";

export class InstallationFlowError extends Error {
  constructor(readonly outcome: InstallationOutcome) {
    super(`GitHub App installation could not be started: ${outcome}.`);
    this.name = "InstallationFlowError";
  }
}

export class InstallationConflictError extends Error {
  constructor() {
    super(
      "This GitHub App installation is already associated with another RepoLens account.",
    );
    this.name = "InstallationConflictError";
  }
}

export interface VerifiedInstallation {
  id: bigint;
  appId: bigint;
  appSlug: string;
  account: {
    id: bigint;
    login: string;
    type: "User" | "Organization";
  };
  repositorySelection: "all" | "selected";
  permissions: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
  suspendedAt: Date | null;
  suspendedBy: string | null;
}

export interface GithubAppInstallationRow {
  id: string;
  installationId: bigint;
  userId: string;
  githubConnectionId: string;
  githubUserId: bigint;
  accountId: bigint;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  permissions: unknown;
  githubCreatedAt: Date;
  githubUpdatedAt: Date;
  suspendedAt: Date | null;
  suspendedBy: string | null;
  isSuspended: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface InstallationSaveInput {
  userId: string;
  connectionId: string;
  githubUserId: bigint;
  installation: VerifiedInstallation;
}

export interface GithubAppInstallationStore {
  save(input: InstallationSaveInput): Promise<GithubAppInstallationRow>;
  /** Installations owned by this RepoLens user AND this GitHub connection. */
  findByUserAndConnection(
    userId: string,
    githubConnectionId: string,
  ): Promise<GithubAppInstallationRow[]>;
}

function toRow(record: {
  id: string;
  installationId: bigint;
  userId: string;
  githubConnectionId: string;
  githubUserId: bigint;
  accountId: bigint;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  permissions: unknown;
  githubCreatedAt: Date;
  githubUpdatedAt: Date;
  suspendedAt: Date | null;
  suspendedBy: string | null;
  isSuspended: boolean;
  createdAt: Date;
  updatedAt: Date;
}): GithubAppInstallationRow {
  return {
    id: record.id,
    installationId: record.installationId,
    userId: record.userId,
    githubConnectionId: record.githubConnectionId,
    githubUserId: record.githubUserId,
    accountId: record.accountId,
    accountLogin: record.accountLogin,
    accountType: record.accountType,
    repositorySelection: record.repositorySelection,
    permissions: record.permissions,
    githubCreatedAt: record.githubCreatedAt,
    githubUpdatedAt: record.githubUpdatedAt,
    suspendedAt: record.suspendedAt,
    suspendedBy: record.suspendedBy,
    isSuspended: record.isSuspended,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export const prismaGithubAppInstallationStore: GithubAppInstallationStore = {
  async findByUserAndConnection(userId, githubConnectionId) {
    const rows = await prisma.githubAppInstallation.findMany({
      where: { userId, githubConnectionId },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(toRow);
  },

  async save({ userId, connectionId, githubUserId, installation }) {
    const data = {
      userId,
      githubConnectionId: connectionId,
      githubUserId,
      installationId: installation.id,
      accountId: installation.account.id,
      accountLogin: installation.account.login,
      accountType: installation.account.type,
      repositorySelection: installation.repositorySelection,
      permissions: installation.permissions,
      githubCreatedAt: installation.createdAt,
      githubUpdatedAt: installation.updatedAt,
      suspendedAt: installation.suspendedAt,
      suspendedBy: installation.suspendedBy,
      isSuspended: installation.suspendedAt !== null,
    };

    const existing = await prisma.githubAppInstallation.findUnique({
      where: { installationId: installation.id },
    });
    if (existing && existing.userId !== userId) {
      throw new InstallationConflictError();
    }
    if (existing) {
      return toRow(
        await prisma.githubAppInstallation.update({
          where: { id: existing.id },
          data,
        }),
      );
    }

    try {
      return toRow(await prisma.githubAppInstallation.create({ data }));
    } catch (caught) {
      if (!isUniqueViolation(caught)) throw caught;
      // A concurrent callback may have inserted the same installation first.
      const raced = await prisma.githubAppInstallation.findUnique({
        where: { installationId: installation.id },
      });
      if (!raced) throw caught;
      if (raced.userId !== userId) throw new InstallationConflictError();
      return toRow(
        await prisma.githubAppInstallation.update({
          where: { id: raced.id },
          data,
        }),
      );
    }
  },
};

export interface GitHubAppInstallationService {
  startInstallation(userId: string): Promise<{ installationUrl: string }>;
  completeInstallation(input: {
    state?: string | null;
    setupAction?: string | null;
    installationId?: string | null;
    error?: string | null;
  }): Promise<InstallationOutcome>;
}

export interface GitHubAppInstallationServiceDependencies {
  config?: GitHubAppConfig;
  stateStore?: InstallationStateStore;
  connectionStore?: GithubConnectionStore;
  connectionService?: Pick<GitHubConnectionService, "getValidAccessToken">;
  installationStore?: GithubAppInstallationStore;
  fetcher?: typeof fetch;
  redis?: OAuthRedis;
  onError?: (message: string) => void;
}

export function createGitHubAppInstallationService(
  dependencies: GitHubAppInstallationServiceDependencies = {},
): GitHubAppInstallationService {
  const config = (): GitHubAppConfig =>
    dependencies.config ?? getGitHubAppConfig();
  const stateStore = (): InstallationStateStore =>
    dependencies.stateStore ??
    createRedisInstallationStateStore(dependencies.redis ?? getOAuthRedis());
  const connectionStore = (): GithubConnectionStore =>
    dependencies.connectionStore ?? prismaGithubConnectionStore;
  const connectionService = () =>
    dependencies.connectionService ?? createGitHubConnectionService();
  const installationStore = (): GithubAppInstallationStore =>
    dependencies.installationStore ?? prismaGithubAppInstallationStore;
  const fetcher = dependencies.fetcher ?? fetch;
  const onError =
    dependencies.onError ??
    ((message: string) => console.error(`GitHub App installation: ${message}`));

  return {
    async startInstallation(userId) {
      const connection = await connectionStore().findByUserId(userId);
      if (!connection || connection.status !== "connected") {
        throw new InstallationFlowError("not_connected");
      }

      const state = generateOAuthState();
      await stateStore().save(
        {
          userId,
          githubUserId: connection.githubUserId.toString(),
          stateHash: hashOAuthState(state),
        },
        config().stateTtlSeconds,
      );

      const params = new URLSearchParams({ state });
      return {
        installationUrl: `${config().installBaseUrl}/${config().appSlug}/installations/new?${params.toString()}`,
      };
    },

    async completeInstallation({ state, setupAction, installationId, error }) {
      if (!state) {
        return error === "access_denied" ? "cancelled" : "invalid_state";
      }

      // GETDEL makes state consumption atomic; the second hash check binds the
      // returned value to the stored record instead of trusting the key alone.
      const record = await stateStore().consume(hashOAuthState(state));
      if (!record || !verifyStateHash(state, record.stateHash)) {
        return "invalid_state";
      }

      if (error === "access_denied" || isCancelled(setupAction)) {
        return "cancelled";
      }
      if (error) return "failed";
      if (setupAction === "request") return "pending_approval";
      if (setupAction !== "install" && setupAction !== "update") {
        return "failed";
      }

      const verifiedId = parseInstallationId(installationId);
      if (verifiedId === null) return "verification_failed";

      const connection = await connectionStore().findByUserId(record.userId);
      if (!connection || connection.status !== "connected") {
        return "not_connected";
      }
      if (connection.githubUserId.toString() !== record.githubUserId) {
        return "account_changed";
      }

      let accessToken: string;
      try {
        accessToken = await connectionService().getValidAccessToken(
          record.userId,
        );
      } catch (caught) {
        onError(`Token retrieval failed: ${errorName(caught)}`);
        if (
          caught instanceof GitHubOAuthError &&
          (caught.code === "connection_required" ||
            caught.code === "reconnection_required")
        ) {
          return "not_connected";
        }
        return "verification_failed";
      }

      let installation: VerifiedInstallation | null;
      try {
        installation = await findAccessibleInstallation({
          config: config(),
          accessToken,
          installationId: verifiedId,
          fetcher,
        });
      } catch (caught) {
        onError(`Installation lookup failed: ${errorName(caught)}`);
        return "verification_failed";
      }
      if (!installation) return "inaccessible";

      // GET /user/installations is scoped to this app's user token, but check
      // the returned app identity explicitly as defense in depth.
      if (
        installation.appId !== config().appId ||
        installation.appSlug !== config().appSlug
      ) {
        onError("Installation belongs to a different GitHub App.");
        return "verification_failed";
      }

      // Personal installations must belong to the connected identity.
      // Organization installations are authorized by their presence in the
      // authenticated user's accessible installations list.
      if (
        installation.account.type === "User" &&
        installation.account.id !== connection.githubUserId
      ) {
        onError("Personal installation account does not match the connection.");
        return "inaccessible";
      }

      try {
        const saved = await installationStore().save({
          userId: record.userId,
          connectionId: connection.id,
          githubUserId: connection.githubUserId,
          installation,
        });
        return saved.isSuspended ? "suspended" : "installed";
      } catch (caught) {
        if (caught instanceof InstallationConflictError) return "conflict";
        onError(`Installation persistence failed: ${errorName(caught)}`);
        return "failed";
      }
    },
  };
}

interface InstallationLookupInput {
  config: GitHubAppConfig;
  accessToken: string;
  installationId: bigint;
  fetcher: typeof fetch;
}

export async function findAccessibleInstallation({
  config,
  accessToken,
  installationId,
  fetcher,
}: InstallationLookupInput): Promise<VerifiedInstallation | null> {
  for (let page = 1; page <= MAX_INSTALLATION_PAGES; page += 1) {
    const url = new URL(`${config.apiRoot}/user/installations`);
    url.searchParams.set("per_page", String(INSTALLATIONS_PAGE_SIZE));
    url.searchParams.set("page", String(page));

    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
          "User-Agent": "RepoLens",
          "X-GitHub-Api-Version": config.apiVersion,
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error("GitHub installation request could not be completed.");
    }
    if (!response.ok) {
      throw new Error(`GitHub installation request failed: ${response.status}`);
    }

    const payload: unknown = await response.json().catch(() => null);
    const { installations, totalCount } = parseInstallationsPage(payload);
    for (const installation of installations) {
      if (installation.id === installationId) return installation;
    }

    if (installations.length < INSTALLATIONS_PAGE_SIZE) break;
    if (totalCount !== null && page * INSTALLATIONS_PAGE_SIZE >= totalCount) {
      break;
    }
  }
  return null;
}

function parseInstallationsPage(payload: unknown): {
  installations: VerifiedInstallation[];
  totalCount: number | null;
} {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !Array.isArray((payload as Record<string, unknown>).installations)
  ) {
    throw new Error("GitHub returned an invalid installations response.");
  }
  const record = payload as Record<string, unknown>;
  return {
    installations: (record.installations as unknown[]).map(parseInstallation),
    totalCount:
      typeof record.total_count === "number" &&
      Number.isSafeInteger(record.total_count) &&
      record.total_count >= 0
        ? record.total_count
        : null,
  };
}

function parseInstallation(value: unknown): VerifiedInstallation {
  if (!isRecord(value)) {
    throw new Error("GitHub returned an invalid installation.");
  }
  const id = parseId(value.id);
  const appId = parseId(value.app_id);
  const appSlug = requiredString(value.app_slug);
  const account = parseAccount(value.account);
  const repositorySelection = value.repository_selection;
  const permissions = parsePermissions(value.permissions);
  const createdAt = parseRequiredDate(value.created_at);
  const updatedAt = parseRequiredDate(value.updated_at);
  const suspendedAt = parseOptionalDate(value.suspended_at);

  if (
    !id ||
    !appId ||
    !appSlug ||
    !account ||
    (repositorySelection !== "all" && repositorySelection !== "selected") ||
    !permissions ||
    !createdAt ||
    !updatedAt
  ) {
    throw new Error("GitHub returned an incomplete installation.");
  }

  return {
    id,
    appId,
    appSlug,
    account,
    repositorySelection,
    permissions,
    createdAt,
    updatedAt,
    suspendedAt,
    suspendedBy: optionalString(value.suspended_by),
  };
}

function parseAccount(value: unknown): VerifiedInstallation["account"] | null {
  if (!isRecord(value)) return null;
  const id = parseId(value.id);
  const login = requiredString(value.login);
  if (
    !id ||
    !login ||
    (value.type !== "User" && value.type !== "Organization")
  ) {
    return null;
  }
  return { id, login, type: value.type };
}

function parsePermissions(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const permissions: Record<string, string> = {};
  for (const [key, permission] of Object.entries(value)) {
    if (typeof permission !== "string") return null;
    permissions[key] = permission;
  }
  return permissions;
}

function parseId(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value) && value !== "0") {
    return BigInt(value);
  }
  return null;
}

function parseInstallationId(value: unknown): bigint | null {
  return parseId(value);
}

function parseRequiredDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseOptionalDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return parseRequiredDate(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isCancelled(setupAction: string | null | undefined): boolean {
  return setupAction === "cancel" || setupAction === "cancelled";
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}
