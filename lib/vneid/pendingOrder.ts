/**
 * The VNeID credit order waiting for payment, so neither a reload (F5) nor
 * a second click on the Buy credits button creates a duplicate order, and
 * so the payOS return page -- opened in its own tab -- knows which order to
 * show.
 *
 * - `localStorage` (shared by tabs): `{ orderId, expiredAt }` only -- enough
 *   for the return page; no CCCD (citizen ID).
 * - `sessionStorage` (this tab): the CCCD it was bought for, to reuse the
 *   order only for that same CCCD. Gone when the tab closes.
 *
 * Dropped once the order is settled (paid / expired / cancelled) or past its
 * payment deadline. Every helper is best-effort and never throws.
 */

export const PENDING_ORDER_KEY = 'kysoqr.vneidPendingOrder';
const ORDER_CCCD_KEY = 'kysoqr.vneidOrderCccd';
/** Written (a timestamp) by the return page: other tabs re-poll on its `storage` event. */
export const ORDER_EVENT_KEY = 'kysoqr.vneidOrderEvent';

/** Kept this long past its payment deadline: a transfer made just before it
 * can be confirmed after it, and a paid order must not be forgotten before
 * someone (dialog, return page, home page) has read its final status. */
export const PENDING_ORDER_GRACE_MS = 30 * 60 * 1000;

export interface PendingOrder {
  orderId: string;
  /** Payment deadline (ISO); null = unknown. */
  expiredAt: string | null;
}

function local(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function session(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function savePendingOrder(order: PendingOrder, cccd: string): void {
  try {
    local()?.setItem(PENDING_ORDER_KEY, JSON.stringify(order));
    session()?.setItem(ORDER_CCCD_KEY, cccd);
  } catch {
    // full / disabled -- only dedupe is lost
  }
}

/** The stored order, or null (none, malformed, or past its deadline plus
 * PENDING_ORDER_GRACE_MS -- then it is cleared). */
export function getPendingOrder(now = Date.now()): PendingOrder | null {
  try {
    const raw = local()?.getItem(PENDING_ORDER_KEY);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const v = value as Record<string, unknown>;
    if (typeof v.orderId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(v.orderId)) return null;
    const expiredAt = typeof v.expiredAt === 'string' ? v.expiredAt : null;
    const deadline = expiredAt ? new Date(expiredAt).getTime() : NaN;
    if (Number.isFinite(deadline) && now > deadline + PENDING_ORDER_GRACE_MS) {
      clearPendingOrder();
      return null;
    }
    return { orderId: v.orderId, expiredAt };
  } catch {
    return null;
  }
}

/** The stored order if this tab created it for `cccd`. */
export function getPendingOrderFor(cccd: string, now = Date.now()): PendingOrder | null {
  const order = getPendingOrder(now);
  if (!order) return null;
  try {
    return session()?.getItem(ORDER_CCCD_KEY) === cccd ? order : null;
  } catch {
    return null;
  }
}

export function clearPendingOrder(): void {
  try {
    local()?.removeItem(PENDING_ORDER_KEY);
    session()?.removeItem(ORDER_CCCD_KEY);
  } catch {
    // non-critical
  }
}

/** "Clear history": drop every VNeID order key this app keeps in the browser,
 * including the cross-tab event marker. */
export function forgetVneidOrder(): void {
  clearPendingOrder();
  try {
    local()?.removeItem(ORDER_EVENT_KEY);
  } catch {
    // non-critical
  }
}

/** Tell the other tabs (the signing tab) to re-check the order now. */
export function notifyOrderUpdated(): void {
  try {
    local()?.setItem(ORDER_EVENT_KEY, String(Date.now()));
  } catch {
    // non-critical
  }
}

/** Order statuses after which nothing more will happen. */
export const SETTLED_ORDER_STATUSES = new Set(['PAID', 'UNDERPAID', 'EXPIRED', 'CANCELLED']);
