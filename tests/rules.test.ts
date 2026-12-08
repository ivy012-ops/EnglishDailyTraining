import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiError, CALL_CAPS, PLACEMENT_PER_DAY, SESSION_TTL_MS,
  clampConfig, decideCall, decideStart, isProActive, readLimits,
} from "../api/_rules.ts";

const NOW = Date.parse("2026-12-08T10:00:00Z");
const limits = { freeDaily: 5, proDaily: 30 };

function code(fn: () => unknown): string {
  try { fn(); } catch (e) { if (e instanceof ApiError) return e.code; throw e; }
  return "ok";
}

test("free users cannot start Real-life Scenarios", () => {
  assert.equal(code(() => decideStart({ uid: "u", feature: "scenario", existing: undefined, isPro: false, limits, now: NOW })), "pro_required");
});

test("Pro users can start scenarios and get the Pro daily limit", () => {
  const d = decideStart({ uid: "u", feature: "scenario", existing: undefined, isPro: true, limits, now: NOW });
  assert.equal(d.quota.dailyLimit, 30);
  assert.equal(d.quota.dailyUsed, 1);
  assert.equal(d.quota.plan, "pro");
  assert.equal(d.remaining, 29);
  assert.equal(d.isNewUser, true);
});

test("free daily limit is enforced on the server", () => {
  const existing = { dailyUsed: 5, dailyLimit: 5, lastResetDate: "2026-12-08", totalSessionsAllTime: 9 };
  assert.equal(code(() => decideStart({ uid: "u", feature: "impromptu", existing, isPro: false, limits, now: NOW })), "daily_limit");
});

test("a new UTC day resets the count", () => {
  const existing = { dailyUsed: 5, dailyLimit: 5, lastResetDate: "2026-12-07", totalSessionsAllTime: 9, placementUsed: 3 };
  const d = decideStart({ uid: "u", feature: "vocab", existing, isPro: false, limits, now: NOW });
  assert.equal(d.quota.dailyUsed, 1);
  assert.equal(d.quota.placementUsed, 0);
  assert.equal(d.quota.totalSessionsAllTime, 10);
  assert.equal(d.isNewUser, false);
});

test("a stale client-side dailyLimit cannot raise the limit", () => {
  const existing = { dailyUsed: 5, dailyLimit: 999, lastResetDate: "2026-12-08" };
  assert.equal(code(() => decideStart({ uid: "u", feature: "vocab", existing, isPro: false, limits, now: NOW })), "daily_limit");
});

test("placement is free but capped per day", () => {
  const d = decideStart({ uid: "u", feature: "placement", existing: { dailyUsed: 5, lastResetDate: "2026-12-08" }, isPro: false, limits, now: NOW });
  assert.equal(d.counted, false);
  assert.equal(d.quota.dailyUsed, 5);
  const capped = { placementUsed: PLACEMENT_PER_DAY, lastResetDate: "2026-12-08" };
  assert.equal(code(() => decideStart({ uid: "u", feature: "placement", existing: capped, isPro: false, limits, now: NOW })), "placement_limit");
});

test("session calls: owner, expiry and cap", () => {
  const s = { uid: "u", feature: "impromptu" as const, createdAt: NOW, calls: 0 };
  assert.equal(code(() => decideCall(s, "u", NOW)), "ok");
  assert.equal(code(() => decideCall(undefined, "u", NOW)), "session_not_found");
  assert.equal(code(() => decideCall(s, "someone-else", NOW)), "session_forbidden");
  assert.equal(code(() => decideCall(s, "u", NOW + SESSION_TTL_MS + 1)), "session_expired");
  assert.equal(code(() => decideCall({ ...s, calls: CALL_CAPS.impromptu }, "u", NOW)), "session_call_limit");
});

test("Pro entitlement expiry", () => {
  assert.equal(isProActive(undefined, NOW), false);
  assert.equal(isProActive({ pro: false }, NOW), false);
  assert.equal(isProActive({ pro: true }, NOW), true);
  assert.equal(isProActive({ pro: true, expiresAt: "2027-01-01T00:00:00Z" }, NOW), true);
  assert.equal(isProActive({ pro: true, expiresAt: NOW - 1 }, NOW), false);
  assert.equal(isProActive({ pro: true, expiresAt: { toMillis: () => NOW + 1000 } }, NOW), true);
});

test("generation config is clamped", () => {
  assert.equal(clampConfig({ maxOutputTokens: 1_000_000 })!.maxOutputTokens, 8192);
  assert.equal(clampConfig({ temperature: 9 })!.temperature, 1.5);
  assert.equal("tools" in clampConfig({ tools: [{ googleSearch: {} }] })!, false);
});

test("limits come from env with safe defaults", () => {
  assert.deepEqual(readLimits({}), { freeDaily: 5, proDaily: 30 });
  assert.deepEqual(readLimits({ FREE_DAILY_SESSIONS: "2", PRO_DAILY_SESSIONS: "x" }), { freeDaily: 2, proDaily: 30 });
});
