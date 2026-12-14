'use client';

import '@/lib/i18n/init';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { InlineSpinner } from '@/components/signing/Spinners';
import type { CreditOrder } from '@/lib/cas/CasProvider';
import { formatVnd, vneidFetch } from '@/lib/vneid/client';
import { usePollBudget } from '@/lib/polling';
import { PollStatusNotice } from '@/components/signing/PollStatusNotice';
import { useInFlight } from '@/lib/useInFlight';
import { savePaidOrder } from '@/lib/vneid/creditToken';
import {
  SETTLED_ORDER_STATUSES,
  clearPendingOrder,
  getPendingOrder,
  notifyOrderUpdated,
} from '@/lib/vneid/pendingOrder';

/** Polled for ~5 minutes (lib/polling.ts), then "Refresh status". */
const POLL_MS = 3000;

type View =
  | { kind: 'checking' }
  | { kind: 'unknown' }
  | { kind: 'order'; order: CreditOrder };

/**
 * Where payOS sends the buyer back (`/vneid/payment-return/`, or
 * `/vneid/payment-return/cancelled/` after "Cancel"). Usually a separate tab --
 * the payment link opens in one -- so the signing tab is still there with
 * the document: this page shows the order's result, tells that tab to
 * re-check at once (`storage` event). (No "close this tab": a browser
 * only lets a page close a tab a script opened, not one payOS redirected.)
 *
 * The order comes from lib/vneid/pendingOrder.ts (localStorage, shared by
 * tabs), not from payOS's query string: payOS's ids are not CAS's orderId,
 * and nothing in the URL is trusted. Without a stored order (other browser,
 * storage cleared) it just explains that a paid credit is already on the
 * CCCD (citizen ID).
 */
export function PaymentReturnPage({ cancelled = false }: { cancelled?: boolean }) {
  const { t } = useTranslation();
  const [view, setView] = useState<View>({ kind: 'checking' });
  const pollBudget = usePollBudget('payment-return', POLL_MS);
  const takePoll = pollBudget.take;
  const [refreshing, setRefreshing] = useState(false);
  const refreshLock = useInFlight();
  /** Set by a 429: how long the next automatic poll waits instead of POLL_MS. */
  const backoffMsRef = useRef(0);

  const load = useCallback(async (orderId: string): Promise<CreditOrder | null> => {
    try {
      const res = await vneidFetch<{ order?: CreditOrder }>(
        `/api/vneid/credits/orders/${encodeURIComponent(orderId)}`
      );
      if (res.ok && res.data.order) return res.data.order;
      if (res.status === 404) clearPendingOrder();
      if (res.status === 429) backoffMsRef.current = (res.retryAfterSeconds ?? 10) * 1000;
      return null;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    const pending = getPendingOrder();
    if (!pending) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only storage read after mount
      setView({ kind: 'unknown' });
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastStatus: string | null = null;
    const tick = async () => {
      const order = await load(pending.orderId);
      if (stopped) return;
      if (!order) {
        setView((current) => (current.kind === 'order' ? current : { kind: 'unknown' }));
      } else {
        setView({ kind: 'order', order });
        if (order.status === 'PAID') savePaidOrder(order.orderId);
        // Only a change is news for the signing tab: notifying on every
        // tick made it poll again each time, on top of its own loop.
        if (order.status !== lastStatus) {
          lastStatus = order.status;
          notifyOrderUpdated();
        }
        if (SETTLED_ORDER_STATUSES.has(order.status)) return;
      }
      const delay = Math.max(POLL_MS, backoffMsRef.current);
      backoffMsRef.current = 0;
      if (takePoll()) timer = setTimeout(() => void tick(), delay);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [load, takePoll]);

  /** "Refresh status": one read of the order. */
  const refreshOnce = async () => {
    const pending = getPendingOrder();
    if (!pending || !refreshLock.start()) return;
    setRefreshing(true);
    try {
      const order = await load(pending.orderId);
      if (order) {
        setView({ kind: 'order', order });
        if (order.status === 'PAID') savePaidOrder(order.orderId);
        notifyOrderUpdated();
      }
    } finally {
      setRefreshing(false);
      refreshLock.end();
    }
  };

  const order = view.kind === 'order' ? view.order : null;
  const status = order?.status;
  const content =
    view.kind === 'checking'
      ? null
      : status === 'PAID'
        ? { icon: 'lucide:circle-check', tone: 'bg-green-50 text-green-600', title: 'paidTitle', body: t('vneid.paymentReturn.paidBody') }
        : status === 'UNDERPAID'
          ? { icon: 'lucide:triangle-alert', tone: 'bg-red-50 text-red-600', title: 'underpaidTitle', body: t('vneid.payment.underpaidBody', { orderId: order?.orderId }) }
          : status === 'EXPIRED'
            ? { icon: 'lucide:clock-alert', tone: 'bg-amber-50 text-amber-600', title: 'expiredTitle', body: t('vneid.paymentReturn.expiredBody') }
            : status === 'CANCELLED' || (cancelled && order)
              ? { icon: 'lucide:x-circle', tone: 'bg-amber-50 text-amber-600', title: 'cancelledTitle', body: t('vneid.paymentReturn.cancelledBody') }
              : order
                ? { icon: 'lucide:hourglass', tone: 'bg-amber-50 text-amber-600', title: 'pendingTitle', body: t('vneid.paymentReturn.pendingBody') }
                : { icon: 'lucide:receipt', tone: 'bg-gray-100 text-text-muted', title: cancelled ? 'cancelledTitle' : 'unknownTitle', body: cancelled ? t('vneid.paymentReturn.cancelledBody') : t('vneid.paymentReturn.unknownBody') };

  return (
    <div className="flex min-h-screen flex-col bg-white text-text-main">
      <Header />
      <main className="flex-1 bg-[#F5FBF7]">
        <div className="mx-auto max-w-lg px-4 py-12 sm:px-6">
          <div className="rounded-2xl border border-border-subtle bg-white p-6 text-center shadow-sm">
            <div className="font-mono text-[11px] font-semibold uppercase tracking-widest text-primary-strong">
              {t('vneid.paymentReturn.kicker')}
            </div>
            {!content ? (
              <div role="status" className="mt-6 flex flex-col items-center gap-2 text-sm text-text-muted">
                <InlineSpinner />
                {t('vneid.paymentReturn.checking')}
              </div>
            ) : (
              <div role="status" className="mt-5 flex flex-col items-center">
                <div className={`flex h-14 w-14 items-center justify-center rounded-full ${content.tone}`}>
                  <Icon icon={content.icon} className="h-7 w-7" />
                </div>
                <h1 className="mt-4 text-xl font-semibold text-text-main">
                  {t(`vneid.paymentReturn.${content.title}`)}
                </h1>
                <p className="mt-2 text-sm text-text-secondary">{content.body}</p>
                {order && (
                  <dl className="mt-4 w-full divide-y divide-border-subtle rounded-lg border border-border-subtle text-left text-xs">
                    <div className="flex justify-between gap-3 px-3 py-1.5">
                      <dt className="text-text-muted">{t('vneid.payment.orderId')}</dt>
                      <dd className="font-mono">{order.orderId}</dd>
                    </div>
                    <div className="flex justify-between gap-3 px-3 py-1.5">
                      <dt className="text-text-muted">{t('vneid.payment.quantity')}</dt>
                      <dd className="font-medium">{order.quantity}</dd>
                    </div>
                    <div className="flex justify-between gap-3 px-3 py-1.5">
                      <dt className="text-text-muted">{t('vneid.payment.amount')}</dt>
                      <dd className="font-semibold text-primary-strong">{formatVnd(order.amount)}</dd>
                    </div>
                  </dl>
                )}
              </div>
            )}
            {pollBudget.exhausted && order && !SETTLED_ORDER_STATUSES.has(order.status) && (
              <PollStatusNotice
                className="mt-4 text-left"
                refreshing={refreshing}
                onRefresh={() => void refreshOnce()}
              />
            )}
            <div className="mt-6 flex flex-col gap-2">
              <Link
                href="/"
                className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90"
              >
                {t('vneid.paymentReturn.backToSign')}
              </Link>
            </div>
          </div>
        </div>
      </main>
      <Footer />
    </div>
  );
}
