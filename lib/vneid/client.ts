/**
 * Browser-side helpers for the VNeID signing flow (components/signing/vneid/).
 * Pure functions plus one fetch wrapper -- no React, so they are unit-tested
 * directly (lib/vneid/client.test.ts).
 */

import type { RemoteSignState, VneidCertificate } from '../cas/CasProvider';

export type { RemoteSignState, VneidCertificate };

/** The digits of what was typed, at most 12 (VNeID only takes a 12-digit CCCD, i.e. citizen ID). */
export function cccdDigits(input: string): string {
  return input.replace(/\D/g, '').slice(0, 12);
}

/** "001234567890" -> "0012 3456 7890" (grouped 4-4-4 for reading). */
export function formatCccd(digits: string): string {
  return cccdDigits(digits).replace(/(\d{4})(?=\d)/g, '$1 ');
}

export function isCompleteCccd(digits: string): boolean {
  return /^\d{12}$/.test(digits);
}

/** What the waiting pane shows about the certificate signing this round
 * (all masked by CAS already); kept in sessionStorage across a reload. */
export type VneidCertSummary = Pick<
  VneidCertificate,
  'holderName' | 'serialNumber' | 'provider' | 'issuer' | 'validFrom' | 'validTo'
>;

export function certSummary(cert: VneidCertificate): VneidCertSummary {
  const { holderName, serialNumber, provider, issuer, validFrom, validTo } = cert;
  return { holderName, serialNumber, provider, issuer, validFrom, validTo };
}

/** The stored JSON back, or null when missing/garbled. */
export function parseCertSummary(raw: string | null): VneidCertSummary | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<VneidCertSummary> | null;
    if (!value || typeof value.serialNumber !== 'string') return null;
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    return {
      serialNumber: value.serialNumber,
      holderName: str(value.holderName),
      provider: str(value.provider),
      issuer: str(value.issuer),
      validFrom: str(value.validFrom),
      validTo: str(value.validTo),
    };
  } catch {
    return null;
  }
}

/** ISO -> "dd/mm/yyyy" (a certificate's validity); unparseable -> as is. */
export function formatCertDate(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/** "10000" VND -> "10.000đ" (Vietnamese grouping in both languages: it is a VND price). */
export function formatVnd(amount: number): string {
  return `${new Intl.NumberFormat('vi-VN').format(amount)}đ`;
}

/** The certificate preselected in the picker: the first one that can sign. */
export function defaultCertificate(certificates: VneidCertificate[]): VneidCertificate | null {
  return certificates.find((cert) => cert.selectable) ?? null;
}

export interface VneidResponse<T> {
  ok: boolean;
  status: number;
  data: T & { error?: string; message?: string };
  /** Seconds from the `Retry-After` header on a 429, when present. */
  retryAfterSeconds: number | null;
}

/** fetch + JSON, never throwing on a non-2xx (a network failure still throws). */
export async function vneidFetch<T = Record<string, unknown>>(
  url: string,
  init?: RequestInit
): Promise<VneidResponse<T>> {
  const res = await fetch(url, init);
  let data: unknown = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  const retryAfter = Number(res.headers.get('Retry-After'));
  return {
    ok: res.ok,
    status: res.status,
    data: (data && typeof data === 'object' ? data : {}) as VneidResponse<T>['data'],
    retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
  };
}

export function postJson<T = Record<string, unknown>>(url: string, body: unknown) {
  return vneidFetch<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** `url` if it is an absolute https URL, else null. The payOS checkout link
 * comes from the backend and becomes a clickable link: anything that is not
 * https (`javascript:`, `data:`, plain http) is never rendered. */
export function httpsUrlOrNull(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** The `remoteSign` statuses after which nothing more will happen on VNeID's side. */
const ENDED_REMOTE_STATUSES = new Set(['REJECTED', 'FAILED', 'CANCELLED']);

/**
 * What a polled `remoteSign` means for the wizard:
 * - `waiting`: sent, the person has not answered yet (or CAS is finishing);
 * - `expired`: the 5-minute window passed but it can be sent again;
 * - `failed`: over without a signature -- REJECTED / EXPIRED / FAILED, the
 *   same three end states the Cas ID flow has.
 * A COMPLETED round is reported by the overall `status` (SIGNED), not here.
 */
export function remoteSignOutcome(
  remoteSign: RemoteSignState | null | undefined
): { kind: 'waiting' } | { kind: 'expired' } | { kind: 'failed'; status: 'REJECTED' | 'EXPIRED' | 'FAILED' } {
  if (!remoteSign) return { kind: 'waiting' };
  const status = String(remoteSign.status).toUpperCase();
  if (status === 'EXPIRED') {
    return remoteSign.canResend ? { kind: 'expired' } : { kind: 'failed', status: 'EXPIRED' };
  }
  if (ENDED_REMOTE_STATUSES.has(status)) {
    if (status === 'REJECTED' || remoteSign.errorCode === 'ESIGN_VNEID_REJECTED') {
      return { kind: 'failed', status: 'REJECTED' };
    }
    if (remoteSign.errorCode === 'ESIGN_VNEID_EXPIRED') return { kind: 'failed', status: 'EXPIRED' };
    return { kind: 'failed', status: 'FAILED' };
  }
  return { kind: 'waiting' };
}

/** `remoteSign.errorCode` values with their own message (i18n `vneid.errors.<code>`). */
const KNOWN_ERROR_CODES = new Set([
  'SIGN_CREDIT_INSUFFICIENT',
  'VNEID_CERT_NOT_FOUND',
  'VNEID_CERT_NOT_ACTIVATED',
  'VNEID_CERT_INVALID',
  'VNEID_CITIZEN_INFO_INVALID',
  'VNEID_REQUEST_IN_PROGRESS',
  'ESIGN_VNEID_REJECTED',
  'ESIGN_VNEID_EXPIRED',
  'ESIGN_CERT_PROVIDER_UNAVAILABLE',
  'ESIGN_EMBED_FAILED',
]);

/** The i18n key explaining why a VNeID round failed, or null for the generic one. */
export function remoteSignErrorKey(errorCode: string | null | undefined): string | null {
  return errorCode && KNOWN_ERROR_CODES.has(errorCode) ? `vneid.errors.${errorCode}` : null;
}

/** "mm:ss" for a countdown. */
/**
 * No usable certificate: CAS answers a certificate lookup from what it
 * read at the first one for about 5 minutes -- looking up again sooner
 * changes nothing. So "Check again" opens 5 minutes after that first
 * lookup; the rechecks in between don't move it.
 */
export const NO_CERT_RECHECK_MS = 5 * 60_000;

/**
 * When the current no-certificate window started: `previous` while it is
 * still open (a recheck inside it doesn't restart it), else `lookedUpAt`
 * (a lookup after the window is a fresh first one).
 */
export function noCertWindowStart(previous: number | null, lookedUpAt: number): number {
  return previous !== null && lookedUpAt - previous < NO_CERT_RECHECK_MS ? previous : lookedUpAt;
}

export function formatCountdown(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** "001234567890" -> "001******890": what the waiting screen shows (and
 * what is kept in sessionStorage) -- enough to recognise, not the full CCCD.
 * Same shape and the same 6 hidden digits as the masks CAS returns. */
export function maskCccd(digits: string): string {
  const value = cccdDigits(digits);
  return value.length === 12 ? `${value.slice(0, 3)}******${value.slice(9)}` : '';
}

/** Show only the beginning of a saved credit token so the user can recognize
 * which token is cached without exposing the full secret. */
export function previewCreditToken(token: string): string {
  const value = token.trim();
  if (!value) return '';
  if (value.length <= 4) return `${value.slice(0, 1)}••••`;
  const head = Math.min(12, Math.max(4, Math.floor(value.length / 2)));
  return `${value.slice(0, head)}••••`;
}

/** A lookup refused because VNeID says the certificate is not activated
 * (409 VNEID_CERT_UNAVAILABLE): the pause before "Check again". The server
 * sends it as `Retry-After` (lib/vneid/routeSupport.ts); the UI falls back
 * to it when the header is missing. */
export const CERT_UNAVAILABLE_RETRY_S = 60;

/** The i18n key for a failed /api/vneid/* or /api/sign/request call. */
export function vneidErrorKey(error: string | undefined): string {
  switch (error) {
    case 'RATE_LIMITED':
    case 'CAS_RATE_LIMITED':
      return 'vneid.errors.rateLimited';
    case 'VNEID_PROVIDER_BUSY':
      return 'vneid.errors.providerBusy';
    case 'VNEID_CERT_UNAVAILABLE':
      return 'vneid.errors.certUnavailable';
    case 'VNEID_NOT_PERMITTED':
      return 'vneid.errors.notPermitted';
    case 'VNEID_LOOKUP_EXPIRED':
      return 'vneid.errors.lookupExpired';
    case 'VNEID_CREDENTIAL_INVALID':
      return 'vneid.errors.credentialInvalid';
    case 'VNEID_CREDIT_REQUIRED':
      return 'vneid.errors.creditRequired';
    case 'VNEID_CREDIT_ACCESS_DENIED':
      return 'vneid.errors.creditAccessDenied';
    case 'INVALID_CREDIT_ACCESS_TOKEN':
      return 'vneid.errors.invalidCreditToken';
    case 'VNEID_SEND_LIMIT':
      return 'vneid.errors.sendLimit';
    case 'ACTION_NOT_ALLOWED':
      return 'vneid.errors.actionNotAllowed';
    default:
      return 'vneid.errors.generic';
  }
}

/** The `remoteSign` fields the sign link page reads (from /api/sign/link or /api/sign/status). */
export interface LinkRemoteSign {
  status: string;
  sendCount?: number | null;
  maxSends?: number | null;
  expiresAt?: string | null;
  canSend?: boolean;
  errorCode?: string | null;
}

/**
 * Where a business workflow's VNeID step stands for its signer (page `/s/{linkToken}/`):
 * - `idle`: never sent -- show "Sign with VNeID";
 * - `sending` / `waiting` / `processing`: sent, keep polling;
 * - `signed`: done; `cancelled`: the business cancelled the workflow;
 * - `retry`: the last send ended (EXPIRED/FAILED/REJECTED) and can be sent again;
 * - `ended`: it ended and no send is left (5 per step) -- only the business can help.
 */
export type LinkStepPhase = 'idle' | 'sending' | 'waiting' | 'processing' | 'signed' | 'cancelled' | 'retry' | 'ended';

export function linkStepPhase(remoteSign: LinkRemoteSign | null | undefined): LinkStepPhase {
  const status = String(remoteSign?.status ?? 'NOT_SENT').toUpperCase();
  switch (status) {
    case 'NOT_SENT':
      return 'idle';
    case 'SENDING':
      return 'sending';
    case 'PROCESSING':
      return 'processing';
    case 'COMPLETED':
      return 'signed';
    case 'CANCELLED':
    case 'CANCELLING':
      return 'cancelled';
    case 'EXPIRED':
    case 'FAILED':
    case 'REJECTED':
      return remoteSign?.canSend ? 'retry' : 'ended';
    default:
      // WAITING_USER, or a status CAS adds later: keep polling.
      return 'waiting';
  }
}

/** Step `errorCode`s with a message of their own (`vneid.errors.<code>`). */
const STEP_KNOWN_ERRORS = new Set([
  'VNEID_CERT_NOT_FOUND',
  'VNEID_CERT_NOT_ACTIVATED',
  'VNEID_CERT_INVALID',
  'VNEID_CITIZEN_INFO_INVALID',
  'VNEID_REQUEST_IN_PROGRESS',
  'VNEID_PROVIDER_FAILED',
]);

/**
 * Why the last send of a VNeID step ended without a signature, as an i18n
 * key + its values: what CAS said, never a guess. A code with no message of
 * its own is shown as is (`signLink.sign.failedCode`).
 */
export function linkStepError(remoteSign: LinkRemoteSign | null | undefined): {
  key: string;
  values?: Record<string, string>;
} {
  const status = String(remoteSign?.status ?? '').toUpperCase();
  const code = remoteSign?.errorCode ?? null;
  if (status === 'REJECTED' || code === 'ESIGN_VNEID_REJECTED') return { key: 'signLink.sign.rejected' };
  if (status === 'EXPIRED' || code === 'ESIGN_VNEID_EXPIRED') return { key: 'signLink.sign.expired' };
  if (code && STEP_KNOWN_ERRORS.has(code)) return { key: `vneid.errors.${code}` };
  if (code) return { key: 'signLink.sign.failedCode', values: { code } };
  return { key: 'signLink.sign.failed' };
}

/** A step that cannot be sent again: "all sends used" only when CAS's own
 * counts say so; otherwise a plain "cannot be sent again" (no reason invented). */
export function linkStepEndedKey(remoteSign: LinkRemoteSign | null | undefined): string {
  const count = remoteSign?.sendCount;
  const max = remoteSign?.maxSends;
  return typeof count === 'number' && typeof max === 'number' && max > 0 && count >= max
    ? 'signLink.sign.ended'
    : 'signLink.sign.cannotResend';
}
