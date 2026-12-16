import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DRAFT_TTL_MS,
  clearPaymentDraft,
  getPaymentDraft,
  isLiveDraftPdfCode,
  newDraftPdfCode,
  savePaymentDraft,
  updatePaymentDraft,
} from './signingDraft';
import { SESSION_KEYS } from './signingSessionStorage';

// Minimal in-memory sessionStorage on a fake `window` (tests run in node).
const fakeStorage = () => {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
};
let sessionStore: ReturnType<typeof fakeStorage>;
beforeEach(() => {
  sessionStore = fakeStorage();
  (globalThis as { window?: unknown }).window = {
    localStorage: fakeStorage(),
    sessionStorage: sessionStore,
  };
});
afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

const CCCD = '001234567890';
const field = { page: 1, x: 10, y: 20, width: 100, height: 40 };

describe('VNeID payment draft', () => {
  it('round-trips the file name, boxes, CCCD and dialog state', () => {
    const pdfCode = newDraftPdfCode();
    savePaymentDraft({
      pdfCode,
      name: 'a.pdf',
      signatureFields: [field],
      cccd: CCCD,
      paymentOpen: true,
    });
    expect(getPaymentDraft()).toEqual({
      pdfCode,
      name: 'a.pdf',
      signatureFields: [field],
      cccd: CCCD,
      paymentOpen: true,
      parked: false,
    });
  });

  it('parks on "back to home" and unparks on resume', () => {
    savePaymentDraft({
      pdfCode: newDraftPdfCode(),
      name: 'a.pdf',
      signatureFields: [],
      cccd: CCCD,
      paymentOpen: true,
    });
    expect(getPaymentDraft()?.parked).toBe(false);
    updatePaymentDraft({ parked: true });
    expect(getPaymentDraft()).toMatchObject({ parked: true, paymentOpen: true, cccd: CCCD });
    updatePaymentDraft({ parked: false });
    expect(getPaymentDraft()?.parked).toBe(false);
  });

  it('reads a non-boolean "parked" as not parked', () => {
    sessionStore.setItem(
      SESSION_KEYS.vneidPaymentDraft,
      JSON.stringify({ pdfCode: newDraftPdfCode(), name: 'a.pdf', cccd: CCCD, parked: 'yes' })
    );
    expect(getPaymentDraft()?.parked).toBe(false);
  });

  it('updates only an existing draft', () => {
    updatePaymentDraft({ paymentOpen: true });
    expect(getPaymentDraft()).toBeNull();

    savePaymentDraft({
      pdfCode: newDraftPdfCode(),
      name: 'a.pdf',
      signatureFields: [],
      cccd: CCCD,
      paymentOpen: true,
    });
    updatePaymentDraft({ paymentOpen: false, signatureFields: [field] });
    expect(getPaymentDraft()).toMatchObject({
      paymentOpen: false,
      signatureFields: [field],
      cccd: CCCD,
    });
  });

  it('expires with its PDF code, 30 minutes after it was made', () => {
    const now = Date.now();
    savePaymentDraft({
      pdfCode: newDraftPdfCode(now),
      name: 'a.pdf',
      signatureFields: [],
      cccd: CCCD,
      paymentOpen: true,
    });
    expect(getPaymentDraft(now + DRAFT_TTL_MS - 1)).not.toBeNull();
    expect(getPaymentDraft(now + DRAFT_TTL_MS)).toBeNull();
    expect(sessionStore.store.has(SESSION_KEYS.vneidPaymentDraft)).toBe(false);
  });

  it('drops a malformed draft instead of trusting it', () => {
    sessionStore.setItem(
      SESSION_KEYS.vneidPaymentDraft,
      JSON.stringify({ pdfCode: 'pending:x', name: 'a.pdf', cccd: CCCD })
    );
    expect(getPaymentDraft()).toBeNull();
    sessionStore.setItem(
      SESSION_KEYS.vneidPaymentDraft,
      JSON.stringify({ pdfCode: newDraftPdfCode(), name: 'a.pdf', cccd: '123' })
    );
    expect(getPaymentDraft()).toBeNull();
    sessionStore.setItem(SESSION_KEYS.vneidPaymentDraft, '{not json');
    expect(getPaymentDraft()).toBeNull();
  });

  it('clears', () => {
    savePaymentDraft({
      pdfCode: newDraftPdfCode(),
      name: 'a.pdf',
      signatureFields: [],
      cccd: CCCD,
      paymentOpen: false,
    });
    clearPaymentDraft();
    expect(getPaymentDraft()).toBeNull();
  });

  it('recognises live draft PDF codes only', () => {
    const now = Date.now();
    expect(isLiveDraftPdfCode(newDraftPdfCode(now), now)).toBe(true);
    expect(isLiveDraftPdfCode(newDraftPdfCode(now - DRAFT_TTL_MS), now)).toBe(false);
    expect(isLiveDraftPdfCode('pending:abc', now)).toBe(false);
    // Math.random() can stringify short: the suffix is padded, never empty.
    const random = Math.random;
    Math.random = () => 0;
    try {
      expect(newDraftPdfCode(now)).toBe(`draft:${now}-00000000`);
      expect(isLiveDraftPdfCode(newDraftPdfCode(now), now)).toBe(true);
    } finally {
      Math.random = random;
    }
    expect(isLiveDraftPdfCode('kysoqr.com#ABC123', now)).toBe(false);
  });
});
