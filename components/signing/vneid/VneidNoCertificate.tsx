'use client';

import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { formatCountdown } from '@/lib/vneid/client';
import { useCountdown } from './useCountdown';
import { useDialogFocus } from '@/lib/useDialogFocus';
import { GuideStepperInline } from '../GuideStepper';

/** "Check again" -- with its countdown until it unlocks. */
function RecheckButton({
  waiting,
  remaining,
  checking,
  onRecheck,
  className,
}: {
  waiting: boolean;
  remaining: number | null;
  checking: boolean;
  onRecheck: () => void;
  className: string;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onRecheck}
      disabled={waiting || checking}
      className={`inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-primary bg-white font-semibold text-primary transition hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-60 ${className}`}
    >
      <Icon icon="lucide:refresh-cw" className="h-3.5 w-3.5" />
      {waiting
        ? t('vneid.noCert.recheckIn', { time: formatCountdown(remaining ?? 0) })
        : t('vneid.noCert.recheck')}
    </button>
  );
}

/**
 * The CCCD (citizen ID) has a credit but no usable certificate on VNeID
 * (`notActivated`: one is registered but not activated -- the activation guide
 * instead, and "Check again" after CAS's Retry-After): a
 * short notice in the panel, and a popup -- opened right away -- with the
 * in-app screenshots guide to register one, plus "Check again". That is
 * held back until 5 minutes after the first lookup (`recheckAt`,
 * NO_CERT_RECHECK_MS): CAS answers the same until then, so an earlier
 * recheck would only spend its lookup quota.
 */
export function VneidNoCertificate({
  recheckAt,
  notActivated = false,
  checking,
  onRecheck,
}: {
  /** epoch ms when "Check again" unlocks; null = now. */
  recheckAt: number | null;
  notActivated?: boolean;
  checking: boolean;
  onRecheck: () => void;
}) {
  const { t } = useTranslation();
  const texts = notActivated ? 'vneid.notActivated' : 'vneid.noCert';
  const remaining = useCountdown(recheckAt);
  const waiting = remaining !== null && remaining > 0;
  const [guideOpen, setGuideOpen] = useState(true);

  return (
    <div
      role="status"
      className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800"
    >
      <p className="flex items-center gap-1.5 font-semibold">
        <Icon icon="lucide:shield-alert" className="h-4 w-4 shrink-0" />
        {t(`${texts}.title`)}
      </p>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setGuideOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-primary px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-primary-strong"
        >
          <Icon icon="lucide:list-checks" className="h-3.5 w-3.5" aria-hidden="true" />
          {t('guides.common.open')}
        </button>
        <RecheckButton
          waiting={waiting}
          remaining={remaining}
          checking={checking}
          onRecheck={onRecheck}
          className="px-3.5 py-1.5 text-xs"
        />
      </div>

      {guideOpen && (
        <NoCertificateDialog
          notActivated={notActivated}
          waiting={waiting}
          remaining={remaining}
          checking={checking}
          onRecheck={onRecheck}
          onClose={() => setGuideOpen(false)}
        />
      )}
    </div>
  );
}

/** Same frame as the "waiting for VNeID" popup: the notice and its buttons
 * left, the registration guide right (below it on phones), already open. */
function NoCertificateDialog({
  notActivated,
  waiting,
  remaining,
  checking,
  onRecheck,
  onClose,
}: {
  notActivated: boolean;
  waiting: boolean;
  remaining: number | null;
  checking: boolean;
  onRecheck: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const texts = notActivated ? 'vneid.notActivated' : 'vneid.noCert';
  const dialogTitle = t(notActivated ? 'vneid.notActivated.dialogTitle' : 'vneid.noCert.title');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const trapTab = useDialogFocus(dialogRef);

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label={dialogTitle}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
        else trapTab(e);
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92vh] w-full max-w-sm flex-col overflow-hidden rounded-2xl bg-white shadow-xl sm:w-auto sm:max-w-[min(92vw,64rem)]">
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-gray-100 px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-50">
              {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
              <img src="/brand/vneid.svg" alt="" className="h-7 w-7" />
            </span>
            <h2 className="min-w-0 text-base font-semibold text-text-main">
              {dialogTitle}
            </h2>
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

        <div className="flex flex-col overflow-y-auto overscroll-contain px-5 py-4 text-sm sm:grid sm:grid-cols-[260px_auto] sm:items-center sm:gap-6">
          {/* key: the two guides differ in length, so switching starts at step 1. */}
          <GuideStepperInline
            key={notActivated ? 'vneidActivate' : 'vneidRegister'}
            guide={notActivated ? 'vneidActivate' : 'vneidRegister'}
            revealOnMount
            phoneClassName="w-[clamp(180px,calc((92vh-300px)*0.45),300px)]"
            className="order-last mt-4 sm:mt-0"
          />
          <div className="flex min-w-0 flex-col items-center text-center">
            <span className="flex h-14 w-14 items-center justify-center rounded-full bg-amber-50 text-amber-600">
              <Icon icon="lucide:shield-alert" className="h-7 w-7" />
            </span>
            {/* The header is the guide's name here, so the problem itself goes above the hint. */}
            {notActivated && (
              <p className="mt-3 text-sm font-semibold leading-relaxed text-text-main">
                {t('vneid.notActivated.title')}
              </p>
            )}
            <p className="mt-3 text-sm leading-relaxed text-text-secondary">
              {t(`${texts}.hint`)}
            </p>
            <div className="mt-4 flex w-full flex-col gap-2">
              <RecheckButton
                waiting={waiting}
                remaining={remaining}
                checking={checking}
                onRecheck={onRecheck}
                className="h-10 px-4 text-sm"
              />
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
