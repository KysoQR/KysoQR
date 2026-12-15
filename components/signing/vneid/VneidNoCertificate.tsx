'use client';

import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { formatCountdown } from '@/lib/vneid/client';
import { useCountdown } from './useCountdown';

const STEPS = [1, 2, 3, 4, 5] as const;

/**
 * The CCCD (citizen ID) has a credit but no usable certificate on VNeID. How
 * to get one in the VNeID app, and "Check again" -- held back until 5 minutes after
 * the first lookup (`recheckAt`, NO_CERT_RECHECK_MS): CAS answers the same
 * until then, so an earlier recheck would only spend its lookup quota.
 */
export function VneidNoCertificate({
  recheckAt,
  checking,
  onRecheck,
}: {
  /** epoch ms when "Check again" unlocks; null = now. */
  recheckAt: number | null;
  checking: boolean;
  onRecheck: () => void;
}) {
  const { t } = useTranslation();
  const remaining = useCountdown(recheckAt);
  const waiting = remaining !== null && remaining > 0;

  return (
    <div
      role="status"
      className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800"
    >
      <p className="flex items-center gap-1.5 font-semibold">
        <Icon icon="lucide:shield-alert" className="h-4 w-4 shrink-0" />
        {t('vneid.noCert.title')}
      </p>
      <p className="mt-1.5 text-text-secondary">{t('vneid.noCert.body')}</p>
      <ol className="mt-1.5 space-y-0.5 text-text-secondary">
        {STEPS.map((n) => (
          <li key={n} className="flex gap-1">
            <span className="shrink-0 font-semibold text-text-main">
              {t('vneid.noCert.stepLabel', { n })}
            </span>
            <span>{t(`vneid.noCert.step${n}`)}</span>
          </li>
        ))}
      </ol>
      <div className="mt-2.5 border-t border-amber-200 pt-2.5">
        <button
          type="button"
          onClick={onRecheck}
          disabled={waiting || checking}
          className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-white px-3.5 py-1.5 text-xs font-semibold text-primary transition hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Icon icon="lucide:refresh-cw" className="h-3.5 w-3.5" />
          {waiting
            ? t('vneid.noCert.recheckIn', { time: formatCountdown(remaining) })
            : t('vneid.noCert.recheck')}
        </button>
      </div>
    </div>
  );
}
