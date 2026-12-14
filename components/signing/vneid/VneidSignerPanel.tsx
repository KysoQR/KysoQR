'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import type { CertLookupResult, CreditPricing } from '@/lib/cas/CasProvider';
import {
  cccdDigits,
  formatCccd,
  formatCountdown,
  NO_CERT_RECHECK_MS,
  noCertWindowStart,
  isCompleteCccd,
  postJson,
  vneidErrorKey,
  type VneidCertificate,
} from '@/lib/vneid/client';
import { VneidCertificatePicker } from './VneidCertificatePicker';
import { VneidNoCertificate } from './VneidNoCertificate';
import { VneidPaymentDialog } from './VneidPaymentDialog';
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
  | { kind: 'ready'; lookup: CertLookupResult }
  | { kind: 'noCert'; recheckAt: number }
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
}: {
  /** A file is loaded and at least one box is placed. */
  canSign: boolean;
  /** The PDF is ready for a new box (same as the toolbar button). */
  canAddField: boolean;
  /** Same as the toolbar's "Add signature position": drops a box on the visible page.
   * Right under the CCCD so it isn't forgotten on the way to "Sign with VNeID". */
  onAddField: () => void;
  submitting: boolean;
  /** VNeID credit pricing; null while loading or not on sale. */
  pricing: CreditPricing | null;
  onSubmit: (input: VneidSubmitInput) => Promise<VneidSubmitError>;
}) {
  const { t } = useTranslation();
  const [cccd, setCccd] = useState('');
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
  const [paymentOpen, setPaymentOpen] = useState(false);
  const complete = isCompleteCccd(cccd);
  const checking = check.kind === 'checking';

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
   * next (payment dialog or certificate picker). */
  const runCheck = async (openNext = true) => {
    if (!complete || checking || !checkLock.start()) return;
    try {
      await doCheck(openNext);
    } finally {
      checkLock.end();
    }
  };

  const doCheck = async (openNext: boolean) => {
    setCheck({ kind: 'checking' });
    try {
      const credits = await postJson<{ hasCredit?: boolean; availableCredits?: number }>(
        '/api/vneid/credits/check',
        { identificationNumber: cccd }
      );
      if (!credits.ok) return failWith(credits);
      setHasCredit(Boolean(credits.data.hasCredit));
      setAvailableCredits(
        typeof credits.data.availableCredits === 'number' ? credits.data.availableCredits : null
      );
      if (!credits.data.hasCredit) {
        setCheck({ kind: 'noCredit' });
        if (openNext) setPaymentOpen(true);
        return;
      }

      const lookedUpAt = Date.now();
      const lookup = await postJson<{ certLookup?: CertLookupResult }>('/api/vneid/certs/lookup', {
        identificationNumber: cccd,
      });
      if (!lookup.ok) {
        if (lookup.data.error === 'VNEID_CREDIT_REQUIRED') {
          setHasCredit(false);
          setAvailableCredits(null);
          setCheck({ kind: 'noCredit' });
          if (openNext) setPaymentOpen(true);
          return;
        }
        return failWith(lookup);
      }
      const result = lookup.data.certLookup;
      if (!result || !result.certificates.some((cert) => cert.selectable)) {
        // 5 minutes from the first lookup of this CCCD; a recheck keeps it.
        const prev = noCertSinceRef.current;
        const since = noCertWindowStart(prev?.cccd === cccd ? prev.at : null, lookedUpAt);
        noCertSinceRef.current = { cccd, at: since };
        return setCheck({ kind: 'noCert', recheckAt: since + NO_CERT_RECHECK_MS });
      }
      noCertSinceRef.current = null;
      setCheck({ kind: 'ready', lookup: result });
      if (openNext) setPickerOpen(true);
    } catch (err) {
      console.warn('[vneid] check failed', err);
      setCheck({ kind: 'error', messageKey: 'vneid.errors.generic' });
    }
  };

  // Paid: close the payment dialog and check again (credit -> certificate
  // lookup -> picker).
  const runCheckRef = useRef(runCheck);
  useEffect(() => {
    runCheckRef.current = runCheck;
  });
  const handlePaid = useCallback(() => {
    setPaymentOpen(false);
    void runCheckRef.current();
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
              setCccd(next);
              setHasCredit(null);
              setAvailableCredits(null);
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
        </div>
      )}

      {check.kind === 'noCert' && (
        <VneidNoCertificate
          recheckAt={check.recheckAt}
          checking={checking}
          onRecheck={() => void runCheck(canSign)}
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
          onPaid={handlePaid}
          onClose={() => setPaymentOpen(false)}
        />
      )}

      {pickerOpen && ready && (
        <VneidCertificatePicker
          certificates={ready.lookup.certificates}
          submitting={submitting}
          onSubmit={(cert) => void handlePick(cert)}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
