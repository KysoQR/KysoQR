'use client';

import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { PollStatusNotice } from '@/components/signing/PollStatusNotice';
import QR from '@/components/QR';
import { QRErrorBoundary } from '@/components/signing/QRErrorBoundary';
import { ButtonSpinner } from '@/components/signing/Spinners';
import { useCountdown } from '@/components/signing/vneid/useCountdown';
import { formatCountdown } from '@/lib/vneid/client';
import type { WorkflowView } from '@/lib/cas/CasProvider';
import {
  WorkflowProgress,
  WorkflowTimeline,
  type TimelineStep,
  type WorkflowAction,
} from './WorkflowTimeline';

/**
 * The popup over the (locked) workspace while a business workflow runs.
 * Closing it changes nothing -- the right pane keeps the status and
 * "Xem thông tin ký" / "Mở lại mã QR" reopen it.
 *
 * - AWAITING_AUTH (2.3): the confirm QR for the business to scan with Cas
 *   ID, its 3-minute countdown, "Làm mới mã QR" once it ran out, the
 *   credits it will use and the "locked after confirming" warning.
 * - Afterwards (2.5–2.11): progress and the step timeline with its actions.
 */
export function BusinessWorkflowDialog({
  workflow,
  qrContent,
  qrExpiresAt,
  credits,
  colors,
  plannedSteps,
  busy,
  notice,
  error,
  onAction,
  onRefresh,
  refreshing,
  pollStopped,
  onClose,
}: {
  workflow: WorkflowView | null;
  qrContent: string | null;
  qrExpiresAt: string | null;
  /** "Lượt cần dùng" (VNeID signers). */
  credits: number;
  colors: readonly (string | undefined)[];
  /** The composed steps, shown until CAS's own list arrives. */
  plannedSteps: readonly TimelineStep[];
  busy: WorkflowAction | null;
  notice: string | null;
  error: string | null;
  onAction: (action: WorkflowAction) => void;
  /** "Cập nhật trạng thái": read the latest status now. */
  onRefresh: () => void;
  refreshing: boolean;
  /** The wizard stopped polling by itself (lib/polling.ts): show "Cập nhật trạng thái". */
  pollStopped: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  const awaiting = !workflow || workflow.status === 'AWAITING_AUTH';
  const targetMs = qrExpiresAt ? new Date(qrExpiresAt).getTime() : null;
  const secondsLeft = useCountdown(
    awaiting && targetMs !== null && !Number.isNaN(targetMs) ? targetMs : null
  );
  const qrExpired = secondsLeft === 0;
  const title = awaiting ? t('business.qr.title') : t('business.status.dialogTitle');
  const steps = workflow && workflow.steps.length > 0 ? workflow.steps : plannedSteps;

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92vh] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
          <h2 className="text-sm font-semibold text-text-main">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            title={t('common.close')}
            className="flex h-8 w-8 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-gray-100 hover:text-text-main"
          >
            <Icon icon="lucide:x" className="h-5 w-5" />
          </button>
        </div>

        <div className="flex flex-col overflow-y-auto overscroll-contain px-5 py-5">
          {pollStopped && (
            <PollStatusNotice className="mb-4" onRefresh={onRefresh} refreshing={refreshing} />
          )}
          {awaiting ? (
            <div className="flex flex-col items-center text-center">
              <div className="relative rounded-xl border border-border-subtle bg-white p-3 shadow-sm">
                {qrContent ? (
                  <QRErrorBoundary
                    fallback={
                      <div className="max-w-[220px] text-sm text-red-600">
                        {t('scan.qrRenderFailed')}
                      </div>
                    }
                  >
                    <div className={qrExpired ? 'opacity-20 blur-[2px]' : ''}>
                      <QR value={qrContent} size={220} level="H" logoSrc="/cas-id-app-icon.svg" />
                    </div>
                  </QRErrorBoundary>
                ) : (
                  <div className="flex h-[220px] w-[220px] items-center justify-center text-xs text-text-muted">
                    {t('scan.qrUnavailable')}
                  </div>
                )}
                {qrExpired && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2">
                    <p className="text-sm font-semibold text-text-main">
                      {t('business.qr.expired')}
                    </p>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => onAction('REFRESH_QR')}
                      className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-primary/90 disabled:opacity-60"
                    >
                      {busy === 'REFRESH_QR' ? (
                        <ButtonSpinner />
                      ) : (
                        <Icon icon="lucide:refresh-cw" className="h-3.5 w-3.5" />
                      )}
                      {t('business.qr.refresh')}
                    </button>
                  </div>
                )}
              </div>
              {secondsLeft !== null && !qrExpired && (
                <p className="mt-2 text-xs text-text-muted" data-testid="business-qr-countdown">
                  {t('business.qr.expiresIn', { time: formatCountdown(secondsLeft) })}
                </p>
              )}
              <p className="mt-1 inline-flex items-center gap-1.5 text-xs text-text-muted">
                <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-500" />
                {t('business.qr.waiting')}
              </p>

              <ol className="mt-4 w-full list-decimal space-y-1 rounded-xl bg-surface-soft py-2.5 pl-8 pr-3 text-left text-xs text-text-secondary">
                <li>{t('business.qr.step1')}</li>
                <li>{t('business.qr.step2')}</li>
                <li>{t('business.qr.step3')}</li>
              </ol>
              <p className="mt-3 w-full text-left text-xs font-semibold text-text-main">
                {t('business.qr.credits', { count: credits })}
              </p>
              {error && (
                <p
                  role="alert"
                  className="mt-2 w-full rounded-lg border border-error-border bg-error-bg px-2.5 py-1.5 text-left text-[11px] text-error-text"
                >
                  {t(error)}
                </p>
              )}
              {workflow?.canCancel && (
                <div className="mt-3 w-full">
                  <WorkflowTimeline
                    workflow={{ ...workflow, canUnlockLink: false, canNewLink: false }}
                    steps={[]}
                    busy={busy}
                    onAction={onAction}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5 rounded-xl bg-surface-soft px-3.5 py-3">
                <WorkflowProgress
                  status={workflow.status}
                  steps={workflow.steps}
                  totalSteps={workflow.totalSteps}
                />
                {workflow.business?.name && (
                  <p className="flex items-center gap-1.5 text-xs text-text-secondary">
                    <Icon
                      icon="lucide:building-2"
                      className="h-3.5 w-3.5 shrink-0 text-text-muted"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 break-words">{workflow.business.name}</span>
                  </p>
                )}
              </div>
              <WorkflowTimeline
                workflow={workflow}
                hideStepStatus={workflow.status === 'CANCELLED'}
                steps={steps}
                colors={colors}
                busy={busy}
                notice={notice}
                error={error}
                onAction={onAction}
              />
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
