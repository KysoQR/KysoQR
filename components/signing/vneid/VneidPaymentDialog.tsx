'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import QR from '@/components/QR';
import TextField from '@/components/TextField';
import { QRErrorBoundary } from '@/components/signing/QRErrorBoundary';
import { ButtonSpinner, InlineSpinner } from '@/components/signing/Spinners';
import type { CreditOrder, CreditOrderInvoice, CreditPricing } from '@/lib/cas/CasProvider';
import {
  formatCountdown,
  formatVnd,
  maskCccd,
  postJson,
  vneidErrorKey,
  vneidFetch,
} from '@/lib/vneid/client';
import {
  ORDER_EVENT_KEY,
  SETTLED_ORDER_STATUSES,
  clearPendingOrder,
  getPendingOrderFor,
  savePendingOrder,
} from '@/lib/vneid/pendingOrder';
import { useCountdown } from './useCountdown';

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

/**
 * 1.4 "Mua lượt ký VNeID" (the CCCD has no credit; CAS needs one before the
 * certificate lookup):
 * 1. how many credits (1 by default) + an optional VAT invoice;
 * 2. "Tạo mã thanh toán" -> the VietQR code, a link to payOS's own page, and
 *    the 15-minute countdown to `expiredAt`; the order is polled every 4 s
 *    (CAS has no webhook) and re-polled at once when the payOS return page
 *    in another tab says so;
 * 3. PAID -> `onPaid` (the panel checks again); EXPIRED / CANCELLED -> "Tạo mã
 *    thanh toán mới"; UNDERPAID -> contact support with the order id.
 * The order is remembered (lib/vneid/pendingOrder.ts), so closing this or
 * reloading and pressing "Mua lượt ký" again for the same CCCD reopens it
 * instead of creating a second one.
 */
export function VneidPaymentDialog({
  cccd,
  pricing,
  onPaid,
  onClose,
}: {
  cccd: string;
  pricing: CreditPricing | null;
  onPaid: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const minQuantity = Math.max(1, pricing?.minQuantity ?? 1);
  const maxQuantity = Math.max(minQuantity, Math.min(100, pricing?.maxQuantity ?? 100));
  const [quantity, setQuantity] = useState(minQuantity);
  const [invoiceOpen, setInvoiceOpen] = useState(false);
  const [invoice, setInvoice] = useState<InvoiceForm>(EMPTY_INVOICE);
  // A remembered order for this CCCD is reopened instead of showing the form.
  const [state, setState] = useState<State>(() =>
    getPendingOrderFor(cccd) ? { kind: 'resuming' } : { kind: 'form' }
  );
  const [error, setError] = useState<string | null>(null);
  const [polling, setPolling] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  const order = state.kind === 'order' ? state.order : null;
  const orderId = order?.orderId ?? null;
  const settled = order ? SETTLED_ORDER_STATUSES.has(order.status) : false;

  const showOrder = useCallback((next: CreditOrder) => {
    if (SETTLED_ORDER_STATUSES.has(next.status)) clearPendingOrder();
    setState({ kind: 'order', order: next });
  }, []);

  const fetchOrder = useCallback(
    async (id: string): Promise<CreditOrder | null> => {
      const res = await vneidFetch<{ order?: CreditOrder }>(
        `/api/vneid/credits/orders/${encodeURIComponent(id)}`
      );
      if (res.ok && res.data.order) return res.data.order;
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
    if (!orderId) return;
    setPolling(true);
    try {
      const found = await fetchOrder(orderId);
      if (found) showOrder(found);
    } catch (err) {
      console.warn('[vneid:order] poll request failed', err);
    } finally {
      setPolling(false);
    }
  }, [orderId, fetchOrder, showOrder]);

  // Poll while the order is open; re-poll when the payOS return page (other tab) says so.
  useEffect(() => {
    if (!orderId || settled) return;
    const id = window.setInterval(() => void pollOnce(), POLL_MS);
    const onStorage = (e: StorageEvent) => {
      if (e.key === ORDER_EVENT_KEY) void pollOnce();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('storage', onStorage);
    };
  }, [orderId, settled, pollOnce]);

  // Paid: carry on by itself after a moment (the button does it at once).
  const paid = order?.status === 'PAID';
  useEffect(() => {
    if (!paid) return;
    const id = window.setTimeout(onPaid, 1500);
    return () => window.clearTimeout(id);
  }, [paid, onPaid]);

  const deadline = order?.expiredAt ? new Date(order.expiredAt).getTime() : NaN;
  const remaining = useCountdown(
    order && !settled && Number.isFinite(deadline) ? deadline : null,
    pollOnce
  );

  const errors = invoiceOpen ? invoiceErrors(invoice) : {};
  const formValid = Object.keys(errors).length === 0;

  const createOrder = async () => {
    if (!formValid || state.kind === 'creating') return;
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
    }
  };

  const startOver = () => {
    clearPendingOrder();
    setError(null);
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
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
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
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-text-main">
                  {t('vneid.payment.quantity')}
                </span>
                <div className="inline-flex items-center rounded-full border border-border-subtle">
                  <button
                    type="button"
                    onClick={() => setQuantity((q) => Math.max(minQuantity, q - 1))}
                    disabled={quantity <= minQuantity || state.kind === 'creating'}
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
                    disabled={quantity >= maxQuantity || state.kind === 'creating'}
                    aria-label={t('vneid.payment.increase')}
                    className="flex h-8 w-8 items-center justify-center rounded-full text-text-secondary hover:bg-gray-100 disabled:opacity-40"
                  >
                    <Icon icon="lucide:plus" className="h-4 w-4" />
                  </button>
                </div>
              </div>
              {unitPrice !== null && (
                <p className="text-right text-[11px] text-text-muted">
                  {t('vneid.payment.unitPrice', { price: formatVnd(unitPrice) })}
                </p>
              )}
              {total !== null && (
                <div className="flex items-baseline justify-between border-t border-border-subtle pt-2">
                  <span className="text-xs text-text-muted">{t('vneid.payment.total')}</span>
                  <span className="text-lg font-semibold text-primary-strong">
                    {formatVnd(total)}
                  </span>
                </div>
              )}
              <p className="flex items-start gap-1.5 rounded-md bg-surface-soft px-3 py-2 text-xs text-text-secondary">
                <Icon
                  icon="lucide:info"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary-strong"
                />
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
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {INVOICE_FIELDS.map((key) => (
                    <div
                      key={key}
                      className={
                        key === 'buyerAddress' || key === 'buyerCompanyName' ? 'sm:col-span-2' : ''
                      }
                    >
                      <TextField
                        id={`vneid-invoice-${key}`}
                        label={t(`vneid.payment.invoice.${key}`)}
                        value={invoice[key]}
                        onChange={(next) => setInvoice((current) => ({ ...current, [key]: next }))}
                        inputMode={
                          key === 'buyerTaxCode' || key === 'buyerPhone'
                            ? 'numeric'
                            : key === 'buyerEmail'
                              ? 'email'
                              : undefined
                        }
                        disabled={state.kind === 'creating'}
                        error={errors[key] ? t(errors[key]) : null}
                      />
                    </div>
                  ))}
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
                {(order.accountName || order.accountNumber) && (
                  <div className="flex justify-between gap-3 px-3 py-1.5">
                    <dt className="text-text-muted">{t('vneid.payment.account')}</dt>
                    <dd className="text-right font-medium text-text-main">
                      {[order.accountName, order.accountNumber].filter(Boolean).join(' · ')}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between gap-3 px-3 py-1.5">
                  <dt className="text-text-muted">{t('vneid.payment.orderId')}</dt>
                  <dd className="font-mono text-text-main">{order.orderId}</dd>
                </div>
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
                {order.checkoutUrl && (
                  <a
                    href={order.checkoutUrl}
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
                  onClick={() => void pollOnce()}
                  disabled={polling}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-full border border-primary bg-white px-6 py-2 text-sm font-semibold text-primary hover:bg-surface-soft disabled:opacity-60"
                >
                  {polling ? (
                    <ButtonSpinner />
                  ) : (
                    <Icon icon="lucide:refresh-cw" className="h-4 w-4" />
                  )}
                  {t('vneid.payment.checkNow')}
                </button>
              </div>
            </div>
          )}

          {order && settled && (
            <SettledOrder
              order={order}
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
  onContinue,
  onStartOver,
  onClose,
}: {
  order: CreditOrder;
  onContinue: () => void;
  onStartOver: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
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
      <div className="mt-4 flex w-full flex-col gap-2">
        {order.status === 'PAID' ? (
          <button
            type="button"
            onClick={onContinue}
            className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90"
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
