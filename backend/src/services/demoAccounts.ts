import { randomUUID } from "node:crypto";
import { demoAccountConfig } from "../config/demoAccounts.js";
import { prisma } from "../database/prisma.js";
import { evaluateDemoLease } from "./demoLease.js";

export interface DemoAllocation {
  userId: string;
  leaseId: string;
  expiresAt: Date;
}

/**
 * Claims one free or expired demo account and clears the previous occupant's
 * conversations in the same transaction. Returns null when every account is
 * currently leased.
 */
export async function allocateDemoAccount(): Promise<DemoAllocation | null> {
  const leaseId = randomUUID();
  const expiresAt = new Date(Date.now() + demoAccountConfig.leaseTtlMs);

  return prisma.$transaction(async (transaction) => {
    const claimed = await transaction.$queryRaw<Array<{ id: string }>>`
      WITH candidate AS (
        SELECT "id"
        FROM "users"
        WHERE "is_demo" = true
          AND (
            "demo_lease_id" IS NULL
            OR "demo_lease_expires_at" IS NULL
            OR "demo_lease_expires_at" <= now()
          )
        ORDER BY "demo_lease_expires_at" ASC NULLS FIRST, "id" ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "users"
      SET "demo_lease_id" = ${leaseId}::uuid,
          "demo_lease_expires_at" = ${expiresAt}::timestamptz
      FROM candidate
      WHERE "users"."id" = candidate."id"
      RETURNING "users"."id"
    `;

    if (claimed.length === 0) return null;

    const userId = claimed[0].id;

    // Cascades to messages and citations. UserBranchAccess is untouched, so
    // the demo account keeps its attached repositories.
    await transaction.conversation.deleteMany({ where: { userId } });

    return { userId, leaseId, expiresAt };
  });
}

/**
 * Validates the session lease against the database. When the lease is valid
 * but close to expiring it is extended with a conditional update, which also
 * loses the race safely if the account was reallocated in the meantime.
 */
export async function checkDemoLease(
  user: {
    id: string;
    isDemo: boolean;
    demoLeaseId: string | null;
    demoLeaseExpiresAt: Date | null;
  },
  sessionLeaseId: string | undefined,
): Promise<"ok" | "invalid"> {
  if (!demoAccountConfig.restrictDemoAccounts || !user.isDemo) return "ok";

  const evaluation = evaluateDemoLease(
    {
      isDemo: user.isDemo,
      leaseId: user.demoLeaseId,
      expiresAt: user.demoLeaseExpiresAt,
      sessionLeaseId,
    },
    Date.now(),
    demoAccountConfig.renewWhenRemainingMs,
  );

  if (evaluation === "ok") return "ok";
  if (evaluation === "invalid" || !sessionLeaseId) return "invalid";

  const renewed = await renewDemoLease(user.id, sessionLeaseId);
  return renewed ? "ok" : "invalid";
}

async function renewDemoLease(
  userId: string,
  leaseId: string,
): Promise<boolean> {
  const result = await prisma.user.updateMany({
    where: {
      id: userId,
      isDemo: true,
      demoLeaseId: leaseId,
    },
    data: {
      demoLeaseExpiresAt: new Date(Date.now() + demoAccountConfig.leaseTtlMs),
    },
  });
  return result.count === 1;
}

/**
 * Releases a lease early, for example when the visitor explicitly signs out.
 * Only clears the lease when this session still owns it.
 */
export async function releaseDemoLease(
  userId: string,
  leaseId: string,
): Promise<void> {
  await prisma.user.updateMany({
    where: {
      id: userId,
      isDemo: true,
      demoLeaseId: leaseId,
    },
    data: {
      demoLeaseId: null,
      demoLeaseExpiresAt: null,
    },
  });
}
