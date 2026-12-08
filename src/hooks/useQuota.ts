// src/hooks/useQuota.ts
import { useState, useEffect, useCallback } from 'react';
import { quotaService, UserQuota } from '../services/quotaService';

export interface UseQuotaReturn {
  quota: UserQuota | null;
  canStart: boolean;
  remaining: number;
  loading: boolean;
  error: string | null;
  checkQuota: () => Promise<boolean>;
}

// Read-only: sessions are counted by the server when they start.
export function useQuota(userId: string | null): UseQuotaReturn {
  const [quota, setQuota]         = useState<UserQuota | null>(null);
  const [canStart, setCanStart]   = useState(true);
  const [remaining, setRemaining] = useState(5);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState<string | null>(null);

  const checkQuota = useCallback(async (): Promise<boolean> => {
    if (!userId) {
      setLoading(false);
      return true;
    }
    try {
      setLoading(true);
      setError(null);
      const [result, q] = await Promise.all([
        quotaService.canStartSession(userId),
        quotaService.getUserQuota(userId),
      ]);
      setQuota(q);
      setCanStart(result.allowed);
      setRemaining(result.remainingToday);
      return result.allowed;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    checkQuota();
  }, [checkQuota]);

  return { quota, canStart, remaining, loading, error, checkQuota };
}
