import { createHash, randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { createRedisConnection } from "../config/redis.js";

export type OAuthRedis = Pick<
  Redis,
  | "get"
  | "set"
  | "getdel"
  | "eval"
  | "keys"
  | "del"
  | "quit"
  | "disconnect"
  | "on"
  | "status"
>;

export interface OAuthStateRecord {
  userId: string;
  stateHash: string;
  codeVerifier: string;
  codeChallenge: string;
  redirectUri: string;
}

export interface OAuthStateStore {
  save(record: OAuthStateRecord, ttlSeconds: number): Promise<void>;
  consume(stateHash: string): Promise<OAuthStateRecord | null>;
}

export interface RefreshLock {
  acquire(key: string, token: string, ttlMs: number): Promise<boolean>;
  release(key: string, token: string): Promise<void>;
}

const STATE_PREFIX = "repolens:oauth:github:state:";
const REFRESH_PREFIX = "repolens:oauth:github:refresh:";
const RELEASE_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

let oauthRedis: Redis | null = null;

export function getOAuthRedis(): OAuthRedis {
  if (!oauthRedis) {
    oauthRedis = createRedisConnection({
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 3_000,
      commandTimeout: 3_000,
      retryStrategy: (attempt) => (attempt > 3 ? null : 200),
    });
    oauthRedis.on("error", () => undefined);
  }
  return oauthRedis;
}

export async function connectOAuthRedis(): Promise<void> {
  const redis = getOAuthRedis() as Redis;
  if (redis.status === "ready" || redis.status === "connecting") return;
  await redis.connect();
}

export async function closeOAuthRedis(): Promise<void> {
  if (!oauthRedis) return;
  const redis = oauthRedis;
  oauthRedis = null;
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

export function hashOAuthState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

function stateKey(stateHash: string): string {
  return `${STATE_PREFIX}${stateHash}`;
}

export function refreshLockKey(connectionId: string): string {
  return `${REFRESH_PREFIX}${connectionId}`;
}

export function createRedisOAuthStateStore(redis: OAuthRedis): OAuthStateStore {
  return {
    async save(record, ttlSeconds) {
      await redis.set(
        stateKey(record.stateHash),
        JSON.stringify(record),
        "EX",
        ttlSeconds,
      );
    },

    async consume(stateHash) {
      const stored = await redis.getdel(stateKey(stateHash));
      if (!stored) return null;
      try {
        return JSON.parse(stored) as OAuthStateRecord;
      } catch {
        return null;
      }
    },
  };
}

export function createRedisRefreshLock(redis: OAuthRedis): RefreshLock {
  return {
    async acquire(key, token, ttlMs) {
      const result = await redis.set(key, token, "PX", ttlMs, "NX");
      return result === "OK";
    },

    async release(key, token) {
      await redis.eval(RELEASE_LUA, 1, key, token);
    },
  };
}

export function createRefreshLockToken(): string {
  return randomUUID();
}
