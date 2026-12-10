// src/services/quotaService.ts
// Read-only view of plan and usage, asked of the server (/api/me). Only the server
// changes quotas; Firestore rules block client writes.
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { authedFetch } from '../lib/aiClient';

const STATS_DOC = doc(db, '_platform', 'stats');

export type SessionType = 'scenario' | 'impromptu' | 'vocab' | 'placement';

export interface QuotaStatus {
  isPro: boolean;
  period: 'day' | 'week';   // free plan counts per week, Pro per day
  limit: number;
  used: number;
  remaining: number;
  resetsAt: string;         // ISO time the period resets
}

export interface PlatformStats {
  totalUsers: number;
  totalSessionsAllTime: number;
  sessionsByDay: Record<string, number>;
}

export interface QuotaCheckResult {
  allowed: boolean;
  reason?: string;
  remaining: number;
}

class QuotaService {
  /** Plan and usage for the current period, or null if the server can't be reached. */
  async getStatus(): Promise<QuotaStatus | null> {
    try {
      const response = await authedFetch('/api/me');
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }

  async isPro(): Promise<boolean> {
    return (await this.getStatus())?.isPro === true;
  }

  /** UI pre-check only; the server makes the real decision when a session opens. */
  async canStartSession(): Promise<QuotaCheckResult> {
    const status = await this.getStatus();
    if (!status) return { allowed: true, remaining: 0 }; // let the server decide
    if (status.remaining <= 0) {
      return {
        allowed: false,
        reason: status.period === 'week' ? 'Weekly limit reached' : 'Daily limit reached',
        remaining: 0,
      };
    }
    return { allowed: true, remaining: status.remaining };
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
