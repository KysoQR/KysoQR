'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import QR from '@/components/QR';
import { QRErrorBoundary } from '@/components/signing/QRErrorBoundary';
import { ButtonSpinner, InlineSpinner } from '@/components/signing/Spinners';
import type { CreditOrder, CreditOrderInvoice, CreditPricing } from '@/lib/cas/CasProvider';
import {
  formatCountdown,
  formatVnd,
  httpsUrlOrNull,
  maskCccd,
  postJson,
  vneidErrorKey,
  vneidFetch,
} from '@/lib/vneid/client';
import {
  clearPaidOrder,
  savePaidOrder,
  saveCreditToken,
} from '@/lib/vneid/creditToken';
import {
  ORDER_EVENT_KEY,
  SETTLED_ORDER_STATUSES,
  clearPendingOrder,
  getPendingOrderFor,
  savePendingOrder,
} from '@/lib/vneid/pendingOrder';
import { useCountdown } from './useCountdown';
import { usePollBudget } from '@/lib/polling';
import { vietQrNote } from '@/lib/vneid/vietQr';
import { useInFlight } from '@/lib/useInFlight';

const POLL_MS = 4000;
/** Same rules as POST /api/vneid/credits/orders. */
const TAX_CODE = /^(\d{10}|\d{10}-\d{3}|\d{12})$/;
const PHONE = /^\+?\d{8,15}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVOICE_FIELDS = [
  'buyerName',
  'buyerCompanyName',
  'buyerTaxCode',
  'buyerAddress',
  'buyerEmail',
  'buyerPhone',
] as const satisfies readonly (keyof CreditOrderInvoice)[];
type InvoiceForm = Record<(typeof INVOICE_FIELDS)[number], string>;
/** Display order and width of the invoice fields (2 columns from sm). */
const INVOICE_LAYOUT: { key: keyof InvoiceForm; wide?: boolean }[] = [
  { key: 'buyerCompanyName', wide: true },
  { key: 'buyerTaxCode' },
  { key: 'buyerName' },
  { key: 'buyerAddress', wide: true },
  { key: 'buyerEmail' },
  { key: 'buyerPhone' },
];
const EMPTY_INVOICE: InvoiceForm = {
  buyerName: '',
  buyerCompanyName: '',
  buyerTaxCode: '',
  buyerAddress: '',
  buyerEmail: '',
  buyerPhone: '',
};

function invoiceErrors(invoice: InvoiceForm): Partial<Record<keyof InvoiceForm, string>> {
  const errors: Partial<Record<keyof InvoiceForm, string>> = {};
  const taxCode = invoice.buyerTaxCode.trim();
  if (taxCode && !TAX_CODE.test(taxCode)) errors.buyerTaxCode = 'vneid.payment.errors.taxCode';
  const email = invoice.buyerEmail.trim();
  if (email && !EMAIL.test(email)) errors.buyerEmail = 'vneid.payment.errors.email';
  const phone = invoice.buyerPhone.replace(/\s+/g, '');
  if (phone && !PHONE.test(phone)) errors.buyerPhone = 'vneid.payment.errors.phone';
  return errors;
}

type State =
  | { kind: 'form' }
  | { kind: 'creating' }
  | { kind: 'resuming' }
  | { kind: 'order'; order: CreditOrder };

/** Packages offered above "Custom". */
const PRESET_QUANTITIES = [1, 5, 10] as const;

type TokenState =
  | { kind: 'idle' }
  | { kind: 'loading'; orderId: string }
  | { kind: 'ready'; orderId: string; token: string }
  | { kind: 'error'; orderId: string; message: string };

/**
 * "Buy VNeID signing credits" (the CCCD, i.e. citizen ID, has no credit;
 * CAS needs one before the certificate lookup):
 * 1. how many credits (1 by default) + an optional VAT invoice;
 * 2. "Create payment code" -> the VietQR code, a link to payOS's own page, and
 *    the 15-minute countdown to `expiredAt`; the order is polled every 4 s
 *    (CAS has no webhook) and re-polled at once when the payOS return page
 *    in another tab says so;
 * 3. PAID -> fetch `creditAccessToken` (saving it to 3-day browser cache)
 *    and show the token with Copy / .txt download / warning before `onPaid`;
 *    EXPIRED / CANCELLED -> "Create a new payment code"; UNDERPAID -> contact
 *    support with the order id.
 * The order is remembered (lib/vneid/pendingOrder.ts), so closing this or
 * reloading and pressing the Buy credits button again for the same CCCD reopens it
 * instead of creating a second one.
 */
export function VneidPaymentDialog({
  cccd,
  pricing,
  initialPaid = null,
  onPaid,
  onClose,
}: {
  cccd: string;
  pricing: CreditPricing | null;
  initialPaid?: { order: CreditOrder; token: string } | null;
  onPaid: (token: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const minQuantity = Math.max(1, pricing?.minQuantity ?? 1);
  const maxQuantity = Math.max(minQuantity, Math.min(100, pricing?.maxQuantity ?? 100));
  /** Preset packages (1 / 5 / 10 credits) or "Custom". No discount: every
   * package costs quantity × CAS unitPrice, which is what CAS charges. */
  const presets = PRESET_QUANTITIES.filter((q) => q >= minQuantity && q <= maxQuantity);
  const [plan, setPlan] = useState<number | 'custom'>(presets[0] ?? 'custom');
  const [customQuantity, setCustomQuantity] = useState(
    Math.min(maxQuantity, Math.max(minQuantity, 2))
  );
  const quantity = plan === 'custom' ? customQuantity : plan;
  const setQuantity = setCustomQuantity;
  const [invoiceOpen, setInvoiceOpen] = useState(false);
  const [invoice, setInvoice] = useState<InvoiceForm>(EMPTY_INVOICE);
  // A remembered order for this CCCD is reopened instead of showing the form.
  const [state, setState] = useState<State>(() =>
    initialPaid
      ? { kind: 'order', order: initialPaid.order }
      : getPendingOrderFor(cccd)
        ? { kind: 'resuming' }
        : { kind: 'form' }
  );
  const [tokenState, setTokenState] = useState<TokenState>(() =>
    initialPaid
      ? { kind: 'ready', orderId: initialPaid.order.orderId, token: initialPaid.token }
      : { kind: 'idle' }
  );
  const [tokenFetchNonce, setTokenFetchNonce] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** "I have paid" clicked: a read is on its way (automatic polls are silent). */
  const [checking, setChecking] = useState(false);
  /** One order created at a time: a double click must not open two payOS orders. */
  const createLock = useInFlight();
  const checkLock = useInFlight();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  const order = state.kind === 'order' ? state.order : null;
  const orderId = order?.orderId ?? null;
  const settled = order ? SETTLED_ORDER_STATUSES.has(order.status) : false;
  const transferNote = useMemo(() => vietQrNote(order?.qrCode), [order?.qrCode]);
  const checkoutHref = httpsUrlOrNull(order?.checkoutUrl);

  const showOrder = useCallback((next: CreditOrder) => {
    // PAID: remembered (3 days) before the pending order is dropped, so
    // leaving before the token is fetched below still lets the signing
    // panel fetch it later (lib/vneid/creditToken.ts).
    if (next.status === 'PAID') savePaidOrder(next.orderId);
    if (SETTLED_ORDER_STATUSES.has(next.status)) clearPendingOrder();
    // Same order as on screen (most polls): keep the state, no re-render.
    setState((prev) =>
      prev.kind === 'order' && JSON.stringify(prev.order) === JSON.stringify(next)
        ? prev
        : { kind: 'order', order: next }
    );
  }, []);

  /** Polls never overlap, and a 429 pauses them for its Retry-After. */
  const pollInFlightRef = useRef(false);
  const pollPausedUntilRef = useRef(0);

  const fetchOrder = useCallback(
    async (id: string): Promise<CreditOrder | null> => {
      const res = await vneidFetch<{ order?: CreditOrder }>(
        `/api/vneid/credits/orders/${encodeURIComponent(id)}`
      );
      if (res.ok && res.data.order) return res.data.order;
      if (res.status === 429) {
        pollPausedUntilRef.current = Date.now() + (res.retryAfterSeconds ?? 10) * 1000;
      }
      if (res.status === 404) {
        clearPendingOrder();
        setState({ kind: 'form' });
        setError(t('vneid.payment.errors.orderNotFound'));
        return null;
      }
      // Transient (429 / CAS down): keep showing the order, the next poll retries.
      console.warn('[vneid:order] poll failed', res.status, res.data);
      return null;
    },
    [t]
  );

  // Reopen the remembered order.
  useEffect(() => {
    if (state.kind !== 'resuming') return;
    const pending = getPendingOrderFor(cccd);
    if (!pending) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the stored order vanished meanwhile
      setState({ kind: 'form' });
      return;
    }
    let cancelled = false;
    void fetchOrder(pending.orderId)
      .then((found) => {
        if (!cancelled && found) showOrder(found);
        else if (!cancelled) setState((s) => (s.kind === 'resuming' ? { kind: 'form' } : s));
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'form' });
      });
    return () => {
      cancelled = true;
    };
  }, [state.kind, cccd, fetchOrder, showOrder]);

  const pollOnce = useCallback(async () => {
    if (!orderId || pollInFlightRef.current || Date.now() < pollPausedUntilRef.current) return;
    pollInFlightRef.current = true;
    try {
      const found = await fetchOrder(orderId);
      if (found) showOrder(found);
    } catch (err) {
      console.warn('[vneid:order] poll request failed', err);
    } finally {
      pollInFlightRef.current = false;
    }
  }, [orderId, fetchOrder, showOrder]);

  /** "I have paid": one read, with the button showing it. */
  const checkNow = useCallback(async () => {
    if (!checkLock.start()) return;
    setChecking(true);
    try {
      await pollOnce();
    } finally {
      setChecking(false);
      checkLock.end();
    }
  }, [pollOnce, checkLock]);

  // Poll while the order is open (~5 minutes, lib/polling.ts; then the
  // "I have paid" button below, no "Refresh status"); re-poll when the payOS return page
  // (other tab) says so -- that one is not counted.
  const takePoll = usePollBudget(orderId, POLL_MS).take;
  useEffect(() => {
    if (!orderId || settled) return;
    const id = window.setInterval(() => {
      void pollOnce();
      if (!takePoll()) window.clearInterval(id);
    }, POLL_MS);
    const onStorage = (e: StorageEvent) => {
      if (e.key === ORDER_EVENT_KEY) void pollOnce();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('storage', onStorage);
    };
  }, [orderId, settled, pollOnce, takePoll]);

  // Waiting for the payment, or paid but its token not saved yet: the
  // browser asks before the tab is closed or left. A reload comes back here
  // anyway (lib/signingDraft.ts), but a closed tab loses this tab's draft
  // and the CCCD the order was made for.
  const paidTokenPending = order?.status === 'PAID' && tokenState.kind !== 'ready';
  useEffect(() => {
    if (!orderId || (settled && !paidTokenPending)) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [orderId, settled, paidTokenPending]);

  // Paid: fetch the creditAccessToken for this CCCD and cache it for 3 days.
  const paidOrderId = order?.status === 'PAID' ? order.orderId : null;
  useEffect(() => {
    if (!paidOrderId) return;
    if (
      tokenState.kind === 'ready' &&
      tokenState.orderId === paidOrderId
    ) {
      return;
    }
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- start async token fetch when order becomes PAID
    setTokenState({ kind: 'loading', orderId: paidOrderId });
    void (async () => {
      try {
        const res = await postJson<{ creditAccessToken?: string }>(
          `/api/vneid/credits/orders/${encodeURIComponent(paidOrderId)}/token`,
          { identificationNumber: cccd }
        );
        if (cancelled) return;
        if (res.ok && res.data.creditAccessToken) {
          const token = res.data.creditAccessToken;
          await saveCreditToken(cccd, token);
          clearPaidOrder();
          if (cancelled) return;
          setTokenState({ kind: 'ready', orderId: paidOrderId, token });
          return;
        }
        setTokenState({
          kind: 'error',
          orderId: paidOrderId,
          message: res.data.error
            ? t(vneidErrorKey(res.data.error), {
                time: formatCountdown(res.retryAfterSeconds ?? 60),
              })
            : t('vneid.payment.tokenFetchError'),
        });
      } catch {
        if (!cancelled) {
          setTokenState({
            kind: 'error',
            orderId: paidOrderId,
            message: t('vneid.payment.tokenFetchError'),
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [paidOrderId, cccd, tokenFetchNonce, t]); // eslint-disable-line react-hooks/exhaustive-deps -- guarded by tokenState.orderId check

  const deadline = order?.expiredAt ? new Date(order.expiredAt).getTime() : NaN;
  const remaining = useCountdown(
    order && !settled && Number.isFinite(deadline) ? deadline : null,
    pollOnce
  );

  const errors = invoiceOpen ? invoiceErrors(invoice) : {};
  const formValid = Object.keys(errors).length === 0;

  const createOrder = async () => {
    if (!formValid || state.kind === 'creating' || !createLock.start()) return;
    setError(null);
    setState({ kind: 'creating' });
    const invoiceBody: CreditOrderInvoice = {};
    if (invoiceOpen) {
      for (const key of INVOICE_FIELDS) {
        const value = key === 'buyerPhone' ? invoice[key].replace(/\s+/g, '') : invoice[key].trim();
        if (value) invoiceBody[key] = value;
      }
    }
    try {
      const res = await postJson<{ order?: CreditOrder }>('/api/vneid/credits/orders', {
        identificationNumber: cccd,
        quantity,
        ...(Object.keys(invoiceBody).length ? { invoice: invoiceBody } : {}),
      });
      if (!res.ok || !res.data.order) {
        console.warn('[vneid:order] create failed', res.status, res.data);
        const code = res.data.error;
        setError(
          code === 'VNEID_CREDIT_NOT_ON_SALE'
            ? t('vneid.payment.errors.notOnSale')
            : code === 'INVALID_INVOICE'
              ? t('vneid.payment.errors.invalidInvoice', { detail: res.data.message ?? '' })
              : t(vneidErrorKey(code), { time: formatCountdown(res.retryAfterSeconds ?? 60) })
        );
        setState({ kind: 'form' });
        return;
      }
      const created = res.data.order;
      savePendingOrder({ orderId: created.orderId, expiredAt: created.expiredAt }, cccd);
      showOrder(created);
    } catch (err) {
      console.warn('[vneid:order] create request failed', err);
      setError(t('vneid.errors.generic'));
      setState({ kind: 'form' });
    } finally {
      createLock.end();
    }
  };

  const startOver = () => {
    clearPendingOrder();
    setError(null);
    setTokenState({ kind: 'idle' });
    setState({ kind: 'form' });
  };

  const unitPrice = pricing?.unitPrice ?? null;
  const total = unitPrice !== null ? unitPrice * quantity : null;

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label={t('vneid.payment.title')}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92vh] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-gray-100 px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-50">
              {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
              <img src="/brand/vneid.svg" alt="" className="h-7 w-7" />
            </span>
            <span className="min-w-0">
              <h2 className="text-base font-semibold text-text-main">{t('vneid.payment.title')}</h2>
              <p className="text-xs text-text-muted">
                {t('vneid.payment.forCccd', { cccd: maskCccd(cccd) })}
              </p>
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            title={t('common.close')}
            className="flex h-8 w-8 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-gray-100 hover:text-text-main"
          >
            <Icon icon="lucide:x" className="h-5 w-5" />
          </button>
        </div>

        <div className="overflow-y-auto overscroll-contain px-5 py-4 text-sm">
          {error && (
            <div
              role="alert"
              className="mb-3 rounded-md border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-text"
            >
              {error}
            </div>
          )}

          {(state.kind === 'form' || state.kind === 'creating') && (
            <div className="space-y-3">
              <div
                role="radiogroup"
                aria-label={t('vneid.payment.packages')}
                className="flex flex-col gap-2"
              >
                {[...presets, 'custom' as const].map((option) => {
                  const selected = plan === option;
                  const count = option === 'custom' ? null : option;
                  const price =
                    unitPrice === null
                      ? ''
                      : count === null
                        ? t('vneid.payment.perCredit', { price: formatVnd(unitPrice) })
                        : formatVnd(unitPrice * count);
                  return (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={state.kind === 'creating'}
                      onClick={() => setPlan(option)}
                      className={`flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition disabled:opacity-60 ${
                        selected
                          ? 'border-primary bg-primary/[0.04] ring-1 ring-primary'
                          : 'border-gray-200 bg-white hover:border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      <span
                        aria-hidden
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-[1.5px] transition ${
                          selected ? 'border-primary' : 'border-gray-300'
                        }`}
                      >
                        {selected && <span className="h-2 w-2 rounded-full bg-primary" />}
                      </span>
                      <span
                        className={`min-w-0 flex-1 text-sm text-text-main ${selected ? 'font-semibold' : 'font-medium'}`}
                      >
                        {count === null
                          ? t('vneid.payment.customPackage')
                          : t('vneid.payment.packageCount', { count })}
                      </span>
                      <span
                        className={`shrink-0 text-sm font-semibold ${
                          selected ? 'text-primary-strong' : 'text-text-secondary'
                        }`}
                      >
                        {price}
                      </span>
                    </button>
                  );
                })}
              </div>
              {/* Always shown; only "Custom" can change it. */}
              <div className="rounded-xl bg-gray-50 px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-text-main">
                      {t('vneid.payment.quantity')}
                    </span>
                    {unitPrice !== null && (
                      <span className="block text-[11px] text-text-muted">
                        {t('vneid.payment.unitPrice', { price: formatVnd(unitPrice) })}
                      </span>
                    )}
                  </span>
                  <div className="inline-flex items-center rounded-full border border-gray-200 bg-white">
                    <button
                      type="button"
                      onClick={() => setQuantity((q) => Math.max(minQuantity, q - 1))}
                      disabled={
                        plan !== 'custom' || quantity <= minQuantity || state.kind === 'creating'
                      }
                      aria-label={t('vneid.payment.decrease')}
                      className="flex h-8 w-8 items-center justify-center rounded-full text-text-secondary hover:bg-gray-100 disabled:opacity-40"
                    >
                      <Icon icon="lucide:minus" className="h-4 w-4" />
                    </button>
                    <span
                      aria-live="polite"
                      className="min-w-8 text-center font-semibold"
                      data-testid="vneid-quantity"
                    >
                      {quantity}
                    </span>
                    <button
                      type="button"
                      onClick={() => setQuantity((q) => Math.min(maxQuantity, q + 1))}
                      disabled={
                        plan !== 'custom' || quantity >= maxQuantity || state.kind === 'creating'
                      }
                      aria-label={t('vneid.payment.increase')}
                      className="flex h-8 w-8 items-center justify-center rounded-full text-text-secondary hover:bg-gray-100 disabled:opacity-40"
                    >
                      <Icon icon="lucide:plus" className="h-4 w-4" />
                    </button>
                  </div>
                </div>
                {total !== null && (
                  <div className="mt-3 flex items-baseline justify-between border-t border-gray-200 pt-3">
                    <span className="text-sm text-text-secondary">{t('vneid.payment.total')}</span>
                    <span className="text-xl font-bold text-primary-strong">
                      {formatVnd(total)}
                    </span>
                  </div>
                )}
              </div>
              <p className="flex items-start gap-1.5 px-1 text-xs text-text-muted">
                <Icon icon="lucide:info" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-muted" />
                <span>
                  <span className="font-semibold text-text-main">
                    {t('vneid.payment.noteLabel')}
                  </span>{' '}
                  {t('vneid.payment.note')}
                </span>
              </p>

              <label className="flex items-center gap-2 text-xs font-medium text-text-main">
                <input
                  type="checkbox"
                  checked={invoiceOpen}
                  onChange={(e) => setInvoiceOpen(e.target.checked)}
                  disabled={state.kind === 'creating'}
                  className="h-4 w-4 accent-primary"
                />
                {t('vneid.payment.invoiceToggle')}
              </label>
              {invoiceOpen && (
                <div className="grid grid-cols-1 gap-x-2 gap-y-2 rounded-xl border border-border-subtle bg-gray-50 p-3 sm:grid-cols-2">
                  {INVOICE_LAYOUT.map(({ key, wide }) => {
                    const id = `vneid-invoice-${key}`;
                    const error = errors[key] ? t(errors[key]) : null;
                    return (
                      <div key={key} className={wide ? 'sm:col-span-2' : ''}>
                        <label htmlFor={id} className="mb-0.5 block text-[11px] font-medium text-text-secondary">
                          {t(`vneid.payment.invoice.${key}`)}
                        </label>
                        <input
                          id={id}
                          value={invoice[key]}
                          onChange={(e) => {
                            const next = e.target.value;
                            setInvoice((current) => ({ ...current, [key]: next }));
                          }}
                          placeholder={t(`vneid.payment.invoice.placeholders.${key}`)}
                          inputMode={
                            key === 'buyerTaxCode' || key === 'buyerPhone'
                              ? 'numeric'
                              : key === 'buyerEmail'
                                ? 'email'
                                : undefined
                          }
                          disabled={state.kind === 'creating'}
                          aria-invalid={error ? true : undefined}
                          aria-describedby={error ? `${id}-error` : undefined}
                          className={`h-8 w-full rounded-md border bg-white px-2.5 text-xs text-text-main outline-none focus:ring-2 disabled:bg-gray-50 ${
                            error
                              ? 'border-error-border focus:border-error-text focus:ring-error-text/30'
                              : 'border-border-subtle focus:border-primary focus:ring-primary/30'
                          }`}
                        />
                        {error && (
                          <p id={`${id}-error`} className="mt-0.5 text-[11px] text-error-text">
                            {error}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <button
                type="button"
                onClick={() => void createOrder()}
                disabled={!formValid || state.kind === 'creating'}
                className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {state.kind === 'creating' ? (
                  <ButtonSpinner />
                ) : (
                  <Icon icon="lucide:qr-code" className="h-4 w-4" />
                )}
                {state.kind === 'creating'
                  ? t('vneid.payment.creating')
                  : t('vneid.payment.create')}
              </button>
            </div>
          )}

          {state.kind === 'resuming' && (
            <div className="flex justify-center py-10">
              <InlineSpinner />
            </div>
          )}

          {order && !settled && (
            <div className="flex flex-col items-center text-center">
              <p className="text-xs text-text-secondary">{t('vneid.payment.scanHint')}</p>
              <div className="mt-3 rounded-xl border border-border-subtle bg-white p-3 shadow-sm">
                {order.qrCode ? (
                  <QRErrorBoundary
                    fallback={
                      <div className="w-[200px] text-xs text-red-600">
                        {t('scan.qrRenderFailed')}
                      </div>
                    }
                  >
                    <QR value={order.qrCode} size={200} level="M" />
                  </QRErrorBoundary>
                ) : (
                  <div className="flex h-[200px] w-[200px] items-center justify-center text-xs text-text-muted">
                    {t('scan.qrUnavailable')}
                  </div>
                )}
              </div>
              <dl className="mt-3 w-full divide-y divide-border-subtle rounded-lg border border-border-subtle text-xs">
                <div className="flex justify-between gap-3 px-3 py-1.5">
                  <dt className="text-text-muted">{t('vneid.payment.amount')}</dt>
                  <dd className="font-semibold text-primary-strong">{formatVnd(order.amount)}</dd>
                </div>
                {order.accountNumber && (
                  <div className="flex justify-between gap-3 px-3 py-1.5">
                    <dt className="text-text-muted">{t('vneid.payment.accountNumber')}</dt>
                    <dd className="text-right font-mono font-medium text-text-main">
                      {order.accountNumber}
                    </dd>
                  </div>
                )}
                {order.accountName && (
                  <div className="flex justify-between gap-3 px-3 py-1.5">
                    <dt className="text-text-muted">{t('vneid.payment.accountName')}</dt>
                    <dd className="text-right font-medium text-text-main">{order.accountName}</dd>
                  </div>
                )}
                {transferNote && (
                  <div className="flex justify-between gap-3 px-3 py-1.5">
                    <dt className="shrink-0 text-text-muted">{t('vneid.payment.transferNote')}</dt>
                    <dd className="break-all text-right font-mono font-medium text-text-main">
                      {transferNote}
                    </dd>
                  </div>
                )}
              </dl>
              {remaining !== null && (
                <p className="mt-2 text-xs text-text-muted">
                  {t('vneid.payment.expiresIn', { time: formatCountdown(remaining) })}
                </p>
              )}
              <p className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-amber-700">
                <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-500" />
                {order.status === 'PROCESSING'
                  ? t('vneid.payment.processing')
                  : t('vneid.payment.waiting')}
              </p>
              <div className="mt-3 flex w-full flex-col gap-2">
                {checkoutHref && (
                  <a
                    href={checkoutHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90"
                  >
                    <Icon icon="lucide:external-link" className="h-4 w-4" />
                    {t('vneid.payment.openPayos')}
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => void checkNow()}
                  disabled={checking}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-full border border-primary bg-white px-6 py-2 text-sm font-semibold text-primary hover:bg-surface-soft disabled:opacity-60"
                >
                  <Icon
                    icon="lucide:refresh-cw"
                    className={`h-4 w-4 shrink-0 ${checking ? 'animate-spin' : ''}`}
                  />
                  {t('vneid.payment.checkNow')}
                </button>
              </div>
            </div>
          )}

          {order && settled && (
            <SettledOrder
              order={order}
              cccd={cccd}
              tokenState={tokenState}
              onRetryToken={() => {
                setTokenState({ kind: 'idle' });
                setTokenFetchNonce((n) => n + 1);
              }}
              onContinue={onPaid}
              onStartOver={startOver}
              onClose={onClose}
            />
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

function SettledOrder({
  order,
  cccd,
  tokenState,
  onRetryToken,
  onContinue,
  onStartOver,
  onClose,
}: {
  order: CreditOrder;
  cccd: string;
  tokenState: TokenState;
  onRetryToken: () => void;
  onContinue: (token: string) => void;
  onStartOver: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [copied, setCopied] = useState(false);
  /** "I have saved my token" ticked: only then "Continue signing". */
  const [tokenSavedConfirmed, setTokenSavedConfirmed] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const readyToken =
    tokenState.kind === 'ready' && tokenState.orderId === order.orderId
      ? tokenState.token
      : null;

  const copyToken = async () => {
    if (!readyToken) return;
    try {
      await navigator.clipboard?.writeText(readyToken);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (e.g. non-secure context): input stays selectable.
    }
  };

  const downloadTokenTxt = () => {
    if (!readyToken) return;
    const dateSource = order.paidAt ?? order.creditedAt ?? new Date().toISOString();
    const parsed = new Date(dateSource);
    const date = Number.isNaN(parsed.getTime())
      ? dateSource
      : parsed.toLocaleString(i18n.language === 'en' ? 'en-GB' : 'vi-VN');
    const content = t('vneid.payment.tokenFileContent', {
      cccd: maskCccd(cccd),
      count: order.quantity,
      date,
      token: readyToken,
    });
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `kysoqr-vneid-ma-luot-ky-${cccd.slice(-4)}.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const variant =
    order.status === 'PAID'
      ? { icon: 'lucide:circle-check', circle: 'bg-green-50 text-green-600', title: 'paidTitle' }
      : order.status === 'UNDERPAID'
        ? {
            icon: 'lucide:triangle-alert',
            circle: 'bg-red-50 text-red-600',
            title: 'underpaidTitle',
          }
        : order.status === 'CANCELLED'
          ? {
              icon: 'lucide:x-circle',
              circle: 'bg-amber-50 text-amber-600',
              title: 'cancelledTitle',
            }
          : {
              icon: 'lucide:clock-alert',
              circle: 'bg-amber-50 text-amber-600',
              title: 'expiredTitle',
            };
  const body =
    order.status === 'PAID'
      ? t('vneid.payment.paidBody', { count: order.quantity })
      : order.status === 'UNDERPAID'
        ? t('vneid.payment.underpaidBody', { orderId: order.orderId })
        : order.status === 'CANCELLED'
          ? t('vneid.payment.cancelledBody')
          : t('vneid.payment.expiredBody');

  return (
    <div role="status" className="flex flex-col items-center py-2 text-center">
      <div className={`flex h-12 w-12 items-center justify-center rounded-full ${variant.circle}`}>
        <Icon icon={variant.icon} className="h-6 w-6" />
      </div>
      <h3 className="mt-3 text-base font-semibold text-text-main">
        {t(`vneid.payment.${variant.title}`)}
      </h3>
      <p className="mt-1.5 text-xs text-text-secondary">{body}</p>

      {order.status === 'PAID' && (
        <div className="mt-4 w-full text-left">
          {readyToken ? (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="vneid-paid-token"
                  className="block text-xs font-medium text-text-main"
                >
                  {t('vneid.payment.tokenLabel')}
                </label>
                <input
                  id="vneid-paid-token"
                  type="text"
                  readOnly
                  value={readyToken}
                  onClick={(e) => e.currentTarget.select()}
                  className="w-full rounded-lg border border-border-subtle bg-gray-50 px-3 py-2 font-mono text-xs text-text-main outline-none focus:border-primary"
                />
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => void copyToken()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-white px-3 py-2 text-xs font-semibold text-text-main transition hover:border-primary hover:text-primary-strong"
                  >
                    <Icon
                      icon={copied ? 'lucide:check' : 'lucide:copy'}
                      className="h-3.5 w-3.5 shrink-0"
                    />
                    {copied ? t('vneid.payment.copiedToken') : t('vneid.payment.copyToken')}
                  </button>
                  <button
                    type="button"
                    onClick={downloadTokenTxt}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-white px-3 py-2 text-xs font-semibold text-text-main transition hover:border-primary hover:text-primary-strong"
                  >
                    <Icon icon="lucide:download" className="h-3.5 w-3.5 shrink-0" />
                    {t('vneid.payment.downloadToken')}
                  </button>
                </div>
              </div>
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
                <Icon
                  icon="lucide:shield-alert"
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                />
                <p>{t('vneid.payment.tokenWarning')}</p>
              </div>
              <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border-subtle bg-white px-3 py-2.5 text-xs font-medium text-text-main">
                <input
                  type="checkbox"
                  data-testid="vneid-token-saved-confirm"
                  checked={tokenSavedConfirmed}
                  onChange={(e) => setTokenSavedConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-primary"
                />
                <span>{t('vneid.payment.tokenSavedConfirm')}</span>
              </label>
            </div>
          ) : tokenState.kind === 'error' ? (
            <div className="space-y-2 rounded-lg border border-warning-border bg-warning-bg p-3 text-center text-xs text-warning-text">
              <p>{tokenState.message}</p>
              <button
                type="button"
                onClick={onRetryToken}
                className="inline-flex items-center justify-center gap-1.5 rounded-full border border-warning-border bg-white px-4 py-1.5 text-xs font-semibold text-text-main hover:border-primary"
              >
                <Icon icon="lucide:refresh-cw" className="h-3.5 w-3.5" />
                {t('vneid.payment.retryToken')}
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-center gap-2 py-3 text-xs text-text-muted">
              <InlineSpinner />
              <span>{t('vneid.payment.fetchingToken')}</span>
            </div>
          )}
        </div>
      )}

      <div className="mt-4 flex w-full flex-col gap-2">
        {order.status === 'PAID' ? (
          <button
            type="button"
            disabled={!readyToken || !tokenSavedConfirmed}
            onClick={() => {
              if (readyToken && tokenSavedConfirmed) onContinue(readyToken);
            }}
            className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t('vneid.payment.continue')}
          </button>
        ) : order.status === 'UNDERPAID' ? (
          <button
            type="button"
            onClick={onClose}
            className="inline-flex w-full items-center justify-center rounded-full border border-border-subtle bg-white px-6 py-2.5 text-sm font-semibold text-text-secondary hover:border-primary"
          >
            {t('vneid.payment.close')}
          </button>
        ) : (
          <button
            type="button"
            onClick={onStartOver}
            className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90"
          >
            <Icon icon="lucide:qr-code" className="h-4 w-4" />
            {t('vneid.payment.newCode')}
          </button>
        )}
      </div>
    </div>
  );
}
