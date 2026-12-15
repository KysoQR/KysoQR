'use client';

import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { formatDateTime } from '@/components/signing/business/WorkflowTimeline';
import { toStepMethod } from '@/lib/cas/CasProvider';

export interface SignedStepItem {
  order: number;
  role: string | null;
  method: string;
  signer: string | null;
  signedAt: string | null;
  orgIdSigned: string | null;
}

/**
 * "Chữ ký từng bước" card shared between the review pane and `/s/[linkToken]`
 * after signing: lists each signed step with its role, method, masked CCCD,
 * timestamp, `orgIdSigned` code, and a "Xem chi tiết phiên ký" button.
 */
export function SignedStepsCard({
  steps,
  onViewDetails,
  testId = 'review-steps',
}: {
  steps: readonly SignedStepItem[];
  onViewDetails: (orgIdSigned: string) => void;
  testId?: string;
}) {
  const { t, i18n } = useTranslation();
  if (steps.length === 0) return null;

  return (
    <div
      className="rounded-xl border border-border-subtle bg-white px-3 py-2.5 text-xs"
      data-testid={testId}
    >
      <div className="pb-1.5 font-semibold text-text-main">{t('review.steps')}</div>
      <ol className="flex flex-col divide-y divide-border-subtle">
        {steps.map((step) => {
          const signedAt = formatDateTime(step.signedAt, i18n.language);
          return (
            <li key={step.order} className="py-2 first:pt-0 last:pb-0">
              <div className="flex items-baseline justify-between gap-2">
                <span className="min-w-0 font-semibold text-text-main">
                  {step.order}. {step.role || t('business.compose.stepBadge', { n: step.order })}
                </span>
                {signedAt && <span className="shrink-0 text-text-muted">{signedAt}</span>}
              </div>
              <p className="mt-0.5 text-text-muted">
                {t(`business.method.${toStepMethod(step.method)}`)}
                {step.signer ? ` · ${t('business.status.signer', { cccd: step.signer })}` : ''}
              </p>
              {step.orgIdSigned && (
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <code className="break-all font-mono text-text-main">{step.orgIdSigned}</code>
                  <button
                    type="button"
                    onClick={() => onViewDetails(step.orgIdSigned as string)}
                    aria-haspopup="dialog"
                    className="inline-flex items-center gap-1 text-primary-strong hover:underline"
                  >
                    {t('review.viewDetails')}
                    <Icon icon="lucide:maximize-2" className="h-3 w-3" />
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

