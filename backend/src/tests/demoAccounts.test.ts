import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateDemoLease,
  type DemoLeaseSnapshot,
} from "../services/demoLease.js";

const now = Date.parse("2026-01-01T00:00:00.000Z");
const leaseId = "11111111-1111-1111-1111-111111111111";
const renewWindow = 10 * 60_000;

function snapshot(
  overrides: Partial<DemoLeaseSnapshot> = {},
): DemoLeaseSnapshot {
  return {
    isDemo: true,
    leaseId,
    expiresAt: new Date(now + 30 * 60_000),
    sessionLeaseId: leaseId,
    ...overrides,
  };
}

test("non-demo users bypass the demo lease check", () => {
  assert.equal(
    evaluateDemoLease(snapshot({ isDemo: false }), now, renewWindow),
    "ok",
  );
});

test("a missing session lease is invalid", () => {
  assert.equal(
    evaluateDemoLease(
      snapshot({ sessionLeaseId: undefined }),
      now,
      renewWindow,
    ),
    "invalid",
  );
});

test("a mismatched lease id is invalid", () => {
  assert.equal(
    evaluateDemoLease(
      snapshot({ sessionLeaseId: "22222222-2222-2222-2222-222222222222" }),
      now,
      renewWindow,
    ),
    "invalid",
  );
});

test("an account without a lease id is invalid", () => {
  assert.equal(
    evaluateDemoLease(snapshot({ leaseId: null }), now, renewWindow),
    "invalid",
  );
});

test("an expired lease is invalid", () => {
  assert.equal(
    evaluateDemoLease(
      snapshot({ expiresAt: new Date(now) }),
      now,
      renewWindow,
    ),
    "invalid",
  );
});

test("a lease outside the renewal window stays valid without renewal", () => {
  assert.equal(
    evaluateDemoLease(
      snapshot({ expiresAt: new Date(now + 20 * 60_000) }),
      now,
      renewWindow,
    ),
    "ok",
  );
});

test("a lease inside the renewal window is renewed", () => {
  assert.equal(
    evaluateDemoLease(
      snapshot({ expiresAt: new Date(now + 5 * 60_000) }),
      now,
      renewWindow,
    ),
    "renew",
  );
});
