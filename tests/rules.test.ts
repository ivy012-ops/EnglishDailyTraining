import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiError, CALL_CAPS, PLACEMENT_PER_DAY, SESSION_TTL_MS,
  STARTS_PER_SESSION, clampConfig, weekStartUTC, decideCall, decideComplete, decideStart, isProActive, readLimits,
} from "../api/_rules.ts";

const NOW = Date.parse("2026-12-08T10:00:00Z"); // a Tuesday
const WEEK = "2026-12-07";                         // its Monday
const TODAY = "2026-12-08";
const limits = { freeWeekly: 3, proDaily: 30 };

function code(fn: () => unknown): string {
  try { fn(); } catch (e) { if (e instanceof ApiError) return e.code; throw e; }
  return "ok";
}

test("weeks start on Monday (UTC)", () => {
  assert.equal(weekStartUTC(NOW), WEEK);
  assert.equal(weekStartUTC(Date.parse("2026-12-07T00:00:00Z")), WEEK);
  assert.equal(weekStartUTC(Date.parse("2026-12-13T23:59:59Z")), WEEK);
  assert.equal(weekStartUTC(Date.parse("2026-12-14T00:00:00Z")), "2026-12-14");
});

test("free users cannot open Real-life Scenarios", () => {
  assert.equal(code(() => decideStart({ uid: "u", feature: "scenario", existing: undefined, isPro: false, limits, now: NOW })), "pro_required");
});

test("free plan: 3 sessions per week", () => {
  const d = decideStart({ uid: "u", feature: "impromptu", existing: undefined, isPro: false, limits, now: NOW });
  assert.equal(d.quota.period, "week");
  assert.equal(d.quota.periodKey, WEEK);
  assert.equal(d.quota.limit, 3);
  assert.equal(d.quota.used, 0); // opening is free
  assert.equal(d.quota.starts, 1);
  const full = { period: "week" as const, periodKey: WEEK, used: 3 };
  assert.equal(code(() => decideStart({ uid: "u", feature: "vocab", existing: full, isPro: false, limits, now: NOW })), "daily_limit");
});

test("free usage carries across days in the same week, resets next Monday", () => {
  const existing = { period: "week" as const, periodKey: WEEK, used: 2, starts: 4 };
  const friday = Date.parse("2026-12-11T10:00:00Z");
  assert.equal(decideStart({ uid: "u", feature: "vocab", existing, isPro: false, limits, now: friday }).quota.used, 2);
  const nextMonday = Date.parse("2026-12-14T01:00:00Z");
  const d = decideStart({ uid: "u", feature: "vocab", existing: { ...existing, used: 3 }, isPro: false, limits, now: nextMonday });
  assert.equal(d.quota.used, 0);
  assert.equal(d.quota.starts, 1);
});

test("Pro plan: 30 sessions per day, scenarios allowed", () => {
  const d = decideStart({ uid: "u", feature: "scenario", existing: undefined, isPro: true, limits, now: NOW });
  assert.equal(d.quota.period, "day");
  assert.equal(d.quota.periodKey, TODAY);
  assert.equal(d.quota.limit, 30);
  assert.equal(d.quota.plan, "pro");
  assert.equal(d.remaining, 30);
  assert.equal(d.isNewUser, true);
});

test("switching plan starts a fresh count", () => {
  const freeWeek = { period: "week" as const, periodKey: WEEK, used: 3, starts: 5 };
  const d = decideStart({ uid: "u", feature: "scenario", existing: freeWeek, isPro: true, limits, now: NOW });
  assert.equal(d.quota.used, 0);
});

test("too many unfinished openings in a period are blocked", () => {
  const existing = { period: "week" as const, periodKey: WEEK, used: 0, starts: 3 * STARTS_PER_SESSION };
  assert.equal(code(() => decideStart({ uid: "u", feature: "vocab", existing, isPro: false, limits, now: NOW })), "too_many_starts");
});

test("old-format quota docs are treated as a fresh period", () => {
  const legacy = { dailyUsed: 5, dailyLimit: 999, lastResetDate: TODAY } as any;
  const d = decideStart({ uid: "u", feature: "vocab", existing: legacy, isPro: false, limits, now: NOW });
  assert.equal(d.quota.used, 0);
  assert.equal(d.quota.limit, 3);
});

test("completing a session uses one session, only once", () => {
  const session = { uid: "u", feature: "impromptu" as const, createdAt: NOW, calls: 3 };
  const existing = { period: "week" as const, periodKey: WEEK, used: 1, starts: 4, totalSessionsAllTime: 10 };
  const d = decideComplete({ uid: "u", session, existing, isPro: false, limits, now: NOW });
  assert.equal(d.counted, true);
  assert.equal(d.quota!.used, 2);
  assert.equal(d.quota!.starts, 4);
  assert.equal(d.quota!.totalSessionsAllTime, 11);
  assert.equal(d.remaining, 1);
  const again = decideComplete({ uid: "u", session: { ...session, counted: true }, existing: d.quota!, isPro: false, limits, now: NOW });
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

test("placement is free but capped per day, even when sessions are used up", () => {
  const usedUp = { period: "week" as const, periodKey: WEEK, used: 3 };
  const d = decideStart({ uid: "u", feature: "placement", existing: usedUp, isPro: false, limits, now: NOW });
  assert.equal(d.quota.used, 3);
  assert.equal(d.quota.placementUsed, 1);
  const capped = { placementDate: TODAY, placementUsed: PLACEMENT_PER_DAY };
  assert.equal(code(() => decideStart({ uid: "u", feature: "placement", existing: capped, isPro: false, limits, now: NOW })), "placement_limit");
  assert.equal(code(() => decideStart({ uid: "u", feature: "placement", existing: capped, isPro: false, limits, now: NOW, isAdmin: true })), "ok");
  const yesterday = { placementDate: "2026-12-07", placementUsed: PLACEMENT_PER_DAY };
  assert.equal(code(() => decideStart({ uid: "u", feature: "placement", existing: yesterday, isPro: false, limits, now: NOW })), "ok");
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
  assert.deepEqual(readLimits({}), { freeWeekly: 3, proDaily: 30 });
  assert.deepEqual(readLimits({ FREE_WEEKLY_SESSIONS: "2", PRO_DAILY_SESSIONS: "x" }), { freeWeekly: 2, proDaily: 30 });
});
