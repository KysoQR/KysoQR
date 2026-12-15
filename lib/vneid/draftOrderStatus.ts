import type { CreditOrder } from '@/lib/cas/CasProvider';
import { vneidFetch } from './client';
import { getPaidOrder, savePaidOrder } from './creditToken';
import { SETTLED_ORDER_STATUSES, clearPendingOrder, getPendingOrderFor } from './pendingOrder';

export type DraftOrderStatus = 'waiting' | 'paid' | 'none';

/**
 * Where this tab's credit order for `cccd` stands, read once when the home
 * page offers the VNeID round left while buying credits (lib/signingDraft.ts)
 * -- so a payment made after the signer left (bank app, payOS tab) is never
 * lost: a PAID order is remembered for 3 days (`savePaidOrder`), and the
 * signing panel fetches its credit token as soon as that CCCD is back on
 * screen. A settled unpaid order (expired / cancelled / underpaid) or one CAS
 * no longer knows is dropped. Network trouble just reads as 'waiting'.
 */
export async function checkDraftOrder(cccd: string): Promise<DraftOrderStatus> {
  const pending = getPendingOrderFor(cccd);
  if (!pending) return getPaidOrder() ? 'paid' : 'none';
  try {
    const res = await vneidFetch<{ order?: CreditOrder }>(
      `/api/vneid/credits/orders/${encodeURIComponent(pending.orderId)}`
    );
    if (res.status === 404) {
      clearPendingOrder();
      return 'none';
    }
    const order = res.ok ? res.data.order : undefined;
    if (!order) return 'waiting';
    if (order.status === 'PAID') {
      savePaidOrder(order.orderId);
      clearPendingOrder();
      return 'paid';
    }
    if (SETTLED_ORDER_STATUSES.has(order.status)) {
      clearPendingOrder();
      return 'none';
    }
    return 'waiting';
  } catch {
    return 'waiting';
  }
}
