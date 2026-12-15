import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CREDIT_TOKENS_KEY,
  CREDIT_TOKEN_TTL_MS,
  PAID_ORDER_KEY,
  cccdKey,
  clearCreditToken,
  forgetCreditTokens,
  getCreditToken,
  getPaidOrder,
  saveCreditToken,
  savePaidOrder,
} from './creditToken';

// Minimal in-memory localStorage on a fake `window` (tests run in node).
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
  (globalThis as { window?: unknown }).window = { localStorage: localStore };
});
afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

const CCCD = '001099012345';
const OTHER = '079200000001';
const NOW = 1_800_000_000_000;

describe('credit token cache', () => {
  it('keeps a token per CCCD, keyed by a hash -- the CCCD itself is never stored', async () => {
    await saveCreditToken(CCCD, 'tok-a', NOW);
    await saveCreditToken(OTHER, 'tok-b', NOW);
    expect(await getCreditToken(CCCD, NOW)).toBe('tok-a');
    expect(await getCreditToken(OTHER, NOW)).toBe('tok-b');
    const raw = localStore.store.get(CREDIT_TOKENS_KEY)!;
    expect(raw).not.toContain(CCCD);
    expect(raw).not.toContain(OTHER);
    expect(Object.keys(JSON.parse(raw))).toContain(await cccdKey(CCCD));
  });

  it('a newer purchase replaces the older token', async () => {
    await saveCreditToken(CCCD, 'old', NOW);
    await saveCreditToken(CCCD, 'new', NOW + 1000);
    expect(await getCreditToken(CCCD, NOW + 1000)).toBe('new');
  });

  it('lasts 3 days from saving, then is dropped', async () => {
    await saveCreditToken(CCCD, 'tok', NOW);
    expect(await getCreditToken(CCCD, NOW + CREDIT_TOKEN_TTL_MS - 1)).toBe('tok');
    expect(await getCreditToken(CCCD, NOW + CREDIT_TOKEN_TTL_MS)).toBeNull();
    expect(localStore.store.has(CREDIT_TOKENS_KEY)).toBe(false);
  });

  it('reading does not extend the 3 days', async () => {
    await saveCreditToken(CCCD, 'tok', NOW);
    await getCreditToken(CCCD, NOW + CREDIT_TOKEN_TTL_MS - 10);
    expect(await getCreditToken(CCCD, NOW + CREDIT_TOKEN_TTL_MS)).toBeNull();
  });

  it('clearCreditToken forgets only that CCCD', async () => {
    await saveCreditToken(CCCD, 'tok-a');
    await saveCreditToken(OTHER, 'tok-b');
    await clearCreditToken(CCCD);
    expect(await getCreditToken(CCCD)).toBeNull();
    expect(await getCreditToken(OTHER)).toBe('tok-b');
  });

  it('malformed storage reads as empty, never throws', async () => {
    localStore.store.set(CREDIT_TOKENS_KEY, '{nope');
    expect(await getCreditToken(CCCD)).toBeNull();
    localStore.store.set(CREDIT_TOKENS_KEY, JSON.stringify({ x: { token: 1, expiresAt: 'soon' } }));
    expect(await getCreditToken(CCCD)).toBeNull();
  });

  it('without a window (server render) nothing is kept and nothing throws', async () => {
    delete (globalThis as { window?: unknown }).window;
    await saveCreditToken(CCCD, 'tok');
    expect(await getCreditToken(CCCD)).toBeNull();
  });
});

describe('paid order id', () => {
  it('kept 3 days, without the CCCD', () => {
    savePaidOrder('o-1', NOW);
    expect(getPaidOrder(NOW + CREDIT_TOKEN_TTL_MS - 1)).toBe('o-1');
    expect(getPaidOrder(NOW + CREDIT_TOKEN_TTL_MS)).toBeNull();
    expect(localStore.store.has(PAID_ORDER_KEY)).toBe(false);
  });

  it('a malformed id is dropped', () => {
    localStore.store.set(PAID_ORDER_KEY, JSON.stringify({ orderId: '../x', expiresAt: NOW * 2 }));
    expect(getPaidOrder(NOW)).toBeNull();
  });

  it('forgetCreditTokens clears tokens and the paid order', async () => {
    await saveCreditToken(CCCD, 'tok');
    savePaidOrder('o-1');
    forgetCreditTokens();
    expect(await getCreditToken(CCCD)).toBeNull();
    expect(getPaidOrder()).toBeNull();
  });
});
