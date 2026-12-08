import { admin } from "./_firebaseAdmin.js";
import {
  decideCall, decideStart, isProActive, readLimits, todayUTC,
  Entitlement, Feature, QuotaDoc, SessionDoc,
} from "./_rules.js";

export interface StartResult {
  sessionId: string;
  remaining: number;
  dailyLimit: number;
  isPro: boolean;
}

/** Atomically check Pro + daily limit, count the session, and create the session record. */
export async function startSession(uid: string, feature: Feature): Promise<StartResult> {
  const { db, FieldValue } = await admin();
  const now = Date.now();
  const limits = readLimits(process.env);
  const quotaRef = db.doc(`quotas/${uid}`);
  const entRef = db.doc(`entitlements/${uid}`);
  const sessionRef = db.collection("aiSessions").doc();

  const result = await db.runTransaction(async (tx: any) => {
    const [quotaSnap, entSnap] = await Promise.all([tx.get(quotaRef), tx.get(entRef)]);
    const isPro = isProActive(entSnap.data() as Entitlement | undefined, now);
    const decision = decideStart({
      uid,
      feature,
      existing: quotaSnap.exists ? (quotaSnap.data() as Partial<QuotaDoc>) : undefined,
      isPro,
      limits,
      now,
    });
    tx.set(quotaRef, decision.quota);
    const session: SessionDoc = { uid, feature, createdAt: now, calls: 0 };
    tx.set(sessionRef, session);
    return { decision, isPro };
  });

  // Platform stats are best-effort and never block the user.
  const stats: Record<string, unknown> = {};
  if (result.decision.isNewUser) stats.totalUsers = FieldValue.increment(1);
  if (result.decision.counted) {
    stats.totalSessionsAllTime = FieldValue.increment(1);
    stats.sessionsByDay = { [todayUTC(now)]: FieldValue.increment(1) };
  }
  if (Object.keys(stats).length) {
    db.doc("_platform/stats").set(stats, { merge: true }).catch((e) => console.warn("stats update failed", e));
  }

  return {
    sessionId: sessionRef.id,
    remaining: result.decision.remaining,
    dailyLimit: result.decision.quota.dailyLimit,
    isPro: result.isPro,
  };
}

/** Atomically check the session belongs to the user and has calls left, then count one call. */
export async function useSessionCall(uid: string, sessionId: string): Promise<Feature> {
  const { db, FieldValue } = await admin();
  const ref = db.doc(`aiSessions/${sessionId}`);
  return db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    const session = snap.exists ? (snap.data() as SessionDoc) : undefined;
    decideCall(session, uid, Date.now());
    tx.update(ref, { calls: FieldValue.increment(1) });
    return session!.feature;
  });
}

export interface Status {
  isPro: boolean;
  dailyLimit: number;
  dailyUsed: number;
  remaining: number;
}

/** Plan and today's usage for display. Read-only. */
export async function getStatus(uid: string): Promise<Status> {
  const { db } = await admin();
  const now = Date.now();
  const limits = readLimits(process.env);
  const [quotaSnap, entSnap] = await Promise.all([
    db.doc(`quotas/${uid}`).get(),
    db.doc(`entitlements/${uid}`).get(),
  ]);
  const isPro = isProActive(entSnap.data() as Entitlement | undefined, now);
  const quota = quotaSnap.data() as Partial<QuotaDoc> | undefined;
  const dailyLimit = isPro ? limits.proDaily : limits.freeDaily;
  const dailyUsed = quota?.lastResetDate === todayUTC(now) ? quota.dailyUsed ?? 0 : 0;
  return { isPro, dailyLimit, dailyUsed, remaining: Math.max(0, dailyLimit - dailyUsed) };
}
