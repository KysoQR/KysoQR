import { SESSION_KEYS } from './signingSessionStorage';

/**
 * The VNeID round being prepared while its signer buys credits -- before
 * any signing request exists, so nothing else in this tab's sessionStorage
 * (lib/signingSessionStorage.ts) remembers it. Without this, reloading (F5)
 * or coming back from payOS while waiting for the payment dropped the
 * document, its boxes and the CCCD (citizen ID) typed in.
 *
 * - sessionStorage (this tab, like the CCCD lib/vneid/pendingOrder.ts keeps):
 *   the file name, the boxes, the CCCD and whether the payment dialog was open;
 * - IndexedDB (lib/signedPdfStore.ts): the PDF itself, under `pdfCode`
 *   (`draft:<createdAt>-<random>`); the draft and its PDF last
 *   DRAFT_TTL_MS from then (`pruneSignedPdfs` keeps it that long) -- long
 *   enough for a 15-minute payment code.
 *
 * Dropped once the round is sent, or the file / method changes. "Back to
 * home" parks it: the home page offers it, only a click resumes it. Every
 * helper is best-effort and never throws.
 */

export const DRAFT_PDF_PREFIX = 'draft:';
/** Same 30-minute TTL as the rest of what the app keeps in the browser. */
export const DRAFT_TTL_MS = 30 * 60 * 1000;

export interface PaymentDraft {
  pdfCode: string;
  name: string;
  /** Validated by the wizard (validStoredFields) on restore, never trusted as-is. */
  signatureFields: unknown[];
  /** The 12-digit CCCD the credits are bought for. */
  cccd: string;
  /** The payment dialog was open: reopen it on restore. */
  paymentOpen: boolean;
  /** Left via "back to home": the home page offers it (chip) and a reload
   * there stays on the home page; only a click on the chip resumes it. */
  parked?: boolean;
}

function session(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function newDraftPdfCode(now = Date.now()): string {
  // padEnd: Math.random() can stringify short ("0.5" → "i", 0 → ""), and an
  // empty suffix would fail isLiveDraftPdfCode.
  return `${DRAFT_PDF_PREFIX}${now}-${Math.random().toString(36).slice(2, 10).padEnd(8, '0')}`;
}

/** A draft PDF code still within its TTL (another tab's draft included). */
export function isLiveDraftPdfCode(code: string, now = Date.now()): boolean {
  const match = /^draft:(\d+)-[a-z0-9]+$/.exec(code);
  if (!match) return false;
  const savedAt = Number(match[1]);
  return now - savedAt >= 0 && now - savedAt < DRAFT_TTL_MS;
}

/** This tab's draft, or null (none, malformed, or past its TTL -- then it is cleared). */
export function getPaymentDraft(now = Date.now()): PaymentDraft | null {
  try {
    const raw = session()?.getItem(SESSION_KEYS.vneidPaymentDraft);
    if (!raw) return null;
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      !v ||
      typeof v.pdfCode !== 'string' ||
      !isLiveDraftPdfCode(v.pdfCode, now) ||
      typeof v.name !== 'string' ||
      typeof v.cccd !== 'string' ||
      !/^\d{12}$/.test(v.cccd)
    ) {
      clearPaymentDraft();
      return null;
    }
    return {
      pdfCode: v.pdfCode,
      name: v.name,
      signatureFields: Array.isArray(v.signatureFields) ? v.signatureFields : [],
      cccd: v.cccd,
      paymentOpen: v.paymentOpen === true,
      parked: v.parked === true,
    };
  } catch {
    return null;
  }
}

export function savePaymentDraft(draft: PaymentDraft): void {
  try {
    session()?.setItem(SESSION_KEYS.vneidPaymentDraft, JSON.stringify(draft));
  } catch {
    // full / disabled -- only the restore after a reload is lost
  }
}

/** Updates the stored draft, if any (the boxes moved, the dialog closed,
 * parked on "back to home"...). */
export function updatePaymentDraft(
  patch: Partial<Pick<PaymentDraft, 'signatureFields' | 'cccd' | 'paymentOpen' | 'parked'>>,
  now = Date.now()
): void {
  const current = getPaymentDraft(now);
  if (current) savePaymentDraft({ ...current, ...patch });
}

export function clearPaymentDraft(): void {
  try {
    session()?.removeItem(SESSION_KEYS.vneidPaymentDraft);
  } catch {
    // non-critical
  }
}
