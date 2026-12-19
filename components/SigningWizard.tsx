'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import Header from '@/components/Header';
import { HeaderSteps } from '@/components/signing/HeaderSteps';
import { PdfViewerToolbar } from '@/components/signing/PdfViewerToolbar';
import { WorkspacePane } from '@/components/signing/WorkspacePane';
import { ReviewSignedPane } from '@/components/signing/ReviewSignedPane';
import { QrSignDialog } from '@/components/signing/QrSignDialog';
import { SigningStatusPane } from '@/components/signing/SigningStatusPane';
import { SignFailedModal } from '@/components/signing/SignFailedModal';
import { SignMethodDialog, type SignMethod } from '@/components/signing/vneid/SignMethodDialog';
import {
  VneidSignerPanel,
  type VneidSubmitError,
  type VneidSubmitInput,
} from '@/components/signing/vneid/VneidSignerPanel';
import { VneidWaitingPane, type VneidAction } from '@/components/signing/vneid/VneidWaitingPane';
import { useCountdown } from '@/components/signing/vneid/useCountdown';
import { BusinessComposePanel } from '@/components/signing/business/BusinessComposePanel';
import { BusinessStatusPane } from '@/components/signing/business/BusinessStatusPane';
import { BusinessWorkflowDialog } from '@/components/signing/business/BusinessWorkflowDialog';
import type { TimelineStep, WorkflowAction } from '@/components/signing/business/WorkflowTimeline';
import { VNEID_SIGNING_ENABLED } from '@/lib/branding/signingMethods';
import {
  DEFAULT_TEMPLATE_KEY,
  ROLE_COLORS,
  buildStepsPayload,
  draftFromTemplate,
  parseStoredSigners,
  toStoredSigners,
  type ComposeDraft,
  type PlacedField,
  type StoredSigner,
} from '@/lib/business/workflows';
import { workflowOutcome } from '@/lib/business/workflowStatus';
import {
  certSummary,
  formatCountdown,
  maskCccd,
  parseCertSummary,
  postJson,
  vneidErrorKey,
  remoteSignErrorKey,
  remoteSignOutcome,
  vneidFetch,
  type RemoteSignState,
  type VneidCertSummary,
} from '@/lib/vneid/client';
import { SigningCard } from '@/components/signing/SigningCard';
import { SigningStepHeader } from '@/components/signing/SigningStepHeader';
import { ButtonSpinner, InlineSpinner } from '@/components/signing/Spinners';
import { MAX_SIGN_UPLOAD_SIZE_MB, formatFileSize } from '@/components/signing/constants';
import SignaturePlacement, {
  fieldOrdinals,
  type SignaturePlacementHandle,
} from '@/components/SignaturePlacement';
import {
  SignerConfigPanel,
  isCasSignerConfigValid,
  type CasSignerConfigValue,
} from '@/components/SignerConfigPanel';
import { DownloadReminderModal } from '@/components/DownloadReminderModal';
import { SignRequestErrorModal } from '@/components/SignRequestErrorModal';
import { VerificationPopup } from '@/components/VerificationPopup';
import { SigningRoundResult } from '@/components/SigningRoundResult';
import { SignatureHistorySidebar } from '@/components/SignatureHistorySidebar';
import { SignatureField, type SignatureFieldProps } from '@/lib/domain/SignatureField';
import { parseJsonSafely } from '@/lib/http';
import {
  addRecentSignature,
  getRecentSignatures,
  forgetIdentityKey,
  hasVerificationCode,
  pendingCode,
  removeRecentSignature,
  replaceRecentSignature,
  signedLocalCode,
  updateRecentSignature,
  type RecentSignature,
} from '@/lib/recentSignatures';
import { clearActiveSession, getActiveSession, setActiveSession } from '@/lib/activeSession';
import {
  downloadSignedPdfBlob as fetchSignedPdfBytes,
  signedFileName,
  triggerBlobDownload,
} from '@/lib/downloadSignedPdf';
import { deleteSignedPdf, getSignedPdf, saveSignedPdf } from '@/lib/signedPdfStore';
import {
  clearPaymentDraft,
  getPaymentDraft,
  newDraftPdfCode,
  savePaymentDraft,
  updatePaymentDraft,
} from '@/lib/signingDraft';
import { pruneStoredPdfs } from '@/lib/browserHistory';
import {
  SESSION_KEYS,
  getSessionItem,
  removeSessionItem,
  setSessionItem,
} from '@/lib/signingSessionStorage';
import { lookupSigningRound } from '@/lib/signingRoundLookup';
import { usePollBudget } from '@/lib/polling';
import { useInFlight } from '@/lib/useInFlight';
import { PollStatusNotice } from '@/components/signing/PollStatusNotice';
import type { CreditPricing, SigningRoundDetail, WorkflowView } from '@/lib/cas/CasProvider';
import type { VerificationResult } from '@/lib/verification/verifyPdfSignatures';

/** /api/sign/status polling interval on the scan step. */
const STATUS_POLL_MS = 4000;

/**
 * Signing wizard — UI/UX ported from x-sign-web (IntentSigningPage +
 * UploadWithPlacementStep + QrStep + DoneStep + DownloadReminderModal),
 * adapted to the new stateless single-request flow: no separate "create
 * intent" / "request permission" step, no IDKIT auto-fill, no
 * continue-signing / signature-history-sidebar (all out of scope for v1).
 *
 * `initialFile` seeds the placement step directly with a file the user
 * already dropped on the home page (HomeLanding) — no separate upload
 * round-trip exists in this architecture, so this is a plain prop, not a
 * navigation/documentId handoff.
 *
 * `initialReview` (with `initialFile` = that round's signed PDF) opens a
 * home-page "phiên ký gần nhất" entry in review mode: same 3-pane layout,
 * but read-only -- the right pane shows the signing details plus "Tải tài
 * liệu về" / "Ký tiếp" instead of the signer form ("Ký tiếp" drops into
 * normal placement on that same signed file).
 */

type Step = 'upload' | 'scan' | 'done';

/** The 4 steps the home page shows (same i18n keys, so they always match):
 * upload -> place the signature -> scan the QR -> get the signed PDF. The
 * internal `Step` stays 3-valued; the 'upload' step is shown as step 1
 * until a file is loaded, then as step 2 (placement). */
const DISPLAY_STEP_KEYS = ['upload', 'place', 'sign', 'download'] as const;

/**
 * Placement step layout: 3 panes (signature history / PDF / signer info).
 * At `lg` and up they fill a fixed, viewport-sized row and each pane
 * scrolls on its own (`WorkspacePane`), so the wheel only moves the pane
 * under the pointer -- an explicit product decision that replaced the
 * earlier "one single page scroll" sticky-column layout. Below `lg` the
 * panes stack and the page keeps a single ordinary scroll.
 */

// This tab's round lives in sessionStorage (lib/signingSessionStorage.ts):
// survives F5, not a new tab. `activeSession` is managed separately.
const LS_KEYS = {
  signRequestId: SESSION_KEYS.signRequestId,
  status: SESSION_KEYS.status,
  identityKey: SESSION_KEYS.identityKey,
  identityKeyExpiresAt: SESSION_KEYS.identityKeyExpiresAt,
  orgIdSigned: SESSION_KEYS.orgIdSigned,
  documentName: SESSION_KEYS.documentName,
  createdAt: SESSION_KEYS.createdAt,
  qrContent: SESSION_KEYS.qrContent,
  provider: SESSION_KEYS.provider,
  vneidCccd: SESSION_KEYS.vneidCccd,
  vneidIssuer: SESSION_KEYS.vneidIssuer,
  vneidCert: SESSION_KEYS.vneidCert,
  qrExpiresAt: SESSION_KEYS.qrExpiresAt,
  businessSigners: SESSION_KEYS.businessSigners,
} as const;

const TERMINAL_STATUSES = new Set(['SIGNED', 'REJECTED', 'FAILED', 'EXPIRED']);
const NO_FIELDS: SignatureFieldProps[] = [];

/** Terminal means "nothing left to resume" — clear immediately so a reload
 * (or just staying on the page) can start a fresh signing session right
 * away, per explicit product requirement. */
/** DevTools-console summary of every signature that did not verify as
 * SIGNED_VALID (the technical detail is in the server log). `console.warn`,
 * not `console.error`, so it never triggers Next's dev error overlay. */
function logSignatureProblems(signatures: VerificationResult[]) {
  for (const sig of signatures) {
    if (sig.status === 'SIGNED_VALID') continue;
    console.warn(`[verify] signature #${sig.position ?? '?'}: ${sig.status} -- ${sig.message}`, sig);
  }
}

function clearPersistedSession() {
  for (const key of Object.values(LS_KEYS)) removeSessionItem(key);
}

/** Forgets this tab's VNeID payment draft (lib/signingDraft.ts) and its PDF. */
function discardPaymentDraft() {
  const draft = getPaymentDraft();
  clearPaymentDraft();
  if (draft) void deleteSignedPdf(draft.pdfCode);
}

/** Boxes read back from browser storage: anything malformed is dropped
 * (same checks the server applies), never trusted as-is. */
function validStoredFields(fields: unknown): SignatureFieldProps[] {
  if (!Array.isArray(fields)) return [];
  return fields.filter((field): field is SignatureFieldProps => {
    try {
      SignatureField.create(field as SignatureFieldProps);
      return true;
    } catch {
      return false;
    }
  });
}

/** A round ended without a signature: it leaves the recent list (explicit
 * product decision), but stays on screen -- and across a reload -- as the
 * active failed session, its original file kept under the same code. */
function rememberFailedRound(signRequestId: string | null, status: string, name: string) {
  if (!signRequestId) return;
  const code = pendingCode(signRequestId);
  const signatureFields = getRecentSignatures().find((e) => e.code === code)?.signatureFields;
  removeRecentSignature(code);
  setActiveSession({ kind: 'failed', code, name, status, signatureFields });
  pruneStoredPdfs();
}

/** On reaching SIGNED specifically, everything about *this* round is done
 * except `identityKey`/`identityKeyExpiresAt`/`documentName` — kept a little
 * longer, on purpose, so "Tiếp tục ký" (continue signing) still works even
 * after a reload, up until identityKey's own ~1-day CAS expiry (or until a
 * new round actually consumes it — see handleContinueSigning). */
function clearRoundKeepPendingIdentity() {
  removeSessionItem(LS_KEYS.signRequestId);
  removeSessionItem(LS_KEYS.status);
  removeSessionItem(LS_KEYS.orgIdSigned);
  removeSessionItem(LS_KEYS.createdAt);
  removeSessionItem(LS_KEYS.qrContent);
  removeSessionItem(LS_KEYS.provider);
  removeSessionItem(LS_KEYS.vneidCccd);
  removeSessionItem(LS_KEYS.vneidIssuer);
  removeSessionItem(LS_KEYS.vneidCert);
  removeSessionItem(LS_KEYS.qrExpiresAt);
  removeSessionItem(LS_KEYS.businessSigners);
}

/**
 * Measures one element's rendered height via ResizeObserver, reporting it
 * through `setHeight`. Used for the sticky-header height below.
 */
function useHeightObserver(setHeight: (height: number) => void) {
  const observerRef = useRef<ResizeObserver | null>(null);
  const report = useHeightReporter(setHeight);
  return useCallback(
    (el: HTMLDivElement | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      if (!el) return;
      const observer = new ResizeObserver((entries) => {
        const height = entries[0]?.contentRect.height;
        if (height) report(Math.round(height));
      });
      observer.observe(el);
      observerRef.current = observer;
    },
    [report]
  );
}

/**
 * Shared hysteresis gate: reports only past a small band (>2px), not on
 * every callback -- real GPU-rendered browsers can report a sub-pixel-
 * different height from one reflow to the next for the exact same content,
 * and re-rendering on that noise is pointless.
 */
function useHeightReporter(setHeight: (height: number) => void) {
  const lastReportedRef = useRef<number | null>(null);
  return useCallback(
    (rounded: number) => {
      if (
        lastReportedRef.current !== null &&
        Math.abs(rounded - lastReportedRef.current) <= 2
      ) {
        return;
      }
      lastReportedRef.current = rounded;
      setHeight(rounded);
    },
    [setHeight]
  );
}

const DEFAULT_SIGNER_CONFIG: CasSignerConfigValue = {
  signType: null,
  identificationNumber: '',
  taxCode: '',
  organizationName: '',
  representativeName: '',
};

export function SigningWizard({
  initialFile = null,
  initialReview = null,
  onBackToHome,
}: {
  initialFile?: File | null;
  initialReview?: RecentSignature | null;
  onBackToHome?: () => void;
}) {
  const { t, i18n } = useTranslation();

  const [step, setStep] = useState<Step>('upload');
  const [file, setFile] = useState<File | null>(initialFile);
  /** The "Quét QR" popup over the workspace while a round is pending --
   * closing it keeps the round (and polling) going; see QrSignDialog. */
  const [qrDialogOpen, setQrDialogOpen] = useState(false);
  /** "Yêu cầu ký đã bị từ chối" (/expired/failed) popup -- only when the
   * result arrives while the user is here, not when restoring after F5. */
  const [failedNoticeOpen, setFailedNoticeOpen] = useState(false);
  /** Set while viewing an already-signed recent round (see `initialReview`). */
  const [review, setReview] = useState<RecentSignature | null>(initialReview);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragCounter, setDragCounter] = useState(0);
  const [signerConfig, setSignerConfig] = useState<CasSignerConfigValue>(DEFAULT_SIGNER_CONFIG);
  const [signatureFields, setSignatureFields] = useState<SignatureFieldProps[]>([]);

  // The signer details (signer config + "Ký") in the right pane follow
  // whether the document currently has any signature field: they appear
  // with the first one and give way to a hint once the last one is removed.
  // Each time fields go from none to some, the signer-config box is
  // highlighted again as the next step. Tracked during render (not in an
  // effect) so the highlight lands in the same paint as the field.
  const hasSignatureFields = signatureFields.length > 0;
  const [hadSignatureFields, setHadSignatureFields] = useState(false);
  const [signerConfigJustRevealed, setSignerConfigJustRevealed] = useState(false);
  if (hasSignatureFields !== hadSignatureFields) {
    setHadSignatureFields(hasSignatureFields);
    setSignerConfigJustRevealed(hasSignatureFields);
  }
  useEffect(() => {
    if (!signerConfigJustRevealed) return;
    const id = window.setTimeout(() => setSignerConfigJustRevealed(false), 6000);
    return () => window.clearTimeout(id);
  }, [signerConfigJustRevealed]);

  // Real measured height of the sticky header block (site header + PDF
  // toolbar row) -- sizes the placement workspace (viewport minus this) on
  // wide screens, and offsets page jumps on phones.
  const [stickyOffset, setStickyOffset] = useState(0);
  const registerStickyHeaderRef = useHeightObserver(setStickyOffset);

  // Phones: the strip at the bottom of the window that the floating action
  // bar covers (its height + its `bottom-5` gap). The PDF area gets that much
  // room under it, so the end of the last page can scroll clear of the bar,
  // and SignaturePlacement gets it as `bottomInset`, so a box dragged down
  // keeps auto-scrolling until it clears the bar instead of ending under it.
  // Kept while a sheet or popup hides the bar: the room coming and going
  // would shift a page scrolled to its end (and the box just placed there).
  const [bottomBarInset, setBottomBarInset] = useState(0);
  const bottomBarObserverRef = useRef<ResizeObserver | null>(null);
  const registerBottomBarRef = useCallback((el: HTMLDivElement | null) => {
    bottomBarObserverRef.current?.disconnect();
    bottomBarObserverRef.current = null;
    if (!el) return;
    const measure = () => {
      // Hidden (`lg:hidden`) measures 0 tall: it covers nothing.
      const covered = el.offsetHeight ? window.innerHeight - el.getBoundingClientRect().top : 0;
      setBottomBarInset(Math.max(0, Math.round(covered)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    bottomBarObserverRef.current = observer;
  }, []);

  // Each step starts at the top of the page. Without this the browser keeps
  // the scroll position from the previous step -- e.g. scrolled down past
  // the PDF preview to reach "Ký" in step 1 -- which on the shorter scan
  // step lands right on the video guide below the QR card.
  const previousStepRef = useRef(step);
  useEffect(() => {
    if (previousStepRef.current === step) return;
    previousStepRef.current = step;
    window.scrollTo({ top: 0 });
  }, [step]);

  // Mirrors Tailwind's default `lg` breakpoint (min-width: 1024px) in JS:
  // only at lg+ does the PDF pane scroll on its own (so it's handed to
  // SignaturePlacement as `scrollRoot`), and the "Lịch sử ký" toggle is
  // centered over the history pane.
  const [isLgUp, setIsLgUp] = useState(() =>
    typeof window === 'undefined' ? false : window.matchMedia('(min-width: 1024px)').matches
  );
  useEffect(() => {
    const mql = window.matchMedia('(min-width: 1024px)');
    const handleChange = (event: MediaQueryListEvent) => setIsLgUp(event.matches);
    mql.addEventListener('change', handleChange);
    return () => mql.removeEventListener('change', handleChange);
  }, []);
  // The PDF pane's scrolling body (WorkspacePane's `bodyRef`), as state so
  // SignaturePlacement re-binds its scroll listeners once it exists.
  const [pdfScrollEl, setPdfScrollEl] = useState<HTMLDivElement | null>(null);

  // `SignaturePlacement`'s page/zoom controls now render up here (in the
  // toolbar row below the header) instead of inside that component, so its
  // display state is mirrored up via these callbacks and its actions
  // (zoom/add-field/go-to-page) are invoked through an imperative ref --
  // see SignaturePlacement.tsx's own comment for why a plain controlled-prop
  // API doesn't fit (scrollToPage/addFieldToPage depend on internal refs).
  const signaturePlacementRef = useRef<SignaturePlacementHandle>(null);

  const [placementVisiblePage, setPlacementVisiblePage] = useState(1);
  const [placementPageCount, setPlacementPageCount] = useState<number | null>(null);
  /** Pages the PDF turns by itself (page -> 90/180/270), typical of scans:
   * the signed copy can land boxes off from where they were placed. */
  const [pageRotations, setPageRotations] = useState<Record<number, number>>({});
  const [placementZoomFactor, setPlacementZoomFactor] = useState(1);
  const [placementCanAddField, setPlacementCanAddField] = useState(false);

  const [signRequestId, setSignRequestId] = useState<string | null>(null);
  const [qrContent, setQrContent] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [orgIdSigned, setOrgIdSigned] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** One sign request at a time (Sign, Send signing request, Submit workflow, Try again): no double submit. */
  const submitLock = useInFlight();
  /** One "Send again" / business action at a time. */
  const actionLock = useInFlight();
  /** One signed-PDF download at a time (Download, Continue signing): each spends
   * one of the identityKey's ~5 CAS downloads. */
  const downloadLock = useInFlight();
  const [copied, setCopied] = useState(false);

  // --- VNeID (personal) -------------------------------------------------
  /** How this document is signed: chosen in SignMethodDialog once a
   * PDF is loaded; null = not chosen yet (the dialog shows). Only asked
   * when VNeID signing is switched on -- otherwise always Cas ID. */
  const [signMethod, setSignMethod] = useState<SignMethod | null>(
    VNEID_SIGNING_ENABLED ? null : 'CASID'
  );
  /** "Change signing method" reopened the dialog. */
  const [methodDialogOpen, setMethodDialogOpen] = useState(false);
  /** VND per VNeID credit (from /api/vneid/credits/pricing). */
  const [vneidPricing, setVneidPricing] = useState<CreditPricing | null>(null);
  /** A VNeID round restored from its payment draft (reload while buying
   * credits): the CCCD to fill in again, and whether to reopen the dialog. */
  const [vneidRestore, setVneidRestore] = useState<{ cccd: string; paymentOpen: boolean } | null>(
    null
  );
  /** The file the stored payment draft was saved for (a new file drops it). */
  const draftFileRef = useRef<File | null>(null);
  /** True until the mount effect has decided whether to restore a draft:
   * the sync effect below must not drop it before the PDF is read back. */
  const draftRestoringRef = useRef(true);
  /** The round on screen was sent to VNeID (no QR: VneidWaitingPane), or
   * is a business workflow (BusinessStatusPane + its popup). */
  const [roundProvider, setRoundProvider] = useState<'VNEID' | 'BUSINESS' | null>(null);
  const [remoteSign, setRemoteSign] = useState<RemoteSignState | null>(null);
  const [vneidMaskedCccd, setVneidMaskedCccd] = useState<string | null>(null);
  /** The certificate signing the VNeID round on screen (waiting pane). */
  const [vneidCert, setVneidCert] = useState<VneidCertSummary | null>(null);
  /** remoteSign.errorCode of a VNeID round that ended without a signature. */
  const [vneidErrorCode, setVneidErrorCode] = useState<string | null>(null);
  const [vneidAction, setVneidAction] = useState<VneidAction | null>(null);
  const [vneidActionError, setVneidActionError] = useState<string | null>(null);
  /** Bumped to re-poll right away (the VNeID countdown reached 0). */
  const [pollNonce, setPollNonce] = useState(0);
  /** "Refresh status" clicked: one read is on its way. */
  const [pollRefreshing, setPollRefreshing] = useState(false);
  /** The last VNeID submit, for "Try again" in SignRequestErrorModal. */
  const lastVneidSubmitRef = useRef<VneidSubmitInput | null>(null);

  // --- Business workflow via VNeID --------------------------------------
  /** Template, signers in order, their CCCD (citizen ID) / email -- kept in memory only. */
  const [businessDraft, setBusinessDraft] = useState<ComposeDraft>(() => draftFromTemplate(DEFAULT_TEMPLATE_KEY));
  /** The signer the toolbar's "Add signature position" adds boxes for. */
  const [activeSignerId, setActiveSignerId] = useState<string | null>('s1');
  /** The submitted round's signers (order/roles/methods), for colors after
   * submitting and after a reload (the draft itself isn't stored). */
  const [roundSigners, setRoundSigners] = useState<StoredSigner[] | null>(null);
  const [workflow, setWorkflow] = useState<WorkflowView | null>(null);
  /** Deadline of the business's confirm QR (`qrContent`). */
  const [qrExpiresAt, setQrExpiresAt] = useState<string | null>(null);
  const [businessDialogOpen, setBusinessDialogOpen] = useState(false);
  const [businessAction, setBusinessAction] = useState<WorkflowAction | null>(null);
  /** i18n keys: the last action's success note / error. */
  const [businessNotice, setBusinessNotice] = useState<string | null>(null);
  const [businessError, setBusinessError] = useState<string | null>(null);

  // Signed PDF is fetched from CAS via identityKey EXACTLY ONCE (it has a
  // hard ~5-use budget) and kept only as an in-memory blob URL — both the
  // inline preview and the download button reuse this same blob, never
  // re-hitting /api/sign/download.
  const [signedPdfUrl, setSignedPdfUrl] = useState<string | null>(null);
  const [fetchingSignedPdf, setFetchingSignedPdf] = useState(false);
  const [signedPdfError, setSignedPdfError] = useState<string | null>(null);
  const [showDownloadReminder, setShowDownloadReminder] = useState(false);
  const signedPdfUrlRef = useRef<string | null>(null);

  // "Xem xác minh" popup state -- was `window.open('/verify/${orgIdSigned}')`
  // (a now-removed route); shows the same lookup in place instead.
  type VerifyPopupState =
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'result'; data: SigningRoundDetail };
  const [verifyPopup, setVerifyPopup] = useState<VerifyPopupState | null>(null);
  const handleViewVerification = useCallback(async () => {
    if (!orgIdSigned) return;
    setVerifyPopup({ kind: 'loading' });
    const result = await lookupSigningRound(orgIdSigned);
    setVerifyPopup(
      result.ok
        ? { kind: 'result', data: result.data }
        : { kind: 'error', message: result.message || t('signingRound.notFound') }
    );
  }, [orgIdSigned, t]);

  /** "View details" on one step of a signed business workflow. */
  const handleViewSigningRound = useCallback(
    async (code: string) => {
      setVerifyPopup({ kind: 'loading' });
      const result = await lookupSigningRound(code);
      setVerifyPopup(
        result.ok
          ? { kind: 'result', data: result.data }
          : { kind: 'error', message: result.message || t('signingRound.notFound') }
      );
    },
    [t]
  );

  // Auto-detect signature(s) already in the uploaded file — silent, courtesy
  // check only; it never gates the main placement/sign flow (matches
  // x-sign-web's behavior exactly). See the effect below.
  const [existingSignatures, setExistingSignatures] = useState<VerificationResult[]>([]);
  /** True while the silent existing-signature check below is in flight, so
   * the left pane can show a "verifying" spinner instead of nothing. */
  const [checkingSignatures, setCheckingSignatures] = useState(false);

  // A round that ended without a signature (rejected/expired/failed) stays on
  // step 3 -- "Nhận tệp PDF đã ký" was never reached.
  const signFailed = step === 'done' && status !== 'SIGNED';
  const currentStepIndex =
    (step === 'done' && !signFailed) || review ? 3 : step === 'scan' || signFailed ? 2 : file ? 1 : 0;
  const steps = useMemo(
    () =>
      DISPLAY_STEP_KEYS.map((key) => ({
        key,
        // VNeID has no QR: step 3 is confirming in the VNeID app.
        label:
          key === 'sign' && signMethod === 'VNEID'
            ? t('vneid.stepSign')
            : key === 'sign' && signMethod === 'BUSINESS'
              ? t('business.stepSign')
              : t(`home.steps.${key}.title`),
      })),
    [t, signMethod]
  );
  const progressLabel = t('steps.progressLabel', {
    current: currentStepIndex + 1,
    total: steps.length,
  });

  // Resume an IN-PROGRESS session from this tab's sessionStorage on mount. A terminal
  // session is never resumed this way any more — it gets cleared the moment
  // it becomes terminal (see the polling effect below), so there is nothing
  // left to resume; reloading after that just starts fresh — EXCEPT a
  // still-unexpired identityKey from a just-finished SIGNED round, which is
  // kept specifically so "Tiếp tục ký"/"Tải lại" work even after a reload.
  useEffect(() => {
    const savedId = getSessionItem(LS_KEYS.signRequestId);
    const savedStatus = getSessionItem(LS_KEYS.status);
    // Deliberate one-time resume from sessionStorage (browser-only) after mount
    // — a lazy useState initializer would run during SSR too and mismatch on
    // hydration, so a mount effect is the correct pattern here.
    if (savedId && savedStatus && !TERMINAL_STATUSES.has(savedStatus)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSignRequestId(savedId);
      setStep('scan');
      const savedProvider = getSessionItem(LS_KEYS.provider);
      if (savedProvider === 'VNEID') {
        // Sent to the VNeID app: no QR -- the waiting pane comes back.
        setRoundProvider('VNEID');
        setSignMethod('VNEID');
        setVneidMaskedCccd(getSessionItem(LS_KEYS.vneidCccd));
        setVneidCert(parseCertSummary(getSessionItem(LS_KEYS.vneidCert)));
      } else if (savedProvider === 'BUSINESS') {
        // A business workflow: its status pane, and the popup (the confirm
        // QR while the business hasn't confirmed yet).
        setRoundProvider('BUSINESS');
        setSignMethod('BUSINESS');
        setQrContent(getSessionItem(LS_KEYS.qrContent));
        setQrExpiresAt(getSessionItem(LS_KEYS.qrExpiresAt));
        setRoundSigners(parseStoredSigners(getSessionItem(LS_KEYS.businessSigners)));
        setBusinessDialogOpen(true);
      } else {
        setQrContent(getSessionItem(LS_KEYS.qrContent));
        setQrDialogOpen(true);
      }
      // The document itself (kept in IndexedDB at submit) so the locked
      // workspace behind the QR popup still shows it after a reload.
      const savedName = getSessionItem(LS_KEYS.documentName) || 'document.pdf';
      // ...and the boxes that were sent, from the round's recent-list entry.
      setSignatureFields(
        validStoredFields(
          getRecentSignatures().find((e) => e.code === pendingCode(savedId))?.signatureFields
        )
      );
      void getSignedPdf(pendingCode(savedId)).then((blob) => {
        if (blob) setFile(new File([blob], savedName, { type: 'application/pdf' }));
      });
      // A payment draft (if any) is kept: still resumable from the home page.
      draftRestoringRef.current = false;
      return;
    }

    // Reload while buying VNeID credits (no signing request yet): the
    // document, its boxes and the CCCD come back, and the payment dialog
    // reopens on the order still waiting (lib/signingDraft.ts). A parked
    // draft ("back to home") waits for its chip on the home page, which
    // unparks it before opening the wizard.
    const stored = initialFile || initialReview ? null : getPaymentDraft();
    const draft = stored && !stored.parked ? stored : null;
    if (draft) {
      void getSignedPdf(draft.pdfCode).then((blob) => {
        draftRestoringRef.current = false;
        if (!blob) {
          clearPaymentDraft();
          return;
        }
        const restored = new File([blob], draft.name, { type: 'application/pdf' });
        draftFileRef.current = restored;
        setFile(restored);
        setSignatureFields(validStoredFields(draft.signatureFields));
        setSignMethod('VNEID');
        setVneidRestore({ cccd: draft.cccd, paymentOpen: draft.paymentOpen });
      });
      return;
    }
    draftRestoringRef.current = false;

    // A recent round opened from the home page is now the session on
    // screen (F5 reopens it). A plain file from the home page starts fresh.
    if (initialReview) {
      setActiveSession({ kind: 'signed', code: initialReview.code, name: initialReview.name });
      return;
    }
    if (initialFile) return;

    // Reload while a result was on screen: reopen that same session.
    const active = getActiveSession();
    if (active) {
      void getSignedPdf(active.code).then((blob) => {
        if (!blob) {
          clearActiveSession();
          return;
        }
        setFile(new File([blob], active.name, { type: 'application/pdf' }));
        if (active.kind === 'signed') {
          const entry = getRecentSignatures().find((e) => e.code === active.code);
          setReview(
            entry ?? { code: active.code, name: active.name, signedAt: new Date().toISOString() }
          );
        } else {
          setStatus(active.status ?? 'FAILED');
          setSignatureFields(validStoredFields(active.signatureFields));
          setStep('done');
        }
      });
      return;
    }

    const savedIdentityKey = getSessionItem(LS_KEYS.identityKey);
    const savedExpiresAt = getSessionItem(LS_KEYS.identityKeyExpiresAt);
    // Deliberately does NOT auto-fetch the signed PDF here — that would spend
    // one of identityKey's ~5 CAS uses on every single reload. Only the
    // buttons show; a fetch happens only once the user actually clicks one.
    if (savedIdentityKey && savedExpiresAt && new Date(savedExpiresAt).getTime() > Date.now()) {
      setStatus('SIGNED');
      setStep('done');
    }
  }, [initialFile, initialReview]);

  // While its own file is on screen for VNeID the payment draft follows the
  // boxes. That round sent, its file removed or switched to another method:
  // the draft is done. Another file / round on screen (or back to home) just
  // leaves it -- it stays resumable from the home page until its TTL.
  useEffect(() => {
    if (draftRestoringRef.current) return;
    const draftFile = draftFileRef.current;
    if (!draftFile) return;
    const stillPreparing =
      file === draftFile &&
      signMethod === 'VNEID' &&
      step === 'upload' &&
      !review &&
      !signRequestId;
    if (stillPreparing) {
      updatePaymentDraft({ signatureFields });
      return;
    }
    draftFileRef.current = null;
    if (file === draftFile || file === null) discardPaymentDraft();
  }, [file, signMethod, step, review, signRequestId, signatureFields]);

  /** The VNeID panel's payment dialog opened / closed, or its CCCD changed:
   * opening it saves the draft (the PDF once per file), so a reload while
   * waiting for the payment comes back here. */
  const handleVneidDraftChange = useCallback(
    ({ cccd, paymentOpen }: { cccd: string; paymentOpen: boolean }) => {
      const completeCccd = /^\d{12}$/.test(cccd) ? cccd : null;
      const existing = getPaymentDraft();
      if (existing && file && draftFileRef.current === file) {
        updatePaymentDraft({ paymentOpen, signatureFields, ...(completeCccd ? { cccd: completeCccd } : {}) });
        return;
      }
      if (!paymentOpen || !file || !completeCccd) return;
      discardPaymentDraft();
      const pdfCode = newDraftPdfCode();
      draftFileRef.current = file;
      void saveSignedPdf(pdfCode, file);
      savePaymentDraft({ pdfCode, name: file.name, signatureFields, cccd: completeCccd, paymentOpen });
    },
    [file, signatureFields]
  );

  // Revoke the blob URL when it changes or the component unmounts.
  useEffect(() => {
    signedPdfUrlRef.current = signedPdfUrl;
  }, [signedPdfUrl]);
  useEffect(() => {
    return () => {
      if (signedPdfUrlRef.current) URL.revokeObjectURL(signedPdfUrlRef.current);
    };
  }, []);

  // Silently check the uploaded file for signature(s) it already carries, so
  // the sidebar can surface them without ever blocking or delaying the
  // placement/sign flow. Only relevant on the upload/placement step — reset
  // as soon as the file changes or the wizard moves past it.
  useEffect(() => {
    if (!file) {
      // Reset is intentionally synchronous: this effect exists specifically
      // to keep existingSignatures in sync with file/step, so there is no
      // "external system" to defer to here.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExistingSignatures([]);
      setCheckingSignatures(false);
      return;
    }

    let cancelled = false;
    (async () => {
      setCheckingSignatures(true);
      try {
        const form = new FormData();
        form.append('file', file);
        const res = await fetch('/api/verify/upload', { method: 'POST', body: form });
        if (cancelled) return;
        if (!res.ok) {
          // Still silent on screen, but visible in DevTools for debugging.
          console.warn('[verify] verification request failed', res.status, await parseJsonSafely(res).catch(() => null));
          return;
        }
        const data = await parseJsonSafely(res);
        if (cancelled) return;
        const signatures: VerificationResult[] = Array.isArray(data.signatures)
          ? data.signatures
          : [];
        logSignatureProblems(signatures);
        // Shown in the always-visible left pane ("Lịch sử ký").
        setExistingSignatures(signatures);
      } catch (error) {
        // Silent on screen by design — a courtesy detection, never surfaced
        // as an error — but logged for debugging.
        console.warn('[verify] verification request failed', error);
      } finally {
        if (!cancelled) setCheckingSignatures(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [file]);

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
    setReview(null);
    setFile(selected);
    setSignatureFields([]);
    setSignerConfigJustRevealed(false);
  };

  /** "Xoá tệp" in the signer pane: back to an empty placement step (the
   * dropzone shows again in the PDF area) without leaving the wizard. */
  const handleRemoveFile = () => {
    setSignMethod(VNEID_SIGNING_ENABLED ? null : 'CASID');
    clearActiveSession();
    setReview(null);
    setFile(null);
    setSignatureFields([]);
    setSignerConfigJustRevealed(false);
    setUploadError(null);
  };

  // Shared by the empty dropzone and the loaded-file card (dropping a PDF
  // on the card swaps the file).
  const fileDropHandlers = {
    onDragEnter: (e: DragEvent) => {
      e.preventDefault();
      setDragCounter((prev) => prev + 1);
    },
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e: DragEvent) => {
      e.preventDefault();
      setDragCounter((prev) => Math.max(0, prev - 1));
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setDragCounter(0);
      handleFileSelected(e.dataTransfer.files?.[0] ?? null);
    },
  };

  // The 3-pane workspace stays on screen for the whole round: placing boxes
  // (upload), waiting for the signer behind the QR popup (scan) and a round
  // that ended without a signature. Only a plain successful "done" (signed
  // PDF couldn't be loaded into the workspace) uses the old Done screen.
  const showWorkspace = step === 'upload' || step === 'scan' || signFailed;
  // Once "Ký" is pressed the placement is frozen: no adding/moving/removing
  // boxes until the user starts a new request.
  const locked = step !== 'upload';
  /** The sign-method popup: asked once per document (not in review mode), and again from "Change signing method". */
  const methodDialogVisible =
    VNEID_SIGNING_ENABLED &&
    step === 'upload' &&
    Boolean(file) &&
    !review &&
    (signMethod === null || methodDialogOpen);
  const vneidFailedNoteKey = roundProvider === 'VNEID' ? remoteSignErrorKey(vneidErrorCode) : null;
  const vneidFailedNote = vneidFailedNoteKey ? t(vneidFailedNoteKey) : null;

  /** The business round's signers: the draft while composing, the
   * submitted snapshot afterwards (it survives a reload; the draft doesn't). */
  const businessSigners: StoredSigner[] = useMemo(
    () => (roundProvider === 'BUSINESS' && roundSigners ? roundSigners : businessDraft.signers),
    [roundProvider, roundSigners, businessDraft.signers]
  );
  const businessColors = useMemo(() => businessSigners.map((s) => ROLE_COLORS[s.roleKey]), [businessSigners]);
  const plannedSteps: TimelineStep[] = useMemo(
    () =>
      businessSigners.map((signer, index) => ({
        order: index + 1,
        role: t(`business.roles.${signer.roleKey}`),
        method: signer.method,
        status: 'WAITING',
        signer: null,
        signedAt: null,
      })),
    [businessSigners, t]
  );
  /** Business workflow: each box in its signer's color, labelled with the role. */
  const fieldAppearance = useMemo(() => {
    if (signMethod !== 'BUSINESS') return undefined;
    const byId = new Map(businessSigners.map((signer) => [signer.id, signer]));
    return (field: SignatureFieldProps) => {
      const signer = byId.get((field as PlacedField).signer ?? '');
      if (!signer) return null;
      return {
        color: ROLE_COLORS[signer.roleKey],
        label: t(`business.roles.${signer.roleKey}`),
        subLabel: t(`business.method.${signer.method}`),
      };
    };
  }, [signMethod, businessSigners, t]);
  const showToolbarControls = showWorkspace && Boolean(file);
  // Phones, while placing boxes: the history + signer panes become a bottom
  // sheet over the PDF instead of stacking below it, opened from the bottom
  // bar. Outside this step they stack below the PDF as before.
  const signerSheet = !isLgUp && step === 'upload' && !review && Boolean(file);
  // Phones, a signed file under review: the result (file, signed info, "Ký
  // tiếp", "Ký tài liệu mới") goes in the same bottom sheet, opened from the
  // bottom bar's "Xem thông tin"; "Tải tài liệu" sits beside it.
  const reviewSheet = !isLgUp && step === 'upload' && Boolean(review) && Boolean(file);
  // Phones, waiting on (or failed) a signature: the status (countdown,
  // signer, actions) goes in the sheet too, opened from "Xem thông tin"; the
  // bottom bar's other pill reopens the round's own popup (VNeID guide, QR,
  // business status).
  const statusSheet =
    !isLgUp && Boolean(file) && !review && (step === 'scan' || signFailed);
  const anySheet = signerSheet || reviewSheet || statusSheet;
  // Phones, whenever a PDF is open (placing boxes, waiting, failed, or a
  // signed file under review): the history pane gives way to count chips
  // above the PDF. Outside placing, the signer pane (status, countdown,
  // signed result) moves above the PDF instead of a sheet.
  const mobileCompact = !isLgUp && Boolean(file) && showWorkspace;
  // Which sheet is open: kept per kind, so the signing form left open when
  // sending doesn't pop up again as the signed result.
  const [openSheet, setOpenSheet] = useState<'sign' | 'review' | 'status' | null>(null);
  const sheetOpen =
    (signerSheet && openSheet === 'sign') ||
    (reviewSheet && openSheet === 'review') ||
    (statusSheet && openSheet === 'status');
  const setSignerSheetOpen = (open: boolean) =>
    setOpenSheet(open ? (reviewSheet ? 'review' : statusSheet ? 'status' : 'sign') : null);
  // The bottom bar's countdown: VNeID's confirm window, or the QR's expiry.
  const vneidExpired = remoteSignOutcome(remoteSign).kind === 'expired';
  const waitDeadlineRaw =
    roundProvider === 'VNEID'
      ? remoteSign?.expiresAt && !vneidExpired
        ? new Date(remoteSign.expiresAt).getTime()
        : NaN
      : roundProvider === null && expiresAt
        ? new Date(expiresAt).getTime()
        : NaN;
  const waitRemaining = useCountdown(
    statusSheet && step === 'scan' && Number.isFinite(waitDeadlineRaw) ? waitDeadlineRaw : null
  );
  // Bumped by the countdown pill: VneidWaitingPane reopens its guide popup.
  const [vneidGuideRequest, setVneidGuideRequest] = useState(0);
  // Phones: the two counts above the PDF open their list in a popup.
  const [countList, setCountList] = useState<'fields' | 'signatures' | null>(null);
  const countListOpen = mobileCompact ? countList : null;
  // Once the count chips scroll away under the header, the box count floats
  // over the PDF instead, so it stays in sight while placing.
  const [countsEl, setCountsEl] = useState<HTMLDivElement | null>(null);
  const [countsOffscreen, setCountsOffscreen] = useState(false);
  useEffect(() => {
    if (!countsEl) return;
    const observer = new IntersectionObserver(
      ([entry]) => setCountsOffscreen(!(entry?.isIntersecting ?? true)),
      { rootMargin: `-${stickyOffset}px 0px 0px 0px` }
    );
    observer.observe(countsEl);
    return () => observer.disconnect();
  }, [countsEl, stickyOffset]);
  useEffect(() => {
    if (!sheetOpen && !countListOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpenSheet(null);
      setCountList(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sheetOpen, countListOpen]);
  const handleToolbarAddField = () =>
    signaturePlacementRef.current?.addField(
      signMethod === 'BUSINESS'
        ? { signer: activeSignerId ?? businessDraft.signers[0]?.id }
        : undefined
    );

  // The left pane's "Vị trí ký vừa thêm" list -- numbered exactly like the
  // boxes on the PDF (fieldOrdinals), listed in that order.
  const placedFieldItems = useMemo(() => {
    const ordinals = fieldOrdinals(signatureFields);
    return signatureFields
      .map((field, index) => ({
        index,
        ordinal: ordinals[index] ?? index + 1,
        page: field.page,
        groupId: (field as PlacedField).signer,
      }))
      .sort((x, y) => x.ordinal - y.ordinal);
  }, [signatureFields]);
  /** Business workflow: that list grouped per signer, in signing order. */
  const placedFieldGroups = useMemo(
    () =>
      signMethod === 'BUSINESS'
        ? businessSigners.map((signer) => ({
            id: signer.id,
            label: t(`business.roles.${signer.roleKey}`),
            color: ROLE_COLORS[signer.roleKey],
            method: signer.method,
          }))
        : undefined,
    [signMethod, businessSigners, t]
  );

  /** "90" / "90, 180" for the warning, plus the pages when not all are turned. */
  const rotationWarning = useMemo(() => {
    const entries = Object.entries(pageRotations);
    if (entries.length === 0) return null;
    const degrees = [...new Set(entries.map(([, deg]) => deg))].sort((a, b) => a - b).join(', ');
    const allPages = placementPageCount !== null && entries.length === placementPageCount;
    const pages = allPages
      ? null
      : entries
          .map(([page]) => Number(page))
          .sort((a, b) => a - b)
          .join(', ');
    return { degrees, pages };
  }, [pageRotations, placementPageCount]);

  // 3 panes, always: signature history (existing signatures + boxes placed
  // so far) on the left, the PDF, the signer pane on the right.
  const gridColsClassName =
    'lg:grid-cols-[minmax(260px,0.48fr)_minmax(0,1.62fr)_minmax(320px,0.5fr)]';

  const canSubmit =
    Boolean(file) &&
    signatureFields.length > 0 &&
    isCasSignerConfigValid(signerConfig) &&
    !submitting;

  const handleSubmit = useCallback(async () => {
    if (!file || !submitLock.start()) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('signatureFields', JSON.stringify(signatureFields));
      // Only what the panel shows for the chosen sign type is sent: nothing
      // without one (the signer chooses in Cas ID), the CCCD with either,
      // the tax code / organization with BUSINESS only.
      const { signType } = signerConfig;
      if (signType) {
        form.append('signType', signType);
        const identification = signerConfig.identificationNumber.trim();
        if (identification) form.append('identificationNumber', identification);
      }
      if (signType === 'BUSINESS') {
        const taxCode = signerConfig.taxCode.trim();
        if (taxCode) form.append('taxCode', taxCode);
        const organizationName = signerConfig.organizationName.trim();
        if (organizationName) form.append('organizationName', organizationName);
        const representativeName = signerConfig.representativeName.trim();
        if (representativeName) form.append('representativeName', representativeName);
      }
      form.append('language', i18n.language?.startsWith('en') ? 'en' : 'vi');

      const res = await fetch('/api/sign/request', { method: 'POST', body: form });
      const data = await parseJsonSafely(res);
      if (!res.ok) {
        // `detail` (CAS errorCode/status, or a timeout flag) only ever
        // reached the server's own terminal log before -- logging the full
        // body here means opening DevTools on a real deploy shows the same
        // thing, not just the generic message shown on screen below.
        console.warn('[sign:request] failed', data);
        throw new Error(data.message ?? 'Gửi yêu cầu ký thất bại');
      }

      setSessionItem(LS_KEYS.signRequestId, data.signRequestId);
      setSessionItem(LS_KEYS.status, 'NEW');
      setSessionItem(LS_KEYS.documentName, file.name);
      setSessionItem(LS_KEYS.createdAt, new Date().toISOString());
      setSessionItem(LS_KEYS.qrContent, data.qrContent);

      // Listed on the home page as "Đang chờ ký" right away, with its file
      // kept locally so the waiting screen survives a reload.
      const code = pendingCode(data.signRequestId);
      void saveSignedPdf(code, file);
      addRecentSignature({
        code,
        status: 'pending',
        signatureFields,
        name: file.name,
        signedAt: new Date().toISOString(),
        signRequestId: data.signRequestId,
        qrContent: data.qrContent,
      });
      clearActiveSession();

      setSignRequestId(data.signRequestId);
      setQrContent(data.qrContent);
      setStatus('PENDING');
      setStep('scan');
      setQrDialogOpen(true);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
      submitLock.end();
    }
  }, [file, signatureFields, signerConfig, i18n.language, submitLock]);

  // The VNeID price shown in SignMethodDialog / the no-credit state.
  useEffect(() => {
    if (!VNEID_SIGNING_ENABLED) return;
    let cancelled = false;
    vneidFetch<{ pricing?: CreditPricing }>('/api/vneid/credits/pricing')
      .then((res) => {
        const pricing = res.data.pricing;
        if (!cancelled && res.ok && typeof pricing?.unitPrice === 'number') setVneidPricing(pricing);
      })
      .catch((err) => console.warn('[vneid] pricing failed', err));
    return () => {
      cancelled = true;
    };
  }, []);

  /** "Send signing request" in the VNeID certificate picker: same request as Cas
   * ID's Sign button plus provider=VNEID + the lookup session + the chosen
   * certificate; CAS pushes it to the person's VNeID app (no QR). Returns
   * the error code the VNeID panel handles itself (re-check needed), null
   * otherwise -- any other failure shows in SignRequestErrorModal. */
  const handleVneidSubmit = useCallback(
    async (input: VneidSubmitInput): Promise<VneidSubmitError> => {
      if (!file || !submitLock.start()) return null;
      lastVneidSubmitRef.current = input;
      setSubmitting(true);
      setSubmitError(null);
      try {
        const form = new FormData();
        form.append('file', file);
        form.append('signatureFields', JSON.stringify(signatureFields));
        form.append('provider', 'VNEID');
        form.append('identificationNumber', input.identificationNumber);
        form.append('lookupId', input.lookupId);
        form.append('credentialId', input.credentialId);
        form.append('language', i18n.language?.startsWith('en') ? 'en' : 'vi');

        const res = await fetch('/api/sign/request', { method: 'POST', body: form });
        const data = await parseJsonSafely(res);
        if (!res.ok) {
          console.warn('[sign:request] VNeID failed', data);
          const code = typeof data.error === 'string' ? data.error : undefined;
          if (
            code === 'VNEID_CREDIT_REQUIRED' ||
            code === 'VNEID_LOOKUP_EXPIRED' ||
            code === 'VNEID_CREDENTIAL_INVALID'
          ) {
            return code;
          }
          const key = vneidErrorKey(code);
          setSubmitError(
            key === 'vneid.errors.generic'
              ? (data.message ?? t(key))
              : t(key, { time: res.headers.get('Retry-After') ?? '60' })
          );
          return null;
        }

        const masked = maskCccd(input.identificationNumber);
        setSessionItem(LS_KEYS.signRequestId, data.signRequestId);
        setSessionItem(LS_KEYS.status, 'NEW');
        setSessionItem(LS_KEYS.documentName, file.name);
        setSessionItem(LS_KEYS.createdAt, new Date().toISOString());
        removeSessionItem(LS_KEYS.qrContent);
        setSessionItem(LS_KEYS.provider, 'VNEID');
        setSessionItem(LS_KEYS.vneidCccd, masked);
        if (input.issuer) setSessionItem(LS_KEYS.vneidIssuer, input.issuer);
        else removeSessionItem(LS_KEYS.vneidIssuer);
        const cert = certSummary(input.certificate);
        setSessionItem(LS_KEYS.vneidCert, JSON.stringify(cert));

        const code = pendingCode(data.signRequestId);
        void saveSignedPdf(code, file);
        const remote: RemoteSignState | null = data.remoteSign ?? null;
        addRecentSignature({
          code,
          status: 'pending',
          signatureFields,
          name: file.name,
          signedAt: new Date().toISOString(),
          signRequestId: data.signRequestId,
          provider: 'VNEID',
          ...(input.issuer ? { issuer: input.issuer } : {}),
          ...(remote?.expiresAt ? { expiresAt: remote.expiresAt } : {}),
        });
        clearActiveSession();

        setSignRequestId(data.signRequestId);
        setQrContent(null);
        setRoundProvider('VNEID');
        setRemoteSign(remote);
        setVneidMaskedCccd(masked);
        setVneidCert(cert);
        setVneidErrorCode(null);
        setVneidActionError(null);
        setStatus('PENDING');
        setStep('scan');
        return null;
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setSubmitting(false);
        submitLock.end();
      }
    },
    [file, signatureFields, i18n.language, t, submitLock]
  );

  /** The "+ Box" button next to a signer: that signer becomes the one new boxes go to,
   * and gets a box right away. */
  const handleBusinessAddField = useCallback((signerId: string) => {
    setActiveSignerId(signerId);
    signaturePlacementRef.current?.addField({ signer: signerId });
  }, []);

  /** Another template: a fresh draft -- its boxes belonged to the old signers. */
  const handleBusinessTemplateChange = useCallback((templateKey: string) => {
    const draft = draftFromTemplate(templateKey);
    setBusinessDraft(draft);
    setActiveSignerId(draft.signers[0]?.id ?? null);
    setSignatureFields([]);
  }, []);

  /** "Send for signing via VNeID": the document plus the ordered `steps` (each
   * signer's boxes); CAS answers with the QR the business confirms with on
   * Cas ID (3 minutes). Nothing is sent to a signer before that. */
  const handleBusinessSubmit = useCallback(async () => {
    if (!file || !submitLock.start()) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const steps = buildStepsPayload(businessDraft, signatureFields, (roleKey) => t(`business.roles.${roleKey}`));
      const form = new FormData();
      form.append('file', file);
      form.append('steps', JSON.stringify(steps));
      form.append('templateKey', businessDraft.templateKey);
      form.append('language', i18n.language?.startsWith('en') ? 'en' : 'vi');

      const res = await fetch('/api/sign/request', { method: 'POST', body: form });
      const data = await parseJsonSafely(res);
      if (!res.ok) {
        console.warn('[sign:request] business workflow failed', data);
        const code = typeof data.error === 'string' ? data.error : undefined;
        const key =
          code === 'WORKFLOW_STEPS_INVALID' || code === 'WORKFLOW_SIGNER_NOT_FOUND'
            ? `business.errors.${code}`
            : vneidErrorKey(code);
        setSubmitError(
          key === 'vneid.errors.generic'
            ? (data.message ?? t(key))
            : t(key, { time: res.headers.get('Retry-After') ?? '60' })
        );
        return;
      }

      const signers = toStoredSigners(businessDraft);
      setSessionItem(LS_KEYS.signRequestId, data.signRequestId);
      setSessionItem(LS_KEYS.status, 'NEW');
      setSessionItem(LS_KEYS.documentName, file.name);
      setSessionItem(LS_KEYS.createdAt, new Date().toISOString());
      if (data.qrContent) setSessionItem(LS_KEYS.qrContent, data.qrContent);
      else removeSessionItem(LS_KEYS.qrContent);
      if (data.qrExpiresAt) setSessionItem(LS_KEYS.qrExpiresAt, data.qrExpiresAt);
      else removeSessionItem(LS_KEYS.qrExpiresAt);
      setSessionItem(LS_KEYS.provider, 'BUSINESS');
      setSessionItem(LS_KEYS.businessSigners, JSON.stringify(signers));
      removeSessionItem(LS_KEYS.vneidCccd);
      removeSessionItem(LS_KEYS.vneidIssuer);
      removeSessionItem(LS_KEYS.vneidCert);

      const code = pendingCode(data.signRequestId);
      void saveSignedPdf(code, file);
      addRecentSignature({
        code,
        status: 'pending',
        signatureFields,
        name: file.name,
        signedAt: new Date().toISOString(),
        signRequestId: data.signRequestId,
        provider: 'BUSINESS',
        ...(data.qrContent ? { qrContent: data.qrContent } : {}),
      });
      clearActiveSession();

      setSignRequestId(data.signRequestId);
      setQrContent(data.qrContent ?? null);
      setQrExpiresAt(data.qrExpiresAt ?? null);
      setRoundProvider('BUSINESS');
      setRoundSigners(signers);
      setWorkflow(null);
      setBusinessNotice(null);
      setBusinessError(null);
      setStatus('PENDING');
      setStep('scan');
      setBusinessDialogOpen(true);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
      submitLock.end();
    }
  }, [file, businessDraft, signatureFields, i18n.language, t, submitLock]);

  /** Shared fetch+error-handling for /api/sign/download — used both to show
   * the inline preview (fetchSignedPdfOnce, below) and to feed a fresh File
   * back into the wizard for "Tiếp tục ký" (handleContinueSigning). Callers
   * share the same ~5-use CAS budget, so this is the only place in this
   * component that ever calls the route -- the actual HTTP call itself now
   * lives in `lib/downloadSignedPdf.ts` (shared with the home page's
   * "recent signatures" download button), this wrapper just keeps the
   * React loading/error state around it exactly as before. */
  const downloadSignedPdfBlob = useCallback(async (identityKey: string): Promise<Blob | null> => {
    setFetchingSignedPdf(true);
    setSignedPdfError(null);
    try {
      return await fetchSignedPdfBytes(identityKey);
    } catch (err) {
      // Already console.warn'd with the full response body inside
      // `downloadSignedPdfBlob` (lib/downloadSignedPdf.ts) -- this just
      // surfaces the (already-friendly) message to the UI.
      setSignedPdfError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setFetchingSignedPdf(false);
    }
  }, []);

  /** Fetch the signed PDF from CAS exactly once (identityKey's ~5-use budget)
   * and keep it as an in-memory blob for both preview + download. */
  const fetchSignedPdfOnce = useCallback(
    async (
      identityKey: string,
      code?: string | null
    ): Promise<{ url: string; blob: Blob } | null> => {
      const blob = await downloadSignedPdfBlob(identityKey);
      if (!blob) return null;
      // Keep a browser-local copy for the home page's recent list, so
      // reopening this round there doesn't spend another CAS download.
      if (code) {
        // Stored locally -> the download key is no longer needed; don't
        // leave a bearer credential for the signed file lying around.
        void saveSignedPdf(code, blob).then(() => {
          forgetIdentityKey(code);
          removeSessionItem(LS_KEYS.identityKey);
          removeSessionItem(LS_KEYS.identityKeyExpiresAt);
          return pruneStoredPdfs();
        });
      }
      const url = URL.createObjectURL(blob);
      setSignedPdfUrl(url);
      setShowDownloadReminder(true);
      return { url, blob };
    },
    [downloadSignedPdfBlob]
  );

  // Poll status every 4s while on the scan step -- for ~5 minutes per round
  // (a VNeID resend is a new round); then "Refresh status" reads it
  // once per click (pollNonce) through this same loop, which then stops.
  const pollKey = signRequestId ? `${signRequestId}:${remoteSign?.sendCount ?? 0}` : null;
  const pollBudget = usePollBudget(pollKey, STATUS_POLL_MS);
  const takePoll = pollBudget.take;
  useEffect(() => {
    if (step !== 'scan' || !signRequestId) return;
    let cancelled = false;
    let timeoutId: ReturnType<typeof setTimeout>;
    const next = (ms: number) => {
      if (takePoll()) timeoutId = setTimeout(poll, ms);
    };

    const poll = async () => {
      try {
        await pollOnce();
      } finally {
        if (!cancelled) setPollRefreshing(false);
      }
    };

    const pollOnce = async () => {
      try {
        const res = await fetch(
          `/api/sign/status?signRequestId=${encodeURIComponent(signRequestId)}`
        );
        const data = await parseJsonSafely(res);
        if (cancelled) return;
        if (!res.ok) {
          if (res.status === 429) {
            next(8000);
            return;
          }
          console.warn('[sign:status] poll failed', data);
          setStatusError(data.message ?? 'status error');
          next(6000);
          return;
        }
        setStatusError(null);
        if (roundProvider === 'VNEID') {
          const remote: RemoteSignState | null = data.remoteSign ?? null;
          setRemoteSign(remote);
          // A VNeID round can be over on VNeID's side (declined, failed,
          // cancelled, or expired with no resend left) while CAS's overall
          // state is still open: end it here like the matching Cas ID end
          // state, keeping CAS's errorCode for the message.
          const outcome = remoteSignOutcome(remote);
          if (!TERMINAL_STATUSES.has(data.status) && outcome.kind === 'failed') {
            data.status = outcome.status;
          }
          if (TERMINAL_STATUSES.has(data.status) && data.status !== 'SIGNED') {
            setVneidErrorCode(remote?.errorCode ?? null);
          }
          // Resends move the deadline: keep the home page's chip in step.
          if (remote?.expiresAt) {
            const pending = getRecentSignatures().find((e) => e.code === pendingCode(signRequestId));
            if (pending && pending.expiresAt !== remote.expiresAt) {
              updateRecentSignature(pending.code, { expiresAt: remote.expiresAt });
            }
          }
        }
        if (roundProvider === 'BUSINESS') {
          // The workflow decides: CAS's overall state can stay open after
          // someone refused, it expired, or it was cancelled.
          const wf: WorkflowView | null = data.workflow ?? null;
          setWorkflow(wf);
          const outcome = workflowOutcome(wf);
          if (outcome.kind === 'ended' && !TERMINAL_STATUSES.has(data.status)) data.status = outcome.status;
          if (wf && wf.status !== 'AWAITING_AUTH') removeSessionItem(LS_KEYS.qrContent);
        }
        setStatus(data.status);
        if (data.expiresIn && roundProvider === null) {
          const expiry = new Date(Date.now() + data.expiresIn * 1000).toISOString();
          setExpiresAt(expiry);
          // Once, so the home page can drop the "Đang chờ ký" chip by itself
          // when the QR has expired.
          const pending = getRecentSignatures().find((e) => e.code === pendingCode(signRequestId));
          if (pending && !pending.expiresAt) {
            updateRecentSignature(pending.code, { expiresAt: expiry });
          }
        }

        if (TERMINAL_STATUSES.has(data.status)) {
          // Read before the round's keys are cleared below.
          const vneidIssuer = getSessionItem(LS_KEYS.vneidIssuer);
          const providerFields: Pick<RecentSignature, 'provider' | 'issuer'> =
            roundProvider === 'VNEID'
              ? { provider: 'VNEID', ...(vneidIssuer ? { issuer: vneidIssuer } : {}) }
              : roundProvider === 'BUSINESS'
                ? { provider: 'BUSINESS' }
                : {};
          // A business workflow has no orgIdSigned of its own: keep each
          // step's signature (role, method, time, code) for the review pane.
          const doneWorkflow = (data.workflow ?? null) as WorkflowView | null;
          const workflowFields: Pick<RecentSignature, 'business' | 'steps'> =
            roundProvider === 'BUSINESS' && doneWorkflow
              ? {
                  business: doneWorkflow.business ?? undefined,
                  steps: (doneWorkflow.steps ?? []).map((step) => ({
                    order: step.order,
                    role: step.role,
                    method: step.method,
                    signer: step.signer,
                    signedAt: step.signedAt,
                    orgIdSigned: step.orgIdSigned,
                  })),
                }
              : {};
          if (data.status === 'SIGNED' && data.identityKey) {
            // Keep identityKey (+ its CAS expiry, + documentName) a little
            // longer on purpose — everything else about this round is done
            // and clears immediately as before (explicit product
            // requirement), but this lets "Tiếp tục ký"/"Tải lại" keep
            // working even after a reload (see the mount effect above).
            clearRoundKeepPendingIdentity();
            setSessionItem(LS_KEYS.identityKey, data.identityKey);
            if (data.identityKeyExpiresAt) {
              setSessionItem(LS_KEYS.identityKeyExpiresAt, data.identityKeyExpiresAt);
            }
            if (data.orgIdSigned) setOrgIdSigned(data.orgIdSigned);
            // Feeds the home page's "5 most recent signatures" list -- same
            // documentName fallback convention as handleContinueSigning.
            // Takes over the round's "Waiting for signature" entry in place. A
            // business workflow has no orgIdSigned: a local key stands in.
            replaceRecentSignature(pendingCode(signRequestId), {
              code: data.orgIdSigned || signedLocalCode(signRequestId),
              status: 'signed',
              name: getSessionItem(LS_KEYS.documentName) || 'signed.pdf',
              signedAt: new Date().toISOString(),
              identityKey: data.identityKey,
              identityKeyExpiresAt: data.identityKeyExpiresAt,
              ...providerFields,
              ...workflowFields,
            });
          } else {
            // Nothing left to resume once terminal — clear right away so a
            // fresh signing session can start immediately (explicit product
            // requirement), independent of whether the user ever reloads.
            const name = getSessionItem(LS_KEYS.documentName) || 'document.pdf';
            clearPersistedSession();
            rememberFailedRound(signRequestId, data.status, name);
            setFailedNoticeOpen(true);
          }
          setQrDialogOpen(false);
          // A business workflow that ended keeps its popup closed; the
          // status pane explains it.
          if (roundProvider === 'BUSINESS' && data.status !== 'SIGNED') setBusinessDialogOpen(false);
          if (data.status === 'SIGNED' && data.identityKey) {
            // A business workflow's status carries no orgIdSigned: the round
            // is then kept under a local key (no verification code shown).
            // Refresh the workspace in place with the signed PDF (review
            // mode: "Ký thành công", code, "Tải tài liệu về"/"Ký tiếp"). The
            // status pane says "finishing" meanwhile; if the download fails
            // the old Done screen (with its retry buttons) takes over.
            const signedCode: string = data.orgIdSigned || signedLocalCode(signRequestId);
            const signedEntry: RecentSignature = {
              code: signedCode,
              status: 'signed',
              name: getSessionItem(LS_KEYS.documentName) || 'signed.pdf',
              signedAt: new Date().toISOString(),
              identityKey: data.identityKey,
              identityKeyExpiresAt: data.identityKeyExpiresAt ?? undefined,
              ...providerFields,
              ...workflowFields,
            };
            void fetchSignedPdfOnce(data.identityKey, signedCode).then((fetched) => {
              if (!fetched) {
                setStep('done');
                return;
              }
              setFile(new File([fetched.blob], signedEntry.name, { type: 'application/pdf' }));
              setReview(signedEntry);
              setActiveSession({ kind: 'signed', code: signedEntry.code, name: signedEntry.name });
              setSignatureFields([]);
              setStep('upload');
            });
          } else {
            setStep('done');
          }
          return;
        }
        setSessionItem(LS_KEYS.status, data.status);
        next(STATUS_POLL_MS);
      } catch (err) {
        if (!cancelled) {
          console.warn('[sign:status] poll request failed', err);
          setStatusError(err instanceof Error ? err.message : String(err));
          next(6000);
        }
      }
    };

    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
    };
    // pollKey: a new round polls again from the start.
  }, [step, signRequestId, fetchSignedPdfOnce, roundProvider, pollNonce, pollKey, takePoll]);

  /** "Refresh status": one read of the latest status (see the loop above). */
  const refreshStatusNow = useCallback(() => {
    setPollRefreshing(true);
    setPollNonce((n) => n + 1);
  }, []);

  /** "Quay lại" on the Quét QR step -- for when the signer notices they
   * picked the wrong signature position or entered the wrong signer info
   * AFTER already submitting to CAS. CAS has no cancel/withdraw API (once
   * `submitDocument` succeeds, the request just sits there until scanned,
   * rejected, or it expires on its own) -- so this can only stop tracking
   * it locally and go back to step 1, not truly cancel it on CAS's side.
   * Deliberately keeps `file`/`signatureFields`/`signerConfig` (unlike
   * `resetFlow`, which clears everything) so the user can fix the mistake
   * without re-uploading. Must still clear the stored round (not just state) --
   * otherwise a reload right after going back would hit the mount-only
   * resume effect above and jump straight back into 'scan' with the very
   * request the user just walked away from. */
  const handleBackToPlacement = useCallback(() => {
    clearPersistedSession();
    // Waiting round abandoned ("Ký yêu cầu mới") -> off the recent list;
    // a failed one ("Ký lại") is no longer the session on screen.
    if (signRequestId) removeRecentSignature(pendingCode(signRequestId));
    clearActiveSession();
    pruneStoredPdfs();
    setQrDialogOpen(false);
    setFailedNoticeOpen(false);
    setSignRequestId(null);
    setQrContent(null);
    setExpiresAt(null);
    setStatus(null);
    setStatusError(null);
    setOrgIdSigned(null);
    setSubmitError(null);
    setRoundProvider(null);
    setRemoteSign(null);
    setVneidMaskedCccd(null);
    setVneidCert(null);
    setVneidErrorCode(null);
    setVneidAction(null);
    setVneidActionError(null);
    setWorkflow(null);
    setQrExpiresAt(null);
    setBusinessDialogOpen(false);
    setBusinessNotice(null);
    setBusinessError(null);
    setStep('upload');
  }, [signRequestId]);

  /** The VNeID countdown reached 0: poll now -- CAS says whether it can be
   * sent again or is over. */
  const handleVneidCountdownDone = useCallback(() => setPollNonce((n) => n + 1), []);

  /** "Send again" on the VNeID waiting pane (a request already sent to VNeID
   * can't be cancelled). */
  const handleVneidAction = useCallback(
    async (action: VneidAction) => {
      if (!signRequestId || vneidAction || !actionLock.start()) return;
      setVneidAction(action);
      setVneidActionError(null);
      try {
        const res = await postJson<{ remoteSign?: RemoteSignState | null }>('/api/sign/action', {
          signRequestId,
          action,
        });
        if (!res.ok) {
          console.warn('[sign:action] failed', res.status, res.data);
          // 409 = the round moved on meanwhile: re-poll to show where it is.
          if (res.status === 409) setPollNonce((n) => n + 1);
          setVneidActionError(vneidErrorKey(res.data.error));
          return;
        }
        if (res.data.remoteSign) setRemoteSign(res.data.remoteSign);
        setPollNonce((n) => n + 1);
      } catch (err) {
        console.warn('[sign:action] request failed', err);
        setVneidActionError('vneid.errors.generic');
      } finally {
        setVneidAction(null);
        actionLock.end();
      }
    },
    [signRequestId, vneidAction, actionLock]
  );

  /** Business workflow actions: a new confirm QR, unlock / re-send the
   * current signer's link, cancel the request. CAS applies them
   * asynchronously, so the status is polled again right after. */
  const handleBusinessAction = useCallback(
    async (action: WorkflowAction) => {
      if (!signRequestId || businessAction || !actionLock.start()) return;
      setBusinessAction(action);
      setBusinessNotice(null);
      setBusinessError(null);
      try {
        const res = await postJson<{
          qrContent?: string | null;
          qrExpiresAt?: string | null;
          workflow?: { status?: string } | null;
        }>('/api/sign/action', { signRequestId, action });
        if (!res.ok) {
          console.warn('[sign:action] business failed', res.status, res.data);
          if (res.status === 409) {
            setBusinessError('business.errors.ACTION_NOT_ALLOWED');
          } else {
            setBusinessError(vneidErrorKey(res.data.error));
          }
          setPollNonce((n) => n + 1);
          return;
        }
        if (action === 'REFRESH_QR') {
          if (res.data.qrContent) {
            setQrContent(res.data.qrContent);
            setSessionItem(LS_KEYS.qrContent, res.data.qrContent);
          }
          setQrExpiresAt(res.data.qrExpiresAt ?? null);
          if (res.data.qrExpiresAt) setSessionItem(LS_KEYS.qrExpiresAt, res.data.qrExpiresAt);
        } else if (action === 'CANCEL') {
          setWorkflow((current) => (current ? { ...current, status: 'CANCELLING', canCancel: false } : current));
        } else {
          setBusinessNotice(action === 'UNLOCK_LINK' ? 'business.status.unlocked' : 'business.status.linkSent');
        }
        setPollNonce((n) => n + 1);
      } catch (err) {
        console.warn('[sign:action] business request failed', err);
        setBusinessError('vneid.errors.generic');
      } finally {
        setBusinessAction(null);
        actionLock.end();
      }
    },
    [signRequestId, businessAction, actionLock]
  );

  /** QR countdown hit 0 before the signer confirmed: the round is over --
   * same result screen as a polled EXPIRED (leaving the scan step also stops
   * the polling). */
  const handleQrExpired = useCallback(() => {
    const name = getSessionItem(LS_KEYS.documentName) || file?.name || 'document.pdf';
    clearPersistedSession();
    rememberFailedRound(signRequestId, 'EXPIRED', name);
    setQrDialogOpen(false);
    setFailedNoticeOpen(true);
    setStatus('EXPIRED');
    setStep('done');
  }, [signRequestId, file]);

  const [qrLinkCopied, setQrLinkCopied] = useState(false);
  const handleCopyQrLink = useCallback(() => {
    if (!qrContent) return;
    navigator.clipboard
      .writeText(qrContent)
      .then(() => {
        setQrLinkCopied(true);
        window.setTimeout(() => setQrLinkCopied(false), 1500);
      })
      .catch(() => {
        // Clipboard may be unavailable (permissions/non-secure context) --
        // the raw link is still visible right next to this button either
        // way, so failing silently here doesn't strand the user.
      });
  }, [qrContent]);

  const resetFlow = () => {
    // A waiting round stays on the home page's recent list (resumable from
    // there); only the on-screen session is forgotten.
    // A VNeID payment draft (lib/signingDraft.ts) is kept, parked: the home
    // page offers it back ("Awaiting payment") and a reload stays there.
    updatePaymentDraft({ parked: true });
    clearPersistedSession();
    clearActiveSession();
    setFailedNoticeOpen(false);
    if (signedPdfUrlRef.current) URL.revokeObjectURL(signedPdfUrlRef.current);
    if (onBackToHome) {
      onBackToHome();
      return;
    }
    setStep('upload');
    setFile(null);
    setSignatureFields([]);
    setSignerConfigJustRevealed(false);
    setSignerConfig(DEFAULT_SIGNER_CONFIG);
    setSignRequestId(null);
    setQrContent(null);
    setExpiresAt(null);
    setStatus(null);
    setStatusError(null);
    setOrgIdSigned(null);
    setSubmitError(null);
    setSignedPdfUrl(null);
    setSignedPdfError(null);
    setShowDownloadReminder(false);
    setRoundProvider(null);
    setRemoteSign(null);
    setVneidMaskedCccd(null);
    setVneidCert(null);
    setVneidErrorCode(null);
    setVneidAction(null);
    setVneidActionError(null);
    setWorkflow(null);
    setQrExpiresAt(null);
    setRoundSigners(null);
    setBusinessDialogOpen(false);
    setBusinessNotice(null);
    setBusinessError(null);
    setBusinessDraft(draftFromTemplate(DEFAULT_TEMPLATE_KEY));
    setActiveSignerId('s1');
    setSignMethod(VNEID_SIGNING_ENABLED ? null : 'CASID');
  };

  const triggerDownload = useCallback(
    (urlOverride?: string) => {
      const url = urlOverride ?? signedPdfUrl;
      if (!url) return;
      const a = document.createElement('a');
      a.href = url;
      a.download = signedFileName(getSessionItem(LS_KEYS.documentName));
      a.click();
    },
    [signedPdfUrl]
  );

  /** Download button on the Done step: reuse the already-fetched blob if we
   * have one (the common case, right after finishing), otherwise fetch it
   * first — covers resuming to the Done step after a reload, where nothing
   * has been fetched yet (see the mount effect). */
  const handleDownloadClick = useCallback(async () => {
    if (signedPdfUrl) {
      triggerDownload();
      return;
    }
    const savedIdentityKey = getSessionItem(LS_KEYS.identityKey);
    if (!savedIdentityKey || !downloadLock.start()) return;
    try {
      const fetched = await fetchSignedPdfOnce(savedIdentityKey, orgIdSigned);
      if (fetched) triggerDownload(fetched.url);
    } finally {
      downloadLock.end();
    }
  }, [signedPdfUrl, triggerDownload, fetchSignedPdfOnce, orgIdSigned, downloadLock]);

  /** "Tiếp tục ký" — chain a new signing round onto the just-signed PDF.
   * Re-downloads the signed bytes via the persisted identityKey (spending
   * one more of its ~5 uses — the trade-off of not holding the file in
   * IndexedDB), wraps them into a fresh File, and hands the wizard back to
   * the placement step exactly like a fresh upload would (see
   * HomeLanding's initialFile hand-off — same mechanism). Deliberately keeps
   * signerConfig (a re-signer is usually the same person/entity). */
  const handleContinueSigning = useCallback(async () => {
    const savedIdentityKey = getSessionItem(LS_KEYS.identityKey);
    if (!savedIdentityKey) return;
    const savedName = getSessionItem(LS_KEYS.documentName) || 'signed.pdf';

    if (!downloadLock.start()) return;
    let blob: Blob | null;
    try {
      blob = await downloadSignedPdfBlob(savedIdentityKey);
    } finally {
      downloadLock.end();
    }
    if (!blob) return; // error already surfaced via signedPdfError

    // This identityKey has now served its purpose — consume it.
    clearPersistedSession();
    if (signedPdfUrlRef.current) URL.revokeObjectURL(signedPdfUrlRef.current);

    const newFile = new File([blob], savedName, { type: 'application/pdf' });
    setSignedPdfUrl(null);
    setShowDownloadReminder(false);
    setSignRequestId(null);
    setQrContent(null);
    setExpiresAt(null);
    setStatus(null);
    setStatusError(null);
    setOrgIdSigned(null);
    setSubmitError(null);
    setSignedPdfError(null);
    setSignatureFields([]);
    setSignerConfigJustRevealed(false);
    setFile(newFile);
    setStep('upload');
  }, [downloadSignedPdfBlob, downloadLock]);

  // Review mode (a recent round reopened from the home page): CAS's own
  // record of the round (signer, method, time) for the right pane, fetched
  // once per code. Purely informational -- on failure that part just hides.
  type ReviewRoundState =
    | { code: string; kind: 'loading' }
    | { code: string; kind: 'error' }
    | { code: string; kind: 'result'; data: SigningRoundDetail };
  const [reviewRound, setReviewRound] = useState<ReviewRoundState | null>(null);
  const reviewCode = review?.code ?? null;
  useEffect(() => {
    if (!reviewCode || !hasVerificationCode(reviewCode)) return;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReviewRound({ code: reviewCode, kind: 'loading' });
    void lookupSigningRound(reviewCode).then((result) => {
      if (cancelled) return;
      setReviewRound(
        result.ok
          ? { code: reviewCode, kind: 'result', data: result.data }
          : { code: reviewCode, kind: 'error' }
      );
    });
    return () => {
      cancelled = true;
    };
  }, [reviewCode]);
  const currentReviewRound = reviewRound?.code === reviewCode ? reviewRound : null;

  const [reviewCodeCopied, setReviewCodeCopied] = useState(false);
  const handleCopyReviewCode = async () => {
    if (!review) return;
    try {
      await navigator.clipboard.writeText(review.code);
      setReviewCodeCopied(true);
      setTimeout(() => setReviewCodeCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable; the code is visible right there.
    }
  };

  /** "Tải tài liệu về": the signed PDF is already here (it's the file on
   * screen), so no CAS download is spent. */
  const handleReviewDownload = () => {
    if (!file || !review) return;
    triggerBlobDownload(file, signedFileName(review.name));
  };

  /** "Ký tiếp": leave review mode and place new boxes on this same signed
   * file -- the normal placement step, nothing re-downloaded. */
  const handleReviewContinueSigning = () => {
    // The previous round is finished with; a new one starts from here (its
    // signed copy stays in the home page's recent list).
    clearPersistedSession();
    clearActiveSession();
    setStatus(null);
    setOrgIdSigned(null);
    setReview(null);
    setSignatureFields([]);
    setSignerConfigJustRevealed(false);
  };

  /** "Ký tài liệu mới" (after a signed or failed round): back to the empty
   * upload area in the workspace. Keeps the signer's CCCD/MST. */
  const handleSignNewDocument = () => {
    clearPersistedSession();
    clearActiveSession();
    pruneStoredPdfs();
    setQrDialogOpen(false);
    setFailedNoticeOpen(false);
    setReview(null);
    setFile(null);
    setSignatureFields([]);
    setSignerConfigJustRevealed(false);
    setUploadError(null);
    setSignRequestId(null);
    setQrContent(null);
    setExpiresAt(null);
    setStatus(null);
    setStatusError(null);
    setOrgIdSigned(null);
    setSubmitError(null);
    setRoundProvider(null);
    setRemoteSign(null);
    setVneidMaskedCccd(null);
    setVneidCert(null);
    setVneidErrorCode(null);
    setVneidAction(null);
    setVneidActionError(null);
    setWorkflow(null);
    setQrExpiresAt(null);
    setRoundSigners(null);
    setBusinessDialogOpen(false);
    setBusinessNotice(null);
    setBusinessError(null);
    setBusinessDraft(draftFromTemplate(DEFAULT_TEMPLATE_KEY));
    setActiveSignerId('s1');
    setSignMethod(VNEID_SIGNING_ENABLED ? null : 'CASID');
    setStep('upload');
  };

  const handleCopyCode = async () => {
    if (!orgIdSigned) return;
    try {
      await navigator.clipboard.writeText(orgIdSigned);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable; fail silently.
    }
  };


  // The loaded file's row: PDF icon, name, size · page count, and an X to
  // remove it (the dropzone shows again in the PDF area). Dropping a PDF onto
  // it still swaps the file. In the signer pane, or above the PDF on phones.
  const fileCard = file ? (
      // A file is loaded: a compact row -- PDF icon, name,
      // size · page count, and an X to remove it (the
      // dropzone shows again in the PDF area). Dropping a PDF
      // onto this card still swaps the file.
      <div
        className={`flex shrink-0 items-center gap-3 rounded-xl border bg-white px-3 py-3 transition ${
          dragCounter > 0
            ? 'border-primary ring-2 ring-primary/40'
            : 'border-border-subtle'
        }`}
        {...fileDropHandlers}
      >
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-red-50 text-red-500">
          <Icon icon="lucide:file-text" className="h-6 w-6" />
        </span>
        <div className="min-w-0 flex-1">
          <div
            className="truncate text-sm font-semibold text-text-main"
            title={file.name}
          >
            {file.name}
          </div>
          <div className="mt-0.5 text-xs text-text-muted">
            {formatFileSize(file.size)}
            {placementPageCount
              ? ` · ${t('upload.pageCount', { count: placementPageCount })}`
              : ''}
          </div>
        </div>
        <button
          type="button"
          onClick={handleRemoveFile}
          aria-label={t('upload.removeFile')}
          title={t('upload.removeFile')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-gray-100 hover:text-text-main"
        >
          <Icon icon="lucide:x" className="h-5 w-5" />
        </button>
      </div>
  ) : null;

  return (
    <div className="flex min-h-screen flex-col bg-[#F5FBF7] text-text-main">
      {/* Header + PDF toolbar, stuck together at the top of the page
          (`sticky top-0`) since the page itself now has a single, ordinary
          scroll (see `main` below) instead of being viewport-locked with its
          own internal scroll container. The step indicator used to live
          here too; it's now a `fixed` footer instead (see the bottom of
          this component's JSX, right after `</main>`), pinned to the
          viewport bottom the same way this block is pinned to the top. Its
          own measured height (`registerStickyHeaderRef` -> `stickyOffset`)
          is what the 3 columns further down anchor their own `top: sticky`
          offset to, so they don't end up stuck underneath it. */}
      <div ref={registerStickyHeaderRef} className="sticky top-0 z-30">
        <Header maxWidthClassName="max-w-6xl" onLogoClick={resetFlow} />

        {/* Step row: just the compact step indicator, centered, lg+ only
            (it's hidden below lg -- no room -- where each step shows its
            own SigningStepHeader instead). The PDF controls that used to
            share this row now sit in a toolbar right above the PDF, and the
            old "Lịch sử ký" toggle is gone (the history pane is always
            shown). Rendered on every step so the indicator stays visible. */}
        <div className="hidden border-b border-border-subtle bg-white/95 backdrop-blur lg:block">
          <div className="flex w-full justify-center px-4 pb-3.5 pt-2 sm:px-6">
            <HeaderSteps steps={steps} currentStepIndex={currentStepIndex} />
          </div>
        </div>
      </div>

      <main className="flex min-w-0 flex-1 flex-col">
        <div
          className="flex w-full flex-1 flex-col px-4 py-4 sm:px-6 sm:py-5"
        >
          {showWorkspace && (
            // Wide screens (lg+): a fixed, viewport-sized workspace of 3
            // panes -- the page itself doesn't scroll, each pane scrolls on
            // its own (see WorkspacePane), so the wheel only moves the pane
            // under the pointer. Height = viewport minus the measured sticky
            // header, this section's own bottom margin (mb-4; no top margin at
            // lg -- <main>'s own padding is the gap under the step row) and <main>'s
            // vertical padding (sm:py-5). Below lg the panes stack and the
            // page keeps its single ordinary scroll.
            // No SigningCard/step header around the panes on lg+ (too many
            // nested frames, per explicit request) -- the header's step
            // indicator already says which step this is. That indicator is
            // hidden below lg, so the step header stays there.
            <section
              className="mb-4 mt-2 flex flex-col lg:mt-0 lg:h-[calc(100svh-var(--sticky-offset)-3.5rem)]"
              style={{ '--sticky-offset': `${stickyOffset}px` } as CSSProperties}
            >
              <div className="lg:hidden">
                <SigningStepHeader
                  stepNumber={currentStepIndex + 1}
                  title={steps[currentStepIndex]!.label}
                  trailingContent={progressLabel}
                />
              </div>
              <div
                className={`grid gap-4 lg:min-h-0 lg:flex-1 lg:grid-rows-[minmax(0,1fr)] ${gridColsClassName}`}
              >
                {/* PDF pane: no frame/title of its own (per explicit request
                    -- just the PDF, whose gray stage is the visual). Still its
                    own scroll container at lg+, handed to SignaturePlacement
                    as `scrollRoot`. */}
                <div className="flex min-w-0 flex-col gap-2 lg:relative lg:order-2 lg:min-h-0">
                  {/* PDF toolbar (page nav, zoom, "Add signature position", field
                      counter), right above the PDF -- moved down from the
                      header row, so the controls sit next to what they act
                      on. Outside the scroll container so it never scrolls
                      away on wide screens; on phones (page scroll) it sticks
                      just under the sticky header. */}
                  {mobileCompact && (
                    <div className="flex flex-col gap-2">
                      {signerSheet && fileCard}
                      {signerSheet && uploadError && (
                        <div className="rounded-md border border-error-border bg-error-bg px-3 py-2 text-sm text-error-text">
                          {uploadError}
                        </div>
                      )}
                      <div
                        ref={setCountsEl}
                        className="flex flex-wrap gap-2 text-xs font-semibold"
                        data-testid="mobile-sign-counts"
                      >
                        {!review && (
                        <button
                          type="button"
                          onClick={() => setCountList('fields')}
                          aria-haspopup="dialog"
                          className="inline-flex items-center gap-1.5 rounded-full border border-primary/20 bg-white px-3 py-1.5 text-primary-strong transition-colors hover:bg-surface-soft"
                        >
                          <Icon icon="lucide:pen-line" className="h-3.5 w-3.5" />
                          {t('sign.placedCount', { count: signatureFields.length })}
                          <Icon icon="lucide:chevron-right" className="h-3.5 w-3.5 text-text-muted" />
                        </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setCountList('signatures')}
                          aria-haspopup="dialog"
                          className="inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-white px-3 py-1.5 text-text-main transition-colors hover:bg-surface-soft"
                        >
                          <Icon
                            icon={checkingSignatures ? 'lucide:loader-circle' : 'lucide:shield-check'}
                            className={`h-3.5 w-3.5 text-primary-strong ${checkingSignatures ? 'animate-spin' : ''}`}
                          />
                          {checkingSignatures
                            ? t('sign.checkingSignatures')
                            : t('sign.existingCount', { count: existingSignatures.length })}
                          <Icon icon="lucide:chevron-right" className="h-3.5 w-3.5 text-text-muted" />
                        </button>
                      </div>
                    </div>
                  )}
                  {/* Phones: no toolbar row -- a 0-high sticky strip over the
                      PDF's top edge. Left: the box count, once the chips
                      above have scrolled away. Right: page/zoom, from page 2
                      on (over page 1 it covers the heading; a 1-page file
                      keeps it). The add button lives in the bottom bar. */}
                  {showToolbarControls && mobileCompact && (
                    <div
                      className="pointer-events-none sticky z-20 flex h-0 items-start justify-between gap-2 overflow-visible px-3"
                      style={{ top: stickyOffset }}
                    >
                      <button
                        type="button"
                        onClick={() => setCountList('fields')}
                        aria-haspopup="dialog"
                        tabIndex={countsOffscreen && !review ? 0 : -1}
                        aria-hidden={!countsOffscreen || Boolean(review)}
                        data-testid="floating-field-count"
                        className={`mt-4 inline-flex shrink-0 items-center gap-1.5 rounded-full border border-primary/20 bg-white px-3 py-1.5 text-xs font-semibold text-primary-strong shadow-md transition-opacity duration-200 hover:bg-surface-soft ${
                          countsOffscreen && !review ? 'pointer-events-auto opacity-100' : 'opacity-0'
                        }`}
                      >
                        <Icon icon="lucide:pen-line" className="h-3.5 w-3.5" />
                        {t('sign.placedCount', { count: signatureFields.length })}
                      </button>
                      <div
                        className={`mt-4 rounded-full shadow-md transition-opacity duration-200 ${
                          placementVisiblePage >= 2 || placementPageCount === 1
                            ? 'pointer-events-auto opacity-100'
                            : 'opacity-0'
                        }`}
                      >
                        <PdfViewerToolbar
                          page={placementVisiblePage}
                          pageCount={placementPageCount}
                          zoom={placementZoomFactor}
                          onGoToPage={(page) => signaturePlacementRef.current?.goToPage(page)}
                          onZoomIn={() => signaturePlacementRef.current?.zoomIn()}
                          onZoomOut={() => signaturePlacementRef.current?.zoomOut()}
                        />
                      </div>
                    </div>
                  )}
                  {/* lg+: floats over the PDF's top edge (out of the scroll
                      container, so it stays put while the PDF scrolls) --
                      no toolbar row eating height above the PDF. */}
                  {showToolbarControls && !mobileCompact && (
                    <div
                      className="flex shrink-0 flex-wrap items-center justify-between gap-2 overflow-x-clip py-1 max-lg:sticky max-lg:z-20 max-lg:bg-white/95 max-lg:backdrop-blur lg:pointer-events-none lg:absolute lg:inset-x-0 lg:top-0 lg:z-20 lg:overflow-visible lg:px-3 lg:py-2.5 lg:[&>*]:pointer-events-auto lg:[&>*]:shadow-md"
                      style={isLgUp ? undefined : { top: stickyOffset }}
                    >
                    <PdfViewerToolbar
                      page={placementVisiblePage}
                      pageCount={placementPageCount}
                      zoom={placementZoomFactor}
                      onGoToPage={(page) => signaturePlacementRef.current?.goToPage(page)}
                      onZoomIn={() => signaturePlacementRef.current?.zoomIn()}
                      onZoomOut={() => signaturePlacementRef.current?.zoomOut()}
                    />
                    {/* No ping/pulse animation any more (per explicit
                        request) -- a plain primary button. */}
                    {!review && !locked && (
                    <button
                      type="button"
                      onClick={handleToolbarAddField}
                      disabled={!placementCanAddField}
                      data-testid="toolbar-add-field"
                      // Phones get the pen button in the bottom bar instead.
                      className="ml-auto max-lg:hidden inline-flex items-center justify-center whitespace-nowrap rounded-full bg-primary px-3.5 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {t('sign.addField')}
                    </button>
                    )}
                    </div>
                  )}
                  <div
                    ref={setPdfScrollEl}
                    className="min-w-0 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:overscroll-contain"
                    // Phones: room under the last page to scroll it clear of the floating bar.
                    style={
                      !isLgUp && file && bottomBarInset
                        ? { paddingBottom: bottomBarInset }
                        : undefined
                    }
                  >
                  {file ? (
                    <SignaturePlacement
                      ref={signaturePlacementRef}
                      fieldSubLabel={signMethod === 'VNEID' ? t('vneid.fieldSubLabel') : undefined}
                      fieldAppearance={fieldAppearance}
                      file={file}
                      // A round that ended without a signature doesn't show
                      // its old boxes (they come back with "Ký lại").
                      fields={signFailed ? NO_FIELDS : signatureFields}
                      onFieldsChange={setSignatureFields}
                      onVisiblePageChange={setPlacementVisiblePage}
                      onPageCountChange={setPlacementPageCount}
                      onPageRotationsChange={setPageRotations}
                      onZoomFactorChange={setPlacementZoomFactor}
                      onCanAddFieldChange={setPlacementCanAddField}
                      topInset={stickyOffset}
                      bottomInset={bottomBarInset}
                      toolbarOverlay={isLgUp && showToolbarControls && !mobileCompact}
                      scrollRoot={isLgUp ? pdfScrollEl : null}
                      disabled={locked}
                    />
                  ) : (
                    // No file yet (or it was removed): the upload dropzone
                    // fills the PDF area, right where the document will show.
                    <div className="flex flex-col gap-3 lg:h-full">
                      {/* Hidden input behind the dropzone (via htmlFor).
                          Cleared after each pick so choosing the same file
                          again (e.g. after "Xoá tệp") still fires onChange. */}
                      <input
                        id="file-input"
                        type="file"
                        accept="application/pdf"
                        onChange={(e) => {
                          handleFileSelected(e.target.files?.[0] ?? null);
                          e.target.value = '';
                        }}
                        className="sr-only"
                      />
                      <label
                        htmlFor="file-input"
                        className={`flex min-h-[360px] w-full flex-1 cursor-pointer flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 py-10 text-center transition ${
                          dragCounter > 0
                            ? 'border-primary bg-surface-soft-strong ring-2 ring-primary/40'
                            : 'border-primary/50 bg-surface-soft hover:border-primary hover:bg-surface-soft-strong'
                        }`}
                        {...fileDropHandlers}
                      >
                        <span className="flex text-primary-strong">
                          <Icon icon="lucide:file-check-2" className="h-14 w-14" />
                        </span>
                        <p className="text-xl font-semibold text-text-main">{t('upload.title')}</p>
                        <p className="text-sm text-text-muted">{t('upload.dropHint')}</p>
                        <span className="inline-flex items-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm shadow-primary/40 transition-colors hover:bg-primary-strong">
                          {t('common.upload')}
                        </span>
                        <p className="text-xs text-text-soft">
                          {t('upload.requirements', { maxMb: MAX_SIGN_UPLOAD_SIZE_MB })}
                        </p>
                        <p className="mt-1 text-xs text-text-soft">{t('upload.noFile')}</p>
                      </label>
                      {uploadError && (
                        <div className="rounded-md border border-error-border bg-error-bg px-3 py-2 text-sm text-error-text">
                          {uploadError}
                        </div>
                      )}
                    </div>
                  )}
                  </div>
                </div>

                {sheetOpen && (
                  <div
                    aria-hidden
                    onClick={() => setSignerSheetOpen(false)}
                    className="fixed inset-0 z-40 bg-black/30 lg:hidden"
                  />
                )}
                {/* History + signer panes. lg+: `contents`, so they stay grid
                    columns 1 and 3 (order) around the PDF. Phones placing
                    boxes: a bottom sheet over the PDF (signerSheet). */}
                <div
                  data-testid="signer-sheet"
                  className={`flex flex-col gap-4 lg:contents ${
                    anySheet
                      ? `fixed inset-x-0 bottom-0 z-40 max-h-[85dvh] overflow-y-auto [&>*]:shrink-0 overscroll-contain rounded-t-3xl bg-surface-soft px-3 pb-4 shadow-2xl transition-[transform,visibility] duration-300 ${
                          sheetOpen ? 'visible translate-y-0' : 'invisible translate-y-full'
                        }`
                      : !isLgUp && !file
                          ? // No PDF yet: just the dropzone on phones.
                            'hidden'
                          : ''
                  }`}
                >
                {anySheet && (
                  <button
                    type="button"
                    onClick={() => setSignerSheetOpen(false)}
                    className="sticky top-0 z-10 -mx-3 -mb-2 flex flex-col items-center gap-1 bg-surface-soft/95 px-4 pb-2 pt-2 text-xs font-semibold text-text-muted backdrop-blur"
                  >
                    <span className="h-1 w-10 rounded-full bg-border-subtle" />
                    <span className="flex items-center gap-1">
                      <Icon icon="lucide:chevron-down" className="h-4 w-4" />
                      {t('sign.collapseSignerSheet')}
                    </span>
                  </button>
                )}
                <WorkspacePane
                  title={t('signatureHistory.title')}
                  icon="lucide:history"
                  className={`lg:order-1 ${mobileCompact ? 'hidden' : ''}`}
                >
                  <SignatureHistorySidebar
                    signatures={existingSignatures}
                    checking={checkingSignatures}
                    fields={placedFieldItems}
                    fieldGroups={placedFieldGroups}
                    showNewFields={!review && !signFailed}
                    readOnly={locked}
                    onFocusField={(index) => {
                      setSignerSheetOpen(false);
                      signaturePlacementRef.current?.focusField(index);
                    }}
                    onRemoveField={(index) => signaturePlacementRef.current?.removeField(index)}
                  />
                </WorkspacePane>

                {/* Signer pane (file + signer details), RIGHT of the PDF.
                    Phones stack PDF -> history -> this pane (explicit
                    request); the floating pen button below jumps here.
                    scroll-mt keeps its top clear of the sticky header. */}
                <WorkspacePane
                  title={t('workspace.signerPane')}
                  icon="lucide:user-pen"
                  bare={anySheet}
                  className="lg:order-3"
                  bodyClassName="flex flex-col gap-4"
                >
                  {step === 'upload' && !review && file && rotationWarning && (
                    <div
                      role="alert"
                      data-testid="pdf-rotated-warning"
                      className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900"
                    >
                      <Icon icon="lucide:rotate-cw" className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                      <div className="flex flex-col gap-1">
                        <p>{t('sign.rotatedWarning', { degrees: rotationWarning.degrees })}</p>
                        {rotationWarning.pages && (
                          <p className="text-amber-800/80">
                            {t('sign.rotatedPages', { pages: rotationWarning.pages })}
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                  {step === 'scan' && pollBudget.exhausted && (
                    <PollStatusNotice onRefresh={refreshStatusNow} refreshing={pollRefreshing} />
                  )}
                  {locked && !review && roundProvider === 'BUSINESS' && (step === 'scan' || signFailed) ? (
                    <BusinessStatusPane
                      file={file}
                      pageCount={placementPageCount}
                      workflow={workflow}
                      plannedSteps={plannedSteps}
                      colors={businessColors}
                      statusError={statusError}
                      busy={businessAction}
                      notice={businessNotice}
                      error={businessError}
                      onAction={(action) => void handleBusinessAction(action)}
                      onOpenDetails={() => setBusinessDialogOpen(true)}
                      onRestart={handleBackToPlacement}
                      onSignNewDocument={handleSignNewDocument}
                    />
                  ) : locked && !review && roundProvider === 'VNEID' && step === 'scan' ? (
                    <VneidWaitingPane
                      file={file}
                      pageCount={placementPageCount}
                      maskedCccd={vneidMaskedCccd}
                      certificate={vneidCert}
                      remoteSign={remoteSign}
                      expired={vneidExpired}
                      guideRequest={vneidGuideRequest}
                      action={vneidAction}
                      actionError={vneidActionError}
                      onCountdownDone={handleVneidCountdownDone}
                      onAction={(action) => void handleVneidAction(action)}
                    />
                  ) : locked && !review ? (
                    <SigningStatusPane
                      failedNote={vneidFailedNote}
                      file={file}
                      pageCount={placementPageCount}
                      // SIGNED here = the signed PDF is still being loaded
                      // into the workspace: show it as "finishing".
                      status={status === 'SIGNED' ? 'ACCEPTED' : status}
                      expiresAt={expiresAt}
                      onExpired={handleQrExpired}
                      onReopenQr={() => setQrDialogOpen(true)}
                      onNewRequest={handleBackToPlacement}
                      onSignNewDocument={handleSignNewDocument}
                    />
                  ) : review && file ? (
                    <ReviewSignedPane
                      file={file}
                      pageCount={placementPageCount}
                      review={review}
                      round={
                        // No verification code (business workflow): nothing
                        // to look up, so that part just hides.
                        !hasVerificationCode(review.code)
                          ? 'error'
                          : !currentReviewRound || currentReviewRound.kind === 'loading'
                          ? null
                          : currentReviewRound.kind === 'error'
                            ? 'error'
                            : currentReviewRound.data
                      }
                      codeCopied={reviewCodeCopied}
                      onCopyCode={() => void handleCopyReviewCode()}
                      onViewDetails={(data) => setVerifyPopup({ kind: 'result', data })}
                      onViewStepDetails={(code) => void handleViewSigningRound(code)}
                      onDownload={handleReviewDownload}
                      // Phones: "Tải tài liệu" is in the bottom bar.
                      hideDownload={reviewSheet}
                      onContinueSigning={() => {
                        setSignerSheetOpen(false);
                        handleReviewContinueSigning();
                      }}
                      onRemoveFile={() => {
                        setSignerSheetOpen(false);
                        handleRemoveFile();
                      }}
                      onSignNewDocument={() => {
                        setSignerSheetOpen(false);
                        handleSignNewDocument();
                      }}
                    />
                  ) : (
                  <>
                  {file ? (
                    !signerSheet && fileCard
                  ) : (
                    // No file: the dropzone is in the PDF area now, so this
                    // pane only says what comes next.
                    <div className="rounded-xl border border-dashed border-border-subtle px-3 py-3 text-xs">
                      <p className="font-semibold text-text-main">{t('upload.uploadPreview')}</p>
                      <p className="mt-1 text-text-muted">{t('sign.needUploadForPreview')}</p>
                    </div>
                  )}

                  {file && uploadError && !signerSheet && (
                    <div className="rounded-md border border-error-border bg-error-bg px-3 py-2 text-sm text-error-text">
                      {uploadError}
                    </div>
                  )}

                  {file && signMethod === 'BUSINESS' ? (
                    <div className="rounded-xl border border-border-subtle bg-surface-soft px-3 py-2.5">
                      <div className="mb-2 flex items-center justify-between gap-2 border-b border-border-subtle pb-2 text-xs">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-text-main">
                          <Icon icon="lucide:building-2" className="h-4 w-4 text-primary-strong" />
                          {t('business.currentMethod')}
                        </span>
                        <button
                          type="button"
                          onClick={() => setMethodDialogOpen(true)}
                          disabled={submitting}
                          className="font-semibold text-primary-strong hover:underline disabled:opacity-50"
                        >
                          {t('vneid.method.change')}
                        </button>
                      </div>
                      <BusinessComposePanel
                        draft={businessDraft}
                        onDraftChange={setBusinessDraft}
                        onTemplateChange={handleBusinessTemplateChange}
                        fields={signatureFields}
                        activeSignerId={activeSignerId}
                        onAddField={(signerId) => {
                          setSignerSheetOpen(false);
                          handleBusinessAddField(signerId);
                        }}
                        submitting={submitting}
                        onSubmit={() => void handleBusinessSubmit()}
                      />
                    </div>
                  ) : hasSignatureFields || (file && signMethod === 'VNEID') ? (
                    // VNeID: shown as soon as a file is loaded; its button
                    // stays disabled (red note) until a box is placed.
                    <>
                      {/* Next-step cue after a field is placed: a pulsing
                          ring on its own overlay (pulsing the box itself
                          would fade the inputs too), for 6 s or until the
                          user starts filling it in. */}
                      <div
                        className="relative rounded-xl border border-border-subtle bg-surface-soft px-3 py-2.5"
                        onFocusCapture={() => setSignerConfigJustRevealed(false)}
                      >
                        {signerConfigJustRevealed && (
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute -inset-1 animate-pulse rounded-xl ring-2 ring-primary"
                          />
                        )}
                        {VNEID_SIGNING_ENABLED && signMethod && (
                          <div className="mb-2 flex items-center justify-between gap-2 border-b border-border-subtle pb-2 text-xs">
                            <span className="inline-flex items-center gap-1.5 font-semibold text-text-main">
                              {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
                              <img
                                src={signMethod === 'VNEID' ? '/brand/vneid.svg' : '/cas-id-app-icon.svg'}
                                alt=""
                                className="h-4 w-4"
                              />
                              {signMethod === 'VNEID'
                                ? t('vneid.method.currentVneid')
                                : t('vneid.method.currentCasId')}
                            </span>
                            <button
                              type="button"
                              onClick={() => setMethodDialogOpen(true)}
                              disabled={submitting}
                              className="font-semibold text-primary-strong hover:underline disabled:opacity-50"
                            >
                              {t('vneid.method.change')}
                            </button>
                          </div>
                        )}
                        {signMethod === 'VNEID' ? (
                          <VneidSignerPanel
                            canSign={Boolean(file) && hasSignatureFields}
                            canAddField={placementCanAddField && !review && !locked}
                            onAddField={
                              // Phones: the bottom bar has "Thêm vị trí ký".
                              signerSheet
                                ? undefined
                                : () => signaturePlacementRef.current?.addField()
                            }
                            submitting={submitting}
                            pricing={vneidPricing}
                            onSubmit={handleVneidSubmit}
                            restore={vneidRestore}
                            onDraftChange={handleVneidDraftChange}
                          />
                        ) : (
                          <SignerConfigPanel value={signerConfig} onChange={setSignerConfig} />
                        )}
                      </div>

                      {/* The ripple is box-shadow based (`animate-ky-ripple`,
                          app/globals.css) so it can't cause horizontal
                          scroll. */}
                      {signMethod !== 'VNEID' && (
                      <button
                        type="button"
                        onClick={handleSubmit}
                        disabled={!canSubmit}
                        className={`inline-flex w-full shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-primary px-6 py-2.5 text-base font-semibold text-white shadow-sm hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60 ${
                          canSubmit ? 'animate-ky-ripple' : ''
                        }`}
                      >
                        {submitting && <ButtonSpinner />}
                        {submitting ? t('common.submitting') : t('sign.submit')}
                      </button>
                      )}
                    </>
                  ) : (
                    file && (
                      <p className="flex items-start gap-2 rounded-xl border border-dashed border-border-subtle px-3 py-2.5 text-xs text-text-muted">
                        <Icon icon="lucide:info" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        {t('sign.placeFieldFirstHint')}
                      </p>
                    )
                  )}
                  </>
                  )}
                </WorkspacePane>
                </div>
              </div>
            </section>
          )}

          {step === 'done' && !signFailed && (
            <section>
              <SigningCard>
                {/* Custom 3-slot header row (title / centered buttons /
                      progress label) instead of SigningStepHeader's plain
                      2-slot title+trailing layout -- that component's own
                      `justify-between` only ever pins trailingContent to the
                      far right, it can't center it in the remaining space.
                      Mirrors the same left/center/right pattern already used
                      for the site Header's logo/steps/right-controls row.
                      The 4 action buttons (+ "Bước 4/4") share this row
                      instead of their own separate rows underneath -- see
                      the PDF-preview height right below, which grows into
                      the space reclaimed here. Plain <button> markup (not
                      SigningPrimaryButton/SigningSecondaryButton) because
                      those components' own `px-6 py-2 text-sm` defaults
                      would conflict with a smaller size passed via
                      `className` -- Tailwind doesn't guarantee the override
                      wins without a merge utility this project doesn't
                      use. */}
                <div className="mb-4 flex flex-wrap items-center gap-2">
                  <h2 className="flex shrink-0 items-center gap-2 text-base font-semibold text-primary-strong sm:text-lg">
                    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary text-xs font-semibold text-white">
                      4
                    </span>
                    <span>{t('done.title')}</span>
                  </h2>
                  <div className="flex flex-1 flex-wrap items-center justify-center gap-2">
                    {status === 'SIGNED' && (
                      <>
                        <button
                          type="button"
                          disabled={fetchingSignedPdf}
                          onClick={handleDownloadClick}
                          className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-primary-strong disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {fetchingSignedPdf && <ButtonSpinner />}
                          {fetchingSignedPdf ? t('common.fetching') : t('common.downloadSignedPdf')}
                        </button>
                        <button
                          type="button"
                          disabled={fetchingSignedPdf}
                          onClick={handleContinueSigning}
                          className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-white px-3.5 py-1.5 text-xs font-semibold text-primary shadow-sm transition hover:bg-surface-soft-strong disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {fetchingSignedPdf && <ButtonSpinner />}
                          {t('done.continueSigning')}
                        </button>
                        {orgIdSigned && (
                          <button
                            type="button"
                            onClick={() => void handleViewVerification()}
                            className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-white px-3.5 py-1.5 text-xs font-semibold text-primary shadow-sm transition hover:bg-surface-soft-strong"
                          >
                            {t('done.verifyButton')}
                          </button>
                        )}
                      </>
                    )}
                    {/* Moved up from its own row below the PDF preview,
                          so that preview can grow taller into the space
                          reclaimed here. */}
                    <button
                      type="button"
                      onClick={resetFlow}
                      className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-white px-3.5 py-1.5 text-xs font-semibold text-primary shadow-sm transition hover:bg-surface-soft-strong"
                    >
                      {t('common.startOver')}
                    </button>
                  </div>
                  <span className="shrink-0 whitespace-nowrap text-xs text-text-muted">
                    {progressLabel}
                  </span>
                </div>
                {status === 'SIGNED' && (
                  <div className="mt-3">
                    {orgIdSigned && (
                      <div className="mt-4 flex flex-col items-center gap-2 sm:flex-row sm:justify-center">
                        <div className="flex items-center gap-1.5 text-xs text-text-muted">
                          {t('done.verificationCodeLabel')}:{' '}
                          <code className="break-all font-mono text-text-main">{orgIdSigned}</code>
                          <button
                            type="button"
                            onClick={handleCopyCode}
                            title={t('done.copyCodeTitle')}
                            aria-label={t('done.copyCodeTitle')}
                            className="inline-flex shrink-0 items-center justify-center rounded-md p-1 text-primary-strong hover:bg-surface-soft"
                          >
                            <Icon
                              icon={copied ? 'lucide:check' : 'lucide:copy'}
                              className="h-3.5 w-3.5"
                            />
                          </button>
                          {copied && (
                            <span className="text-primary-strong">{t('done.copied')}</span>
                          )}
                        </div>
                      </div>
                    )}

                    {signedPdfError && (
                      <div className="mt-3 rounded-md border border-error-border bg-error-bg px-3 py-2 text-sm text-error-text">
                        {signedPdfError}
                      </div>
                    )}

                    <div className="mt-5">
                      {fetchingSignedPdf ? (
                        <div className="flex flex-col items-center justify-center rounded-xl border border-gray-200 bg-gray-50 px-4 py-6 text-center text-sm text-text-muted">
                          <InlineSpinner />
                          <p className="mt-2">{t('done.loadingInlinePreview')}</p>
                        </div>
                      ) : (
                        signedPdfUrl && (
                          <div className="rounded-xl border border-gray-200 bg-gray-50 p-2 sm:p-3">
                            {/* On lg+, viewport minus the measured sticky
                                header minus everything from this wrapper's
                                top edge to the page bottom: 4.25rem = this
                                wrapper's `sm:p-3` top + bottom (1.5rem) +
                                the card's `sm:p-6` bottom (1.5rem) + <main>'s
                                `sm:py-5` bottom (1.25rem). Subtracting less
                                lets the page scroll the PDF viewer's own
                                toolbar (zoom etc.) under the sticky header,
                                out of reach -- update this if those paddings
                                change. Passed as a CSS var so it still only
                                applies from `lg` up. */}
                            <iframe
                              src={signedPdfUrl}
                              title={t('done.signedPdfTitle')}
                              style={{ '--sticky-offset': `${stickyOffset}px` } as CSSProperties}
                              className="h-[65vh] w-full rounded-lg bg-white lg:h-[calc(100svh-var(--sticky-offset)-4.25rem)]"
                            />
                          </div>
                        )
                      )}
                    </div>
                  </div>
                )}
              </SigningCard>
            </section>
          )}
        </div>
      </main>

      {step === 'scan' && businessDialogOpen && roundProvider === 'BUSINESS' && (
        <BusinessWorkflowDialog
          workflow={workflow}
          qrContent={qrContent}
          qrExpiresAt={qrExpiresAt}
          credits={businessSigners.filter((signer) => signer.method === 'VNEID').length}
          colors={businessColors}
          plannedSteps={plannedSteps}
          busy={businessAction}
          notice={businessNotice}
          error={businessError}
          onAction={(action) => void handleBusinessAction(action)}
          onRefresh={refreshStatusNow}
          refreshing={pollRefreshing}
          pollStopped={pollBudget.exhausted}
          onClose={() => setBusinessDialogOpen(false)}
        />
      )}

      {step === 'scan' && qrDialogOpen && roundProvider === null && (
        <QrSignDialog
          qrContent={qrContent}
          expiresAt={expiresAt}
          onExpired={handleQrExpired}
          status={status}
          statusError={statusError}
          onSyncStatus={refreshStatusNow}
          syncing={pollRefreshing}
          onCopyLink={handleCopyQrLink}
          linkCopied={qrLinkCopied}
          onClose={() => setQrDialogOpen(false)}
        />
      )}

      {/* Phones: list behind a count chip above the PDF -- the boxes placed
          (tap one to jump to it) or the digital signatures already in the file. */}
      {countListOpen && (
        <>
          <div
            aria-hidden
            onClick={() => setCountList(null)}
            className="fixed inset-0 z-40 bg-black/30 lg:hidden"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="count-list-title"
            data-testid="count-list-popup"
            className="fixed inset-x-0 bottom-0 z-40 flex max-h-[75dvh] flex-col rounded-t-3xl bg-white shadow-2xl lg:hidden"
          >
            <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle px-4 py-3">
              <Icon
                icon={countListOpen === 'fields' ? 'lucide:pen-line' : 'lucide:shield-check'}
                className="h-4 w-4 text-primary-strong"
              />
              <h3 id="count-list-title" className="flex-1 text-sm font-semibold text-text-strong">
                {countListOpen === 'fields'
                  ? t('signatureHistory.newFieldsTitle')
                  : t('signatureHistory.existingTitle')}
                <span className="ml-1.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-[11px] font-bold text-primary-strong">
                  {countListOpen === 'fields' ? signatureFields.length : existingSignatures.length}
                </span>
              </h3>
              <button
                type="button"
                onClick={() => setCountList(null)}
                aria-label={t('common.close')}
                className="flex h-8 w-8 items-center justify-center rounded-full text-text-muted hover:bg-gray-100"
              >
                <Icon icon="lucide:x" className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 overflow-y-auto overscroll-contain px-4 py-3">
              <SignatureHistorySidebar
                only={countListOpen}
                signatures={existingSignatures}
                checking={checkingSignatures}
                fields={placedFieldItems}
                fieldGroups={placedFieldGroups}
                readOnly={locked}
                onFocusField={(index) => {
                  setCountList(null);
                  signaturePlacementRef.current?.focusField(index);
                }}
                onRemoveField={(index) => signaturePlacementRef.current?.removeField(index)}
              />
            </div>
          </div>
        </>
      )}

      {/* Phones, waiting on a signature: the countdown pill reopens the
          round's own popup (VNeID guide / QR / business status); "Xem thông
          tin" opens the status sheet. A failed round only has the latter. */}
      {statusSheet && !sheetOpen && !countListOpen && (
        <div
          ref={registerBottomBarRef}
          className="pointer-events-none fixed inset-x-0 bottom-5 z-30 flex justify-center gap-2 px-4 lg:hidden"
        >
          {step === 'scan' && !(roundProvider === 'VNEID' && vneidExpired) && (
            <button
              type="button"
              onClick={() => {
                if (roundProvider === 'VNEID') setVneidGuideRequest((n) => n + 1);
                else if (roundProvider === 'BUSINESS') setBusinessDialogOpen(true);
                else setQrDialogOpen(true);
              }}
              data-testid="mobile-wait-pill"
              className="animate-ky-ripple pointer-events-auto inline-flex min-h-11 items-center gap-2 whitespace-nowrap rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white shadow-lg shadow-primary/30 transition-colors hover:bg-primary-strong"
            >
              {roundProvider === 'BUSINESS' && <Icon icon="lucide:list-checks" className="h-4 w-4" />}
              {roundProvider === 'BUSINESS' ? t('sign.waitBusiness') : t('sign.waitConfirm')}
              {roundProvider !== 'BUSINESS' && waitRemaining !== null && (
                <span className="font-mono tabular-nums">{formatCountdown(waitRemaining)}</span>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => setSignerSheetOpen(true)}
            data-testid="mobile-status-info"
            className="pointer-events-auto inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-full border border-primary/30 bg-white py-2 pl-4 pr-2 text-sm font-semibold text-primary-strong shadow-lg shadow-black/10 transition-colors hover:bg-surface-soft"
          >
            <span>{t('review.viewInfo')}</span>
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary/10">
              <Icon icon="lucide:chevrons-up" className="animate-scroll-cue h-4 w-4" />
            </span>
          </button>
        </div>
      )}

      {/* Phones, signed file under review: download it, or open the result. */}
      {reviewSheet && !sheetOpen && !countListOpen && (
        <div
          ref={registerBottomBarRef}
          className="pointer-events-none fixed inset-x-0 bottom-5 z-30 flex justify-center gap-2 px-4 lg:hidden"
        >
          <button
            type="button"
            onClick={handleReviewDownload}
            data-testid="mobile-review-download"
            className="animate-ky-ripple pointer-events-auto inline-flex min-h-11 items-center gap-2 rounded-full bg-primary py-2 pl-4 pr-5 text-sm font-semibold text-white shadow-lg shadow-primary/30 transition-colors hover:bg-primary-strong"
          >
            <Icon icon="lucide:download" className="h-5 w-5" />
            {t('review.downloadShort')}
          </button>
          <button
            type="button"
            onClick={() => setSignerSheetOpen(true)}
            data-testid="mobile-review-info"
            className="pointer-events-auto inline-flex min-h-11 items-center gap-2 rounded-full border border-primary/30 bg-white py-2 pl-5 pr-3 text-sm font-semibold text-primary-strong shadow-lg shadow-black/10 transition-colors hover:bg-surface-soft"
          >
            <span>{t('review.viewInfo')}</span>
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/10">
              <Icon icon="lucide:chevrons-up" className="animate-scroll-cue h-4 w-4" />
            </span>
          </button>
        </div>
      )}

      {/* Phone bottom bar, styled like the landing page's ScrollCue: a pen
          button that drops a signature box on the visible page (replaces the
          toolbar button below lg), and once a box exists, "Ký ngay", which
          opens the signer sheet (just the signing form). */}
      {signerSheet && !sheetOpen && !countListOpen && (
        <div
          ref={registerBottomBarRef}
          className="pointer-events-none fixed inset-x-0 bottom-5 z-30 flex justify-center gap-2 px-4 lg:hidden"
        >
          <button
            type="button"
            onClick={handleToolbarAddField}
            disabled={!placementCanAddField}
            data-testid="mobile-add-field"
            className={`pointer-events-auto inline-flex min-h-11 items-center gap-2 rounded-full py-2 pl-3 pr-4 text-sm font-semibold shadow-lg transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
              signatureFields.length > 0
                ? 'border border-primary/30 bg-white text-primary-strong shadow-black/10 hover:bg-surface-soft'
                : 'animate-ky-ripple bg-primary text-white shadow-primary/30 hover:bg-primary-strong'
            }`}
          >
            <Icon icon="lucide:pen-line" className="h-5 w-5" />
            {t('sign.addField')}
          </button>
          {signatureFields.length > 0 && (
            <button
              type="button"
              onClick={() => setSignerSheetOpen(true)}
              data-testid="mobile-open-signer-sheet"
              className="animate-ky-ripple pointer-events-auto inline-flex min-h-11 items-center gap-2 rounded-full bg-primary py-2 pl-5 pr-3 text-sm font-semibold text-white shadow-lg shadow-primary/30 transition-colors hover:bg-primary-strong"
            >
              <span>{t('sign.goToSignerPane')}</span>
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-white/20">
                <Icon icon="lucide:chevrons-up" className="animate-scroll-cue h-4 w-4" />
              </span>
            </button>
          )}
        </div>
      )}

      {signFailed && failedNoticeOpen && roundProvider !== 'BUSINESS' && (
        <SignFailedModal
          status={status}
          note={vneidFailedNote}
          onRetry={handleBackToPlacement}
          onSignNewDocument={handleSignNewDocument}
          onClose={() => setFailedNoticeOpen(false)}
        />
      )}

      {methodDialogVisible && (
        <SignMethodDialog
          onChoose={(method) => {
            setSignMethod(method);
            setMethodDialogOpen(false);
            if (method === 'BUSINESS') {
              // Boxes placed before choosing go to the first signer.
              const first = businessDraft.signers[0]?.id;
              setActiveSignerId((current) => current ?? first ?? null);
              if (first) {
                setSignatureFields((current) =>
                  current.map((field) => ((field as PlacedField).signer ? field : { ...field, signer: first }))
                );
              }
            }
          }}
          onClose={() => {
            setSignMethod((current) => current ?? 'CASID');
            setMethodDialogOpen(false);
          }}
        />
      )}

      {showDownloadReminder && (
        <DownloadReminderModal
          isDownloading={fetchingSignedPdf}
          onDownload={() => {
            triggerDownload();
            setShowDownloadReminder(false);
          }}
          onDismiss={() => setShowDownloadReminder(false)}
        />
      )}

      {submitError && (
        <SignRequestErrorModal
          message={submitError}
          onRetry={() => {
            setSubmitError(null);
            if (signMethod === 'VNEID' && lastVneidSubmitRef.current) {
              void handleVneidSubmit(lastVneidSubmitRef.current);
            } else if (signMethod === 'BUSINESS') {
              void handleBusinessSubmit();
            } else {
              void handleSubmit();
            }
          }}
          onDismiss={() => setSubmitError(null)}
        />
      )}

      {verifyPopup && (
        <VerificationPopup onClose={() => setVerifyPopup(null)}>
          {verifyPopup.kind === 'loading' && (
            <div className="flex flex-col items-center justify-center py-10 text-center text-sm text-text-muted">
              <InlineSpinner />
              <p className="mt-2">{t('verify.loadingResult')}</p>
            </div>
          )}
          {verifyPopup.kind === 'error' && (
            <div className="px-2 py-6 text-center text-sm text-error-text">
              {verifyPopup.message}
            </div>
          )}
          {verifyPopup.kind === 'result' && <SigningRoundResult data={verifyPopup.data} />}
        </VerificationPopup>
      )}
    </div>
  );
}
