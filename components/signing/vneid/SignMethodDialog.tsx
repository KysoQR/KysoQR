'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';

export type SignMethod = 'CASID' | 'VNEID' | 'BUSINESS';

type Option = {
  method: Exclude<SignMethod, 'CASID'>;
  /** i18n key under `vneid.method.options`. */
  key: 'vneid' | 'business';
  logo: ReactNode;
  /** Accent for the logo tile, the audience chips and the hover ring. */
  accent: string;
  /** Main fee line, e.g. "10.000đ/lượt ký" or "Miễn phí lượt ký". */
  fee: string;
  /** Offer or condition under it, e.g. "Miễn phí lượt ký đầu tiên". */
  feeNote: string;
  /** The note is an offer (gift, green) rather than a condition (muted). */
  feeNoteIsOffer: boolean;
};

/**
 * C2 "Bạn muốn ký tài liệu này thế nào?" -- shown once a PDF is loaded, and
 * again from "Đổi cách ký" in the signer pane. Two side-by-side cards
 * (stacked on small screens), each saying who it is for and what it costs:
 * - Tự ký qua VNeID: one person signs with their own VNeID certificate;
 * - Trình ký qua VNeID: employees sign on VNeID, the business on Cas ID;
 *   both prices are fixed copy (product decision), not read from CAS;
 * then a small link keeping today's Cas ID flow.
 * Closing it (X / Esc / backdrop) keeps the current method, Cas ID if none.
 */
export function SignMethodDialog({
  onChoose,
  onClose,
}: {
  onChoose: (method: SignMethod) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  const options: Option[] = [
    {
      method: 'VNEID',
      key: 'vneid',
      // eslint-disable-next-line @next/next/no-img-element -- small static logo
      logo: <img src="/brand/vneid.svg" alt="" className="h-8 w-8" />,
      accent: '#dc2626',
      fee: t('vneid.method.options.vneid.fee'),
      feeNote: t('vneid.method.options.vneid.feeNote'),
      feeNoteIsOffer: true,
    },
    {
      method: 'BUSINESS',
      key: 'business',
      logo: <Icon icon="lucide:building-2" className="h-7 w-7" />,
      accent: '#00a85e',
      fee: t('vneid.method.options.business.fee'),
      feeNote: t('vneid.method.options.business.feeNote'),
      feeNoteIsOffer: true,
    },
  ];

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label={t('vneid.method.dialogTitle')}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="my-auto w-full max-w-3xl rounded-2xl bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 px-6 pb-2 pt-5">
          <div>
            <h2 className="text-lg font-semibold text-text-main">
              {t('vneid.method.dialogTitle')}
            </h2>
            <p className="mt-0.5 text-sm text-text-muted">{t('vneid.method.dialogSubtitle')}</p>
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

        <div className="grid gap-4 px-6 pt-3 md:grid-cols-2">
          {options.map((option) => (
            <MethodCard key={option.key} option={option} onChoose={onChoose} />
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 px-6 pb-5 pt-4 text-xs">
          <button
            type="button"
            onClick={() => onChoose('CASID')}
            className="inline-flex items-center gap-1.5 font-semibold text-primary-strong hover:underline"
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
            <img src="/cas-id-logo.webp" alt="" className="h-4 w-4 rounded-sm" />
            {t('vneid.method.casIdLink')}
          </button>
          <span className="text-text-muted">{t('vneid.method.casIdLinkNote')}</span>
        </div>
      </div>
    </div>,
    document.body
  );
}

function MethodCard({
  option,
  onChoose,
}: {
  option: Option;
  onChoose: (method: SignMethod) => void;
}) {
  const { t } = useTranslation();
  const base = `vneid.method.options.${option.key}`;
  const id = useId();
  const rawAudiences = t(`${base}.audiences`, { returnObjects: true }) as unknown;
  const audiences = Array.isArray(rawAudiences) ? (rawAudiences as string[]) : [];

  return (
    <button
      type="button"
      onClick={() => onChoose(option.method)}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-desc ${id}-fee`}
      style={{ ['--accent' as string]: option.accent }}
      className="group relative flex h-full flex-col rounded-2xl border-2 border-border-subtle bg-white p-5 text-left transition hover:-translate-y-0.5 hover:border-[var(--accent)] hover:shadow-lg focus-visible:border-[var(--accent)] focus-visible:outline-none"
    >
      <span className="flex items-start justify-between gap-2">
        <span
          className="flex h-12 w-12 items-center justify-center rounded-xl"
          style={{
            backgroundColor: `color-mix(in srgb, ${option.accent} 10%, white)`,
            color: option.accent,
          }}
        >
          {option.logo}
        </span>
        <span className="flex flex-wrap justify-end gap-1">
          {audiences.map((audience) => (
            <span
              key={audience}
              className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
              style={{
                backgroundColor: `color-mix(in srgb, ${option.accent} 10%, white)`,
                color: option.accent,
              }}
            >
              {audience}
            </span>
          ))}
        </span>
      </span>

      <span id={`${id}-title`} className="mt-4 block text-base font-semibold text-text-main">
        {t(`${base}.title`)}
      </span>

      <span id={`${id}-desc`} className="mt-1.5 block text-sm text-text-secondary">
        {t(`${base}.desc`)}
      </span>

      <span className="mt-auto block pt-4">
        <span id={`${id}-fee`} className="block rounded-xl bg-surface-soft px-3 py-2.5">
          <span className="block text-[11px] font-medium uppercase tracking-wide text-text-muted">
            {t('vneid.method.feeLabel')}
          </span>
          <span className="block text-lg font-semibold text-text-main">{option.fee}</span>
          <span
            className={`mt-0.5 flex items-start gap-1 text-xs font-medium ${option.feeNoteIsOffer ? 'text-primary-strong' : 'text-text-secondary'}`}
          >
            <Icon
              icon={option.feeNoteIsOffer ? 'lucide:gift' : 'lucide:info'}
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
            />
            {option.feeNote}
          </span>
        </span>
        <span className="mt-3 flex items-center justify-center gap-1.5 rounded-full border-2 border-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent)] transition group-hover:bg-[var(--accent)] group-hover:text-white group-focus-visible:bg-[var(--accent)] group-focus-visible:text-white">
          {t('vneid.method.choose')}
          <Icon icon="lucide:arrow-right" className="h-4 w-4" />
        </span>
      </span>
    </button>
  );
}
