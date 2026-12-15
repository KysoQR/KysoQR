'use client';

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ZOOM_MAX, ZOOM_MIN } from '@/components/SignaturePlacement';

/**
 * The PDF's page box ("3 / 12") and zoom (− 100% +), driving a
 * `SignaturePlacement` through its imperative handle. Shared by the signing
 * wizard and the emailed sign link page (`/s/{linkToken}/`).
 *
 * Neutral/white -- deliberately NOT the green `bg-primary` treatment, so only
 * the actual primary actions read as highlighted.
 */
export function PdfViewerToolbar({
  page,
  pageCount,
  zoom,
  onGoToPage,
  onZoomIn,
  onZoomOut,
}: {
  /** The page currently in view (1-based). */
  page: number;
  pageCount: number | null;
  /** 1 = 100%. */
  zoom: number;
  onGoToPage: (page: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
}) {
  const { t } = useTranslation();
  /** What's typed in the page box while it has focus (`null` = not editing,
   * show the visible page) -- so typing isn't snapped back to the page in view. */
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const value = Number(draft);
    // Out-of-range numbers are clamped by goToPage.
    if (draft && Number.isFinite(value) && value >= 1) onGoToPage(value);
    setDraft(null);
  };

  return (
    <div className="flex items-center gap-1 rounded-full border border-border-subtle bg-white px-2 py-0.5 text-xs text-text-secondary shadow-sm">
      {/* Typing only edits a local draft; Enter/blur jumps, Esc cancels. */}
      <input
        type="text"
        inputMode="numeric"
        value={draft ?? String(page)}
        onFocus={(e) => {
          setDraft(String(page));
          e.currentTarget.select();
        }}
        onChange={(e) => setDraft(e.currentTarget.value.replace(/\D/g, ''))}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            const input = e.currentTarget;
            setDraft(null);
            // Blur after the draft is dropped, so onBlur commits nothing.
            requestAnimationFrame(() => input.blur());
          }
        }}
        aria-label={t('common.page')}
        className="w-8 rounded-full bg-surface-soft px-1 text-center text-xs text-text-main outline-none [appearance:textfield] focus:ring-2 focus:ring-primary/40 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      {pageCount ? <span>{`/ ${pageCount}`}</span> : null}
      <span className="mx-0.5 h-3.5 w-px bg-border-subtle" aria-hidden="true" />
      <button
        type="button"
        onClick={onZoomOut}
        disabled={zoom <= ZOOM_MIN}
        aria-label={t('sign.zoomOut')}
        title={t('sign.zoomOut')}
        className="flex h-7 w-7 items-center justify-center rounded-full text-text-main hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Icon icon="lucide:minus" className="h-4 w-4" />
      </button>
      <span className="w-9 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        onClick={onZoomIn}
        disabled={zoom >= ZOOM_MAX}
        aria-label={t('sign.zoomIn')}
        title={t('sign.zoomIn')}
        className="flex h-7 w-7 items-center justify-center rounded-full text-text-main hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Icon icon="lucide:plus" className="h-4 w-4" />
      </button>
    </div>
  );
}
