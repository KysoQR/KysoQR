'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import { formatFileSize } from '@/components/signing/constants';
import {
  formatCertDate,
  formatCountdown,
  type RemoteSignState,
  type VneidCertSummary,
} from '@/lib/vneid/client';
import { providerLogo } from '@/lib/vneid/providerLogo';
import { useCountdown } from './useCountdown';
import { GuideStepperInline } from '../GuideStepper';

/** CAS gives the person 5 minutes per send; used to size the ring / bar. */
const WINDOW_SECONDS = 5 * 60;
const RING_RADIUS = 52;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;
const STEPS = [1, 2, 3] as const;

/** Once the sign request is out (CAS accepted it) it can't be cancelled. */
export type VneidAction = 'RESEND';

/** 0..1 of the window still left; 1 while the deadline is unknown. */
function leftRatio(remaining: number | null): number {
  return remaining === null ? 1 : Math.max(0, Math.min(1, remaining / WINDOW_SECONDS));
}

/**
 * Right pane while a VNeID round is out (replaces the Cas ID QR popup +
 * SigningStatusPane -- VNeID has no QR, the request is pushed to the app):
 * - waiting: a compact countdown card in the pane; the full guide (ring, the 3
 *   steps in the VNeID app, "Close") is
 *   a popup that opens by itself on every send and can be reopened;
 * - `expired`: the window passed -- the popup closes and the pane
 *   offers "Send again", labelled free or with its credit cost.
 * When the countdown hits 0 the wizard re-polls; CAS decides what is next.
 */
export function VneidWaitingPane({
  file,
  pageCount,
  maskedCccd,
  certificate,
  remoteSign,
  expired,
  guideRequest = 0,
  action,
  actionError,
  onCountdownDone,
  onAction,
}: {
  file: File | null;
  pageCount: number | null;
  maskedCccd: string | null;
  /** The certificate chosen for this round; null after a reload from history. */
  certificate: VneidCertSummary | null;
  remoteSign: RemoteSignState | null;
  /** The confirmation window expired but the request can be sent again. */
  expired: boolean;
  /** Bumped from outside (the phone bottom bar) to reopen the guide popup. */
  guideRequest?: number;
  /** The action in flight, if any. */
  action: VneidAction | null;
  /** i18n key of the last action's failure. */
  actionError: string | null;
  onCountdownDone: () => void;
  onAction: (action: VneidAction) => void;
}) {
  const { t } = useTranslation();
  // A number, so the countdown only restarts when the deadline changes.
  const expiresAtRaw = remoteSign?.expiresAt ? new Date(remoteSign.expiresAt).getTime() : NaN;
  const expiresAtMs = Number.isFinite(expiresAtRaw) ? expiresAtRaw : null;
  const remaining = useCountdown(expired ? null : expiresAtMs, onCountdownDone);
  const remoteStatus = String(remoteSign?.status ?? 'SENDING').toUpperCase();
  const processing = remoteStatus === 'PROCESSING' || remoteStatus === 'COMPLETED';
  const sending = remoteStatus === 'SENDING' || !remoteSign;
  const credits = remoteSign?.nextSendCredits ?? 0;
  const statusText = processing
    ? t('vneid.waiting.processing')
    : sending
      ? t('vneid.waiting.sending')
      : t('signStatus.pending');

  // Open on mount and again on each new send (a resend after it expired).
  const sendKey = remoteSign?.sendCount ?? 0;
  const [guideOpen, setGuideOpen] = useState(true);
  const [openedForSend, setOpenedForSend] = useState(sendKey);
  if (sendKey !== openedForSend) {
    setOpenedForSend(sendKey);
    if (!expired) setGuideOpen(true);
  }
  const [seenGuideRequest, setSeenGuideRequest] = useState(guideRequest);
  if (guideRequest !== seenGuideRequest) {
    setSeenGuideRequest(guideRequest);
    if (!expired) setGuideOpen(true);
  }
  const showGuide = guideOpen && !expired;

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
        <VneidWaitingCard
          remaining={remaining}
          statusText={statusText}
          onShowGuide={showGuide ? null : () => setGuideOpen(true)}
        />
      )}

      {(maskedCccd || certificate) && (
        <SignerInfoCard maskedCccd={maskedCccd} certificate={certificate} />
      )}

      {actionError && !showGuide && (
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
      </div>

      {showGuide && (
        <WaitingGuideDialog
          maskedCccd={maskedCccd}
          remaining={remaining}
          statusText={statusText}
          actionError={actionError}
          onClose={() => setGuideOpen(false)}
        />
      )}
    </>
  );
}

/** The compact "waiting for VNeID" card in the right pane: countdown, its
 * bar, the status and "Show guide" (reopens the popup). Also the sign link
 * page's. */
export function VneidWaitingCard({
  remaining,
  statusText,
  onShowGuide,
}: {
  /** Seconds left; null = not known yet (a spinner). */
  remaining: number | null;
  statusText: string;
  /** null hides "Show guide" (the popup is open). */
  onShowGuide: (() => void) | null;
}) {
  const { t } = useTranslation();
  return (
    <div data-testid="vneid-waiting-card" className="rounded-xl border border-gray-200 bg-white px-3.5 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-text-main">
          {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
          <img src="/brand/vneid.svg" alt="" className="h-4 w-4 shrink-0" />
          <span className="truncate">{t('vneid.waiting.compactTitle')}</span>
        </span>
        {remaining === null ? (
          <ButtonSpinner />
        ) : (
          <span className="font-mono text-xl font-semibold tabular-nums text-text-main">
            {formatCountdown(remaining)}
          </span>
        )}
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-gray-100" aria-hidden="true">
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-1000 ease-linear"
          style={{ width: `${leftRatio(remaining) * 100}%` }}
        />
      </div>
      <div className="mt-2 flex items-center justify-between gap-2 text-xs">
        <span className="flex min-w-0 items-center gap-1.5 text-text-secondary">
          <span className="inline-block h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-500" />
          <span className="truncate">{statusText}</span>
        </span>
        {onShowGuide && (
          <button
            type="button"
            onClick={onShowGuide}
            className="inline-flex shrink-0 items-center gap-1 font-semibold text-primary-strong hover:underline"
          >
            <Icon icon="lucide:book-open" className="h-3.5 w-3.5" />
            {t('vneid.waiting.showGuide')}
          </button>
        )}
      </div>
    </div>
  );
}

/** Who is signing: the masked CCCD (citizen ID) and the chosen certificate. */
export function SignerInfoCard({
  maskedCccd,
  certificate,
}: {
  maskedCccd: string | null;
  certificate: VneidCertSummary | null;
}) {
  const { t } = useTranslation();
  const logo = certificate ? providerLogo(certificate.provider, certificate.issuer) : null;
  const validFrom = formatCertDate(certificate?.validFrom ?? null);
  const validTo = formatCertDate(certificate?.validTo ?? null);
  return (
    <div data-testid="vneid-signer-info" className="rounded-xl border border-gray-200 bg-white px-3.5 py-3 text-xs">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">
        {t('vneid.waiting.signerInfo')}
      </p>
      {maskedCccd && (
        <div className="mt-2 flex items-center justify-between gap-3">
          <span className="text-text-secondary">{t('vneid.cccdLabel')}</span>
          <span className="font-mono text-sm font-semibold tracking-wider text-text-main">{maskedCccd}</span>
        </div>
      )}
      {certificate && (
        <div className={maskedCccd ? 'mt-3 border-t border-gray-100 pt-3' : 'mt-2'}>
          <p className="text-text-secondary">{t('vneid.waiting.certificate')}</p>
          <div className="mt-1.5 flex items-center gap-3">
            <span className="flex h-10 w-[76px] shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border-subtle bg-white p-1.5">
              {logo ? (
                // eslint-disable-next-line @next/next/no-img-element -- small static logo
                <img src={logo.src} alt={logo.name} title={logo.name} className="h-full w-full object-contain" />
              ) : (
                <Icon icon="lucide:badge-check" className="h-5 w-5 text-text-muted" aria-hidden />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold text-text-main">
                {certificate.holderName ?? logo?.name ?? certificate.provider ?? 'VNeID'}
              </span>
              <span className="mt-0.5 block truncate text-text-muted">
                {t('vneid.picker.serial')}: <span className="font-mono">{certificate.serialNumber}</span>
              </span>
              {(validFrom || validTo) && (
                <span className="block text-text-muted">
                  {t('vneid.picker.validity')}: {validFrom ?? '…'} - {validTo ?? '…'}
                </span>
              )}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/** The centered countdown + 3-step guide popup; also used by the sign link page. */
export function WaitingGuideDialog({
  maskedCccd,
  remaining,
  statusText,
  actionError,
  onClose,
}: {
  maskedCccd: string | null;
  remaining: number | null;
  statusText: string;
  actionError: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);
  /** The in-app screenshots guide: folded away until asked for, then it
   * opens on the right (below on phones). */
  const [appGuideOpen, setAppGuideOpen] = useState(false);

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label={t('vneid.waiting.title')}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`flex max-h-[92vh] w-full max-w-sm flex-col overflow-hidden rounded-2xl bg-white shadow-xl ${
          appGuideOpen ? 'sm:w-auto sm:max-w-[min(92vw,64rem)]' : ''
        }`}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-gray-100 px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-50">
              {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
              <img src="/brand/vneid.svg" alt="" className="h-7 w-7" />
            </span>
            <span className="min-w-0">
              <h2 className="text-base font-semibold text-text-main">{t('vneid.waiting.title')}</h2>
              <p className="text-xs text-text-muted">
                {maskedCccd
                  ? t('vneid.waiting.intro', { cccd: maskedCccd })
                  : t('vneid.waiting.introNoCccd')}
              </p>
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            title={t('common.close')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-gray-100 hover:text-text-main"
          >
            <Icon icon="lucide:x" className="h-5 w-5" />
          </button>
        </div>

        {/* The waiting side (countdown, steps, its buttons); once opened, the
            in-app guide goes right of it (below it on phones). */}
        <div
          className={`flex flex-col overflow-y-auto overscroll-contain px-5 py-4 text-sm ${
            appGuideOpen ? 'sm:grid sm:grid-cols-[300px_auto] sm:items-center sm:gap-6' : ''
          }`}
        >
          {appGuideOpen && (
            <GuideStepperInline
              guide="vneidSign"
              revealOnMount
              phoneClassName="w-[clamp(180px,calc((92vh-300px)*0.45),300px)]"
              className="order-last mt-4 sm:mt-0"
            />
          )}
          <div role="status" className="min-w-0">
            <div className="flex flex-col items-center">
              {remaining === null ? (
                // Not sent yet (or CAS hasn't given the deadline): a loading ring,
                // the countdown appears once the send went through.
                <div className="relative h-32 w-32" data-testid="vneid-waiting-loading">
                  <svg viewBox="0 0 120 120" className="h-32 w-32 animate-spin" aria-hidden="true">
                    <circle cx="60" cy="60" r={RING_RADIUS} fill="none" strokeWidth="7" className="stroke-gray-100" />
                    <circle
                      cx="60"
                      cy="60"
                      r={RING_RADIUS}
                      fill="none"
                      strokeWidth="7"
                      strokeLinecap="round"
                      className="stroke-primary"
                      strokeDasharray={`${RING_LENGTH * 0.25} ${RING_LENGTH}`}
                    />
                  </svg>
                  <div className="absolute inset-0 flex items-center justify-center">
                    {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
                    <img src="/brand/vneid.svg" alt="" className="h-10 w-10 opacity-80" />
                  </div>
                </div>
              ) : (
                <div className="relative h-32 w-32">
                  <svg viewBox="0 0 120 120" className="h-32 w-32 -rotate-90" aria-hidden="true">
                    <circle cx="60" cy="60" r={RING_RADIUS} fill="none" strokeWidth="7" className="stroke-gray-100" />
                    <circle
                      cx="60"
                      cy="60"
                      r={RING_RADIUS}
                      fill="none"
                      strokeWidth="7"
                      strokeLinecap="round"
                      className="stroke-primary transition-[stroke-dashoffset] duration-1000 ease-linear"
                      strokeDasharray={RING_LENGTH}
                      strokeDashoffset={RING_LENGTH * (1 - leftRatio(remaining))}
                    />
                  </svg>
                  <div className="absolute inset-0 flex flex-col items-center justify-center">
                    <span className="font-mono text-2xl font-semibold tabular-nums text-text-main">
                      {formatCountdown(remaining)}
                    </span>
                    <span className="text-[11px] text-text-muted">{t('vneid.waiting.remaining')}</span>
                  </div>
                </div>
              )}
              <p className="mt-3 flex items-center gap-1.5 text-xs font-medium text-amber-700">
                <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-500" />
                {statusText}
              </p>
            </div>

            <ol className="mt-4 space-y-2.5 rounded-xl bg-gray-50 px-4 py-3">
              {STEPS.map((n) => (
                <li key={n} className="flex items-start gap-2.5 text-sm text-text-main">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white text-[11px] font-semibold text-text-secondary ring-1 ring-gray-200">
                    {n}
                  </span>
                  <span>{t(`vneid.waiting.step${n}`)}</span>
                </li>
              ))}
            </ol>

            {actionError && (
              <div role="alert" className="mt-3 rounded-md border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-text">
                {t(actionError)}
              </div>
            )}

            <div className="mt-4 flex flex-col gap-2">
              <button
                type="button"
                onClick={() => setAppGuideOpen((open) => !open)}
                aria-expanded={appGuideOpen}
                data-testid="vneid-app-guide-toggle"
                className="inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-primary bg-white px-4 text-sm font-semibold text-primary-strong transition hover:bg-primary/5"
              >
                <Icon icon={appGuideOpen ? 'lucide:panel-right-close' : 'lucide:smartphone'} className="h-4 w-4" />
                {appGuideOpen ? t('guides.common.hideApp') : t('guides.common.showApp')}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="inline-flex h-11 items-center justify-center whitespace-nowrap rounded-full bg-primary px-4 text-sm font-semibold text-white shadow-sm hover:bg-primary/90"
              >
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
