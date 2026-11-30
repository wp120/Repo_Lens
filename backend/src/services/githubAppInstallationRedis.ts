import type { OAuthRedis } from "./githubOAuthRedis.js";

export interface InstallationStateRecord {
  userId: string;
  githubUserId: string;
  stateHash: string;
}

export interface InstallationStateStore {
  save(record: InstallationStateRecord, ttlSeconds: number): Promise<void>;
  consume(stateHash: string): Promise<InstallationStateRecord | null>;
}

const STATE_PREFIX = "repolens:github:app:install:state:";

function stateKey(stateHash: string): string {
  return `${STATE_PREFIX}${stateHash}`;
}

export function createRedisInstallationStateStore(
  redis: OAuthRedis,
): InstallationStateStore {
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
        return JSON.parse(stored) as InstallationStateRecord;
      } catch {
        return null;
      }
    },
  };
}
