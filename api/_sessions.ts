import { admin } from "./_firebaseAdmin.js";
import {
  currentQuota, decideCall, decideComplete, decideStart, isProActive, periodFor, readLimits, todayUTC,
  Period,
  Entitlement, Feature, QuotaDoc, SessionDoc,
} from "./_rules.js";

export interface StartResult {
  sessionId: string;
  remaining: number;
  limit: number;
  isPro: boolean;
}

/** Atomically check Pro + daily limit, count the session, and create the session record. */
export async function startSession(uid: string, feature: Feature, opts: { isAdmin?: boolean } = {}): Promise<StartResult> {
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
      isAdmin: opts.isAdmin,
    });
    tx.set(quotaRef, decision.quota);
    const session: SessionDoc = { uid, feature, createdAt: now, calls: 0 };
    tx.set(sessionRef, session);
    return { decision, isPro };
  });

  if (result.decision.isNewUser) {
    db.doc("_platform/stats").set({ totalUsers: FieldValue.increment(1) }, { merge: true })
      .catch((e: unknown) => console.warn("stats update failed", e));
  }

  return {
    sessionId: sessionRef.id,
    remaining: result.decision.remaining,
    limit: result.decision.quota.limit,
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

export interface CompleteResult {
  counted: boolean;
  remaining: number;
}

/** Mark a session finished. The first completion uses one of today's sessions; repeats do nothing. */
export async function completeSession(uid: string, sessionId: string): Promise<CompleteResult> {
  const { db, FieldValue } = await admin();
  const now = Date.now();
  const limits = readLimits(process.env);
  const sessionRef = db.doc(`aiSessions/${sessionId}`);
  const quotaRef = db.doc(`quotas/${uid}`);
  const entRef = db.doc(`entitlements/${uid}`);

  const decision = await db.runTransaction(async (tx: any) => {
    const [sessionSnap, quotaSnap, entSnap] = await Promise.all([tx.get(sessionRef), tx.get(quotaRef), tx.get(entRef)]);
    const d = decideComplete({
      uid,
      session: sessionSnap.exists ? (sessionSnap.data() as SessionDoc) : undefined,
      existing: quotaSnap.exists ? (quotaSnap.data() as Partial<QuotaDoc>) : undefined,
      isPro: isProActive(entSnap.data() as Entitlement | undefined, now),
      limits,
      now,
    });
    if (d.quota) {
      tx.set(quotaRef, d.quota);
      tx.update(sessionRef, { counted: true, completedAt: now });
    }
    return d;
  });

  if (decision.counted) {
    db.doc("_platform/stats").set({
      totalSessionsAllTime: FieldValue.increment(1),
      sessionsByDay: { [todayUTC(now)]: FieldValue.increment(1) },
    }, { merge: true }).catch((e: unknown) => console.warn("stats update failed", e));
  }
  return { counted: decision.counted, remaining: decision.remaining };
}

export interface Status {
  isPro: boolean;
  period: Period;
  limit: number;
  used: number;
  remaining: number;
  resetsAt: string; // ISO time the period resets
}

/** Plan and usage for the current period, for display. Read-only. */
export async function getStatus(uid: string): Promise<Status> {
  const { db } = await admin();
  const now = Date.now();
  const limits = readLimits(process.env);
  const [quotaSnap, entSnap] = await Promise.all([
    db.doc(`quotas/${uid}`).get(),
    db.doc(`entitlements/${uid}`).get(),
  ]);
  const isPro = isProActive(entSnap.data() as Entitlement | undefined, now);
  const q = currentQuota(uid, quotaSnap.data() as Partial<QuotaDoc> | undefined, isPro, limits, now);
  return {
    isPro,
    period: q.period,
    limit: q.limit,
    used: q.used,
    remaining: Math.max(0, q.limit - q.used),
    resetsAt: periodFor(isPro, limits, now).resetsAt,
  };
}
