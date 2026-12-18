'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner, InlineSpinner } from '@/components/signing/Spinners';
import { VneidCertificatePicker } from '@/components/signing/vneid/VneidCertificatePicker';
import {
  SignerInfoCard,
  VneidWaitingCard,
  WaitingGuideDialog,
} from '@/components/signing/vneid/VneidWaitingPane';
import { GuideStepperButton } from '@/components/signing/GuideStepper';
import { LinkRejectDialog } from './LinkRejectDialog';
import { useLinkMobile } from './LinkWorkspace';
import { PollStatusNotice } from '@/components/signing/PollStatusNotice';
import { usePollBudget } from '@/lib/polling';
import { useCountdown } from '@/components/signing/vneid/useCountdown';
import type { CertLookupResult } from '@/lib/cas/CasProvider';
import { useInFlight } from '@/lib/useInFlight';
import {
  certSummary,
  CERT_UNAVAILABLE_RETRY_S,
  formatCountdown,
  NO_CERT_RECHECK_MS,
  noCertWindowStart,
  linkStepEndedKey,
  linkStepError,
  linkStepPhase,
  maskCccd,
  parseCertSummary,
  postJson,
  vneidErrorKey,
  vneidFetch,
  type LinkRemoteSign,
  type VneidCertSummary,
  type VneidCertificate,
} from '@/lib/vneid/client';

/** Errors that end the whole link page (handled by SignerLinkPage). */
const LINK_DEAD_ERRORS = new Set(['SIGN_LINK_LOCKED', 'SIGN_LINK_EXPIRED', 'SIGN_LINK_INVALID']);

/** Phases in which VNeID's answer is still pending: poll the step's status. */
const POLLING_PHASES = new Set(['sending', 'waiting', 'processing']);

const POLL_MS = 4000;
const POLL_RATE_LIMITED_MS = 8000;
const POLL_ERROR_MS = 6000;
/** Phases the signer may decline in -- including while VNeID waits for their confirmation
 * (CAS allows it); not once VNeID returned a signature. */
/** Once a send reached the VNeID app it can no longer be refused here; only
 * before the first send, or after one ended without a signature. */
const REJECTABLE_PHASES = new Set(['idle', 'retry', 'ended']);
/** A send ended without a signature (EXPIRED/FAILED/REJECTED). */
const ENDED_PHASES = new Set(['retry', 'ended']);

/** Polls after COMPLETED while CAS hasn't issued the signed file's identityKey yet. */
const MAX_KEY_POLLS = 5;
/** A lookup this close to its 15 minutes is looked up again rather than reused. */
const LOOKUP_MARGIN_MS = 60_000;

type Lookup = {
  lookupId: string;
  expiresAtMs: number;
  recheckAt: number;
  certificates: VneidCertificate[];
};
type Busy = 'lookup' | 'send' | null;

export interface LinkSignedResult {
  identityKey: string;
  orgIdSigned?: string;
  signedAt?: string | null;
}

const linkCertKey = (stepId: string) => `kysoqr.linkCert:${stepId}`;

function readLinkCert(stepId: string): VneidCertSummary | null {
  try {
    return typeof window === 'undefined'
      ? null
      : parseCertSummary(window.sessionStorage.getItem(linkCertKey(stepId)));
  } catch {
    return null;
  }
}

function writeLinkCert(stepId: string, summary: VneidCertSummary): void {
  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem(linkCertKey(stepId), JSON.stringify(summary));
    }
  } catch {
    // non-critical
  }
}

function clearLinkCert(stepId: string): void {
  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem(linkCertKey(stepId));
    }
  } catch {
    // non-critical
  }
}

/**
 * Signing a business workflow's VNeID step from the emailed link
 * (`/s/{linkToken}/`, `mode = SIGN`):
 *
 * 1. "Sign with VNeID" → POST /api/sign/link/certs (the server finds the step
 *    from linkToken + CCCD, the citizen ID number) → pick a certificate;
 * 2. POST /api/sign/link/send → CAS pushes the request to the VNeID app;
 * 3. poll GET /api/sign/status?signRequestId=<step id> while VNeID's answer
 *    is pending. EXPIRED/FAILED/REJECTED with `canSend` → send again (at
 *    most 5 per step, free).
 *
 * The CCCD comes from the page's state and is only ever sent in POST bodies.
 */
export function LinkVneidSign({
  linkToken,
  cccd,
  stepId,
  initialRemoteSign,
  onLinkDead,
  onSigned,
  embedded = false,
  actionsSlot = null,
}: {
  linkToken: string;
  cccd: string;
  stepId: string;
  initialRemoteSign: LinkRemoteSign | null;
  /** The link died meanwhile (locked/expired/replaced): the page shows its dead end. */
  onLinkDead: (error: string) => void;
  /** The step is signed and CAS issued the signed copy's key: the page shows that copy. */
  onSigned: (result: LinkSignedResult) => void;
  /** Inside the sign link page's "Signing details" pane: a soft box instead of
   * a card of its own (no card in a card), full-width button. */
  embedded?: boolean;
  /** Where to draw the agree box + buttons (under the PDF); null = in place. */
  actionsSlot?: HTMLElement | null;
}) {
  const { t } = useTranslation();
  /** Phones: the side pane is a bottom sheet; this block draws the bottom buttons. */
  const { mobile, infoOpen, openInfo } = useLinkMobile();
  const [remote, setRemote] = useState<LinkRemoteSign | null>(initialRemoteSign);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  /** One certificate lookup / send at a time; one reject. Double clicks are dropped. */
  const signLock = useInFlight();
  const rejectLock = useInFlight();
  const [error, setError] = useState<string | null>(null);
  const [noCert, setNoCert] = useState(false);
  /** Start of the 5-minute no-certificate window (NO_CERT_RECHECK_MS): "Check again" waits for its end. */
  const [noCertSince, setNoCertSince] = useState<number | null>(null);
  const recheckLeft = useCountdown(
    noCert && noCertSince !== null ? noCertSince + NO_CERT_RECHECK_MS : null
  );
  const recheckWaiting = recheckLeft !== null && recheckLeft > 0;
  /** VNeID says the certificate is registered but not activated: the activation
   * guide, and "Check again" once CAS's Retry-After is over (epoch ms). */
  const [notActivatedUntil, setNotActivatedUntil] = useState<number | null>(null);
  const notActivated = notActivatedUntil !== null;
  const notActivatedLeft = useCountdown(notActivatedUntil);
  const notActivatedWaiting = notActivatedLeft !== null && notActivatedLeft > 0;
  const [sendLimit, setSendLimit] = useState(false);
  /** Bumped to poll right away (countdown over, ACTION_NOT_ALLOWED). */
  const [pollNonce, setPollNonce] = useState(0);
  const [chosenCertState, setChosenCertState] = useState<{
    stepId: string;
    cert: VneidCertSummary | null;
  }>(() => ({ stepId, cert: readLinkCert(stepId) }));
  const chosenCert =
    chosenCertState.stepId === stepId ? chosenCertState.cert : readLinkCert(stepId);
  const setChosenCert = useCallback(
    (cert: VneidCertSummary | null) => setChosenCertState({ stepId, cert }),
    [stepId]
  );

  /** The "I have read … and agree to sign" checkbox: required before "Sign with VNeID" (kept for a resend). */
  const [agreed, setAgreed] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [rejected, setRejected] = useState(false);
  /** Polls done since the step became COMPLETED without an identityKey. */
  const [keyPolls, setKeyPolls] = useState(0);
  /** Set once the signed copy's identityKey arrived (the ref guards onSigned against a 2nd call). */
  const [hasKey, setHasKey] = useState(false);
  const signedKey = useRef<string | null>(null);
  // The poll loop must not restart when the parent re-renders with a new callback.
  const onSignedRef = useRef(onSigned);
  useEffect(() => {
    onSignedRef.current = onSigned;
  }, [onSigned]);

  const phase = linkStepPhase(remote);
  useEffect(() => {
    if (phase === 'signed' || phase === 'cancelled' || rejected) {
      clearLinkCert(stepId);
    }
  }, [phase, rejected, stepId]);
  // After COMPLETED, keep reading a few times until the signed file's key shows up.
  const awaitingKey = phase === 'signed' && !hasKey && keyPolls < MAX_KEY_POLLS;
  const polling = !rejected && (POLLING_PHASES.has(phase) || awaitingKey);
  // ~5 minutes of polling per send; then "Refresh status" reads once per click.
  const pollKey = `${stepId}:${remote?.sendCount ?? 0}`;
  const pollBudget = usePollBudget(pollKey, POLL_MS);
  const takePoll = pollBudget.take;
  const [refreshing, setRefreshing] = useState(false);

  const expiresAtMs = phase === 'waiting' && remote?.expiresAt ? Date.parse(remote.expiresAt) : NaN;
  const pollNow = useCallback(() => setPollNonce((n) => n + 1), []);
  const secondsLeft = useCountdown(Number.isFinite(expiresAtMs) ? expiresAtMs : null, pollNow);

  // The centered countdown + guide popup, as in the signing wizard: opens by
  // itself on each send while it is out, can be closed and reopened.
  const inFlight = !rejected && POLLING_PHASES.has(phase);
  const sendKey = remote?.sendCount ?? 0;
  const [guideOpen, setGuideOpen] = useState(inFlight);
  const [guideFor, setGuideFor] = useState({ sendKey, inFlight });
  if (guideFor.sendKey !== sendKey || guideFor.inFlight !== inFlight) {
    setGuideFor({ sendKey, inFlight });
    setGuideOpen(inFlight);
  }

  /** One read of the step's status: the next poll delay, and the new remoteSign if any. */
  const readStatus = useCallback(async (): Promise<{
    delay: number;
    remoteSign?: LinkRemoteSign;
    identityKey?: string;
    orgIdSigned?: string;
    signedAt?: string | null;
  }> => {
    try {
      const res = await vneidFetch<{
        remoteSign?: LinkRemoteSign;
        identityKey?: string;
        orgIdSigned?: string;
        signedAt?: string | null;
      }>(`/api/sign/status?signRequestId=${encodeURIComponent(stepId)}`, { cache: 'no-store' });
      if (res.ok) {
        return {
          delay: POLL_MS,
          remoteSign: res.data.remoteSign,
          identityKey: res.data.identityKey || undefined,
          orgIdSigned: res.data.orgIdSigned || undefined,
          signedAt: res.data.signedAt ?? null,
        };
      }
      if (res.status === 429) {
        return { delay: Math.max(POLL_RATE_LIMITED_MS, (res.retryAfterSeconds ?? 0) * 1000) };
      }
    } catch {
      // network hiccup: try again a bit later
    }
    return { delay: POLL_ERROR_MS };
  }, [stepId]);

  /**
   * The step as its signer sees it: POST /api/sign/link (linkToken + CCCD).
   * Read on any end state and after ACTION_NOT_ALLOWED -- GET /api/sign/status
   * answers from the requester's side, where `canSend` is always false, so
   * its end states would wrongly read "no send left". null = not read (try
   * again later; a dead link has gone to the page's dead end).
   */
  const readSignerView = useCallback(async (): Promise<LinkRemoteSign | null> => {
    try {
      const res = await postJson<{ remoteSign?: LinkRemoteSign | null }>('/api/sign/link', {
        linkToken,
        identificationNumber: cccd,
      });
      if (res.ok) return res.data.remoteSign ?? { status: 'NOT_SENT' };
      const code = res.data.error;
      if (code && LINK_DEAD_ERRORS.has(code)) onLinkDead(code);
    } catch {
      // network hiccup: the caller tries again
    }
    return null;
  }, [cccd, linkToken, onLinkDead]);

  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    let timer: number | undefined;
    const schedule = (delay: number) => {
      timer = window.setTimeout(async () => {
        const status = await readStatus();
        const { identityKey } = status;
        let { delay: next, remoteSign } = status;
        if (remoteSign && ENDED_PHASES.has(linkStepPhase(remoteSign))) {
          // Ended: whether it can be sent again is the signer's view, not the requester's.
          remoteSign = (await readSignerView()) ?? undefined;
          if (!remoteSign) next = POLL_ERROR_MS;
        }
        if (cancelled) return;
        if (remoteSign) setRemote(remoteSign);
        if (identityKey && signedKey.current === null) {
          // COMPLETED: CAS issued the signed copy -- the page swaps it in.
          signedKey.current = identityKey;
          setHasKey(true);
          onSignedRef.current({
            identityKey,
            orgIdSigned: status.orgIdSigned,
            signedAt: status.signedAt,
          });
        }
        if (remoteSign && linkStepPhase(remoteSign) === 'signed') setKeyPolls((n) => n + 1);
        setRefreshing(false);
        if (takePoll()) schedule(next);
      }, delay);
    };
    schedule(pollNonce > 0 ? 0 : POLL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [polling, pollNonce, pollKey, takePoll, readStatus, readSignerView]);

  /** An error body from /api/sign/link/* → what the card shows. */
  const handleError = useCallback(
    (code: string | undefined, retryAfterSeconds: number | null, status: number) => {
      if (code && LINK_DEAD_ERRORS.has(code)) {
        onLinkDead(code);
        return;
      }
      if (code === 'SIGN_LINK_NOT_SIGNABLE') {
        setError(t('signLink.sign.notSignable'));
        return;
      }
      if (status === 429) {
        setError(t('vneid.errors.rateLimited', { time: formatCountdown(retryAfterSeconds ?? 60) }));
        return;
      }
      if (code === 'VNEID_CERT_UNAVAILABLE') {
        setNotActivatedUntil(Date.now() + (retryAfterSeconds ?? CERT_UNAVAILABLE_RETRY_S) * 1000);
        return;
      }
      setError(t(vneidErrorKey(code)));
    },
    [onLinkDead, t]
  );

  const startSign = useCallback(
    async (forceRefresh = false) => {
      if (busy || (noCert && recheckWaiting) || notActivatedWaiting) return;
      setError(null);
      setNoCert(false);
      setNotActivatedUntil(null);
      if (!forceRefresh && lookup && lookup.expiresAtMs - Date.now() > LOOKUP_MARGIN_MS) {
        setPickerOpen(true);
        return;
      }
      if (!signLock.start()) return;
      setBusy('lookup');
      const lookedUpAt = Date.now();
      try {
        const res = await postJson<{ certLookup?: CertLookupResult }>('/api/sign/link/certs', {
          linkToken,
          identificationNumber: cccd,
        });
        const certLookup = res.data.certLookup;
        if (!res.ok || !certLookup) {
          setPickerOpen(false);
          handleError(res.data.error, res.retryAfterSeconds, res.status);
          return;
        }
        if (!certLookup.certificates.some((cert) => cert.selectable)) {
          setPickerOpen(false);
          setLookup(null);
          setNoCert(true);
          // 5 minutes from the first lookup; a recheck inside them keeps it.
          setNoCertSince((prev) => noCertWindowStart(prev, lookedUpAt));
          return;
        }
        setNoCertSince(null);
        const expires = certLookup.expiresAt ? Date.parse(certLookup.expiresAt) : NaN;
        setLookup({
          lookupId: certLookup.lookupId,
          expiresAtMs: Number.isFinite(expires) ? expires : Date.now() + 15 * 60_000,
          recheckAt: lookedUpAt + NO_CERT_RECHECK_MS,
          certificates: certLookup.certificates,
        });
        setPickerOpen(true);
      } catch {
        setPickerOpen(false);
        setError(t('signLink.error.network'));
      } finally {
        setBusy(null);
        signLock.end();
      }
    },
    [
      busy,
      cccd,
      handleError,
      linkToken,
      lookup,
      t,
      signLock,
      noCert,
      recheckWaiting,
      notActivatedWaiting,
    ]
  );

  const send = useCallback(
    async (certificate: VneidCertificate) => {
      if (!lookup || busy || !signLock.start()) return;
      setBusy('send');
      setError(null);
      const summary = certSummary(certificate);
      setChosenCert(summary);
      writeLinkCert(stepId, summary);
      try {
        const res = await postJson<{ remoteSign?: LinkRemoteSign }>('/api/sign/link/send', {
          linkToken,
          identificationNumber: cccd,
          lookupId: lookup.lookupId,
          credentialId: certificate.credentialId,
        });
        setPickerOpen(false);
        if (res.ok) {
          setRemote(res.data.remoteSign ?? { status: 'SENDING' });
          return;
        }
        clearLinkCert(stepId);
        setChosenCert(null);
        const code = res.data.error;
        if (code === 'VNEID_LOOKUP_EXPIRED' || code === 'VNEID_CREDENTIAL_INVALID') setLookup(null);
        if (code === 'VNEID_SEND_LIMIT') {
          setSendLimit(true);
          return;
        }
        if (code === 'ACTION_NOT_ALLOWED') {
          // CAS refused the send: say so as is, and show the step as CAS has it now.
          setError(t('signLink.sign.sendNotAllowed'));
          const remoteSign = await readSignerView();
          if (remoteSign) setRemote(remoteSign);
          pollNow();
          return;
        }
        handleError(code, res.retryAfterSeconds, res.status);
      } catch {
        clearLinkCert(stepId);
        setChosenCert(null);
        setPickerOpen(false);
        setError(t('signLink.error.network'));
      } finally {
        setBusy(null);
        signLock.end();
      }
    },
    [
      busy,
      cccd,
      handleError,
      linkToken,
      lookup,
      pollNow,
      readSignerView,
      setChosenCert,
      stepId,
      t,
      signLock,
    ]
  );

  /** Decline the step (confirmed in LinkRejectDialog): stops the whole workflow. */
  const reject = async (reason: string) => {
    if (rejecting || !rejectLock.start()) return;
    setRejecting(true);
    setRejectError(null);
    try {
      const res = await postJson('/api/sign/link/reject', {
        linkToken,
        identificationNumber: cccd,
        ...(reason ? { reason } : {}),
      });
      if (res.ok) {
        setRejected(true);
        setRejectOpen(false);
        return;
      }
      const code = res.data.error;
      if (code && LINK_DEAD_ERRORS.has(code)) {
        setRejectOpen(false);
        onLinkDead(code);
        return;
      }
      if (code === 'ACTION_NOT_ALLOWED') {
        // Signed meanwhile (or the workflow stopped): show the new state.
        setRejectOpen(false);
        setError(t('signLink.reject.notAllowed'));
        const remoteSign = await readSignerView();
        if (remoteSign) setRemote(remoteSign);
        pollNow();
        return;
      }
      setRejectError(
        res.status === 429
          ? t('vneid.errors.rateLimited', { time: formatCountdown(res.retryAfterSeconds ?? 60) })
          : code === 'SIGN_LINK_NOT_SIGNABLE'
            ? t('signLink.sign.notSignable')
            : t('signLink.reject.failed')
      );
    } catch {
      setRejectError(t('signLink.error.network'));
    } finally {
      setRejecting(false);
      rejectLock.end();
    }
  };

  // Rejected, with a slot under the PDF: one line there (like a signed step).
  if (rejected && actionsSlot) {
    return createPortal(
      <div
        role="status"
        data-testid="sign-link-vneid"
        className="flex items-center justify-center gap-2 rounded-b-xl border-t border-error-border bg-error-bg px-4 py-3 text-sm font-medium text-error-text shadow-[0_-4px_12px_rgba(0,0,0,0.08)]"
      >
        <Icon icon="lucide:octagon-x" className="h-5 w-5 shrink-0" />
        <span>{t('signLink.reject.doneLine')}</span>
      </div>,
      actionsSlot
    );
  }

  if (rejected) {
    return (
      <section
        role="status"
        data-testid="sign-link-vneid"
        className={`flex items-start gap-3 border border-border-subtle ${
          embedded ? 'rounded-xl bg-surface-soft p-3' : 'mt-4 rounded-2xl bg-white p-5 shadow-sm'
        }`}
      >
        <Icon icon="lucide:octagon-x" className="mt-0.5 h-6 w-6 shrink-0 text-error-text" />
        <div>
          <h2 className="text-base font-semibold text-text-main">
            {t('signLink.reject.doneTitle')}
          </h2>
          <p className="mt-1 text-sm text-text-secondary">{t('signLink.reject.doneBody')}</p>
        </div>
      </section>
    );
  }

  // Signed, with a slot under the PDF: one info line there, nothing in the side panel.
  if (phase === 'signed' && actionsSlot) {
    return createPortal(
      <div
        role="status"
        data-testid="sign-link-vneid"
        className={`flex items-center justify-center gap-2 rounded-b-xl border-t border-green-200 bg-green-50 px-4 py-3 text-sm font-medium text-green-800 shadow-[0_-4px_12px_rgba(0,0,0,0.08)] ${
          mobile && !awaitingKey ? 'hidden' : ''
        }`}
      >
        {awaitingKey ? (
          <InlineSpinner />
        ) : (
          <Icon icon="lucide:circle-check" className="h-5 w-5 shrink-0 text-green-600" />
        )}
        <span>
          {awaitingKey ? t('signLink.sign.fetchingSigned') : t('signLink.sign.signedLine')}
        </span>
      </div>,
      actionsSlot
    );
  }

  if (phase === 'signed' || phase === 'cancelled') {
    const signed = phase === 'signed';
    return (
      <section
        role="status"
        data-testid="sign-link-vneid"
        className={`flex items-start gap-3 border ${
          embedded ? 'rounded-xl p-3' : 'mt-4 rounded-2xl p-5 shadow-sm'
        } ${signed ? 'border-green-200 bg-green-50' : 'border-border-subtle bg-white'}`}
      >
        <Icon
          icon={signed ? 'lucide:circle-check' : 'lucide:circle-slash'}
          className={`mt-0.5 h-6 w-6 shrink-0 ${signed ? 'text-green-600' : 'text-text-muted'}`}
        />
        <div>
          <h2 className="text-base font-semibold text-text-main">
            {signed ? t('signLink.sign.signedTitle') : t('signLink.sign.cancelledTitle')}
          </h2>
          <p className="mt-1 text-sm text-text-secondary">
            {signed ? t('signLink.sign.signedBody') : t('signLink.sign.cancelledBody')}
          </p>
          {awaitingKey && (
            <p className="mt-2 flex items-center gap-2 text-sm text-text-secondary">
              <InlineSpinner />
              {t('signLink.sign.fetchingSigned')}
            </p>
          )}
        </div>
      </section>
    );
  }

  const canStart = !sendLimit && (phase === 'idle' || phase === 'retry');

  const canReject = REJECTABLE_PHASES.has(phase);
  const signLabel =
    busy === 'lookup'
      ? t('signLink.sign.checking')
      : busy === 'send'
        ? t('signLink.sign.sending')
        : phase === 'retry'
          ? t('signLink.sign.resend')
          : noCert || notActivated
            ? recheckWaiting || notActivatedWaiting
              ? t('vneid.noCert.recheckIn', {
                  time: formatCountdown((notActivated ? notActivatedLeft : recheckLeft) ?? 0),
                })
              : t('vneid.noCert.recheck')
            : t('vneid.submit');

  /** Phones: what the side pane is warning about, as one line over the buttons
   * ("View details" opens the sheet with the full text and its guide). */
  const mobileAlert = !mobile
    ? null
    : error ||
      (noCert
        ? t('vneid.noCert.title')
        : notActivated
          ? t('vneid.notActivated.title')
          : sendLimit
            ? t('signLink.sign.ended')
            : phase === 'retry' || phase === 'ended'
              ? (() => {
                  const { key, values } = linkStepError(remote);
                  return t(key, values);
                })()
              : null);

  /** The agree checkbox + "Decline to sign" · "Sign with VNeID": drawn under the PDF
   * (the page's `actionsSlot`) when given one, else right here. */
  const actionBar =
    canStart || canReject ? (
      <div
        className="flex flex-col overflow-hidden rounded-b-xl shadow-[0_-4px_12px_rgba(0,0,0,0.08)]"
        data-testid="sign-link-actions"
      >
        {mobile && mobileAlert && (
          <div
            role="alert"
            className="flex items-center gap-2 border-b border-error-border bg-error-bg px-4 py-2 text-xs text-error-text"
          >
            <Icon icon="lucide:triangle-alert" className="h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 line-clamp-2">{mobileAlert}</span>
            <button
              type="button"
              onClick={openInfo}
              className="shrink-0 font-semibold text-primary-strong underline-offset-2 hover:underline"
            >
              {t('review.viewInfo')}
            </button>
          </div>
        )}
        {/* Gone once ticked: the user has agreed, the row only takes room. */}
        {canStart && !agreed && (
          <label className="flex w-full cursor-pointer items-start gap-2.5 bg-gray-500/85 px-4 py-2 text-sm text-white backdrop-blur">
            <input
              type="checkbox"
              checked={agreed}
              onChange={(e) => setAgreed(e.target.checked)}
              disabled={busy !== null}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-white accent-primary"
              data-testid="sign-link-agree"
            />
            <span>{t('signLink.sign.agree')}</span>
          </label>
        )}
        <div className="flex w-full flex-wrap justify-center gap-2 border-t border-border-subtle bg-surface-soft-strong/90 px-4 py-2 backdrop-blur">
          {canReject && (
            <button
              type="button"
              onClick={() => {
                setRejectError(null);
                setRejectOpen(true);
              }}
              disabled={busy !== null}
              // Phones, while checking / sending: out of the way, so the longer
              // label ("Checking your certificate…") gets the whole row.
              className={`inline-flex h-9 min-w-[140px] items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-red-600 px-4 text-sm font-semibold text-white shadow-sm hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50 max-sm:flex-1 ${
                busy ? 'max-sm:hidden' : ''
              }`}
            >
              <Icon icon="lucide:octagon-x" className="h-4 w-4" />
              {t('signLink.reject.button')}
            </button>
          )}
          {canStart && (
            <button
              type="button"
              onClick={() => void startSign()}
              disabled={
                !agreed || busy !== null || (noCert && recheckWaiting) || notActivatedWaiting
              }
              className="inline-flex h-9 min-w-[150px] items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-4 text-sm font-semibold text-white shadow-sm hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-w-0 max-sm:flex-1"
            >
              {busy ? (
                <ButtonSpinner />
              ) : (
                <Icon
                  icon={phase === 'retry' ? 'lucide:rotate-cw' : 'lucide:pen-line'}
                  className="h-4 w-4"
                />
              )}
              <span className="min-w-0 truncate">{signLabel}</span>
            </button>
          )}
        </div>
      </div>
    ) : null;

  return (
    <div className={`flex flex-col gap-3 ${embedded ? '' : 'mt-4'}`} data-testid="sign-link-vneid">
      {polling ? (
        // Sent: the same compact card as signing yourself (the guide is its popup).
        <div aria-live="polite" className="flex flex-col gap-2">
          <VneidWaitingCard
            remaining={phase === 'waiting' ? secondsLeft : null}
            statusText={
              phase === 'processing'
                ? t('vneid.waiting.processing')
                : phase === 'sending'
                  ? t('vneid.waiting.sending')
                  : t('signStatus.pending')
            }
            onShowGuide={guideOpen || !inFlight ? null : () => setGuideOpen(true)}
          />
          {pollBudget.exhausted && (
            <PollStatusNotice
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                pollNow();
              }}
            />
          )}
        </div>
      ) : (
        <section
          className={
            embedded
              ? 'rounded-xl border border-border-subtle bg-surface-soft p-3'
              : 'rounded-2xl border border-border-subtle bg-white p-5 shadow-sm'
          }
        >
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-50">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/brand/vneid.svg" alt="" className="h-7 w-7" />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-text-main">{t('signLink.sign.title')}</h2>
            </div>
          </div>

          <div className="mt-3 flex flex-col gap-3">
            {phase === 'retry' || phase === 'ended' ? (
              <p role="alert" className="text-sm text-error-text">
                {(() => {
                  const { key, values } = linkStepError(remote);
                  return t(key, values);
                })()}
              </p>
            ) : (
              <p className="text-sm text-text-secondary">{t('signLink.sign.intro')}</p>
            )}
            {phase === 'ended' && !sendLimit && (
              <p role="alert" className="text-sm text-text-secondary">
                {t(linkStepEndedKey(remote))}
              </p>
            )}
            {sendLimit && (
              // CAS answered VNEID_SEND_LIMIT to this send.
              <p role="alert" className="text-sm text-text-secondary">
                {t('signLink.sign.ended')}
              </p>
            )}
            {noCert && (
              <div role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
                <p className="font-medium">{t('vneid.noCert.title')}</p>
                <p className="mt-1">{t('vneid.noCert.body')}</p>
                <ol className="mt-1 flex flex-col gap-0.5">
                  {[1, 2, 3, 4, 5].map((n) => (
                    <li key={n}>
                      {t('vneid.noCert.stepLabel', { n })} {t(`vneid.noCert.step${n}`)}
                    </li>
                  ))}
                </ol>
                <GuideStepperButton guide="vneidRegister" className="mt-2" />
              </div>
            )}
            {error && (
              <p role="alert" className="text-sm text-error-text">
                {error}
              </p>
            )}
            {notActivated && (
              <div role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
                <p className="font-medium">{t('vneid.notActivated.title')}</p>
                <p className="mt-1">{t('vneid.notActivated.hint')}</p>
                {/* Opened right away: the guide is the way out of this state. */}
                <GuideStepperButton guide="vneidActivate" defaultOpen className="mt-2" />
              </div>
            )}
          </div>
        </section>
      )}

      {polling && <SignerInfoCard maskedCccd={maskCccd(cccd)} certificate={chosenCert} />}

      {actionBar && (actionsSlot ? createPortal(actionBar, actionsSlot) : actionBar)}

      {/* Phones, sent: the countdown pill reopens the guide popup; "View
          details" opens the sheet (waiting card, signer, certificate). On
          <body>: the sheet around this block is transformed. */}
      {mobile &&
        polling &&
        !infoOpen &&
        !(guideOpen && inFlight) &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="pointer-events-none fixed inset-x-0 bottom-5 z-30 flex justify-center gap-2 px-4 lg:hidden">
            {inFlight && (
              <button
                type="button"
                onClick={() => setGuideOpen(true)}
                data-testid="sign-link-wait-pill"
                className="animate-ky-ripple pointer-events-auto inline-flex min-h-11 items-center gap-2 whitespace-nowrap rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white shadow-lg shadow-primary/30 transition-colors hover:bg-primary-strong"
              >
                {t('sign.waitConfirm')}
                {phase === 'waiting' && secondsLeft !== null && (
                  <span className="font-mono tabular-nums">{formatCountdown(secondsLeft)}</span>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={openInfo}
              data-testid="sign-link-wait-info"
              className="pointer-events-auto inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-full border border-primary/30 bg-white py-2 pl-4 pr-2 text-sm font-semibold text-primary-strong shadow-lg shadow-black/10 transition-colors hover:bg-surface-soft"
            >
              <span>{t('review.viewInfo')}</span>
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary/10">
                <Icon icon="lucide:chevrons-up" className="animate-scroll-cue h-4 w-4" />
              </span>
            </button>
          </div>,
          document.body
        )}

      {guideOpen && inFlight && (
        <WaitingGuideDialog
          maskedCccd={maskCccd(cccd)}
          remaining={phase === 'waiting' ? secondsLeft : null}
          statusText={
            phase === 'processing'
              ? t('vneid.waiting.processing')
              : phase === 'sending'
                ? t('vneid.waiting.sending')
                : t('signStatus.pending')
          }
          actionError={null}
          onClose={() => setGuideOpen(false)}
        />
      )}

      {rejectOpen && (
        <LinkRejectDialog
          submitting={rejecting}
          error={rejectError}
          onConfirm={(reason) => void reject(reason)}
          onClose={() => setRejectOpen(false)}
        />
      )}

      {pickerOpen && lookup && (
        <VneidCertificatePicker
          certificates={lookup.certificates}
          submitting={busy === 'send'}
          recheckAt={lookup.recheckAt}
          rechecking={busy === 'lookup'}
          onRecheck={() => void startSign(true)}
          onSubmit={(certificate) => void send(certificate)}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
