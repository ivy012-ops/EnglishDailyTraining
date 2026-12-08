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
  freeDaily: number;
  proDaily: number;
}

export function readLimits(env: Record<string, string | undefined>): Limits {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : d;
  };
  return {
    freeDaily: num(env.FREE_DAILY_SESSIONS, 5),
    proDaily: num(env.PRO_DAILY_SESSIONS, 30),
  };
}

export interface QuotaDoc {
  userId: string;
  dailyLimit: number;
  dailyUsed: number;
  lastResetDate: string; // YYYY-MM-DD (UTC)
  placementUsed: number;
  totalSessionsAllTime: number;
  lastSessionDate: string;
  createdAt: string;
  plan: "free" | "pro";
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
  counted: boolean; // true when this start uses one of today's sessions
  isNewUser: boolean;
  remaining: number;
}

/** Decide whether a user may start an AI session. Throws ApiError when not. */
export function decideStart(args: {
  uid: string;
  feature: Feature;
  existing: Partial<QuotaDoc> | undefined;
  isPro: boolean;
  limits: Limits;
  now: number;
}): StartDecision {
  const { uid, feature, existing, isPro, limits, now } = args;
  const today = todayUTC(now);
  const iso = new Date(now).toISOString();
  const dailyLimit = isPro ? limits.proDaily : limits.freeDaily;

  if (PRO_ONLY.has(feature) && !isPro) {
    throw new ApiError(402, "pro_required", "Real-life Scenarios are part of SpeakFlow Pro.");
  }

  const sameDay = existing?.lastResetDate === today;
  const base: QuotaDoc = {
    userId: uid,
    dailyLimit,
    dailyUsed: sameDay ? existing?.dailyUsed ?? 0 : 0,
    lastResetDate: today,
    placementUsed: sameDay ? existing?.placementUsed ?? 0 : 0,
    totalSessionsAllTime: existing?.totalSessionsAllTime ?? 0,
    lastSessionDate: existing?.lastSessionDate ?? iso,
    createdAt: existing?.createdAt ?? iso,
    plan: isPro ? "pro" : "free",
  };

  if (feature === "placement") {
    if (base.placementUsed >= PLACEMENT_PER_DAY) {
      throw new ApiError(429, "placement_limit", "You've taken the placement test too many times today. Try again tomorrow.");
    }
    return {
      quota: { ...base, placementUsed: base.placementUsed + 1 },
      counted: false,
      isNewUser: !existing,
      remaining: Math.max(0, dailyLimit - base.dailyUsed),
    };
  }

  if (base.dailyUsed >= dailyLimit) {
    throw new ApiError(429, "daily_limit", `You've used today's session quota (${dailyLimit}). It resets at midnight UTC.`);
  }

  const dailyUsed = base.dailyUsed + 1;
  return {
    quota: {
      ...base,
      dailyUsed,
      totalSessionsAllTime: base.totalSessionsAllTime + 1,
      lastSessionDate: iso,
    },
    counted: true,
    isNewUser: !existing,
    remaining: Math.max(0, dailyLimit - dailyUsed),
  };
}

export interface SessionDoc {
  uid: string;
  feature: Feature;
  createdAt: number; // epoch ms
  calls: number;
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
