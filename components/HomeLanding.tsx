'use client';

import { VNEID_SIGNING_ENABLED } from '@/lib/branding/signingMethods';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import Header from './Header';
import Footer from './Footer';
import { SIGNING_METHODS_SECTION_ID, SigningMethodsSection } from './home/SigningMethodsSection';
import { ScrollCue } from './ScrollCue';
import { HeaderSteps } from './signing/HeaderSteps';
import { CasIdVideoGuide } from './signing/CasIdVideoGuide';
import { LANDING_GUIDE_VIDEO_EMBED_URL } from '@/lib/branding/signingMethods';
import { ButtonSpinner } from './signing/Spinners';
import { MAX_SIGN_UPLOAD_SIZE_MB } from './signing/constants';
import {
  forgetIdentityKey,
  getRecentSignatures,
  hasVerificationCode,
  isPendingSignature,
  type RecentSignature,
} from '@/lib/recentSignatures';
import {
  downloadSignedPdfBlob,
  signedFileName,
  triggerBlobDownload,
} from '@/lib/downloadSignedPdf';
import { getSignedPdf, saveSignedPdf } from '@/lib/signedPdfStore';
import { cleanupBrowserStorage, clearBrowserHistory } from '@/lib/browserHistory';
import { SESSION_KEYS, removeSessionItem, setSessionItem } from '@/lib/signingSessionStorage';
import { useInFlight } from '@/lib/useInFlight';
import { getPaymentDraft, updatePaymentDraft } from '@/lib/signingDraft';
import { checkDraftOrder } from '@/lib/vneid/draftOrderStatus';

const SUPPORTED_FILE_FORMATS = ['PDF'];
const HOME_STEP_KEYS = ['upload', 'place', 'sign', 'download'] as const;

/**
 * Ported from x-sign-web/src/features/home/HomePage.tsx. Adapted for the new
 * stateless architecture: the original called a separate `POST
 * /documents/upload` and navigated to `/request-signing/:documentId` on
 * success — there is no such separate upload step any more (upload +
 * placement + dispatch is a single request now), so a dropped/selected file
 * here is just validated locally and handed straight to the wizard view
 * (client-side, no network round-trip yet).
 *
 * Looking up a signing round and verifying an already-signed PDF both live
 * on `/verify`. A recent-signature chip opens that round's signed PDF in the
 * signing wizard (review mode) when the PDF is still obtainable, else falls
 * back to `/verify`.
 */
export function HomeLanding({
  onFileAccepted,
  onRecentOpened,
  onResumePending,
}: {
  onFileAccepted: (file: File) => void;
  onRecentOpened: (file: File, entry: RecentSignature) => void;
  /** A "Đang chờ ký" entry was clicked: its round is primed in sessionStorage
   * and the wizard resumes it (QR popup, polling, file from IndexedDB). */
  onResumePending: () => void;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const [dragCounter, setDragCounter] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [validating, setValidating] = useState(false);
  const signCardRef = useRef<HTMLDivElement>(null);

  // Reading `getRecentSignatures()` directly during render (or even as a
  // `useState` lazy initializer) would return `[]` on the server but the
  // real, populated list on the client's very first render -- a hydration
  // mismatch (React requires the client's first render to match the
  // server's exactly, not just "not crash"; `getRecentSignatures()` being
  // SSR-*safe*, i.e. non-throwing, doesn't make it SSR-*consistent*). A
  // mount effect defers this until after that first render/hydration is
  // already committed, matching the same pattern this codebase already
  // uses for `SigningWizard.tsx`'s own `existingSignatures`.
  const homeSteps = HOME_STEP_KEYS.map((key) => ({
    key,
    label:
      key === 'sign' && VNEID_SIGNING_ENABLED
        ? t('home.steps.sign.titleWithVneid')
        : t(`home.steps.${key}.title`),
  }));
  const [recentSignatures, setRecentSignatures] = useState<RecentSignature[]>([]);
  /** This tab's VNeID round left while buying credits (lib/signingDraft.ts):
   * shown first -- "Awaiting payment", or "Paid · continue signing" once its
   * order is paid (the payment is then kept, see checkDraftOrder); a click
   * goes back to it. */
  const [paymentDraft, setPaymentDraft] = useState<{ name: string; paid: boolean } | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRecentSignatures(getRecentSignatures());
    const draft = getPaymentDraft();
    if (draft) {
      setPaymentDraft({ name: draft.name, paid: false });
      void checkDraftOrder(draft.cccd).then((status) =>
        setPaymentDraft((current) => (current ? { ...current, paid: status === 'paid' } : current))
      );
    }
    // Housekeeping on every visit: drop entries past the 30-minute TTL, pending
    // rounds whose QR expired, expired download keys, and PDFs nothing
    // refers to any more (lib/browserHistory.ts).
    void cleanupBrowserStorage().then(() => setRecentSignatures(getRecentSignatures()));
  }, []);
  /** "Xoá lịch sử": first click asks, second one clears. */
  const [confirmingClear, setConfirmingClear] = useState(false);
  const handleClearHistory = async () => {
    await clearBrowserHistory();
    setConfirmingClear(false);
    setRecentDownloadError(null);
    setRecentSignatures([]);
    setPaymentDraft(null);
  };
  const [recentDownloadError, setRecentDownloadError] = useState<string | null>(null);
  const [downloadingCode, setDownloadingCode] = useState<string | null>(null);
  /** One signed-PDF fetch at a time from the recent list: each CAS download
   * spends one of an identityKey's ~5 uses, a double click must not spend two. */
  const recentLock = useInFlight();
  const [openingCode, setOpeningCode] = useState<string | null>(null);

  const handleFileSelected = (selected: File | null) => {
    if (!selected) return;
    const isPdfMime = selected.type === 'application/pdf';
    const isPdfExtension = selected.name.toLowerCase().endsWith('.pdf');
    if (!isPdfMime && !isPdfExtension) {
      setUploadError(t('upload.errorNotPdf'));
      return;
    }
    if (selected.size > MAX_SIGN_UPLOAD_SIZE_MB * 1024 * 1024) {
      setUploadError(t('upload.errorTooLarge', { maxMb: MAX_SIGN_UPLOAD_SIZE_MB }));
      return;
    }
    setUploadError(null);
    setValidating(true);
    onFileAccepted(selected);
  };

  /** The signed PDF of a recent round: the copy kept in this browser first
   * (no CAS download spent), else via identityKey -- then kept locally and
   * the key forgotten. Throws if neither is available. */
  const loadSignedPdf = async (entry: RecentSignature): Promise<Blob> => {
    const stored = await getSignedPdf(entry.code);
    if (stored) return stored;
    if (!entry.identityKey) throw new Error('no local copy and no download key');
    const blob = await downloadSignedPdfBlob(entry.identityKey);
    await saveSignedPdf(entry.code, blob);
    forgetIdentityKey(entry.code);
    return blob;
  };

  const handleDownloadRecent = async (entry: RecentSignature) => {
    if (!recentLock.start()) return;
    setDownloadingCode(entry.code);
    setRecentDownloadError(null);
    try {
      const blob = await loadSignedPdf(entry);
      triggerBlobDownload(blob, signedFileName(entry.name));
    } catch (err) {
      console.warn('[home] recent-signature download failed', err);
      setRecentDownloadError(t('home.recentSignatures.downloadError'));
    } finally {
      setDownloadingCode(null);
      recentLock.end();
    }
  };

  /** Open a recent round in the signing wizard. The signed PDF comes from
   * the browser-local copy saved when it was signed; failing that, from CAS
   * via identityKey while it's still valid (spends 1 of its ~5 downloads,
   * then saved locally so it's only spent once). With neither, fall back to
   * the round lookup on `/verify` as before. */
  const handleViewRecent = async (entry: RecentSignature) => {
    if (openingCode) return;
    if (isPendingSignature(entry)) {
      if (!entry.signRequestId) return;
      // Same keys SigningWizard persists a waiting round under -- its mount
      // effect then resumes it exactly like after a reload.
      setSessionItem(SESSION_KEYS.signRequestId, entry.signRequestId);
      setSessionItem(SESSION_KEYS.status, 'PENDING');
      setSessionItem(SESSION_KEYS.documentName, entry.name);
      if (entry.qrContent) setSessionItem(SESSION_KEYS.qrContent, entry.qrContent);
      else removeSessionItem(SESSION_KEYS.qrContent);
      // A VNeID round resumes on its waiting pane (no QR). The masked CCCD (citizen ID)
      // lives only in the tab that sent it, so it isn't shown here. A
      // business workflow resumes on its status pane; its signers' roles
      // live only in the tab that sent it too (the status lists CAS's own).
      if (entry.provider === 'VNEID') {
        setSessionItem(SESSION_KEYS.provider, 'VNEID');
        if (entry.issuer) setSessionItem(SESSION_KEYS.vneidIssuer, entry.issuer);
        else removeSessionItem(SESSION_KEYS.vneidIssuer);
      } else if (entry.provider === 'BUSINESS') {
        setSessionItem(SESSION_KEYS.provider, 'BUSINESS');
        removeSessionItem(SESSION_KEYS.vneidIssuer);
      } else {
        removeSessionItem(SESSION_KEYS.provider);
        removeSessionItem(SESSION_KEYS.vneidIssuer);
      }
      removeSessionItem(SESSION_KEYS.vneidCccd);
      removeSessionItem(SESSION_KEYS.vneidCert);
      removeSessionItem(SESSION_KEYS.qrExpiresAt);
      removeSessionItem(SESSION_KEYS.businessSigners);
      onResumePending();
      return;
    }
    if (!recentLock.start()) return;
    setOpeningCode(entry.code);
    setRecentDownloadError(null);
    try {
      // Expired keys are already dropped when the list is read.
      let blob: Blob | null = null;
      try {
        blob = await loadSignedPdf(entry);
      } catch (err) {
        console.warn('[home] recent-signature fetch failed', err);
      }
      if (blob) {
        onRecentOpened(new File([blob], entry.name, { type: 'application/pdf' }), entry);
        return;
      }
      if (hasVerificationCode(entry.code)) {
        router.push(`/verify/?code=${encodeURIComponent(entry.code)}`);
      } else {
        // No verification code to look up (business workflow): just say it.
        setRecentDownloadError(t('home.recentSignatures.downloadError'));
      }
    } finally {
      setOpeningCode(null);
      recentLock.end();
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-white text-text-main">
      <Header />

      <main className="flex-1 bg-white">
        {/* Hero -> recent sessions -> upload card. The 4-step row that used
            to sit between them is gone (the wizard's header already shows
            the steps), and the bottom padding keeps the floating ScrollCue
            ("Xem các phương thức ký") clear of the upload card. */}
        {/* Phones: hero -> upload card -> recent sessions (the upload is
            what the page is for); sm+: hero -> recent -> upload card. */}
        <div className="mx-auto flex max-w-6xl flex-col items-center gap-6 px-4 pb-10 pt-4 sm:gap-8 sm:px-6 sm:pb-16 sm:pt-6">
          <section className="w-full text-center">
            <h1 className="text-balance text-[28px] font-semibold leading-tight tracking-tight text-text-strong sm:text-5xl sm:leading-none">
              {t('home.title')}
            </h1>

            {/* The 4 signing steps, same compact indicator as the wizard's
                header (step 1 current: upload a PDF). */}
            <div className="mt-4 flex justify-center">
              <HeaderSteps steps={homeSteps} currentStepIndex={0} allLabelsFrom="md" />
            </div>
          </section>

          <div ref={signCardRef} className="order-2 w-full max-w-5xl sm:order-3">
            <div className="flex flex-col items-center justify-center gap-1.5 px-2 pb-3 sm:flex-row sm:gap-3 sm:px-4">
              <div className="text-center text-base font-semibold text-text-strong sm:text-lg">
                {t('home.signCard.title')}
              </div>
              <span className="shrink-0 whitespace-nowrap rounded-full bg-surface-soft px-2.5 py-0.5 font-mono text-[11px] text-text-muted sm:bg-transparent sm:px-0 sm:py-0 sm:text-xs">
                {t('home.signCard.badge')}
              </span>
            </div>

            <div
              className={`flex flex-col items-center justify-center gap-2.5 rounded-2xl border-2 border-dashed px-5 py-6 text-center transition sm:min-h-[220px] sm:px-6 sm:py-8 ${
                validating
                  ? 'cursor-not-allowed border-border-subtle bg-surface-soft opacity-60'
                  : dragCounter > 0
                    ? 'border-primary bg-surface-soft ring-2 ring-primary/30'
                    : 'border-primary/60 bg-surface-soft'
              }`}
              onDragEnter={(e) => {
                e.preventDefault();
                if (validating) return;
                setDragCounter((prev) => prev + 1);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (validating) return;
                e.dataTransfer.dropEffect = 'copy';
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                if (validating) return;
                setDragCounter((prev) => Math.max(0, prev - 1));
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (validating) return;
                setDragCounter(0);
                handleFileSelected(e.dataTransfer.files?.[0] ?? null);
              }}
            >
              <span className="flex text-primary-strong">
                <Icon icon="lucide:file-check-2" className="h-8 w-8" />
              </span>
              {/* Phones can't drag a file in: just "choose a PDF". */}
              <div className="text-lg font-semibold text-text-strong sm:hidden">
                {t('home.signCard.dropzoneTitleMobile')}
              </div>
              <div className="hidden text-xl font-semibold text-text-strong sm:block">
                {t('home.signCard.dropzoneTitle')}
              </div>
              <div className="hidden max-w-[320px] text-sm text-text-secondary sm:block">
                {t('home.signCard.dropzoneSubtitle')}
              </div>

              <label htmlFor="home-file-input">
                <button
                  type="button"
                  disabled={validating}
                  onClick={() => document.getElementById('home-file-input')?.click()}
                  className="inline-flex items-center gap-2 rounded-full bg-primary px-8 py-2.5 text-base font-semibold text-white shadow-sm shadow-primary/40 sm:px-6 sm:py-2 sm:text-sm transition-colors hover:bg-primary-strong disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {validating && <ButtonSpinner />}
                  {validating ? t('common.uploading') : t('common.upload')}
                </button>
              </label>
              {/* suppressHydrationWarning: mobile browsers (e.g. Chrome iOS
                  autofill's `__gcruniqueid`) add attributes to form fields
                  before React hydrates -- not our bug. */}
              <input
                suppressHydrationWarning
                id="home-file-input"
                type="file"
                accept="application/pdf"
                disabled={validating}
                onChange={(e) => handleFileSelected(e.target.files?.[0] ?? null)}
                className="sr-only"
              />

              <div className="font-mono text-[11px] text-text-muted">
                {t('home.instruction2', {
                  maxSize: MAX_SIGN_UPLOAD_SIZE_MB,
                  formats: SUPPORTED_FILE_FORMATS.join(', '),
                })}
              </div>
              <p className="inline-flex max-w-[300px] items-start justify-center gap-1.5 text-left text-[12px] leading-snug text-text-secondary sm:max-w-none sm:items-center sm:whitespace-nowrap sm:text-center">
                <Icon icon="lucide:info" className="mt-px h-3.5 w-3.5 shrink-0 sm:mt-0" />
                <span>
                  {VNEID_SIGNING_ENABLED
                    ? t('home.supportedSignatures.sign.summaryWithVneid')
                    : t('home.supportedSignatures.sign.summary')}
                </span>
              </p>
            </div>

            {uploadError && (
              <div className="mx-2 mt-2 rounded-md border border-error-border bg-error-bg px-3 py-2 text-sm text-error-text">
                {uploadError}
              </div>
            )}
            {VNEID_SIGNING_ENABLED && (
              <p className="mt-3 flex flex-col gap-2 text-center text-sm sm:flex-row sm:flex-wrap sm:items-center sm:justify-center sm:gap-x-5 sm:gap-y-2">
                {/* Phones: full-width rows, stacked; sm+: inline links on one line. */}
                <Link
                  href="/requests/"
                  className="flex w-full items-center gap-3 rounded-xl border border-border-subtle bg-white px-4 py-3 text-left font-semibold text-primary-strong hover:bg-surface-soft sm:inline-flex sm:w-auto sm:gap-1.5 sm:border-0 sm:bg-transparent sm:p-0 sm:hover:bg-transparent sm:hover:underline"
                >
                  <Icon icon="lucide:building-2" className="h-5 w-5 shrink-0 sm:h-4 sm:w-4" />
                  <span className="min-w-0 flex-1 sm:flex-none">
                    {t('business.review.homeLink')}
                  </span>
                  <Icon
                    icon="lucide:chevron-right"
                    className="h-4 w-4 shrink-0 text-text-muted sm:hidden"
                  />
                </Link>
                {/* The user guide opens in a new tab so the page being worked on stays put. */}
                <a
                  href="/userguide/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex w-full items-center gap-3 rounded-xl border border-border-subtle bg-white px-4 py-3 text-left font-semibold text-primary-strong hover:bg-surface-soft sm:inline-flex sm:w-auto sm:gap-1.5 sm:border-0 sm:bg-transparent sm:p-0 sm:hover:bg-transparent sm:hover:underline"
                >
                  <Icon icon="lucide:book-open" className="h-5 w-5 shrink-0 sm:h-4 sm:w-4" />
                  <span className="min-w-0 flex-1 sm:flex-none">{t('userGuidePage.link')}</span>
                  <Icon
                    icon="lucide:external-link"
                    className="h-4 w-4 shrink-0 text-text-muted sm:h-3.5 sm:w-3.5 sm:text-current"
                  />
                </a>
              </p>
            )}
          </div>

          {(recentSignatures.length > 0 || paymentDraft !== null) && (
            <section className="order-3 w-full rounded-2xl border border-border-subtle bg-white p-3 sm:order-2 sm:-mt-4 sm:border-0 sm:bg-transparent sm:p-0 sm:text-center">
              {/* Label, then (same row, wrapping below it on phones) where
                    these are kept and the way to clear them. */}
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 sm:justify-center">
                <div className="text-xs font-semibold uppercase tracking-wide text-text-muted">
                  {t('home.recentSignatures.title')}
                </div>
                <span aria-hidden="true" className="hidden text-[11px] text-text-muted sm:inline">
                  ·
                </span>
                {/* Where these live, for how long, and a way to wipe them
                      (shared computers) -- lib/browserHistory.ts. */}
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-text-muted sm:justify-center">
                  {confirmingClear ? (
                    <>
                      <span>{t('home.recentSignatures.clearConfirm')}</span>
                      <button
                        type="button"
                        onClick={() => void handleClearHistory()}
                        className="font-semibold text-error-text hover:underline"
                      >
                        {t('home.recentSignatures.clearConfirmYes')}
                      </button>
                      <span aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={() => setConfirmingClear(false)}
                        className="hover:text-text-main hover:underline"
                      >
                        {t('home.recentSignatures.clearConfirmNo')}
                      </button>
                    </>
                  ) : (
                    <>
                      <Icon icon="lucide:hard-drive" className="h-3 w-3" />
                      <span>{t('home.recentSignatures.storedNote')}</span>
                      <span aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={() => setConfirmingClear(true)}
                        className="font-medium text-text-secondary hover:text-error-text hover:underline"
                      >
                        {t('home.recentSignatures.clearHistory')}
                      </button>
                    </>
                  )}
                </div>
              </div>
              {/* Phones: one swipeable row instead of 5 stacked chips
                    pushing the upload card down; wraps centred from sm up. */}
              <div className="-mx-3 mt-2.5 flex gap-2 overflow-x-auto px-3 pb-1 sm:mx-0 sm:flex-wrap sm:justify-center sm:overflow-visible sm:px-0 sm:pb-0">
                {paymentDraft !== null && (
                  <div
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-white py-1.5 pl-3.5 pr-3.5 text-xs font-medium text-text-secondary shadow-sm ${
                      paymentDraft.paid ? 'border-emerald-200' : 'border-amber-200'
                    }`}
                  >
                    <button
                      type="button"
                      data-testid="home-payment-draft"
                      onClick={() => {
                        // Parked by "back to home": resuming it is this click's job.
                        updatePaymentDraft({ parked: false });
                        onResumePending();
                      }}
                      disabled={openingCode !== null}
                      title={`${paymentDraft.name} · ${t(
                        paymentDraft.paid
                          ? 'home.recentSignatures.paidContinue'
                          : 'home.recentSignatures.awaitingPayment'
                      )}`}
                      className="inline-flex items-center gap-1.5 text-primary-strong hover:underline disabled:cursor-wait"
                    >
                      <Icon
                        icon={paymentDraft.paid ? 'lucide:circle-check' : 'lucide:hourglass'}
                        className={`h-3.5 w-3.5 shrink-0 ${paymentDraft.paid ? 'text-emerald-600' : 'text-amber-600'}`}
                      />
                      <span className="max-w-[130px] truncate">{paymentDraft.name}</span>
                      <span className="shrink-0 rounded-full bg-red-50 px-1.5 py-px text-[10px] font-semibold text-red-600">
                        {t('vneid.recentBadge')}
                      </span>
                      <span
                        className={`shrink-0 whitespace-nowrap text-[11px] font-semibold ${
                          paymentDraft.paid ? 'text-emerald-700' : 'text-amber-700'
                        }`}
                      >
                        {t(
                          paymentDraft.paid
                            ? 'home.recentSignatures.paidContinue'
                            : 'home.recentSignatures.awaitingPayment'
                        )}
                      </span>
                    </button>
                  </div>
                )}
                {recentSignatures.map((entry) => {
                  // A round still waiting for the signer: clock + "Đang chờ
                  // ký", no download (nothing signed yet). Click resumes it.
                  const pending = isPendingSignature(entry);
                  return (
                    <div
                      key={entry.code}
                      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-white py-1.5 pl-3.5 text-xs font-medium text-text-secondary shadow-sm ${
                        pending ? 'border-amber-200 pr-3.5' : 'border-border-subtle pr-1.5'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => void handleViewRecent(entry)}
                        disabled={openingCode !== null}
                        aria-busy={openingCode === entry.code}
                        title={
                          pending
                            ? `${entry.name} · ${t('home.recentSignatures.pending')}`
                            : entry.name
                        }
                        className="inline-flex items-center gap-1.5 text-primary-strong hover:underline disabled:cursor-wait"
                      >
                        {openingCode === entry.code ? (
                          <ButtonSpinner />
                        ) : (
                          <Icon
                            icon={pending ? 'lucide:clock' : 'lucide:history'}
                            className={`h-3.5 w-3.5 shrink-0 ${pending ? 'text-amber-600' : ''}`}
                          />
                        )}
                        <span className="max-w-[130px] truncate">{entry.name}</span>
                        {entry.provider === 'VNEID' && (
                          <span className="shrink-0 rounded-full bg-red-50 px-1.5 py-px text-[10px] font-semibold text-red-600">
                            {t('vneid.recentBadge')}
                          </span>
                        )}
                        {entry.provider === 'BUSINESS' && (
                          <span className="shrink-0 rounded-full bg-surface-soft-strong px-1.5 py-px text-[10px] font-semibold text-primary-strong">
                            {t('business.recentBadge')}
                          </span>
                        )}
                        {pending && (
                          <span className="shrink-0 whitespace-nowrap text-[11px] font-semibold text-amber-700">
                            {t('home.recentSignatures.pending')}
                          </span>
                        )}
                      </button>
                      {!pending && (
                        <button
                          type="button"
                          onClick={() => handleDownloadRecent(entry)}
                          disabled={downloadingCode === entry.code}
                          aria-label={t('home.recentSignatures.downloadButton')}
                          title={t('home.recentSignatures.downloadButton')}
                          className="rounded-full p-1 text-text-muted hover:bg-surface-soft hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {downloadingCode === entry.code ? (
                            <ButtonSpinner />
                          ) : (
                            <Icon icon="lucide:download" className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              {recentDownloadError && (
                <p className="mt-1.5 text-[11px] text-error-text">{recentDownloadError}</p>
              )}
            </section>
          )}
        </div>
      </main>

      <SigningMethodsSection />
      <ScrollCue targetId={SIGNING_METHODS_SECTION_ID} label={t('scrollCue.landing')} />
      <div className="bg-[#F5FBF7]">
        <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6 sm:py-16">
          <CasIdVideoGuide className="" videoUrl={LANDING_GUIDE_VIDEO_EMBED_URL} />
        </div>
      </div>

      <Footer />
    </div>
  );
}
