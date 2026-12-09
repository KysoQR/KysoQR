'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import { defaultCertificate, formatCccd, type VneidCertificate } from '@/lib/vneid/client';

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('vi-VN');
}

/**
 * 1.2b "Chọn chứng thư số để ký": the certificates CAS found on VNeID for
 * the CCCD. The first usable one is preselected; revoked/expired ones
 * (`selectable: false`) are dimmed and can't be picked. "Huỷ" just closes
 * (nothing was spent); "Gửi yêu cầu ký" submits with the chosen one.
 */
export function VneidCertificatePicker({
  cccd,
  certificates,
  submitting,
  onSubmit,
  onClose,
}: {
  cccd: string;
  certificates: VneidCertificate[];
  submitting: boolean;
  onSubmit: (certificate: VneidCertificate) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState<string | null>(
    () => defaultCertificate(certificates)?.credentialId ?? null
  );
  const selected = certificates.find((cert) => cert.credentialId === selectedId && cert.selectable) ?? null;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);
  const close = () => {
    if (!submitting) onClose();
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
      <div className="flex max-h-[92vh] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
          <h2 className="text-sm font-semibold text-text-main">{t('vneid.picker.title')}</h2>
          <button
            type="button"
            onClick={close}
            disabled={submitting}
            aria-label={t('common.close')}
            title={t('common.close')}
            className="flex h-8 w-8 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-gray-100 hover:text-text-main disabled:opacity-50"
          >
            <Icon icon="lucide:x" className="h-5 w-5" />
          </button>
        </div>

        <div className="overflow-y-auto overscroll-contain px-5 py-4">
          <p className="text-xs text-text-secondary">{t('vneid.picker.intro', { cccd: formatCccd(cccd) })}</p>
          <div role="radiogroup" aria-label={t('vneid.picker.title')} className="mt-3 flex flex-col gap-2">
            {certificates.map((cert) => {
              const checked = cert.credentialId === selected?.credentialId;
              const validTo = formatDate(cert.validTo);
              return (
                <button
                  key={cert.credentialId}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  disabled={!cert.selectable || submitting}
                  onClick={() => setSelectedId(cert.credentialId)}
                  className={`flex items-start gap-3 rounded-xl border p-3 text-left transition disabled:cursor-not-allowed ${
                    checked
                      ? 'border-primary bg-surface-soft ring-1 ring-primary'
                      : 'border-border-subtle bg-white hover:border-primary'
                  } ${cert.selectable ? '' : 'opacity-50 hover:border-border-subtle'}`}
                >
                  <Icon
                    icon={checked ? 'lucide:circle-check' : 'lucide:circle'}
                    className={`mt-0.5 h-4 w-4 shrink-0 ${checked ? 'text-primary' : 'text-text-muted'}`}
                  />
                  <span className="min-w-0 flex-1 text-xs">
                    <span className="flex items-center gap-2 text-sm font-semibold text-text-main">
                      {cert.issuer ?? cert.provider ?? 'VNeID'}
                      {!cert.selectable && (
                        <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-semibold text-text-muted">
                          {t('vneid.picker.unavailable')}
                        </span>
                      )}
                    </span>
                    {cert.holderName && <span className="mt-0.5 block text-text-secondary">{cert.holderName}</span>}
                    <span className="mt-0.5 block text-text-muted">
                      {t('vneid.picker.serial')}: <span className="font-mono">{cert.serialNumber}</span>
                      {validTo ? ` · ${t('vneid.picker.validTo')}: ${validTo}` : ''}
                    </span>
                  </span>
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
            className="flex-1 rounded-full border border-border-subtle bg-white px-4 py-2 text-sm font-semibold text-text-secondary transition hover:border-primary disabled:opacity-50"
          >
            {t('vneid.picker.cancel')}
          </button>
          <button
            type="button"
            onClick={() => selected && onSubmit(selected)}
            disabled={!selected || submitting}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting && <ButtonSpinner />}
            {t('vneid.picker.send')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
