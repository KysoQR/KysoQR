import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PENDING_ORDER_KEY,
  clearPendingOrder,
  getPendingOrder,
  getPendingOrderFor,
  savePendingOrder,
} from './pendingOrder';

// Minimal in-memory local/sessionStorage on a fake `window` (tests run in node).
const fakeStorage = () => {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
};
let localStore: ReturnType<typeof fakeStorage>;
beforeEach(() => {
  localStore = fakeStorage();
  (globalThis as { window?: unknown }).window = { localStorage: localStore, sessionStorage: fakeStorage() };
});
afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

const inMin = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

describe('pending VNeID order', () => {
  it('reuses the order only for the CCCD it was bought for', () => {
    savePendingOrder({ orderId: 'ord-1', expiredAt: inMin(15) }, '001234567890');
    expect(getPendingOrderFor('001234567890')?.orderId).toBe('ord-1');
    expect(getPendingOrderFor('001234567891')).toBeNull();
    // Another tab (no sessionStorage CCCD) still sees the order id.
    expect(getPendingOrder()?.orderId).toBe('ord-1');
  });

  it('keeps no CCCD in localStorage', () => {
    savePendingOrder({ orderId: 'ord-1', expiredAt: inMin(15) }, '001234567890');
    expect(localStore.store.get(PENDING_ORDER_KEY)).not.toContain('001234567890');
  });

  it('keeps an order a while past its deadline (a late payment), then drops it', () => {
    savePendingOrder({ orderId: 'ord-1', expiredAt: inMin(-1) }, '001234567890');
    expect(getPendingOrder()?.orderId).toBe('ord-1');
    savePendingOrder({ orderId: 'ord-1', expiredAt: inMin(-31) }, '001234567890');
    expect(getPendingOrder()).toBeNull();
    expect(localStore.store.has(PENDING_ORDER_KEY)).toBe(false);
  });

  it('ignores malformed data and clears', () => {
    localStore.store.set(PENDING_ORDER_KEY, '{"orderId":"../x"}');
    expect(getPendingOrder()).toBeNull();
    savePendingOrder({ orderId: 'ord-2', expiredAt: null }, '001234567890');
    clearPendingOrder();
    expect(getPendingOrder()).toBeNull();
  });
});
