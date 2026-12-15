'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';

/** CAS's limit on the reason (it goes into the stop email). */
export const REJECT_REASON_MAX = 500;

/** What declining does, one short line each. */
const WARNINGS = [
  { key: 'signLink.reject.warnStop', icon: 'lucide:circle-stop' },
  { key: 'signLink.reject.warnEmail', icon: 'lucide:mail' },
  { key: 'signLink.reject.warnFinal', icon: 'lucide:undo-2' },
] as const;

/**
 * Confirm before declining a VNeID step: it stops the WHOLE workflow and the
 * business gets no credit back. The reason is optional and goes into the
 * email CAS sends to everyone who received a link.
 */
export function LinkRejectDialog({
  submitting,
  error,
  onConfirm,
  onClose,
}: {
  submitting: boolean;
  error: string | null;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);
  const close = () => {
    if (!submitting) onClose();
  };

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="link-reject-title"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <form
        className="flex max-h-[92vh] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
        onSubmit={(e) => {
          e.preventDefault();
          if (!submitting) onConfirm(reason.trim());
        }}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-red-50 text-error-text">
              <Icon icon="lucide:octagon-x" className="h-4 w-4" />
            </span>
            <h2 id="link-reject-title" className="text-base font-semibold text-text-main">
              {t('signLink.reject.title')}
            </h2>
          </div>
          <button
            type="button"
            onClick={close}
            disabled={submitting}
            aria-label={t('common.close')}
            title={t('common.close')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-gray-100 hover:text-text-main disabled:opacity-50"
          >
            <Icon icon="lucide:x" className="h-5 w-5" />
          </button>
        </div>

        <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
          <ul className="flex flex-col gap-1 rounded-lg bg-red-50/70 px-3 py-2 text-xs text-error-text">
            {WARNINGS.map(({ key, icon }) => (
              <li key={key} className="flex items-center gap-1.5">
                <Icon icon={icon} className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t(key)}</span>
              </li>
            ))}
          </ul>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor="link-reject-reason" className="text-sm font-medium text-text-main">
                {t('signLink.reject.reasonLabel')}
              </label>
              <span className="text-xs tabular-nums text-text-muted">
                {reason.length}/{REJECT_REASON_MAX}
              </span>
            </div>
            <textarea
              id="link-reject-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value.slice(0, REJECT_REASON_MAX))}
              maxLength={REJECT_REASON_MAX}
              rows={3}
              disabled={submitting}
              placeholder={t('signLink.reject.reasonPlaceholder')}
              className="w-full resize-none rounded-xl border border-border-subtle bg-white px-3 py-2 text-sm text-text-main outline-none transition placeholder:text-text-muted focus:border-red-300 focus:ring-2 focus:ring-red-100 disabled:bg-gray-50"
            />
          </div>

          {error && (
            <p role="alert" className="text-sm text-error-text">
              {error}
            </p>
          )}
        </div>

        <div className="grid shrink-0 grid-cols-2 gap-2 border-t border-border-subtle px-5 py-3">
          <button
            type="button"
            onClick={close}
            disabled={submitting}
            className="inline-flex h-10 items-center justify-center rounded-full border border-border-subtle bg-white px-4 text-sm font-semibold text-text-main hover:bg-gray-50 disabled:opacity-50"
          >
            {t('signLink.reject.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex h-10 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-red-600 px-4 text-sm font-semibold text-white shadow-sm hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting && <ButtonSpinner />}
            {submitting ? t('signLink.reject.confirming') : t('signLink.reject.confirm')}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
}
