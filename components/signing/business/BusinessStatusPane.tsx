'use client';

import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { formatFileSize } from '@/components/signing/constants';
import type { WorkflowView } from '@/lib/cas/CasProvider';
import { workflowOutcome } from '@/lib/business/workflowStatus';
import {
  WorkflowProgress,
  WorkflowTimeline,
  type TimelineStep,
  type WorkflowAction,
} from './WorkflowTimeline';

const ENDED_NOTES: Record<string, string> = {
  STOPPED: 'business.status.stoppedBody',
  EXPIRED: 'business.status.expiredBody',
  CANCELLED: 'business.status.cancelledBody',
};

/**
 * Right pane of the wizard during a business workflow: the file, where the
 * workflow stands (with the same timeline and actions as the popup), and
 * what can be done now -- reopen the QR / details popup while it runs;
 * "Trình ký lại từ đầu" (same file, same boxes and signers) or "Ký tài liệu
 * mới" once it ended without everyone signing (2.10).
 */
export function BusinessStatusPane({
  file,
  pageCount,
  workflow,
  plannedSteps,
  colors,
  statusError,
  busy,
  notice,
  error,
  onAction,
  onOpenDetails,
  onRestart,
  onSignNewDocument,
}: {
  file: File | null;
  pageCount: number | null;
  workflow: WorkflowView | null;
  plannedSteps: readonly TimelineStep[];
  colors: readonly (string | undefined)[];
  statusError: string | null;
  busy: WorkflowAction | null;
  notice: string | null;
  error: string | null;
  onAction: (action: WorkflowAction) => void;
  onOpenDetails: () => void;
  onRestart: () => void;
  onSignNewDocument: () => void;
}) {
  const { t } = useTranslation();
  const outcome = workflowOutcome(workflow);
  const status = workflow?.status ?? 'AWAITING_AUTH';
  const steps = workflow && workflow.steps.length > 0 ? workflow.steps : plannedSteps;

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

      <div
        role="status"
        className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-white px-3 py-2.5"
        data-testid="business-status"
      >
        <WorkflowProgress
          status={status}
          steps={steps}
          totalSteps={workflow?.totalSteps ?? steps.length}
        />
        <p className="text-xs text-text-secondary">
          {workflow?.business?.name
            ? t('business.status.business', { name: workflow.business.name })
            : t('business.status.businessPending')}
        </p>
        {outcome.kind === 'ended' && (
          <p className="rounded-lg bg-error-bg px-2.5 py-1.5 text-xs text-error-text">
            {t(ENDED_NOTES[status] ?? 'business.status.cancelledBody')}
            {workflow?.stopReason ? ` ${workflow.stopReason}` : ''}
          </p>
        )}
        {outcome.kind === 'completed' && (
          <p className="text-xs text-primary-strong">{t('business.status.finishing')}</p>
        )}
        {statusError && (
          <p className="text-[11px] text-warning-text">{t('business.status.statusError')}</p>
        )}
        <WorkflowTimeline
          workflow={outcome.kind === 'ended' ? null : workflow}
          steps={steps}
          colors={colors}
          busy={busy}
          notice={notice}
          error={error}
          onAction={onAction}
        />
      </div>

      <div className="flex flex-col gap-2">
        {outcome.kind === 'ended' ? (
          <>
            <button
              type="button"
              onClick={onRestart}
              className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90"
            >
              <Icon icon="lucide:rotate-ccw" className="h-4 w-4" />
              {t('business.status.restart')}
            </button>
            <button
              type="button"
              onClick={onSignNewDocument}
              className="inline-flex w-full items-center justify-center gap-2 rounded-full border border-primary bg-white px-6 py-2.5 text-sm font-semibold text-primary shadow-sm hover:bg-surface-soft-strong"
            >
              <Icon icon="lucide:file-plus" className="h-4 w-4" />
              {t('business.status.signNewDocument')}
            </button>
          </>
        ) : (
          outcome.kind !== 'completed' && (
            <button
              type="button"
              onClick={onOpenDetails}
              className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90"
            >
              <Icon
                icon={outcome.kind === 'awaiting' ? 'lucide:qr-code' : 'lucide:list-checks'}
                className="h-4 w-4"
              />
              {outcome.kind === 'awaiting'
                ? t('business.status.reopenQr')
                : t('business.status.viewDetails')}
            </button>
          )
        )}
      </div>
    </>
  );
}
