'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type TouchEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { GUIDES, guideImageSrc, guidePhases, type GuideKey } from '@/lib/guides/steps';
import { useDialogFocus } from '@/lib/useDialogFocus';

/** Horizontal finger travel (px) that counts as a swipe. */
const SWIPE_PX = 40;

/** Current step, clamped moves, swipe handling and preloading of the neighbours. */
function useGuideSteps(guide: GuideKey) {
  const total = GUIDES[guide].steps.length;
  const [index, setIndex] = useState(0);
  const go = useCallback(
    (next: number) => setIndex(Math.max(0, Math.min(total - 1, next))),
    [total]
  );

  useEffect(() => {
    for (const near of [index + 1, index - 1]) {
      if (near >= 0 && near < total) new Image().src = guideImageSrc(guide, near);
    }
  }, [guide, index, total]);

  const touchX = useRef<number | null>(null);
  const swipe = {
    onTouchStart: (e: TouchEvent) => {
      touchX.current = e.touches[0]?.clientX ?? null;
    },
    onTouchEnd: (e: TouchEvent) => {
      const start = touchX.current;
      touchX.current = null;
      const end = e.changedTouches[0]?.clientX;
      if (start === null || end === undefined || Math.abs(end - start) < SWIPE_PX) return;
      go(end < start ? index + 1 : index - 1);
    },
  };

  const onArrowKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      go(index + 1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      go(index - 1);
    }
  };

  return { index, total, go, swipe, onArrowKey };
}

/** The screenshot in a CSS phone frame, with pulsing rings on the spots to tap. */
function PhoneScreen({
  guide,
  index,
  className,
}: {
  guide: GuideKey;
  index: number;
  className: string;
}) {
  const { t } = useTranslation();
  const step = GUIDES[guide].steps[index];
  return (
    <div
      className={`relative rounded-[1.75rem] bg-neutral-900 p-[7px] shadow-xl shadow-black/20 ${className}`}
    >
      {/* The ratio sits on the screen itself (not the frame) so the image is never cropped
          and the % highlights land exactly on it. */}
      <div className="relative aspect-[430/956] w-full overflow-hidden rounded-[1.35rem] bg-white">
        {/* eslint-disable-next-line @next/next/no-img-element -- static screenshot, swapped per step */}
        <img
          key={index}
          src={guideImageSrc(guide, index)}
          alt={t(`guides.${guide}.steps.s${index + 1}.title`)}
          width={430}
          height={956}
          className="menu-fade-in h-full w-full object-cover"
        />
        {(step?.highlights ?? []).map((spot, i) => (
          <span
            key={`${index}-${i}`}
            aria-hidden="true"
            className="animate-ky-ripple pointer-events-none absolute rounded-lg border-2 border-primary bg-primary/10"
            style={{
              left: `${spot.x}%`,
              top: `${spot.y}%`,
              width: `${spot.w}%`,
              height: `${spot.h}%`,
            }}
          />
        ))}
      </div>
    </div>
  );
}

/** Clickable progress dots. */
function StepDots({
  index,
  total,
  onGo,
}: {
  index: number;
  total: number;
  onGo: (index: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-center gap-1.5">
      {Array.from({ length: total }, (_, i) => (
        <button
          key={i}
          type="button"
          onClick={() => onGo(i)}
          aria-label={t('guides.common.goToStep', { n: i + 1 })}
          aria-current={i === index ? 'step' : undefined}
          className={`h-1.5 rounded-full transition-all ${
            i === index
              ? 'w-5 bg-primary'
              : i < index
                ? 'w-1.5 bg-primary/40'
                : 'w-1.5 bg-gray-300 hover:bg-gray-400'
          }`}
        />
      ))}
    </div>
  );
}

const ROUND_BASE =
  'flex h-9 w-9 shrink-0 items-center justify-center rounded-full border shadow-sm transition disabled:cursor-not-allowed disabled:opacity-40';
const ROUND_BUTTON = `${ROUND_BASE} border-border-subtle bg-white text-text-main hover:bg-surface-soft`;

/**
 * Compact stepper to embed in a popup that is already open (waiting for
 * VNeID / Cas ID): the phone screenshot between round Back / Next arrows,
 * then the step text and dots. The last step's "Next" starts over.
 */
export function GuideStepperInline({
  guide,
  phoneClassName = 'w-[clamp(180px,calc((92vh-390px)*0.45),250px)]',
  className = '',
  revealOnMount = false,
}: {
  guide: GuideKey;
  /** Width of the phone; by default it follows the screen height (200-250px). */
  phoneClassName?: string;
  className?: string;
  /** Opened by a button ("See the guide in the app"): scroll the popup so the
   * guide is in sight -- on phones it opens below the fold. */
  revealOnMount?: boolean;
}) {
  const { t } = useTranslation();
  const { index, total, go, swipe, onArrowKey } = useGuideSteps(guide);
  const last = index === total - 1;
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!revealOnMount) return;
    // Next frame: the popup has laid out the guide's height by then.
    const frame = requestAnimationFrame(() =>
      sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    );
    return () => cancelAnimationFrame(frame);
    // Once, when it opens -- not on every step change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section
      ref={sectionRef}
      aria-label={t(`guides.${guide}.title`)}
      tabIndex={0}
      onKeyDown={onArrowKey}
      className={`flex flex-col items-center gap-2.5 rounded-2xl bg-surface-soft px-3 py-3 outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${className}`}
    >
      <p className="text-[11px] font-semibold text-text-muted">{t(`guides.${guide}.title`)}</p>
      <div {...swipe} className="flex items-center gap-2 sm:gap-3">
        <button
          type="button"
          onClick={() => go(index - 1)}
          disabled={index === 0}
          aria-label={t('guides.common.back')}
          title={t('guides.common.back')}
          className={ROUND_BUTTON}
        >
          <Icon icon="lucide:chevron-left" className="h-5 w-5" />
        </button>
        <PhoneScreen guide={guide} index={index} className={phoneClassName} />
        <button
          type="button"
          onClick={() => go(last ? 0 : index + 1)}
          aria-label={last ? t('guides.common.restart') : t('guides.common.next')}
          title={last ? t('guides.common.restart') : t('guides.common.next')}
          className={`${ROUND_BASE} border-primary bg-primary text-white hover:bg-primary-strong`}
        >
          <Icon icon={last ? 'lucide:rotate-ccw' : 'lucide:chevron-right'} className="h-5 w-5" />
        </button>
      </div>
      {/* `w-0 min-w-full`: as wide as the phone + arrows, never wider -- the
          text doesn't size the popup, so it keeps one width on every step. */}
      <div aria-live="polite" className="w-0 min-w-full text-center">
        <p className="text-[10px] font-semibold uppercase tracking-widest text-primary-strong">
          {t('guides.common.stepOf', { n: index + 1, total })}
        </p>
        <p className="mt-0.5 text-sm font-semibold leading-snug text-text-main">
          {t(`guides.${guide}.steps.s${index + 1}.title`)}
        </p>
        {/* Room for 3 lines (the longest text) on every step: the height doesn't jump either. */}
        <p className="mx-auto mt-0.5 min-h-[3lh] max-w-sm text-xs leading-relaxed text-text-secondary">
          {t(`guides.${guide}.steps.s${index + 1}.body`)}
        </p>
      </div>
      <StepDots index={index} total={total} onGo={go} />
    </section>
  );
}

/**
 * Full step-by-step guide in its own popup (stacked above other popups):
 * the phone screenshot with back / next arrows, the step's title and text,
 * the guide's phases (done / current / next, click to jump) and a footer
 * with dots and Back / Next -- "Done" on the last step closes it.
 * Keys: ← → change step, Esc closes. Swipe works on the screenshot.
 */
export function GuideStepperDialog({ guide, onClose }: { guide: GuideKey; onClose: () => void }) {
  const { t } = useTranslation();
  const { index, total, go, swipe, onArrowKey } = useGuideSteps(guide);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const trapTab = useDialogFocus(dialogRef);

  const steps = GUIDES[guide].steps;
  const phases = guidePhases(guide);
  const currentPhase = steps[index]?.phase;
  const currentPhaseAt = phases.findIndex((phase) => phase.key === currentPhase);
  const last = index === total - 1;

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-3 outline-none sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t(`guides.${guide}.title`)}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
          return;
        }
        trapTab(e);
        onArrowKey(e);
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[94vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="shrink-0 border-b border-gray-100">
          <div className="flex items-center justify-between gap-3 px-5 py-3">
            <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold text-text-main">
              <Icon
                icon="lucide:list-checks"
                className="h-5 w-5 shrink-0 text-primary-strong"
                aria-hidden="true"
              />
              <span className="leading-snug">{t(`guides.${guide}.title`)}</span>
            </h2>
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
          <div className="h-1 bg-gray-100" aria-hidden="true">
            <div
              className="h-full bg-primary transition-[width] duration-300 ease-out"
              style={{ width: `${((index + 1) / total) * 100}%` }}
            />
          </div>
        </div>

        <div className="flex flex-col gap-5 overflow-y-auto overscroll-contain px-5 py-5 sm:grid sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-8 sm:px-7">
          <div {...swipe} className="relative mx-auto flex items-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={() => go(index - 1)}
              disabled={index === 0}
              aria-label={t('guides.common.back')}
              title={t('guides.common.back')}
              className={ROUND_BUTTON}
            >
              <Icon icon="lucide:chevron-left" className="h-5 w-5" />
            </button>
            <PhoneScreen
              guide={guide}
              index={index}
              className="w-[min(200px,calc((94vh-260px)*0.45))] sm:w-[min(250px,calc((94vh-190px)*0.45))]"
            />
            <button
              type="button"
              onClick={() => go(index + 1)}
              disabled={last}
              aria-label={t('guides.common.next')}
              title={t('guides.common.next')}
              className={ROUND_BUTTON}
            >
              <Icon icon="lucide:chevron-right" className="h-5 w-5" />
            </button>
          </div>

          <div className="flex min-w-0 flex-col">
            <div aria-live="polite" className="sm:min-h-[8.5rem]">
              <p className="text-xs font-semibold uppercase tracking-widest text-primary-strong">
                {t('guides.common.stepOf', { n: index + 1, total })}
              </p>
              <h3 className="mt-1.5 text-xl font-semibold leading-snug text-text-main">
                {t(`guides.${guide}.steps.s${index + 1}.title`)}
              </h3>
              <p className="mt-2 text-[15px] leading-relaxed text-text-secondary">
                {t(`guides.${guide}.steps.s${index + 1}.body`)}
              </p>
            </div>

            {phases.length > 0 && (
              <ol className="mt-6 hidden flex-col gap-1 border-t border-gray-100 pt-4 sm:flex">
                {phases.map((phase, i) => {
                  const done = i < currentPhaseAt;
                  const current = i === currentPhaseAt;
                  return (
                    <li key={phase.key}>
                      <button
                        type="button"
                        onClick={() => go(phase.start)}
                        className={`flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left text-sm transition hover:bg-surface-soft ${
                          current
                            ? 'font-semibold text-text-main'
                            : done
                              ? 'text-text-secondary'
                              : 'text-text-muted'
                        }`}
                      >
                        <span
                          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                            done
                              ? 'bg-primary text-white'
                              : current
                                ? 'bg-primary/15 text-primary-strong ring-2 ring-primary'
                                : 'bg-gray-100 text-text-muted'
                          }`}
                        >
                          {done ? <Icon icon="lucide:check" className="h-3.5 w-3.5" /> : i + 1}
                        </span>
                        {t(`guides.${guide}.phases.${phase.key}`)}
                      </button>
                    </li>
                  );
                })}
              </ol>
            )}

            <p className="mt-auto hidden pt-4 text-[11px] text-text-muted sm:block">
              {t('guides.common.swipeHint')}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-gray-100 px-5 py-3">
          <div className="hidden sm:block">
            <StepDots index={index} total={total} onGo={go} />
          </div>
          <div className="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-end">
            <button
              type="button"
              onClick={() => go(index - 1)}
              disabled={index === 0}
              className="inline-flex h-10 items-center gap-1 rounded-full border border-border-subtle px-4 text-sm font-semibold text-text-main transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon icon="lucide:chevron-left" className="h-4 w-4" />
              {t('guides.common.back')}
            </button>
            <button
              type="button"
              onClick={() => (last ? onClose() : go(index + 1))}
              className="inline-flex h-10 items-center gap-1 rounded-full bg-primary px-5 text-sm font-semibold text-white shadow-sm transition hover:bg-primary-strong"
            >
              {last ? t('guides.common.done') : t('guides.common.next')}
              <Icon icon={last ? 'lucide:check' : 'lucide:chevron-right'} className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

/** Button that opens the step-by-step guide popup. */
export function GuideStepperButton({
  guide,
  defaultOpen = false,
  className = '',
}: {
  guide: GuideKey;
  /** Open the popup on mount. */
  defaultOpen?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`inline-flex items-center gap-1.5 rounded-full border border-primary bg-primary px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-primary-strong ${className}`}
      >
        <Icon icon="lucide:list-checks" className="h-3.5 w-3.5" aria-hidden="true" />
        {t('guides.common.open')}
      </button>
      {open && <GuideStepperDialog guide={guide} onClose={() => setOpen(false)} />}
    </>
  );
}
