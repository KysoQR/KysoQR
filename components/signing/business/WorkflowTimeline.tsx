'use client';

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import type { WorkflowView } from '@/lib/cas/CasProvider';
import { stepStatusKey, workflowStatusKey } from '@/lib/business/workflowStatus';

export type WorkflowAction = 'CANCEL' | 'REFRESH_QR' | 'UNLOCK_LINK' | 'NEW_LINK';

/** Just the fields a timeline needs -- the review list's items carry fewer. */
export type TimelineStep = {
  order: number;
  role: string | null;
  method: string;
  status: string;
  signer: string | null;
  signedAt: string | null;
  email?: string | null;
  rejectReason?: string | null;
};

const STEP_LOOK: Record<string, { icon: string; className: string }> = {
  SIGNED: { icon: 'lucide:check', className: 'bg-primary text-white' },
  ACTIVE: { icon: 'lucide:mail', className: 'bg-amber-100 text-amber-700' },
  SENT: { icon: 'lucide:smartphone', className: 'bg-amber-100 text-amber-700' },
  LOCKED: { icon: 'lucide:lock', className: 'bg-error-bg text-error-text' },
  REJECTED: { icon: 'lucide:x', className: 'bg-error-bg text-error-text' },
  EXPIRED: { icon: 'lucide:clock-alert', className: 'bg-gray-100 text-text-muted' },
  CANCELLED: { icon: 'lucide:ban', className: 'bg-gray-100 text-text-muted' },
};

export function formatDateTime(iso: string | null | undefined, language: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(language.startsWith('en') ? 'en-GB' : 'vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

/** "Đang ký i/N" + the overall status chip. */
export function WorkflowProgress({
  status,
  steps,
  totalSteps,
}: {
  status: string;
  steps: readonly { status: string }[];
  totalSteps: number;
}) {
  const { t } = useTranslation();
  const total = totalSteps || steps.length;
  const signed = steps.filter((s) => s.status === 'SIGNED').length;
  const tone =
    status === 'COMPLETED'
      ? 'bg-surface-soft-strong text-primary-strong'
      : status === 'STOPPED' || status === 'CANCELLED' || status === 'EXPIRED'
        ? 'bg-error-bg text-error-text'
        : 'bg-amber-100 text-amber-700';
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs font-semibold text-text-main">
        {status === 'COMPLETED'
          ? t('business.status.progressDone', { total })
          : t('business.status.progress', { current: Math.min(signed + 1, total), total })}
      </span>
      <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${tone}`}>
        {t(workflowStatusKey(status))}
      </span>
    </div>
  );
}

/**
 * The steps of a business workflow, in order: who, how, where it stands
 * (masked CCCD/email as CAS returns them), and -- for the live workflow --
 * the actions CAS currently allows: unlock / new link on the current
 * VNeID step, cancel the whole request.
 */
export function WorkflowTimeline({
  workflow,
  steps,
  colors,
  busy = null,
  notice = null,
  error = null,
  onAction,
}: {
  /** The live workflow (with its action flags); omit for a read-only list. */
  workflow?: WorkflowView | null;
  steps: readonly TimelineStep[];
  /** Per position, the signer's color (from the composed draft). */
  colors?: readonly (string | undefined)[];
  busy?: WorkflowAction | null;
  /** i18n key of a success note (e.g. "link sent"). */
  notice?: string | null;
  /** i18n key of the last action's error. */
  error?: string | null;
  onAction?: (action: WorkflowAction) => void;
}) {
  const { t, i18n } = useTranslation();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const current = workflow?.currentStep ?? 0;

  return (
    <div className="flex flex-col gap-2">
      <ol className="flex flex-col gap-0">
        {steps.map((step, index) => {
          const look = STEP_LOOK[step.status] ?? {
            icon: '',
            className: 'bg-gray-100 text-text-muted',
          };
          const isCurrent = workflow
            ? step.order === current && workflow.status === 'RUNNING'
            : false;
          const color = colors?.[index];
          const linkOut =
            step.status === 'ACTIVE' || step.status === 'LOCKED' || step.status === 'SENT';
          return (
            <li
              key={step.order}
              data-step={step.order}
              className="relative flex gap-2.5 pb-3 last:pb-0"
            >
              {index < steps.length - 1 && (
                <span
                  className="absolute left-[11px] top-6 h-[calc(100%-1.25rem)] w-px bg-border-subtle"
                  aria-hidden="true"
                />
              )}
              <span
                className={`relative z-[1] flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${look.className}`}
                style={!look.icon && color ? { backgroundColor: color, color: 'white' } : undefined}
              >
                {look.icon ? <Icon icon={look.icon} className="h-3.5 w-3.5" /> : step.order}
              </span>
              <div className={`min-w-0 flex-1 text-xs ${isCurrent ? 'font-medium' : ''}`}>
                <div className="flex flex-wrap items-center justify-between gap-x-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-text-main">
                    {color && (
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: color }}
                        aria-hidden="true"
                      />
                    )}
                    {step.role || t('business.compose.stepBadge', { n: step.order })}
                  </span>
                  <span className="text-[11px] text-text-muted">
                    {t(stepStatusKey(step.status))}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] text-text-muted">
                  {step.method === 'CASID_ORG'
                    ? t('business.method.CASID_ORG')
                    : t('business.method.VNEID')}
                  {step.signer ? ` · ${t('business.status.signer', { cccd: step.signer })}` : ''}
                </p>
                {linkOut && step.email && (
                  <p className="mt-0.5 text-[11px] text-text-secondary">
                    {t('business.status.emailSent', { email: step.email })}
                  </p>
                )}
                {step.signedAt && (
                  <p className="mt-0.5 text-[11px] text-text-secondary">
                    {t('business.status.signedAt', {
                      time: formatDateTime(step.signedAt, i18n.language),
                    })}
                  </p>
                )}
                {step.rejectReason && (
                  <p className="mt-0.5 text-[11px] text-error-text">
                    {t('business.status.rejectReason', { reason: step.rejectReason })}
                  </p>
                )}
                {isCurrent && step.status === 'LOCKED' && (
                  <p className="mt-1 text-[11px] text-error-text">
                    {t('business.status.lockedHint')}
                  </p>
                )}
                {isCurrent && onAction && (workflow?.canUnlockLink || workflow?.canNewLink) && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {workflow?.canUnlockLink && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => onAction('UNLOCK_LINK')}
                        className="inline-flex items-center gap-1 rounded-full bg-primary px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-primary/90 disabled:opacity-60"
                      >
                        {busy === 'UNLOCK_LINK' ? (
                          <ButtonSpinner />
                        ) : (
                          <Icon icon="lucide:lock-open" className="h-3 w-3" />
                        )}
                        {t('business.status.unlock')}
                      </button>
                    )}
                    {workflow?.canNewLink && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => onAction('NEW_LINK')}
                        className="inline-flex items-center gap-1 rounded-full border border-primary bg-white px-2.5 py-1 text-[11px] font-semibold text-primary hover:bg-surface-soft disabled:opacity-60"
                      >
                        {busy === 'NEW_LINK' ? (
                          <ButtonSpinner />
                        ) : (
                          <Icon icon="lucide:send" className="h-3 w-3" />
                        )}
                        {t('business.status.newLink')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      {notice && (
        <p
          role="status"
          className="rounded-lg bg-surface-soft px-2.5 py-1.5 text-[11px] text-primary-strong"
        >
          {t(notice)}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="rounded-lg border border-error-border bg-error-bg px-2.5 py-1.5 text-[11px] text-error-text"
        >
          {t(error)}
        </p>
      )}

      {workflow?.canCancel &&
        onAction &&
        (confirmCancel ? (
          <div className="rounded-lg border border-error-border bg-error-bg px-2.5 py-2 text-[11px] text-error-text">
            <p>{t('business.status.cancelConfirm')}</p>
            <div className="mt-1.5 flex gap-1.5">
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => {
                  setConfirmCancel(false);
                  onAction('CANCEL');
                }}
                className="rounded-full bg-red-600 px-2.5 py-1 font-semibold text-white hover:bg-red-700 disabled:opacity-60"
              >
                {t('business.status.cancelYes')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmCancel(false)}
                className="rounded-full border border-border-subtle bg-white px-2.5 py-1 font-semibold text-text-secondary hover:bg-gray-50"
              >
                {t('business.status.cancelNo')}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => setConfirmCancel(true)}
            className="inline-flex items-center justify-center gap-1.5 self-start rounded-full px-2 py-1 text-[11px] font-semibold text-red-600 hover:bg-red-50 disabled:opacity-60"
          >
            {busy === 'CANCEL' ? (
              <ButtonSpinner />
            ) : (
              <Icon icon="lucide:circle-x" className="h-3.5 w-3.5" />
            )}
            {t('business.status.cancel')}
          </button>
        ))}
      {workflow && workflow.creditsUsed !== null && workflow.creditsUsed > 0 && (
        <p className="text-[11px] text-text-muted">
          {t('business.status.creditsUsed', { count: workflow.creditsUsed })}
        </p>
      )}
    </div>
  );
}
