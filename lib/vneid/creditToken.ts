/**
 * The VNeID `creditAccessToken` kept in this browser for 3 days, per CCCD
 * (citizen ID), so a user who bought several credits doesn't have to paste
 * the token back on every signature. The user is told to save it themselves:
 * after 3 days (or on another browser) they must type it in.
 *
 * - Key: PBKDF2-SHA256 of the CCCD, never the CCCD itself. A CCCD has only
 *   10^12 values, so a single SHA-256 could be brute-forced; 100k PBKDF2
 *   rounds make that far slower. The salt is fixed (it must be: the same
 *   CCCD has to find its entry again).
 * - 3 days from saving, not extended by use. A newer token for the same CCCD
 *   (another purchase) replaces the older one.
 *
 * Also the last PAID order id (no CCCD), for when payment finished only on
 * the payOS return page: the signing panel can then fetch that order's token
 * once the user types the CCCD again.
 *
 * Every helper is best-effort and never throws.
 */

export const CREDIT_TOKENS_KEY = 'kysoqr.vneidCreditTokens';
export const PAID_ORDER_KEY = 'kysoqr.vneidPaidOrder';
export const CREDIT_TOKEN_TTL_MS = 3 * 24 * 60 * 60 * 1000;

const SALT = 'kysoqr.vneid.creditToken.v1';
const ITERATIONS = 100_000;

interface Entry {
  token: string;
  expiresAt: number;
}

function local(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Hex PBKDF2-SHA256 of the CCCD, or null when WebCrypto is unavailable. */
export async function cccdKey(cccd: string): Promise<string | null> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const enc = new TextEncoder();
    const base = await subtle.importKey('raw', enc.encode(cccd), 'PBKDF2', false, ['deriveBits']);
    const bits = await subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(SALT), iterations: ITERATIONS },
      base,
      256
    );
    return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

/** Every unexpired entry; expired ones are dropped from storage on the way. */
function readAll(now: number): Record<string, Entry> {
  const out: Record<string, Entry> = {};
  try {
    const raw = local()?.getItem(CREDIT_TOKENS_KEY);
    if (!raw) return out;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return out;
    let dropped = false;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const e = entry as Partial<Entry> | null;
      if (
        e &&
        typeof e.token === 'string' &&
        e.token &&
        typeof e.expiresAt === 'number' &&
        e.expiresAt > now
      ) {
        out[key] = { token: e.token, expiresAt: e.expiresAt };
      } else {
        dropped = true;
      }
    }
    if (dropped) writeAll(out);
  } catch {
    // malformed -- treated as empty
  }
  return out;
}

function writeAll(entries: Record<string, Entry>): void {
  try {
    if (Object.keys(entries).length === 0) local()?.removeItem(CREDIT_TOKENS_KEY);
    else local()?.setItem(CREDIT_TOKENS_KEY, JSON.stringify(entries));
  } catch {
    // full / disabled -- the user still has the token they saved
  }
}

/** Remember `token` for `cccd` for 3 days, replacing any older one. */
export async function saveCreditToken(cccd: string, token: string, now = Date.now()): Promise<void> {
  const key = await cccdKey(cccd);
  if (!key || !token) return;
  const entries = readAll(now);
  entries[key] = { token, expiresAt: now + CREDIT_TOKEN_TTL_MS };
  writeAll(entries);
}

/** The token kept for `cccd`, or null (none, or past its 3 days). */
export async function getCreditToken(cccd: string, now = Date.now()): Promise<string | null> {
  const key = await cccdKey(cccd);
  if (!key) return null;
  return readAll(now)[key]?.token ?? null;
}

/** Forget the token kept for `cccd` (CAS refused it). */
export async function clearCreditToken(cccd: string): Promise<void> {
  const key = await cccdKey(cccd);
  if (!key) return;
  const entries = readAll(Date.now());
  if (!(key in entries)) return;
  delete entries[key];
  writeAll(entries);
}

/** Remember the id of an order that just became PAID (3 days, no CCCD). */
export function savePaidOrder(orderId: string, now = Date.now()): void {
  try {
    local()?.setItem(PAID_ORDER_KEY, JSON.stringify({ orderId, expiresAt: now + CREDIT_TOKEN_TTL_MS }));
  } catch {
    // non-critical
  }
}

/** The last PAID order id kept here, or null (none, malformed, or past 3 days). */
export function getPaidOrder(now = Date.now()): string | null {
  try {
    const raw = local()?.getItem(PAID_ORDER_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { orderId?: unknown; expiresAt?: unknown } | null;
    if (
      !v ||
      typeof v.orderId !== 'string' ||
      !/^[A-Za-z0-9-]{1,64}$/.test(v.orderId) ||
      typeof v.expiresAt !== 'number' ||
      v.expiresAt <= now
    ) {
      clearPaidOrder();
      return null;
    }
    return v.orderId;
  } catch {
    return null;
  }
}

export function clearPaidOrder(): void {
  try {
    local()?.removeItem(PAID_ORDER_KEY);
  } catch {
    // non-critical
  }
}

/** "Clear history": drop every kept token and the paid order id. */
export function forgetCreditTokens(): void {
  try {
    local()?.removeItem(CREDIT_TOKENS_KEY);
  } catch {
    // non-critical
  }
  clearPaidOrder();
}
