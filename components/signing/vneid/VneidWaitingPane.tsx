'use client';

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import { formatFileSize } from '@/components/signing/constants';
import { formatCountdown, type RemoteSignState } from '@/lib/vneid/client';
import { useCountdown } from './useCountdown';

/** CAS gives the person 5 minutes per send; used to size the ring. */
const WINDOW_SECONDS = 5 * 60;
const RING_RADIUS = 34;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

export type VneidAction = 'RESEND' | 'CANCEL';

/**
 * Right pane while a VNeID round is out (replaces the Cas ID QR popup +
 * SigningStatusPane -- VNeID has no QR, the request is pushed to the app):
 * - 1.5: countdown ring to `remoteSign.expiresAt`, the 3 steps in the VNeID
 *   app, "Chưa nhận được thông báo?", and "Huỷ yêu cầu" while `canCancel`;
 * - 1.10 (`expired`): the window passed -- "Gửi lại", labelled free or with
 *   its credit cost from `nextSendCredits`.
 * When the countdown hits 0 the wizard re-polls; CAS decides what is next.
 */
export function VneidWaitingPane({
  file,
  pageCount,
  maskedCccd,
  remoteSign,
  expired,
  action,
  actionError,
  onCountdownDone,
  onAction,
}: {
  file: File | null;
  pageCount: number | null;
  maskedCccd: string | null;
  remoteSign: RemoteSignState | null;
  /** 1.10: expired but resendable. */
  expired: boolean;
  /** The action in flight, if any. */
  action: VneidAction | null;
  /** i18n key of the last action's failure. */
  actionError: string | null;
  onCountdownDone: () => void;
  onAction: (action: VneidAction) => void;
}) {
  const { t } = useTranslation();
  const [helpOpen, setHelpOpen] = useState(false);
  // A number, so the countdown only restarts when the deadline changes.
  const expiresAtRaw = remoteSign?.expiresAt ? new Date(remoteSign.expiresAt).getTime() : NaN;
  const expiresAtMs = Number.isFinite(expiresAtRaw) ? expiresAtRaw : null;
  const remaining = useCountdown(expired ? null : expiresAtMs, onCountdownDone);
  const remoteStatus = String(remoteSign?.status ?? 'SENDING').toUpperCase();
  const processing = remoteStatus === 'PROCESSING' || remoteStatus === 'COMPLETED';
  const sending = remoteStatus === 'SENDING' || !remoteSign;
  const credits = remoteSign?.nextSendCredits ?? 0;

  return (
    <>
      {file && (
        <div className="flex shrink-0 items-center gap-3 rounded-xl border border-border-subtle bg-white px-3 py-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-red-50 text-red-500">
            <Icon icon="lucide:file-text" className="h-6 w-6" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-text-main" title={file.name}>
              {file.name}
            </div>
            <div className="mt-0.5 text-xs text-text-muted">
              {formatFileSize(file.size)}
              {pageCount ? ` · ${t('upload.pageCount', { count: pageCount })}` : ''}
            </div>
          </div>
        </div>
      )}

      {expired ? (
        <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-3 text-xs text-amber-800">
          <p className="flex items-center gap-1.5 text-sm font-semibold">
            <Icon icon="lucide:clock-alert" className="h-4 w-4 shrink-0" />
            {t('vneid.expired.title')}
          </p>
          <p className="mt-1.5 text-text-secondary">{t('vneid.expired.body')}</p>
        </div>
      ) : (
        <div role="status" className="rounded-xl border border-border-subtle bg-white px-3 py-3 text-xs text-text-secondary">
          <p className="flex items-center gap-1.5 text-sm font-semibold text-text-main">
            {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
            <img src="/brand/vneid.svg" alt="" className="h-4 w-4" />
            {t('vneid.waiting.title')}
          </p>
          <p className="mt-1.5">
            {maskedCccd
              ? t('vneid.waiting.intro', { cccd: maskedCccd })
              : t('vneid.waiting.introNoCccd')}
          </p>

          <div className="mt-3 flex items-center gap-4">
            <div className="relative h-20 w-20 shrink-0">
              <svg viewBox="0 0 80 80" className="h-20 w-20 -rotate-90" aria-hidden="true">
                <circle cx="40" cy="40" r={RING_RADIUS} fill="none" strokeWidth="6" className="stroke-gray-100" />
                <circle
                  cx="40"
                  cy="40"
                  r={RING_RADIUS}
                  fill="none"
                  strokeWidth="6"
                  strokeLinecap="round"
                  className="stroke-primary transition-[stroke-dashoffset] duration-1000 ease-linear"
                  strokeDasharray={RING_LENGTH}
                  strokeDashoffset={
                    remaining === null ? 0 : RING_LENGTH * (1 - Math.min(1, remaining / WINDOW_SECONDS))
                  }
                />
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center">
                {remaining === null ? (
                  <ButtonSpinner />
                ) : (
                  <>
                    <span className="font-mono text-base font-semibold text-text-main">
                      {formatCountdown(remaining)}
                    </span>
                    <span className="text-[10px] text-text-muted">{t('vneid.waiting.remaining')}</span>
                  </>
                )}
              </div>
            </div>
            <ol className="list-decimal space-y-1 pl-4">
              <li>{t('vneid.waiting.step1')}</li>
              <li>{t('vneid.waiting.step2')}</li>
              <li>{t('vneid.waiting.step3')}</li>
            </ol>
          </div>

          <p className="mt-3 flex items-center gap-1.5 font-medium text-amber-700">
            <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-500" />
            {processing
              ? t('vneid.waiting.processing')
              : sending
                ? t('vneid.waiting.sending')
                : t('signStatus.pending')}
            {remoteSign?.sendCount && remoteSign.maxSends ? (
              <span className="ml-auto text-text-muted">
                {t('vneid.waiting.sendCount', { count: remoteSign.sendCount, max: remoteSign.maxSends })}
              </span>
            ) : null}
          </p>
          <p className="mt-2 flex items-start gap-1 text-text-muted">
            <Icon icon="lucide:info" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {t('vneid.waiting.noDocName')}
          </p>
        </div>
      )}

      {actionError && (
        <div role="alert" className="rounded-md border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-text">
          {t(actionError)}
        </div>
      )}

      <div className="flex flex-col gap-2">
        {expired && remoteSign?.canResend && (
          <button
            type="button"
            onClick={() => onAction('RESEND')}
            disabled={action !== null}
            className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90 disabled:opacity-60"
          >
            {action === 'RESEND' ? <ButtonSpinner /> : <Icon icon="lucide:send" className="h-4 w-4" />}
            {action === 'RESEND'
              ? t('vneid.expired.resending')
              : credits > 0
                ? t('vneid.expired.resendPaid', { count: credits })
                : t('vneid.expired.resendFree')}
          </button>
        )}
        {!expired && !processing && (
          <button
            type="button"
            onClick={() => setHelpOpen((open) => !open)}
            aria-expanded={helpOpen}
            className="inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-primary-strong hover:underline"
          >
            <Icon icon="lucide:circle-help" className="h-3.5 w-3.5" />
            {t('vneid.waiting.notReceived')}
          </button>
        )}
        {helpOpen && !expired && (
          <p className="rounded-md bg-surface-soft px-3 py-2 text-xs text-text-secondary">
            {t('vneid.waiting.notReceivedHint')}
          </p>
        )}
        {remoteSign?.canCancel && (
          <button
            type="button"
            onClick={() => onAction('CANCEL')}
            disabled={action !== null}
            className="inline-flex w-full items-center justify-center gap-2 rounded-full border border-border-subtle bg-white px-6 py-2.5 text-sm font-semibold text-text-secondary shadow-sm hover:border-error-border hover:text-error-text disabled:opacity-60"
          >
            {action === 'CANCEL' ? <ButtonSpinner /> : <Icon icon="lucide:x-circle" className="h-4 w-4" />}
            {action === 'CANCEL' ? t('vneid.waiting.cancelling') : t('vneid.waiting.cancel')}
          </button>
        )}
      </div>
    </>
  );
}
