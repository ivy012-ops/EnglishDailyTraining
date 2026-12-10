// Pure quota / entitlement rules. No Firebase imports here, so they can be unit-tested.

export type Feature = "scenario" | "impromptu" | "vocab" | "placement";

export const FEATURES: Feature[] = ["scenario", "impromptu", "vocab", "placement"];

// Real-life Scenarios are the first subscription (Pro) feature.
export const PRO_ONLY: ReadonlySet<Feature> = new Set<Feature>(["scenario"]);

// Max AI calls inside one session. A 5-minute scenario is ~1 call per turn,
// plus topic regenerations and the end-of-session level check.
export const CALL_CAPS: Record<Feature, number> = {
  scenario: 40,
  impromptu: 10,
  vocab: 10,
  placement: 3,
};

export const SESSION_TTL_MS = 60 * 60 * 1000; // a session can make calls for 1 hour
export const PLACEMENT_PER_DAY = 3; // placement test is free but capped
export const MAX_OUTPUT_TOKENS = 8192;
export const MAX_PROMPT_CHARS = 40_000; // ~10k tokens; a full 5-minute transcript fits easily

export interface Limits {
  freeWeekly: number; // free plan: sessions per UTC week (Mon–Sun)
  proDaily: number;   // Pro plan: fair-use sessions per UTC day
}

export function readLimits(env: Record<string, string | undefined>): Limits {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : d;
  };
  return {
    freeWeekly: num(env.FREE_WEEKLY_SESSIONS, 3),
    proDaily: num(env.PRO_DAILY_SESSIONS, 30),
  };
}

export type Period = "day" | "week";

export interface QuotaDoc {
  userId: string;
  plan: "free" | "pro";
  period: Period;
  periodKey: string;      // "2026-12-08" (day) or the Monday that starts the week
  limit: number;          // sessions allowed in this period
  used: number;           // completed sessions in this period
  starts: number;         // sessions opened in this period (finished or not)
  placementDate: string;  // YYYY-MM-DD (UTC) of placementUsed
  placementUsed: number;  // placement tests taken that day
  totalSessionsAllTime: number;
  lastSessionDate: string;
  createdAt: string;
}

export interface Entitlement {
  pro?: boolean;
  // Firestore Timestamp, ISO string, epoch ms, or null/absent for no expiry
  expiresAt?: { toMillis(): number } | string | number | null;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export function todayUTC(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Monday (UTC) of the week containing `now`, as YYYY-MM-DD. */
export function weekStartUTC(now: number): string {
  const d = new Date(now);
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday)).toISOString().slice(0, 10);
}

export function periodFor(isPro: boolean, limits: Limits, now: number): { period: Period; periodKey: string; limit: number; resetsAt: string } {
  if (isPro) {
    const key = todayUTC(now);
    return { period: "day", periodKey: key, limit: limits.proDaily, resetsAt: new Date(Date.parse(key) + 864e5).toISOString() };
  }
  const key = weekStartUTC(now);
  return { period: "week", periodKey: key, limit: limits.freeWeekly, resetsAt: new Date(Date.parse(key) + 7 * 864e5).toISOString() };
}

export function isFeature(v: unknown): v is Feature {
  return typeof v === "string" && (FEATURES as string[]).includes(v);
}

export function isProActive(ent: Entitlement | undefined, now: number): boolean {
  if (!ent || ent.pro !== true) return false;
  const exp = ent.expiresAt;
  if (exp === undefined || exp === null) return true;
  const ms =
    typeof exp === "number" ? exp :
    typeof exp === "string" ? Date.parse(exp) :
    typeof exp.toMillis === "function" ? exp.toMillis() : NaN;
  return Number.isFinite(ms) ? ms > now : false;
}

export interface StartDecision {
  quota: QuotaDoc;
  isNewUser: boolean;
  remaining: number;
}

// Opening a session is free; it counts when it is completed. To stop the AI being used
// for free by never finishing, each period allows a few times the session limit in openings.
export const STARTS_PER_SESSION = 3;

export function currentQuota(uid: string, existing: Partial<QuotaDoc> | undefined, isPro: boolean, limits: Limits, now: number): QuotaDoc {
  const iso = new Date(now).toISOString();
  const today = todayUTC(now);
  const p = periodFor(isPro, limits, now);
  const samePeriod = existing?.period === p.period && existing?.periodKey === p.periodKey;
  const samePlacementDay = existing?.placementDate === today;
  return {
    userId: uid,
    plan: isPro ? "pro" : "free",
    period: p.period,
    periodKey: p.periodKey,
    limit: p.limit,
    used: samePeriod ? existing?.used ?? 0 : 0,
    starts: samePeriod ? existing?.starts ?? 0 : 0,
    placementDate: today,
    placementUsed: samePlacementDay ? existing?.placementUsed ?? 0 : 0,
    totalSessionsAllTime: existing?.totalSessionsAllTime ?? 0,
    lastSessionDate: existing?.lastSessionDate ?? iso,
    createdAt: existing?.createdAt ?? iso,
  };
}

function limitMessage(q: QuotaDoc): string {
  return q.period === "week"
    ? `You've used this week's ${q.limit} free sessions. They reset on Monday (UTC), or upgrade to Pro for more.`
    : `You've used today's ${q.limit} sessions. They reset at midnight UTC.`;
}

/** Decide whether a user may open an AI session. Opening does not use a session. Throws ApiError when not allowed. */
export function decideStart(args: {
  uid: string;
  feature: Feature;
  existing: Partial<QuotaDoc> | undefined;
  isPro: boolean;
  limits: Limits;
  now: number;
  isAdmin?: boolean; // admins can retake the placement test without the daily cap
}): StartDecision {
  const { uid, feature, existing, isPro, limits, now, isAdmin } = args;

  if (PRO_ONLY.has(feature) && !isPro) {
    throw new ApiError(402, "pro_required", "Real-life Scenarios are part of SpeakFlow Pro.");
  }

  const base = currentQuota(uid, existing, isPro, limits, now);
  const remaining = Math.max(0, base.limit - base.used);

  if (feature === "placement") {
    if (!isAdmin && base.placementUsed >= PLACEMENT_PER_DAY) {
      throw new ApiError(429, "placement_limit", "You've taken the placement test 3 times today. Your level wasn't changed — try again tomorrow.");
    }
    return { quota: { ...base, placementUsed: base.placementUsed + 1 }, isNewUser: !existing, remaining };
  }

  if (base.used >= base.limit) {
    throw new ApiError(429, "daily_limit", limitMessage(base));
  }
  if (base.starts >= Math.max(base.limit, 1) * STARTS_PER_SESSION) {
    throw new ApiError(429, "too_many_starts", "You've opened a lot of sessions without finishing them. Please finish one, or try again later.");
  }

  return { quota: { ...base, starts: base.starts + 1 }, isNewUser: !existing, remaining };
}

export interface CompleteDecision {
  quota: QuotaDoc | null; // null = nothing to change (already counted, or a placement test)
  counted: boolean;
  remaining: number;
}

/** A finished session uses one session from the current period, once. Never blocked: the limit was checked when it opened. */
export function decideComplete(args: {
  uid: string;
  session: SessionDoc | undefined;
  existing: Partial<QuotaDoc> | undefined;
  isPro: boolean;
  limits: Limits;
  now: number;
}): CompleteDecision {
  const { uid, session, existing, isPro, limits, now } = args;
  if (!session) throw new ApiError(404, "session_not_found", "This practice session was not found.");
  if (session.uid !== uid) throw new ApiError(403, "session_forbidden", "This practice session belongs to another account.");

  const base = currentQuota(uid, existing, isPro, limits, now);
  if (session.counted || session.feature === "placement") {
    return { quota: null, counted: false, remaining: Math.max(0, base.limit - base.used) };
  }
  const used = base.used + 1;
  return {
    quota: { ...base, used, totalSessionsAllTime: base.totalSessionsAllTime + 1, lastSessionDate: new Date(now).toISOString() },
    counted: true,
    remaining: Math.max(0, base.limit - used),
  };
}

export interface SessionDoc {
  uid: string;
  feature: Feature;
  createdAt: number; // epoch ms
  calls: number;
  counted?: boolean; // true once completed and counted
}

/** Decide whether one more AI call is allowed in this session. Throws ApiError when not. */
export function decideCall(session: SessionDoc | undefined, uid: string, now: number): void {
  if (!session) throw new ApiError(404, "session_not_found", "This practice session was not found. Please start again.");
  if (session.uid !== uid) throw new ApiError(403, "session_forbidden", "This practice session belongs to another account.");
  if (now - session.createdAt > SESSION_TTL_MS) {
    throw new ApiError(410, "session_expired", "This practice session has expired. Please start a new one.");
  }
  const cap = CALL_CAPS[session.feature] ?? 0;
  if (session.calls >= cap) {
    throw new ApiError(429, "session_call_limit", "This session has reached its AI limit. Please start a new session.");
  }
}

/** Keep client-supplied generation settings inside safe bounds. */
export function clampConfig(config: unknown): Record<string, unknown> | undefined {
  if (!config || typeof config !== "object") return undefined;
  const c = config as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof c.responseMimeType === "string") out.responseMimeType = c.responseMimeType;
  if (typeof c.temperature === "number") out.temperature = Math.min(Math.max(c.temperature, 0), 1.5);
  // Thinking models spend output tokens on reasoning too, so the ceiling is generous;
  // it still bounds the worst-case cost of one call.
  const max = typeof c.maxOutputTokens === "number" ? c.maxOutputTokens : MAX_OUTPUT_TOKENS;
  out.maxOutputTokens = Math.min(Math.max(Math.floor(max), 16), MAX_OUTPUT_TOKENS);
  if (c.responseSchema && typeof c.responseSchema === "object") out.responseSchema = c.responseSchema;
  if (c.thinkingConfig && typeof c.thinkingConfig === "object") out.thinkingConfig = c.thinkingConfig;
  return out;
}
