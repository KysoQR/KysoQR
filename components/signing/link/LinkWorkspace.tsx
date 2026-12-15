'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import SignaturePlacement, {
  fieldOrdinals,
  type FieldAppearance,
  type SignaturePlacementHandle,
} from '@/components/SignaturePlacement';
import { SignatureHistorySidebar } from '@/components/SignatureHistorySidebar';
import { PdfViewerToolbar } from '@/components/signing/PdfViewerToolbar';
import { SignedStepsCard, type SignedStepItem } from '@/components/signing/SignedStepsCard';
import { InlineSpinner } from '@/components/signing/Spinners';
import { WorkspacePane } from '@/components/signing/WorkspacePane';
import { formatFileSize } from '@/components/signing/constants';
import { formatDateTime } from '@/components/signing/business/WorkflowTimeline';
import { useExistingSignatures } from '@/components/signing/useExistingSignatures';
import { SigningRoundResult } from '@/components/SigningRoundResult';
import { VerificationPopup } from '@/components/VerificationPopup';
import { lookupSigningRound } from '@/lib/signingRoundLookup';
import type { SignLinkField, SignLinkStatus, SigningRoundDetail } from '@/lib/cas/CasProvider';
import type { SignatureFieldProps } from '@/lib/domain/SignatureField';

/** What /api/sign/link returns (CAS's parent request id is not passed on). */
export type LinkStatus = Omit<SignLinkStatus, 'parentSignRequestId'>;

export type LinkFileState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; file: File; url: string };

/** Nothing is placed by the signer here: the step's own boxes (from CAS)
 * are only shown, never moved. */
const NO_FIELDS: SignLinkField[] = [];
const noop = () => {};
const FIELD_TYPES = ['SIGNATURE', 'INITIAL', 'STAMP'];

/** Tailwind's `lg` (min-width: 1024px): only there does the PDF pane scroll on its own. */
const LG_QUERY = '(min-width: 1024px)';
function useIsLgUp(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mql = window.matchMedia(LG_QUERY);
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    },
    () => window.matchMedia(LG_QUERY).matches,
    () => false
  );
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5">
      <span className="shrink-0 text-text-muted">{label}</span>
      <span className="min-w-0 break-words text-right font-medium text-text-main">{children}</span>
    </div>
  );
}

/**
 * The sign link page once the CCCD (citizen ID) is accepted, laid out like the signing
 * wizard's workspace: "Signature history" (signatures already in the file) · the
 * PDF with its page/zoom toolbar · "Signing details" (document, step, the
 * download, then the VNeID signing block). Each pane scrolls on its own at `lg`;
 * below that they stack (PDF first).
 */
export function LinkWorkspace({
  status,
  fileState,
  signed,
  signBlock,
  onRetry,
}: {
  status: LinkStatus;
  fileState: LinkFileState;
  /** The step was signed here: the PDF is the signed copy. */
  signed: boolean;
  /** The VNeID signing block (SIGN mode only). */
  signBlock: (actionsSlot: HTMLElement | null) => ReactNode;
  onRetry: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isLgUp = useIsLgUp();
  const placementRef = useRef<SignaturePlacementHandle>(null);
  const [pdfScrollEl, setPdfScrollEl] = useState<HTMLDivElement | null>(null);
  /** Under the PDF: the sign block draws its agree box + buttons here. */
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  const [actionsHeight, setActionsHeight] = useState(0);
  useEffect(() => {
    if (!actionsSlot) return;
    const observer = new ResizeObserver(() => setActionsHeight(actionsSlot.offsetHeight));
    observer.observe(actionsSlot);
    return () => observer.disconnect();
  }, [actionsSlot]);
  const [visiblePage, setVisiblePage] = useState(1);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);

  // "Look up the signing": the same lookup popup as the signing wizard, in place.
  const [roundPopup, setRoundPopup] = useState<
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'result'; data: SigningRoundDetail }
    | null
  >(null);
  const openSigningRound = useCallback(
    async (code: string) => {
      setRoundPopup({ kind: 'loading' });
      const result = await lookupSigningRound(code);
      setRoundPopup(
        result.ok
          ? { kind: 'result', data: result.data }
          : { kind: 'error', message: result.message || t('signingRound.notFound') }
      );
    },
    [t]
  );

  const file = fileState.kind === 'ready' ? fileState.file : null;
  const { signatures, checking } = useExistingSignatures(file);

  const { step, business } = status;
  const done = status.mode === 'DOWNLOAD';
  const expires = formatDateTime(step?.linkExpiresAt, i18n.language);
  const fileTitle = done ? t('signLink.file.final') : signed ? t('signLink.file.signed') : t('signLink.file.toSign');

  // Where this step's signature goes -- only while it is still to sign: once
  // signed (or the final copy), the real signatures are in the PDF itself.
  const stepFields = useMemo(
    () => (done || signed ? NO_FIELDS : (step?.signatureFields ?? NO_FIELDS)),
    [done, signed, step?.signatureFields]
  );
  const signedSteps = useMemo<SignedStepItem[]>(() => {
    if (!done && !signed) return [];
    const fromWorkflow = (status.workflowSteps ?? []).filter(
      (s) => s.status === 'SIGNED' || Boolean(s.orgIdSigned)
    );
    if (fromWorkflow.length > 0) return fromWorkflow;
    if (step?.orgIdSigned) {
      return [
        {
          order: step.order ?? 1,
          role: step.role,
          method: 'VNEID',
          signer: step.signer,
          signedAt: null,
          orgIdSigned: step.orgIdSigned,
        },
      ];
    }
    return [];
  }, [done, signed, status.workflowSteps, step]);
  const placedItems = useMemo(() => {
    const ordinals = fieldOrdinals(stepFields);
    return stepFields.map((field, index) => ({ index, ordinal: ordinals[index] ?? index + 1, page: field.page }));
  }, [stepFields]);
  const stepRole = step?.role;
  const fieldAppearance = useCallback(
    (field: SignatureFieldProps): FieldAppearance => {
      const type = (field as SignLinkField).fieldType;
      return {
        color: 'var(--color-primary-strong)',
        label: stepRole || t('signLink.fields.title'),
        subLabel: t(`signLink.fields.${FIELD_TYPES.includes(type) ? type : 'SIGNATURE'}`),
      };
    },
    [stepRole, t]
  );

  return (
    <section className="flex flex-col px-4 py-4 sm:px-6 sm:py-5 lg:h-[calc(100svh-72px)]">
      <div className="grid gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(260px,0.48fr)_minmax(0,1.62fr)_minmax(320px,0.5fr)] lg:grid-rows-[minmax(0,1fr)]">
        <WorkspacePane title={t('signatureHistory.title')} icon="lucide:history" className="max-lg:order-2">
          <SignatureHistorySidebar
            signatures={signatures}
            checking={checking}
            fields={placedItems}
            showNewFields={placedItems.length > 0}
            newFieldsTitle={t('signLink.fields.title')}
            readOnly
            onFocusField={(index) => placementRef.current?.focusField(index)}
            onRemoveField={noop}
          />
        </WorkspacePane>

        <div className="flex min-w-0 flex-col gap-2 max-lg:order-1 lg:min-h-0">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 py-1">
            <PdfViewerToolbar
              page={visiblePage}
              pageCount={pageCount}
              zoom={zoom}
              onGoToPage={(page) => placementRef.current?.goToPage(page)}
              onZoomIn={() => placementRef.current?.zoomIn()}
              onZoomOut={() => placementRef.current?.zoomOut()}
            />
            <span className="text-xs font-medium text-text-secondary">{fileTitle}</span>
          </div>
          <div className="relative flex min-w-0 flex-col lg:min-h-0 lg:flex-1">
          <div
            ref={setPdfScrollEl}
            className="min-w-0 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:overscroll-contain"
            // Room under the last page so it can scroll clear of the bar on top.
            style={isLgUp && actionsHeight ? { paddingBottom: actionsHeight } : undefined}
          >
            {fileState.kind === 'ready' ? (
              <SignaturePlacement
                ref={placementRef}
                file={fileState.file}
                fields={stepFields}
                onFieldsChange={noop}
                fieldAppearance={fieldAppearance}
                onVisiblePageChange={setVisiblePage}
                onPageCountChange={setPageCount}
                onZoomFactorChange={setZoom}
                scrollRoot={isLgUp ? pdfScrollEl : null}
                disabled
              />
            ) : fileState.kind === 'loading' ? (
              <div
                role="status"
                className="flex min-h-[360px] flex-col items-center justify-center gap-2 rounded-xl bg-surface-soft text-sm text-text-muted lg:h-full"
              >
                <InlineSpinner />
                {t('signLink.loading')}
              </div>
            ) : (
              <div
                role="alert"
                className="flex min-h-[360px] flex-col items-center justify-center gap-3 rounded-xl bg-surface-soft px-6 text-center text-sm text-error-text lg:h-full"
              >
                {fileState.message}
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-white px-4 py-2 text-sm font-medium text-text-main shadow-sm hover:bg-gray-50"
                >
                  <Icon icon="lucide:rotate-cw" className="h-4 w-4" />
                  {t('signLink.retry')}
                </button>
              </div>
            )}
          </div>
          {/* Laid over the bottom of the PDF (no frame of its own): stays put
              while the PDF scrolls (lg+), sticks to the screen bottom while
              the page scrolls (phones). */}
          <div
            ref={setActionsSlot}
            className="z-20 empty:hidden max-lg:sticky max-lg:bottom-0 lg:absolute lg:inset-x-0 lg:bottom-0"
          />
          </div>
        </div>

        <WorkspacePane
          title={t('workspace.signerPane')}
          icon="lucide:user-pen"
          className="max-lg:order-3"
          bodyClassName="flex flex-col gap-4"
        >
          <div className="flex shrink-0 items-center gap-3 rounded-xl border border-border-subtle bg-white px-3 py-3">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-red-50 text-red-500">
              <Icon icon="lucide:file-text" className="h-6 w-6" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold text-text-main" title={status.documentName ?? undefined}>
                {status.documentName || t('signLink.documentTitle')}
              </div>
              <div className="mt-0.5 text-xs text-text-muted">
                {file ? formatFileSize(file.size) : '…'}
                {pageCount ? ` · ${t('upload.pageCount', { count: pageCount })}` : ''}
              </div>
            </div>
            {/* Not signed yet: a small "Download" link here; once signed (or the final
                copy) the big "Download" button below is the main action. */}
            {fileState.kind === 'ready' && !done && !signed && (
              <a
                href={fileState.url}
                download={fileState.file.name}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary bg-white px-3 py-1.5 text-xs font-semibold text-primary hover:bg-surface-soft-strong"
              >
                <Icon icon="lucide:download" className="h-3.5 w-3.5" />
                {t('signLink.downloadShort')}
              </a>
            )}
          </div>

          <div className="rounded-xl border border-border-subtle bg-surface-soft px-3 py-2.5 text-xs" data-testid="sign-link-info">
            <div className="flex items-center justify-between gap-2 pb-1">
              <span className="font-semibold text-text-main">{t('signLink.info.title')}</span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  done ? 'bg-green-100 text-green-700' : 'bg-primary/10 text-primary-strong'
                }`}
              >
                <Icon icon={done ? 'lucide:circle-check' : 'lucide:pen-line'} className="h-3 w-3" />
                {done ? t('signLink.mode.download') : t('signLink.mode.sign')}
              </span>
            </div>
            <div className="divide-y divide-border-subtle">
              {business?.name && <InfoRow label={t('signLink.info.sender')}>{business.name}</InfoRow>}
              {!done && expires && <InfoRow label={t('signLink.info.signDeadline')}>{expires}</InfoRow>}
              {done && step?.orgIdSigned && signedSteps.length === 0 && (
                <InfoRow label={t('signLink.info.orgIdSigned')}>
                  <span className="inline-flex flex-wrap items-center justify-end gap-x-2">
                    <code className="break-all font-mono">{step.orgIdSigned}</code>
                    <button
                      type="button"
                      onClick={() => void openSigningRound(step.orgIdSigned!)}
                      className="inline-flex items-center gap-1 text-primary-strong hover:underline"
                    >
                      {t('signLink.info.verify')}
                      <Icon icon="lucide:search" className="h-3 w-3" />
                    </button>
                  </span>
                </InfoRow>
              )}
            </div>
          </div>

          {(done || signed) && signedSteps.length > 0 && (
            <SignedStepsCard
              steps={signedSteps}
              onViewDetails={(code) => void openSigningRound(code)}
              testId="sign-link-steps"
            />
          )}

          {fileState.kind === 'ready' && (done || signed) && (
            <a
              href={fileState.url}
              download={fileState.file.name}
              className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90"
            >
              <Icon icon="lucide:download" className="h-4 w-4" />
              {t('signLink.download')}
            </a>
          )}

                    {signBlock(actionsSlot)}
        </WorkspacePane>
      </div>

      {roundPopup && (
        <VerificationPopup onClose={() => setRoundPopup(null)}>
          {roundPopup.kind === 'loading' && (
            <div className="flex flex-col items-center justify-center py-10 text-center text-sm text-text-muted">
              <InlineSpinner />
              <p className="mt-2">{t('verify.loadingResult')}</p>
            </div>
          )}
          {roundPopup.kind === 'error' && (
            <div className="px-2 py-6 text-center text-sm text-error-text">{roundPopup.message}</div>
          )}
          {roundPopup.kind === 'result' && <SigningRoundResult data={roundPopup.data} />}
        </VerificationPopup>
      )}
    </section>
  );
}
