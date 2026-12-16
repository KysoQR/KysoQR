import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkDraftOrder } from './draftOrderStatus';
import { getPaidOrder, savePaidOrder } from './creditToken';
import { getPendingOrder, savePendingOrder } from './pendingOrder';

const fakeStorage = () => {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
};

const CCCD = '001234567890';
const inMin = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

const respond = (status: number, body: unknown) =>
  vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })
  );

beforeEach(() => {
  (globalThis as { window?: unknown }).window = {
    localStorage: fakeStorage(),
    sessionStorage: fakeStorage(),
  };
});
afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  vi.unstubAllGlobals();
});

describe('checkDraftOrder', () => {
  it('remembers an order paid while the signer was away', async () => {
    savePendingOrder({ orderId: 'ord-1', expiredAt: inMin(5) }, CCCD);
    const fetchMock = respond(200, { order: { orderId: 'ord-1', status: 'PAID' } });
    vi.stubGlobal('fetch', fetchMock);

    expect(await checkDraftOrder(CCCD)).toBe('paid');
    expect(fetchMock).toHaveBeenCalledWith('/api/vneid/credits/orders/ord-1', undefined);
    expect(getPaidOrder()).toBe('ord-1');
    expect(getPendingOrder()).toBeNull();
  });

  it('still checks an order paid just before its deadline', async () => {
    savePendingOrder({ orderId: 'ord-1', expiredAt: inMin(-3) }, CCCD);
    vi.stubGlobal('fetch', respond(200, { order: { orderId: 'ord-1', status: 'PAID' } }));
    expect(await checkDraftOrder(CCCD)).toBe('paid');
    expect(getPaidOrder()).toBe('ord-1');
  });

  it('keeps an order still waiting, and on network trouble', async () => {
    savePendingOrder({ orderId: 'ord-1', expiredAt: inMin(5) }, CCCD);
    vi.stubGlobal('fetch', respond(200, { order: { orderId: 'ord-1', status: 'PENDING' } }));
    expect(await checkDraftOrder(CCCD)).toBe('waiting');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('offline')))
    );
    expect(await checkDraftOrder(CCCD)).toBe('waiting');
    expect(getPendingOrder()?.orderId).toBe('ord-1');
  });

  it('drops a settled unpaid order, or one CAS no longer knows', async () => {
    savePendingOrder({ orderId: 'ord-1', expiredAt: inMin(5) }, CCCD);
    vi.stubGlobal('fetch', respond(200, { order: { orderId: 'ord-1', status: 'EXPIRED' } }));
    expect(await checkDraftOrder(CCCD)).toBe('none');
    expect(getPendingOrder()).toBeNull();

    savePendingOrder({ orderId: 'ord-2', expiredAt: inMin(5) }, CCCD);
    vi.stubGlobal('fetch', respond(404, { error: 'NOT_FOUND' }));
    expect(await checkDraftOrder(CCCD)).toBe('none');
    expect(getPendingOrder()).toBeNull();
  });

  it('reports a paid order the dialog already saw', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await checkDraftOrder(CCCD)).toBe('none');
    savePaidOrder('ord-9');
    expect(await checkDraftOrder(CCCD)).toBe('paid');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
