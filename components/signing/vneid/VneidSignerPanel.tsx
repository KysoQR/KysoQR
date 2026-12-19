'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import type { CertLookupResult, CreditOrder, CreditPricing } from '@/lib/cas/CasProvider';
import {
  CERT_UNAVAILABLE_RETRY_S,
  cccdDigits,
  formatCccd,
  formatCountdown,
  NO_CERT_RECHECK_MS,
  noCertWindowStart,
  isCompleteCccd,
  postJson,
  previewCreditToken,
  vneidErrorKey,
  vneidFetch,
  type VneidCertificate,
} from '@/lib/vneid/client';
import {
  clearCreditToken,
  clearPaidOrder,
  getCreditToken,
  getPaidOrder,
  saveCreditToken,
} from '@/lib/vneid/creditToken';
import { VneidCertificatePicker } from './VneidCertificatePicker';
import { VneidNoCertificate } from './VneidNoCertificate';
import { VneidPaymentDialog } from './VneidPaymentDialog';
import { getPendingOrderFor } from '@/lib/vneid/pendingOrder';
import { useCountdown } from './useCountdown';
import { useInFlight } from '@/lib/useInFlight';

/** What the wizard needs to submit a VNeID round. */
export interface VneidSubmitInput {
  identificationNumber: string;
  lookupId: string;
  credentialId: string;
  issuer: string | null;
  /** The chosen certificate, shown on the waiting pane. */
  certificate: VneidCertificate;
}

/** The submit's result as far as this panel cares: null = done (or an
 * error the wizard shows itself), else the API's error code. */
export type VneidSubmitError = string | null;

/** Used when a 429 carries no Retry-After. */
const DEFAULT_RETRY_AFTER_S = 60;

type CheckState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'noCredit' }
  | { kind: 'ready'; lookup: CertLookupResult; recheckAt: number }
  /** No usable certificate; `notActivated`: VNeID says one is registered but not activated. */
  | { kind: 'noCert'; recheckAt: number; notActivated?: boolean }
  | { kind: 'error'; messageKey: string; retryAt?: number };

/**
 * Right-pane signer section for "Sign yourself with VNeID". Shown as soon
 * as a file is loaded; under the CCCD (citizen ID) an "Add signature position" button (the PDF pane
 * already counts the boxes); one button, "Sign with VNeID", disabled until a box is placed and the CCCD (digits only, 4-4-4) has 12 digits.
 * Pressing it runs the credits check, then -- with a credit -- the
 * certificate lookup, and goes straight on:
 * - no credit: opens the payment dialog (paid -> check again -> picker);
 *   nothing stays in the pane -- pressing the button again reopens it;
 * - credit + usable certificate(s): opens the certificate picker;
 * - credit, no certificate: the no-certificate guide ("Check again" goes on the same way).
 * A result is reused until the CCCD is edited.
 */
export function VneidSignerPanel({
  canSign,
  canAddField,
  onAddField,
  submitting,
  pricing,
  onSubmit,
  restore = null,
  onDraftChange,
}: {
  /** A file is loaded and at least one box is placed. */
  canSign: boolean;
  /** The PDF is ready for a new box (same as the toolbar button). */
  canAddField: boolean;
  /** Same as the toolbar's "Add signature position": drops a box on the visible page.
   * Right under the CCCD so it isn't forgotten on the way to "Sign with VNeID".
   * Left out on phones, whose bottom bar already has that button. */
  onAddField?: () => void;
  submitting: boolean;
  /** VNeID credit pricing; null while loading or not on sale. */
  pricing: CreditPricing | null;
  onSubmit: (input: VneidSubmitInput) => Promise<VneidSubmitError>;
  /** Read once on mount: the round restored from its payment draft after a
   * reload (lib/signingDraft.ts) -- its CCCD, and whether the payment dialog
   * was open (it reopens if this tab's order for that CCCD still waits). */
  restore?: { cccd: string; paymentOpen: boolean } | null;
  /** The CCCD or the payment dialog changed: the wizard keeps the draft. */
  onDraftChange?: (draft: { cccd: string; paymentOpen: boolean }) => void;
}) {
  const { t } = useTranslation();
  const [cccd, setCccd] = useState(() => restore?.cccd ?? '');
  const cccdRef = useRef(cccd);
  /** Credit token saved in localStorage (3 days) for the current 12-digit CCCD. */
  const [cachedToken, setCachedToken] = useState<string | null>(null);
  const [editingToken, setEditingToken] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  /** "Copied" shown on the saved token's copy button for 2 s. */
  const [tokenCopied, setTokenCopied] = useState(false);
  const tokenCopiedTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (tokenCopiedTimerRef.current !== null) window.clearTimeout(tokenCopiedTimerRef.current);
    };
  }, []);
  const copySavedToken = async () => {
    // No Clipboard API (plain HTTP, some in-app browsers): don't claim "Copied".
    if (!cachedToken || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(cachedToken);
      setTokenCopied(true);
      if (tokenCopiedTimerRef.current !== null) window.clearTimeout(tokenCopiedTimerRef.current);
      tokenCopiedTimerRef.current = window.setTimeout(() => setTokenCopied(false), 2000);
    } catch {
      // Clipboard unavailable (e.g. non-secure context): nothing to copy from.
    }
  };
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [recoveredPaid, setRecoveredPaid] = useState<{ order: CreditOrder; token: string } | null>(
    null
  );
  /** One credits check + certificate lookup at a time (double clicks on "Sign with VNeID"). */
  const checkLock = useInFlight();
  /** Start of the 5-minute no-certificate window (see NO_CERT_RECHECK_MS), per CCCD. */
  const noCertSinceRef = useRef<{ cccd: string; at: number } | null>(null);
  const [check, setCheck] = useState<CheckState>({ kind: 'idle' });
  /** Result of the last credits check for this CCCD. null = not checked yet. */
  const [hasCredit, setHasCredit] = useState<boolean | null>(null);
  /** Credits usable right now, when CAS sent `availableCredits` -- else the
   * panel falls back to "some left" / "0 credits". */
  const [availableCredits, setAvailableCredits] = useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(
    () => Boolean(restore?.paymentOpen) && getPendingOrderFor(restore?.cccd ?? '') !== null
  );
  /** This tab's credit order for the CCCD still waits for payment while the
   * dialog is closed: "Reopen" brings it back. */
  const [pendingOrderWaiting, setPendingOrderWaiting] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only storage read
    setPendingOrderWaiting(isCompleteCccd(cccd) && !paymentOpen && getPendingOrderFor(cccd) !== null);
  }, [cccd, paymentOpen]);
  /** The open payment dialog says leaving now would lose something
   * (VneidPaymentDialog's `onLeaveGuardChange`). */
  const [dialogGuard, setDialogGuard] = useState(false);
  // An unpaid order (dialog open or closed), or a paid one whose token the
  // dialog shows but is not ticked as saved: the browser asks before the tab
  // is closed or left. A reload comes back (lib/signingDraft.ts); a closed
  // tab loses this tab's draft and the CCCD the order was made for.
  const leaveGuard = paymentOpen ? dialogGuard : pendingOrderWaiting;
  useEffect(() => {
    if (!leaveGuard) return;
    const warn = (e: BeforeUnloadEvent) => {
      // Dialog closed: `pendingOrderWaiting` is only re-read on CCCD / dialog
      // changes, so drop a stale prompt if the order is gone meanwhile
      // ("Clear history" in another tab, past its deadline).
      if (!paymentOpen && getPendingOrderFor(cccdRef.current) === null) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [leaveGuard, paymentOpen]);
  const onDraftChangeRef = useRef(onDraftChange);
  useEffect(() => {
    onDraftChangeRef.current = onDraftChange;
  });
  useEffect(() => {
    onDraftChangeRef.current?.({ cccd, paymentOpen });
  }, [cccd, paymentOpen]);
  const [refreshingCerts, setRefreshingCerts] = useState(false);
  const complete = isCompleteCccd(cccd);
  const checking = check.kind === 'checking';
  const readyRecheckAt = check.kind === 'ready' ? check.recheckAt : null;
  const readyRemaining = useCountdown(readyRecheckAt);
  const readyWaiting = readyRemaining !== null && readyRemaining > 0;
  const canSignRef = useRef(canSign);
  useEffect(() => {
    canSignRef.current = canSign;
  }, [canSign]);

  // Load cached token (or recover token from a paid order created before the signing tab closed)
  // whenever the CCCD reaches 12 digits.
  useEffect(() => {
    if (!complete) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clear cached token when CCCD becomes incomplete
      setCachedToken(null);
      setEditingToken(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      const saved = await getCreditToken(cccd);
      if (cancelled) return;
      if (saved) {
        setCachedToken(saved);
        setEditingToken(false);
        return;
      }
      setCachedToken(null);
      const paidOrderId = getPaidOrder();
      if (!paidOrderId) return;
      try {
        const res = await postJson<{
          creditAccessToken?: string;
          availableCredits?: number;
        }>(`/api/vneid/credits/orders/${encodeURIComponent(paidOrderId)}/token`, {
          identificationNumber: cccd,
        });
        if (cancelled) return;
        if (res.status === 404 || res.status === 409) {
          clearPaidOrder();
          return;
        }
        if (!res.ok || !res.data.creditAccessToken) return;
        const token = res.data.creditAccessToken;
        await saveCreditToken(cccd, token);
        clearPaidOrder();
        if (cancelled) return;
        setCachedToken(token);
        setEditingToken(false);
        setTokenInput('');
        setTokenError(null);

        let order: CreditOrder | null = null;
        try {
          const orderRes = await vneidFetch<{ order?: CreditOrder }>(
            `/api/vneid/credits/orders/${encodeURIComponent(paidOrderId)}`
          );
          if (orderRes.ok && orderRes.data.order) order = orderRes.data.order;
        } catch {
          // fallback below
        }
        if (cancelled) return;
        const fallbackOrder: CreditOrder = order ?? {
          orderId: paidOrderId,
          status: 'PAID',
          quantity: res.data.availableCredits ?? 1,
          amount: 0,
          currency: 'VND',
          checkoutUrl: null,
          qrCode: null,
          bin: null,
          accountNumber: null,
          accountName: null,
          expiredAt: null,
          paidAt: new Date().toISOString(),
          creditedAt: null,
          creditAccessToken: null,
        };
        setRecoveredPaid({ order: fallbackOrder, token });
        setPaymentOpen(true);
      } catch {
        // non-critical recovery attempt
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cccd, complete]);

  const retryAt = check.kind === 'error' ? (check.retryAt ?? null) : null;
  const clearRetry = useCallback(
    () =>
      setCheck((current) =>
        current.kind === 'error' && current.retryAt ? { kind: 'idle' } : current
      ),
    []
  );
  const retryIn = useCountdown(retryAt, clearRetry);

  const failWith = (res: {
    data: { error?: string };
    retryAfterSeconds: number | null;
    status: number;
  }) => {
    console.warn('[vneid] request failed', res.status, res.data);
    setPickerOpen(false);
    if (res.data.error === 'VNEID_CERT_UNAVAILABLE') {
      // Same screen as "no certificate", with the activation guide; CAS asks for a pause.
      setCheck({
        kind: 'noCert',
        notActivated: true,
        recheckAt: Date.now() + (res.retryAfterSeconds ?? CERT_UNAVAILABLE_RETRY_S) * 1000,
      });
      return;
    }
    const messageKey = vneidErrorKey(res.data.error);
    setCheck({
      kind: 'error',
      messageKey,
      retryAt:
        res.status === 429
          ? Date.now() + (res.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_S) * 1000
          : undefined,
    });
  };

  /** Credits check + certificate lookup; `openNext` then opens what comes
   * next (payment dialog or certificate picker). `keepReady` keeps what is
   * on screen (ready card/picker, or the no-certificate notice and its popup)
   * mounted while refreshing. */
  const runCheck = async (openNext = true, explicitToken?: string, keepReady = false) => {
    if (!complete || checking || refreshingCerts || !checkLock.start()) return;
    try {
      await doCheck(openNext, explicitToken, keepReady);
    } finally {
      setRefreshingCerts(false);
      checkLock.end();
    }
  };

  const handleTokenDenied = async (
    targetCccd: string,
    errorCode?: string,
    clearSaved = true
  ) => {
    if (clearSaved) await clearCreditToken(targetCccd);
    if (cccdRef.current !== targetCccd) return;
    setPickerOpen(false);
    if (clearSaved) setCachedToken(null);
    setHasCredit(null);
    setAvailableCredits(null);
    setTokenError(t(vneidErrorKey(errorCode ?? 'VNEID_CREDIT_ACCESS_DENIED')));
    setCheck({ kind: 'idle' });
  };

  const doCheck = async (openNext: boolean, explicitToken?: string, keepReady = false) => {
    const targetCccd = cccd;
    if (keepReady) setRefreshingCerts(true);
    else setCheck({ kind: 'checking' });
    setTokenError(null);
    try {
      let token = (explicitToken ?? '').trim();
      let fromManualInput = false;
      if (!token) {
        if (editingToken) {
          token = tokenInput.trim();
          fromManualInput = Boolean(token);
        } else if (tokenInput.trim()) {
          token = tokenInput.trim();
          fromManualInput = true;
        } else {
          token = cachedToken ?? (await getCreditToken(targetCccd)) ?? '';
        }
      }
      if (cccdRef.current !== targetCccd) return;

      if (!token) {
        setHasCredit(false);
        setAvailableCredits(null);
        setCheck({ kind: 'noCredit' });
        if (openNext) setPaymentOpen(true);
        return;
      }

      const credits = await postJson<{ hasCredit?: boolean; availableCredits?: number }>(
        '/api/vneid/credits/check',
        { identificationNumber: targetCccd, creditAccessToken: token }
      );
      if (cccdRef.current !== targetCccd) return;
      if (!credits.ok) {
        if (
          credits.status === 403 ||
          credits.data.error === 'VNEID_CREDIT_ACCESS_DENIED' ||
          credits.data.error === 'INVALID_CREDIT_ACCESS_TOKEN'
        ) {
          await handleTokenDenied(
            targetCccd,
            credits.data.error,
            !fromManualInput || token === cachedToken
          );
          return;
        }
        return failWith(credits);
      }
      setHasCredit(Boolean(credits.data.hasCredit));
      setAvailableCredits(
        typeof credits.data.availableCredits === 'number' ? credits.data.availableCredits : null
      );
      if (!credits.data.hasCredit) {
        setPickerOpen(false);
        setCheck({ kind: 'noCredit' });
        if (openNext) setPaymentOpen(true);
        return;
      }

      const lookedUpAt = Date.now();
      const lookup = await postJson<{ certLookup?: CertLookupResult }>('/api/vneid/certs/lookup', {
        identificationNumber: targetCccd,
        creditAccessToken: token,
      });
      if (cccdRef.current !== targetCccd) return;
      if (!lookup.ok) {
        if (
          lookup.status === 403 ||
          lookup.data.error === 'VNEID_CREDIT_ACCESS_DENIED' ||
          lookup.data.error === 'INVALID_CREDIT_ACCESS_TOKEN'
        ) {
          await handleTokenDenied(
            targetCccd,
            lookup.data.error,
            !fromManualInput || token === cachedToken
          );
          return;
        }
        if (lookup.data.error === 'VNEID_CREDIT_REQUIRED') {
          setPickerOpen(false);
          setHasCredit(false);
          setAvailableCredits(null);
          setCheck({ kind: 'noCredit' });
          if (openNext) setPaymentOpen(true);
          return;
        }
        return failWith(lookup);
      }
      if (fromManualInput) {
        await saveCreditToken(targetCccd, token);
        if (cccdRef.current === targetCccd) {
          setCachedToken(token);
          setEditingToken(false);
          setTokenInput('');
        }
      }
      const result = lookup.data.certLookup;
      if (!result || !result.certificates.some((cert) => cert.selectable)) {
        // 5 minutes from the first lookup of this CCCD; a recheck keeps it.
        setPickerOpen(false);
        const prev = noCertSinceRef.current;
        const since = noCertWindowStart(prev?.cccd === targetCccd ? prev.at : null, lookedUpAt);
        noCertSinceRef.current = { cccd: targetCccd, at: since };
        return setCheck({ kind: 'noCert', recheckAt: since + NO_CERT_RECHECK_MS });
      }
      noCertSinceRef.current = null;
      setCheck({ kind: 'ready', lookup: result, recheckAt: lookedUpAt + NO_CERT_RECHECK_MS });
      if (openNext) setPickerOpen(true);
    } catch (err) {
      console.warn('[vneid] check failed', err);
      if (cccdRef.current === targetCccd) {
        setPickerOpen(false);
        setCheck({ kind: 'error', messageKey: 'vneid.errors.generic' });
      }
    }
  };

  // Paid: close the payment dialog and check again using the new token.
  const runCheckRef = useRef(runCheck);
  useEffect(() => {
    runCheckRef.current = runCheck;
  });
  const handlePaid = useCallback((token: string) => {
    setPaymentOpen(false);
    setRecoveredPaid(null);
    setCachedToken(token);
    setEditingToken(false);
    setTokenInput('');
    setTokenError(null);
    void runCheckRef.current(canSignRef.current, token);
  }, []);

  const handlePick = async (certificate: VneidCertificate) => {
    if (check.kind !== 'ready') return;
    const error = await onSubmit({
      identificationNumber: cccd,
      lookupId: check.lookup.lookupId,
      credentialId: certificate.credentialId,
      issuer: certificate.issuer ?? certificate.provider,
      certificate,
    });
    if (!error) {
      setPickerOpen(false);
      return;
    }
    // The ones that mean "check again"; anything else the wizard shows itself.
    if (error === 'VNEID_CREDIT_REQUIRED') {
      setPickerOpen(false);
      setHasCredit(false);
      setAvailableCredits(null);
      setCheck({ kind: 'noCredit' });
    } else if (error === 'VNEID_LOOKUP_EXPIRED' || error === 'VNEID_CREDENTIAL_INVALID') {
      setPickerOpen(false);
      setCheck({ kind: 'error', messageKey: vneidErrorKey(error) });
    }
  };

  /** "Sign with VNeID": reuse a fresh result, else check first. */
  const handleSignClick = () => {
    if (!canSign || submitting) return;
    if (check.kind === 'ready') return setPickerOpen(true);
    if (check.kind === 'noCredit') return setPaymentOpen(true);
    void runCheck();
  };

  const ready = check.kind === 'ready' ? check : null;
  const certCount = ready ? ready.lookup.certificates.filter((cert) => cert.selectable).length : 0;
  const cccdError = cccd && !complete ? t('vneid.cccdIncomplete') : null;
  const signDisabled =
    !canSign || !complete || checking || submitting || retryAt !== null || check.kind === 'noCert';

  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <label htmlFor="vneid-cccd" className="block text-xs font-medium text-text-main">
          {t('vneid.cccdLabel')}
        </label>
        <div className="flex">
          <input
            id="vneid-cccd"
            value={formatCccd(cccd)}
            onChange={(e) => {
              const next = cccdDigits(e.target.value);
              if (next === cccd) return;
              cccdRef.current = next;
              setCccd(next);
              setHasCredit(null);
              setAvailableCredits(null);
              setTokenInput('');
              setTokenError(null);
              setCachedToken(null);
              setEditingToken(false);
              setShowToken(false);
              setRecoveredPaid(null);
              // A different CCCD must be checked again.
              setCheck((current) =>
                current.kind === 'error' && current.retryAt ? current : { kind: 'idle' }
              );
              setPickerOpen(false);
              setPaymentOpen(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSignClick();
            }}
            inputMode="numeric"
            autoComplete="off"
            placeholder={t('vneid.cccdPlaceholder')}
            disabled={submitting}
            aria-invalid={cccdError ? true : undefined}
            aria-describedby={cccdError ? 'vneid-cccd-error' : undefined}
            className={`min-w-0 flex-1 rounded-lg border bg-white px-3 py-1.5 font-mono text-sm tracking-wider text-text-main shadow-sm outline-none focus:ring-2 disabled:bg-gray-50 placeholder:font-sans placeholder:text-xs placeholder:tracking-normal ${
              cccdError
                ? 'border-error-border focus:border-error-text focus:ring-error-text/30'
                : 'border-border-subtle focus:border-primary focus:ring-primary/30'
            }`}
          />
        </div>
        {cccdError && (
          <p id="vneid-cccd-error" role="alert" className="text-[11px] text-error-text">
            {cccdError}
          </p>
        )}
      </div>

      {complete && cachedToken && !editingToken ? (
        <div data-testid="vneid-saved-token" className="w-full space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="block text-xs font-medium text-text-main">
              {t('vneid.token.savedLabel')}
            </span>
            <button
              type="button"
              disabled={submitting || checking}
              onClick={() => {
                setEditingToken(true);
                setTokenInput('');
                setTokenError(null);
                setHasCredit(null);
                setAvailableCredits(null);
                setCheck((current) =>
                  current.kind === 'error' && current.retryAt ? current : { kind: 'idle' }
                );
              }}
              className="shrink-0 text-xs font-semibold text-primary-strong hover:underline disabled:opacity-50"
            >
              {t('vneid.token.useDifferent')}
            </button>
          </div>
          <div className="flex w-full items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-1.5 font-mono text-sm tracking-wider text-emerald-950 shadow-sm">
            <Icon icon="lucide:key-round" className="h-4 w-4 shrink-0 text-emerald-700" />
            <span className="min-w-0 flex-1 truncate">{previewCreditToken(cachedToken)}</span>
            <button
              type="button"
              data-testid="vneid-copy-saved-token"
              onClick={() => void copySavedToken()}
              aria-label={tokenCopied ? t('vneid.payment.copiedToken') : t('vneid.payment.copyToken')}
              title={tokenCopied ? t('vneid.payment.copiedToken') : t('vneid.payment.copyToken')}
              className="-mr-1.5 flex h-7 w-7 shrink-0 items-center justify-center rounded text-emerald-700 hover:bg-emerald-100 hover:text-emerald-900"
            >
              <Icon icon={tokenCopied ? 'lucide:check' : 'lucide:copy'} className="h-4 w-4" />
            </button>
          </div>
          <p className="text-[11px] text-emerald-800">{t('vneid.token.usingSaved')}</p>
        </div>
      ) : (
        <div className="w-full space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="vneid-credit-token" className="block text-xs font-medium text-text-main">
              {t('vneid.token.label')}
            </label>
            {complete && cachedToken && editingToken && (
              <button
                type="button"
                disabled={submitting || checking}
                onClick={() => {
                  setEditingToken(false);
                  setTokenInput('');
                  setTokenError(null);
                  setHasCredit(null);
                  setAvailableCredits(null);
                  setCheck((current) =>
                    current.kind === 'error' && current.retryAt ? current : { kind: 'idle' }
                  );
                }}
                className="text-[11px] font-medium text-primary-strong hover:underline disabled:opacity-50"
              >
                {t('vneid.token.useSaved')}
              </button>
            )}
          </div>
          <div className="relative flex w-full items-center">
            <input
              id="vneid-credit-token"
              type={showToken ? 'text' : 'password'}
              value={tokenInput}
              onChange={(e) => {
                setTokenInput(e.target.value);
                setTokenError(null);
                setHasCredit(null);
                setAvailableCredits(null);
                setCheck((current) =>
                  current.kind === 'error' && current.retryAt ? current : { kind: 'idle' }
                );
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSignClick();
              }}
              autoComplete="off"
              placeholder={t('vneid.token.placeholder')}
              disabled={submitting}
              aria-invalid={tokenError ? true : undefined}
              aria-describedby={tokenError ? 'vneid-token-error' : undefined}
              className={`min-w-0 flex-1 rounded-lg border bg-white py-1.5 pl-3 pr-9 font-mono text-sm text-text-main shadow-sm outline-none focus:ring-2 disabled:bg-gray-50 placeholder:font-sans placeholder:text-xs ${
                tokenError
                  ? 'border-error-border focus:border-error-text focus:ring-error-text/30'
                  : 'border-border-subtle focus:border-primary focus:ring-primary/30'
              }`}
            />
            <button
              type="button"
              onClick={() => setShowToken((s) => !s)}
              aria-label={showToken ? t('vneid.token.hide') : t('vneid.token.show')}
              title={showToken ? t('vneid.token.hide') : t('vneid.token.show')}
              className="absolute right-1.5 flex h-7 w-7 items-center justify-center rounded text-text-muted hover:bg-gray-100 hover:text-text-main"
            >
              <Icon icon={showToken ? 'lucide:eye-off' : 'lucide:eye'} className="h-4 w-4" />
            </button>
          </div>
          {tokenError && (
            <p id="vneid-token-error" role="alert" className="text-[11px] text-error-text">
              {tokenError}
            </p>
          )}
        </div>
      )}

      {onAddField && (
      <button
        type="button"
        data-testid="vneid-placement"
        onClick={onAddField}
        disabled={!canAddField || submitting}
        className="inline-flex w-full items-center justify-center gap-1.5 rounded-full border border-primary bg-white px-4 py-2 text-sm font-semibold text-primary-strong transition hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Icon icon="lucide:plus" className="h-4 w-4" />
        {t('sign.addField')}
      </button>
      )}

      {pendingOrderWaiting && (
        <div
          data-testid="vneid-pending-order"
          className="flex items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Icon icon="lucide:hourglass" className="h-4 w-4 shrink-0 text-amber-600" />
            {t('vneid.payment.pendingNotice')}
          </span>
          <button
            type="button"
            onClick={() => setPaymentOpen(true)}
            disabled={submitting}
            className="shrink-0 font-semibold text-primary-strong hover:underline disabled:opacity-50"
          >
            {t('vneid.payment.reopen')}
          </button>
        </div>
      )}

      {hasCredit !== null && (
        <p
          data-testid="vneid-credits-left"
          className="flex items-center gap-1.5 rounded-lg bg-white px-3 py-2 text-xs text-text-secondary"
        >
          <Icon icon="lucide:ticket" className="h-3.5 w-3.5 shrink-0 text-primary-strong" />
          {t('vneid.creditsLeft.label')}{' '}
          <span
            className={`font-semibold ${hasCredit ? 'text-primary-strong' : 'text-error-text'}`}
          >
            {!hasCredit
              ? t('vneid.creditsLeft.none')
              : availableCredits !== null
                ? t('vneid.creditsLeft.count', { count: availableCredits })
                : t('vneid.creditsLeft.some')}
          </span>
        </p>
      )}

      {ready && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs text-emerald-800"
        >
          <p className="flex items-center gap-1.5 font-semibold">
            <Icon icon="lucide:circle-check" className="h-4 w-4 shrink-0" />
            {t('vneid.result.certCount', { count: certCount })}
          </p>
          <div className="mt-2 border-t border-emerald-200 pt-2">
            <button
              type="button"
              onClick={() => void runCheck(false, undefined, true)}
              disabled={readyWaiting || checking || refreshingCerts || submitting}
              className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-white px-3.5 py-1.5 text-xs font-semibold text-primary transition hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Icon
                icon="lucide:refresh-cw"
                className={`h-3.5 w-3.5 ${refreshingCerts ? 'animate-spin' : ''}`}
              />
              {readyWaiting
                ? t('vneid.picker.refreshIn', { time: formatCountdown(readyRemaining) })
                : t('vneid.picker.refresh')}
            </button>
          </div>
        </div>
      )}

      {check.kind === 'noCert' && (
        // keepReady: the check stays `noCert` while it runs, so this stays
        // mounted -- its popup and the guide's step survive "Check again".
        <VneidNoCertificate
          recheckAt={check.recheckAt}
          notActivated={check.notActivated}
          checking={refreshingCerts}
          onRecheck={() => void runCheck(canSign, undefined, true)}
        />
      )}

      {check.kind === 'error' && (
        <div
          role="alert"
          className="rounded-md border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-text"
        >
          {t(check.messageKey, { time: formatCountdown(retryIn ?? 0) })}
        </div>
      )}

      {/* From the start, not only after a failed press: the box is easy to miss. */}
      {!canSign && (
        <p
          // status, not alert: shown from the start, before the user did anything.
          role="status"
          data-testid="vneid-no-field"
          className="flex items-start gap-1.5 rounded-md border border-error-border bg-error-bg px-3 py-2 text-xs text-error-text"
        >
          <Icon icon="lucide:circle-alert" className="mt-px h-3.5 w-3.5 shrink-0" />
          <span>{t('vneid.noField')}</span>
        </p>
      )}

      <button
        type="button"
        onClick={handleSignClick}
        disabled={signDisabled}
        aria-busy={checking}
        className={`inline-flex w-full shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-primary px-6 py-2.5 text-base font-semibold text-white shadow-sm hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60 ${
          !signDisabled ? 'animate-ky-ripple' : ''
        }`}
      >
        {(submitting || checking) && <ButtonSpinner />}
        {submitting ? t('common.submitting') : checking ? t('vneid.checking') : t('vneid.submit')}
      </button>

      {paymentOpen && (
        <VneidPaymentDialog
          cccd={cccd}
          pricing={pricing}
          initialPaid={recoveredPaid}
          onPaid={handlePaid}
          onLeaveGuardChange={setDialogGuard}
          onClose={() => {
            setPaymentOpen(false);
            setRecoveredPaid(null);
            if (complete) {
              void getCreditToken(cccd).then((saved) => {
                if (saved && cccdRef.current === cccd) {
                  setCachedToken(saved);
                  setEditingToken(false);
                  setTokenInput('');
                  setTokenError(null);
                  setCheck((current) =>
                    current.kind === 'noCredit' ? { kind: 'idle' } : current
                  );
                }
              });
            }
          }}
        />
      )}

      {pickerOpen && ready && (
        <VneidCertificatePicker
          certificates={ready.lookup.certificates}
          submitting={submitting}
          recheckAt={ready.recheckAt}
          rechecking={refreshingCerts || checking}
          onRecheck={() => void runCheck(true, undefined, true)}
          onSubmit={(cert) => void handlePick(cert)}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
