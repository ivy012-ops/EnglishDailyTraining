// src/hooks/useQuota.ts
import { useState, useEffect, useCallback } from 'react';
import { quotaService, QuotaStatus } from '../services/quotaService';

export interface UseQuotaReturn {
  status: QuotaStatus | null;
  loading: boolean;
  checkQuota: () => Promise<void>;
}

// Read-only: sessions are counted by the server when they're completed.
export function useQuota(userId: string | null): UseQuotaReturn {
  const [status, setStatus]   = useState<QuotaStatus | null>(null);
  const [loading, setLoading] = useState(true);

  const checkQuota = useCallback(async () => {
    if (!userId) {
      setStatus(null);
      setLoading(false);
      return;
    }
    setStatus(await quotaService.getStatus());
    setLoading(false);
  }, [userId]);

  useEffect(() => {
    checkQuota();
  }, [checkQuota]);

  return { status, loading, checkQuota };
}
