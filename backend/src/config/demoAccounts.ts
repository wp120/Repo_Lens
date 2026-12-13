import "./loadEnv.js";

export const DEMO_RESTRICTED_MESSAGE =
  "You are in demo, login to use this feature.";

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

const leaseTtlMinutes = positiveInteger("DEMO_LEASE_MINUTES", 30);
const renewMinutes = positiveInteger("DEMO_LEASE_RENEW_MINUTES", 10);

export const demoAccountConfig = {
  restrictDemoAccounts: process.env.RESTRICT_DEMO_ACCOUNTS === "true",
  leaseTtlMs: leaseTtlMinutes * 60_000,
  // Renew only when the lease is close to expiring so normal requests do not
  // write to the database. Capped at half the TTL to keep short leases sane.
  renewWhenRemainingMs:
    Math.min(
      renewMinutes,
      Math.max(1, Math.floor(leaseTtlMinutes / 2)),
    ) * 60_000,
};
