'use client';

import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { formatCountdown } from '@/lib/vneid/client';
import { useCountdown } from './useCountdown';

/**
 * 1.3a: the CCCD has a credit but no usable certificate on VNeID. How to get
 * one in the VNeID app, a reminder that the credit is kept, and "Kiểm tra
 * lại" -- held back by a short countdown (`recheckAt`) so it doesn't spend
 * CAS's shared lookup quota on rapid clicks.
 */
export function VneidNoCertificate({
  recheckAt,
  checking,
  onRecheck,
}: {
  /** epoch ms when "Kiểm tra lại" unlocks; null = now. */
  recheckAt: number | null;
  checking: boolean;
  onRecheck: () => void;
}) {
  const { t } = useTranslation();
  const remaining = useCountdown(recheckAt);
  const waiting = remaining !== null && remaining > 0;

  return (
    <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800">
      <p className="flex items-center gap-1.5 font-semibold">
        <Icon icon="lucide:shield-alert" className="h-4 w-4 shrink-0" />
        {t('vneid.noCert.title')}
      </p>
      <p className="mt-1.5 text-text-secondary">{t('vneid.noCert.body')}</p>
      <ol className="mt-1.5 list-decimal space-y-0.5 pl-5 text-text-secondary">
        <li>{t('vneid.noCert.step1')}</li>
        <li>{t('vneid.noCert.step2')}</li>
        <li>{t('vneid.noCert.step3')}</li>
      </ol>
      <p className="mt-1.5 text-text-muted">{t('vneid.noCert.creditKept')}</p>
      <button
        type="button"
        onClick={onRecheck}
        disabled={waiting || checking}
        className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-primary bg-white px-3.5 py-1.5 text-xs font-semibold text-primary transition hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-60"
      >
        <Icon icon="lucide:refresh-cw" className="h-3.5 w-3.5" />
        {waiting
          ? t('vneid.noCert.recheckIn', { time: formatCountdown(remaining) })
          : t('vneid.noCert.recheck')}
      </button>
    </div>
  );
}
