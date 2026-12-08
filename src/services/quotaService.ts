// src/services/quotaService.ts
// Read-only view of quotas and Pro status. Only the server (api/_sessions.ts) can change them;
// Firestore rules block client writes to quotas, entitlements and platform stats.
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';

const STATS_DOC = doc(db, '_platform', 'stats');
const DEFAULT_FREE_LIMIT = 5; // matches FREE_DAILY_SESSIONS default on the server

// ─── Types ────────────────────────────────────────────────────────────────────

export type SessionType = 'scenario' | 'impromptu' | 'vocab' | 'placement';

export interface UserQuota {
  userId: string;
  dailyLimit: number;       // sessions allowed per day
  dailyUsed: number;        // sessions used today (0 if the stored day is old)
  lastResetDate: string;    // YYYY-MM-DD (UTC)
  totalSessionsAllTime: number;
  lastSessionDate: string;
  createdAt: string;
  plan?: 'free' | 'pro';
}

export interface PlatformStats {
  totalUsers: number;
  totalSessionsAllTime: number;
  sessionsByDay: Record<string, number>;
}

export interface QuotaCheckResult {
  allowed: boolean;
  reason?: string;
  remainingToday: number;
}

function todayUTC(): string {
  return new Date().toISOString().split('T')[0];
}

function isActive(ent: any): boolean {
  if (!ent || ent.pro !== true) return false;
  const exp = ent.expiresAt;
  if (exp === undefined || exp === null) return true;
  const ms = typeof exp === 'number' ? exp
    : typeof exp === 'string' ? Date.parse(exp)
    : typeof exp?.toMillis === 'function' ? exp.toMillis() : NaN;
  return Number.isFinite(ms) && ms > Date.now();
}

// ─── Service ──────────────────────────────────────────────────────────────────

class QuotaService {
  /** Today's quota for display. A stored day that isn't today reads as 0 used. */
  async getUserQuota(userId: string): Promise<UserQuota | null> {
    const snap = await getDoc(doc(db, 'quotas', userId));
    if (!snap.exists()) return null;
    const quota = snap.data() as UserQuota;
    if (quota.lastResetDate !== todayUTC()) {
      return { ...quota, dailyUsed: 0, lastResetDate: todayUTC() };
    }
    return quota;
  }

  /** Whether the user has an active Pro subscription (set by the server or by hand in Firestore). */
  async isPro(userId: string): Promise<boolean> {
    try {
      const snap = await getDoc(doc(db, 'entitlements', userId));
      return snap.exists() && isActive(snap.data());
    } catch {
      return false;
    }
  }

  /** UI pre-check only; the server makes the real decision when a session starts. */
  async canStartSession(userId: string): Promise<QuotaCheckResult> {
    const quota = await this.getUserQuota(userId);
    const limit = quota?.dailyLimit ?? DEFAULT_FREE_LIMIT;
    const remaining = Math.max(0, limit - (quota?.dailyUsed ?? 0));
    if (remaining <= 0) {
      return {
        allowed: false,
        reason: `You've used all ${limit} sessions today. Come back tomorrow!`,
        remainingToday: 0,
      };
    }
    return { allowed: true, remainingToday: remaining };
  }

  async getPlatformStats(): Promise<PlatformStats | null> {
    try {
      const snap = await getDoc(STATS_DOC);
      return snap.exists() ? (snap.data() as PlatformStats) : null;
    } catch {
      return null;
    }
  }
}

export const quotaService = new QuotaService();
