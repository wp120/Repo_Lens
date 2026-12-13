export interface DemoLeaseSnapshot {
  isDemo: boolean;
  leaseId: string | null;
  expiresAt: Date | null;
  sessionLeaseId: string | undefined;
}

export type DemoLeaseEvaluation = "ok" | "renew" | "invalid";

/**
 * Pure lease decision, kept separate from database and configuration code so
 * it can be unit tested in isolation.
 */
export function evaluateDemoLease(
  snapshot: DemoLeaseSnapshot,
  now: number,
  renewWhenRemainingMs: number,
): DemoLeaseEvaluation {
  if (!snapshot.isDemo) return "ok";
  if (!snapshot.sessionLeaseId) return "invalid";
  if (!snapshot.leaseId || snapshot.leaseId !== snapshot.sessionLeaseId) {
    return "invalid";
  }
  if (!snapshot.expiresAt) return "invalid";

  const remainingMs = snapshot.expiresAt.getTime() - now;
  if (remainingMs <= 0) return "invalid";
  if (remainingMs <= renewWhenRemainingMs) return "renew";
  return "ok";
}
