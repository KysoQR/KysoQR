'use client';

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import { toStepMethod, type WorkflowView } from '@/lib/cas/CasProvider';
import { stepStatusKey, workflowOutcome, workflowStatusKey } from '@/lib/business/workflowStatus';
import { SignerMethodLogo } from './SignerMethodLogo';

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
  /** How CAS told the signer (CAS_ID / EMAIL); null until the step starts. */
  notifyChannel?: string | null;
};

const CHANNEL_LOOK: Record<string, { icon: string; label: string }> = {
  CAS_ID: { icon: 'lucide:smartphone', label: 'business.channel.CAS_ID' },
  EMAIL: { icon: 'lucide:mail', label: 'business.channel.EMAIL' },
};

/** The status chip on the right of each step. */
const STEP_TONE: Record<string, string> = {
  SIGNED: 'bg-surface-soft-strong text-primary-strong',
  ACTIVE: 'bg-amber-100 text-amber-700',
  SENT: 'bg-amber-100 text-amber-700',
  LOCKED: 'bg-error-bg text-error-text',
  REJECTED: 'bg-error-bg text-error-text',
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

/** "Signing i/N" + the overall status chip. */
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
      : status === 'STOPPED' ||
          status === 'STOPPING' ||
          status === 'CANCELLED' ||
          status === 'EXPIRED'
        ? 'bg-error-bg text-error-text'
        : 'bg-amber-100 text-amber-700';
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm font-semibold text-text-main">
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
 * (masked CCCD, i.e. citizen ID, and email as CAS returns them), and -- for the live workflow --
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
  hideStepStatus = false,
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
  /** The whole request was cancelled: each step's own status no longer
   * matters, so no status chip / icon -- just the numbered steps. */
  hideStepStatus?: boolean;
  onAction?: (action: WorkflowAction) => void;
}) {
  const { t, i18n } = useTranslation();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const current = workflow?.currentStep ?? 0;
  const outcome = workflowOutcome(workflow);
  const workflowEnded =
    outcome.kind === 'completed' ||
    outcome.kind === 'ended' ||
    workflow?.status === 'STOPPING' ||
    workflow?.status === 'CANCELLING';

  return (
    <div className="flex flex-col gap-3">
      {steps.length > 0 && (
        <ol className="flex flex-col">
          {steps.map((step, index) => {
            const channel = step.notifyChannel ?? null;
            const viaCasId = channel === 'CAS_ID';
            const baseLook = STEP_LOOK[step.status] ?? {
              icon: '',
              className: 'bg-gray-100 text-text-muted',
            };
            // Waiting in the Cas ID app, not on an emailed link.
            const look = hideStepStatus
              ? { icon: '', className: 'bg-gray-100 text-text-muted' }
              : step.status === 'ACTIVE' && viaCasId
                ? { ...baseLook, icon: 'lucide:smartphone' }
                : baseLook;
            const channelLook = channel ? CHANNEL_LOOK[channel] : undefined;
            const isCurrent = workflow
              ? step.order === current && workflow.status === 'RUNNING'
              : false;
            const color = colors?.[index];
            const linkOut =
              step.status === 'ACTIVE' || step.status === 'LOCKED' || step.status === 'SENT';
            const tone = STEP_TONE[step.status] ?? 'bg-gray-100 text-text-muted';
            const method = toStepMethod(step.method);
            const meta: { icon: string; text: string; key: string }[] = [];
            if (step.signer) {
              meta.push({
                key: 'cccd',
                icon: 'lucide:id-card',
                text: t('business.status.signer', { cccd: step.signer }),
              });
            }
            if (linkOut && viaCasId) {
              meta.push({
                key: 'casid',
                icon: 'lucide:smartphone',
                text: t('business.status.notifiedCasId'),
              });
            }
            if (linkOut && !viaCasId && step.email) {
              meta.push({
                key: 'email',
                icon: 'lucide:mail',
                text:
                  channel === 'EMAIL'
                    ? t('business.status.linkSentTo', { email: step.email })
                    : t('business.status.emailSent', { email: step.email }),
              });
            }
            if (step.signedAt) {
              meta.push({
                key: 'signedAt',
                icon: 'lucide:calendar-check',
                text: t('business.status.signedAt', {
                  time: formatDateTime(step.signedAt, i18n.language),
                }),
              });
            }
            return (
              <li
                key={step.order}
                data-step={step.order}
                className="relative flex gap-3 pb-4 last:pb-0"
              >
                {index < steps.length - 1 && (
                  <span
                    className="absolute bottom-1 left-[13px] top-8 w-px bg-border-subtle"
                    aria-hidden="true"
                  />
                )}
                <span
                  className={`relative z-[1] flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${look.className}`}
                  style={
                    !look.icon && color ? { backgroundColor: color, color: 'white' } : undefined
                  }
                >
                  {look.icon ? <Icon icon={look.icon} className="h-4 w-4" /> : step.order}
                </span>
                <div className={`min-w-0 flex-1 pt-0.5 text-xs ${isCurrent ? 'font-medium' : ''}`}>
                  <div className="flex items-start justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-text-main">
                      {color && (
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: color }}
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">
                        {step.role || t('business.compose.stepBadge', { n: step.order })}
                      </span>
                    </span>
                    {!hideStepStatus && (
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${tone}`}
                      >
                        {t(stepStatusKey(step.status, channel))}
                      </span>
                    )}
                  </div>

                  <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-text-secondary">
                    <SignerMethodLogo method={method} className="h-3.5 w-3.5" />
                    {t(`business.method.${method}`)}
                    {channelLook && (
                      <span
                        data-channel={channel}
                        className={`inline-flex items-center gap-1 rounded-full px-1.5 py-px text-[10.5px] font-semibold ${
                          viaCasId
                            ? 'bg-surface-soft text-primary-strong'
                            : 'bg-sky-50 text-sky-700'
                        }`}
                      >
                        <Icon icon={channelLook.icon} className="h-3 w-3" aria-hidden="true" />
                        {t(channelLook.label)}
                      </span>
                    )}
                  </p>

                  {meta.length > 0 && (
                    <ul className="mt-1.5 flex flex-col gap-1 text-[11px] text-text-secondary">
                      {meta.map((item) => (
                        <li key={item.key} className="flex items-center gap-1.5">
                          <Icon
                            icon={item.icon}
                            className="h-3.5 w-3.5 shrink-0 text-text-muted"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 break-words">{item.text}</span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {step.rejectReason && (
                    <p className="mt-2 rounded-lg bg-error-bg px-2.5 py-1.5 text-[11px] text-error-text">
                      {t('business.status.rejectReason', { reason: step.rejectReason })}
                    </p>
                  )}
                  {isCurrent && step.status === 'LOCKED' && (
                    <p className="mt-2 flex items-start gap-1.5 rounded-lg bg-error-bg px-2.5 py-1.5 text-[11px] text-error-text">
                      <Icon
                        icon="lucide:shield-alert"
                        className="mt-px h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                      />
                      {t('business.status.lockedHint')}
                    </p>
                  )}
                  {isCurrent &&
                    onAction &&
                    !viaCasId &&
                    (workflow?.canUnlockLink || workflow?.canNewLink) && (
                      <div className="mt-2.5 flex flex-wrap gap-2">
                        {workflow?.canUnlockLink && (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => onAction('UNLOCK_LINK')}
                            className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-primary/90 disabled:opacity-60"
                          >
                            {busy === 'UNLOCK_LINK' ? (
                              <ButtonSpinner />
                            ) : (
                              <Icon icon="lucide:lock-open" className="h-3.5 w-3.5" />
                            )}
                            {t('business.status.unlock')}
                          </button>
                        )}
                        {workflow?.canNewLink && (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => onAction('NEW_LINK')}
                            className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-white px-3.5 py-1.5 text-xs font-semibold text-primary-strong hover:bg-surface-soft disabled:opacity-60"
                          >
                            {busy === 'NEW_LINK' ? (
                              <ButtonSpinner />
                            ) : (
                              <Icon icon="lucide:send" className="h-3.5 w-3.5" />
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
      )}

      {/* "A new link was emailed." etc. only while the workflow still runs: once it
          ended (signed, declined, cancelled, expired) it no longer applies. */}
      {notice && !workflowEnded && (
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

      {workflow?.canCancel && onAction && steps.length > 0 && (
        <span className="h-px bg-border-subtle" aria-hidden="true" />
      )}
      {workflow?.canCancel &&
        onAction &&
        (confirmCancel ? (
          <div className="rounded-xl border border-error-border bg-error-bg px-3 py-2.5 text-xs text-error-text">
            <p>{t('business.status.cancelConfirm')}</p>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => {
                  setConfirmCancel(false);
                  onAction('CANCEL');
                }}
                className="rounded-full bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-60"
              >
                {t('business.status.cancelYes')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmCancel(false)}
                className="rounded-full border border-border-subtle bg-white px-3 py-2 text-sm font-semibold text-text-secondary hover:bg-gray-50"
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
            className="inline-flex w-full items-center justify-center gap-2 rounded-full border border-red-300 bg-white px-4 py-2.5 text-sm font-semibold text-red-600 transition hover:border-red-500 hover:bg-red-50 disabled:opacity-60"
          >
            {busy === 'CANCEL' ? (
              <ButtonSpinner />
            ) : (
              <Icon icon="lucide:circle-x" className="h-4 w-4" />
            )}
            {t('business.status.cancel')}
          </button>
        ))}
    </div>
  );
}
