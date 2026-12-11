'use client';

import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { InlineSpinner } from '@/components/signing/Spinners';

/**
 * Shown only once a screen stopped polling by itself (lib/polling.ts,
 * ~5 min) -- not while it still polls: "Cập nhật trạng thái" then reads the
 * latest status once per click.
 */
export function PollStatusNotice({
  onRefresh,
  refreshing,
  className = '',
}: {
  onRefresh: () => void;
  refreshing: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      data-testid="poll-stopped"
      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-surface-soft px-3 py-2 text-xs text-text-secondary ${className}`}
    >
      <span>{t('polling.stopped')}</span>
      <button
        type="button"
        onClick={onRefresh}
        disabled={refreshing}
        className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-white px-3 py-1 text-xs font-semibold text-primary transition hover:bg-surface-soft disabled:opacity-60"
      >
        {refreshing ? <InlineSpinner /> : <Icon icon="lucide:refresh-cw" className="h-3.5 w-3.5" />}
        {t('scan.syncStatus')}
      </button>
    </div>
  );
}
