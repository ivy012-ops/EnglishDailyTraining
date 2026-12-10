import React, { useEffect, useState } from 'react';
import { useQuota } from '../hooks/useQuota';
import './QuotaBar.css';

interface QuotaBarProps {
  userId: string | null;
  refreshKey?: number;
}

function InfoTooltip({ period }: { period: 'day' | 'week' }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="qb-info" onMouseLeave={() => setOpen(false)}>
      <button
        className="qb-info__icon"
        aria-label="How sessions are counted"
        onMouseEnter={() => setOpen(true)}
        onClick={() => setOpen(v => !v)}
        type="button"
      >
        i
      </button>
      {open && (
        <div className="qb-info__popup" role="tooltip">
          <p className="qb-info__title">How sessions work</p>
          <ul className="qb-info__list">
            <li>✅ 1 session used when you <strong>finish</strong> a practice with at least one answer</li>
            {period === 'week'
              ? <li>🆓 Free plan: <strong>3 sessions per week</strong></li>
              : <li>⭐ Pro: <strong>daily</strong> sessions, including Real-life Scenarios</li>}
            {period === 'week' && <li>⭐ Real-life Scenarios are a <strong>Pro</strong> feature</li>}
            <li>🔁 Regenerating a topic is free</li>
            <li>🚫 Leaving before you finish = <strong>no deduction</strong></li>
            <li>🔄 Resets {period === 'week' ? <><strong>Monday 00:00 UTC</strong></> : <>daily at <strong>midnight UTC</strong></>}</li>
          </ul>
        </div>
      )}
    </div>
  );
}

export function QuotaBar({ userId, refreshKey }: QuotaBarProps) {
  const { status, loading, checkQuota } = useQuota(userId);

  useEffect(() => { checkQuota(); }, [checkQuota, refreshKey]);
  useEffect(() => {
    const id = setInterval(checkQuota, 60_000);
    return () => clearInterval(id);
  }, [checkQuota]);

  if (!userId || loading || !status) return null;

  const { limit, used, remaining, period } = status;
  const when = period === 'week' ? 'this week' : 'today';
  const isMaxed = remaining <= 0;
  const isWarn = remaining === 1;

  return (
    <div
      className={`qb-strip${isMaxed ? ' qb-strip--maxed' : isWarn ? ' qb-strip--warn' : ''}`}
      role="status"
      aria-label={`${remaining} of ${limit} sessions remaining ${when}`}
    >
      <div className="qb-strip__dots">
        {Array.from({ length: limit }).map((_, i) => (
          <span key={i} className={`qb-dot${i < used ? ' qb-dot--used' : ''}`} aria-hidden="true" />
        ))}
      </div>
      <span className="qb-strip__label">
        {isMaxed
          ? (period === 'week' ? 'Weekly limit reached' : 'Daily limit reached')
          : `${remaining} session${remaining !== 1 ? 's' : ''} left ${when}`}
      </span>
      <InfoTooltip period={period} />
    </div>
  );
}
