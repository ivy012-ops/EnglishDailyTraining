import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiError, CALL_CAPS, PLACEMENT_PER_DAY, SESSION_TTL_MS,
  STARTS_PER_SESSION, clampConfig, decideCall, decideComplete, decideStart, isProActive, readLimits,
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

test("opening a session is free: it does not use a session", () => {
  const d = decideStart({ uid: "u", feature: "scenario", existing: undefined, isPro: true, limits, now: NOW });
  assert.equal(d.quota.dailyLimit, 30);
  assert.equal(d.quota.dailyUsed, 0);
  assert.equal(d.quota.startsToday, 1);
  assert.equal(d.quota.plan, "pro");
  assert.equal(d.remaining, 30);
  assert.equal(d.isNewUser, true);
});

test("free daily limit is enforced on the server", () => {
  const existing = { dailyUsed: 5, dailyLimit: 5, lastResetDate: "2026-12-08", totalSessionsAllTime: 9 };
  assert.equal(code(() => decideStart({ uid: "u", feature: "impromptu", existing, isPro: false, limits, now: NOW })), "daily_limit");
});

test("too many unfinished openings in one day are blocked", () => {
  const existing = { dailyUsed: 0, startsToday: 5 * STARTS_PER_SESSION, lastResetDate: "2026-12-08" };
  assert.equal(code(() => decideStart({ uid: "u", feature: "vocab", existing, isPro: false, limits, now: NOW })), "too_many_starts");
});

test("a new UTC day resets the counts", () => {
  const existing = { dailyUsed: 5, dailyLimit: 5, startsToday: 15, lastResetDate: "2026-12-07", totalSessionsAllTime: 9, placementUsed: 3 };
  const d = decideStart({ uid: "u", feature: "vocab", existing, isPro: false, limits, now: NOW });
  assert.equal(d.quota.dailyUsed, 0);
  assert.equal(d.quota.startsToday, 1);
  assert.equal(d.quota.placementUsed, 0);
  assert.equal(d.isNewUser, false);
});

test("a stale stored dailyLimit cannot raise the limit", () => {
  const existing = { dailyUsed: 5, dailyLimit: 999, lastResetDate: "2026-12-08" };
  assert.equal(code(() => decideStart({ uid: "u", feature: "vocab", existing, isPro: false, limits, now: NOW })), "daily_limit");
});

test("completing a session uses one session, only once", () => {
  const session = { uid: "u", feature: "scenario" as const, createdAt: NOW, calls: 3 };
  const existing = { dailyUsed: 2, startsToday: 4, lastResetDate: "2026-12-08", totalSessionsAllTime: 10 };
  const d = decideComplete({ uid: "u", session, existing, isPro: true, limits, now: NOW });
  assert.equal(d.counted, true);
  assert.equal(d.quota!.dailyUsed, 3);
  assert.equal(d.quota!.startsToday, 4);
  assert.equal(d.quota!.totalSessionsAllTime, 11);
  assert.equal(d.remaining, 27);
  const again = decideComplete({ uid: "u", session: { ...session, counted: true }, existing: d.quota!, isPro: true, limits, now: NOW });
  assert.equal(again.counted, false);
  assert.equal(again.quota, null);
});

test("completing: placement never counts; other users' sessions are refused", () => {
  const placement = { uid: "u", feature: "placement" as const, createdAt: NOW, calls: 1 };
  assert.equal(decideComplete({ uid: "u", session: placement, existing: undefined, isPro: false, limits, now: NOW }).counted, false);
  const s = { uid: "owner", feature: "vocab" as const, createdAt: NOW, calls: 1 };
  assert.equal(code(() => decideComplete({ uid: "u", session: s, existing: undefined, isPro: false, limits, now: NOW })), "session_forbidden");
  assert.equal(code(() => decideComplete({ uid: "u", session: undefined, existing: undefined, isPro: false, limits, now: NOW })), "session_not_found");
});

test("placement is free but capped per day", () => {
  const d = decideStart({ uid: "u", feature: "placement", existing: { dailyUsed: 5, lastResetDate: "2026-12-08" }, isPro: false, limits, now: NOW });
  assert.equal(d.quota.dailyUsed, 5);
  assert.equal(d.quota.placementUsed, 1);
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
