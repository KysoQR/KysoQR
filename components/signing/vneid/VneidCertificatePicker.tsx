'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import {
  defaultCertificate,
  formatCertDate,
  formatCountdown,
  type VneidCertificate,
} from '@/lib/vneid/client';
import { providerLogo } from '@/lib/vneid/providerLogo';
import { useCountdown } from './useCountdown';

/**
 * "Choose a certificate to sign with": the certificates CAS found on VNeID
 * for the CCCD (citizen ID). The first usable one is preselected;
 * revoked/expired ones (`selectable: false`) are dimmed and can't be picked.
 * "Cancel" just closes (nothing was spent); "Send signing request" submits
 * with the chosen one.
 */
export function VneidCertificatePicker({
  certificates,
  submitting,
  recheckAt = null,
  rechecking = false,
  onRecheck,
  onSubmit,
  onClose,
}: {
  certificates: VneidCertificate[];
  submitting: boolean;
  /** epoch ms when "Refresh certificate list" unlocks; null = now. */
  recheckAt?: number | null;
  rechecking?: boolean;
  onRecheck?: () => void;
  onSubmit: (certificate: VneidCertificate) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState<string | null>(
    () => defaultCertificate(certificates)?.credentialId ?? null
  );
  const selected =
    certificates.find((cert) => cert.credentialId === selectedId && cert.selectable) ??
    defaultCertificate(certificates);
  const remaining = useCountdown(onRecheck ? recheckAt : null);
  const waiting = remaining !== null && remaining > 0;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);
  const close = () => {
    if (!submitting && !rechecking) onClose();
  };

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label={t('vneid.picker.title')}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="flex max-h-[min(80vh,600px)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-50">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/brand/vneid.svg" alt="" className="h-7 w-7" />
            </span>
            <h2 className="min-w-0 text-base font-semibold text-text-main">
              {t('vneid.picker.title')}
            </h2>
          </div>
          <button
            type="button"
            onClick={close}
            disabled={submitting || rechecking}
            aria-label={t('common.close')}
            title={t('common.close')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-gray-100 hover:text-text-main disabled:opacity-50"
          >
            <Icon icon="lucide:x" className="h-5 w-5" />
          </button>
        </div>

        {onRecheck && (
          <div className="flex shrink-0 items-center justify-end border-b border-border-subtle bg-surface-soft px-5 py-2 text-xs">
            <button
              type="button"
              onClick={onRecheck}
              disabled={waiting || rechecking || submitting}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-primary bg-white px-3 py-1 font-semibold text-primary transition hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Icon
                icon="lucide:refresh-cw"
                className={`h-3.5 w-3.5 ${rechecking ? 'animate-spin' : ''}`}
              />
              {waiting
                ? t('vneid.picker.refreshIn', { time: formatCountdown(remaining) })
                : t('vneid.picker.refresh')}
            </button>
          </div>
        )}

        <div className="overflow-y-auto overscroll-contain px-5 py-4">
          <div
            role="radiogroup"
            aria-label={t('vneid.picker.title')}
            className="flex flex-col gap-2"
          >
            {certificates.map((cert) => {
              const checked = cert.credentialId === selected?.credentialId;
              const validFrom = formatCertDate(cert.validFrom);
              const validTo = formatCertDate(cert.validTo);
              const logo = providerLogo(cert.provider, cert.issuer);
              return (
                <button
                  key={cert.credentialId}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  disabled={!cert.selectable || submitting}
                  onClick={() => setSelectedId(cert.credentialId)}
                  className={`flex items-center gap-3 rounded-xl border px-3 py-2 text-left transition disabled:cursor-not-allowed ${
                    checked
                      ? 'border-primary bg-surface-soft ring-1 ring-primary'
                      : 'border-border-subtle bg-white hover:border-primary'
                  } ${cert.selectable ? '' : 'opacity-50 hover:border-border-subtle'}`}
                >
                  <span className="flex h-11 w-[88px] shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border-subtle bg-white p-1.5">
                    {logo ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={logo.src}
                        alt={logo.name}
                        title={logo.name}
                        className="h-full w-full object-contain"
                      />
                    ) : (
                      <Icon
                        icon="lucide:badge-check"
                        className="h-6 w-6 text-text-muted"
                        aria-hidden
                      />
                    )}
                  </span>
                  <span className="min-w-0 flex-1 text-xs">
                    <span className="flex items-center gap-2 text-sm font-semibold text-text-main">
                      <span className="truncate">
                        {cert.holderName ?? logo?.name ?? cert.provider ?? 'VNeID'}
                      </span>
                      {!cert.selectable && (
                        <span className="shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-semibold text-text-muted">
                          {t('vneid.picker.unavailable')}
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block text-text-muted">
                      {t('vneid.picker.serial')}:{' '}
                      <span className="font-mono">{cert.serialNumber}</span>
                    </span>
                    {(validFrom || validTo) && (
                      <span className="block text-text-muted">
                        {t('vneid.picker.validity')}: {validFrom ?? '…'} - {validTo ?? '…'}
                      </span>
                    )}
                  </span>
                  <Icon
                    icon={checked ? 'lucide:circle-check' : 'lucide:circle'}
                    className={`h-5 w-5 shrink-0 ${checked ? 'text-primary' : 'text-text-muted'}`}
                    aria-hidden
                  />
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex shrink-0 gap-2 border-t border-border-subtle px-5 py-3">
          <button
            type="button"
            onClick={close}
            disabled={submitting}
            // Phones, while sending: out of the way, so "Send request" with
            // its spinner gets the whole row (no wrap).
            className={`flex-1 rounded-full border border-border-subtle bg-white px-4 py-2 text-sm font-semibold text-text-secondary transition hover:border-primary disabled:opacity-50 ${
              submitting ? 'max-sm:hidden' : ''
            }`}
          >
            {t('vneid.picker.cancel')}
          </button>
          <button
            type="button"
            onClick={() => selected && onSubmit(selected)}
            disabled={!selected || submitting}
            className="inline-flex min-w-0 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting && <ButtonSpinner />}
            <span className="min-w-0 truncate">{t('vneid.picker.send')}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
