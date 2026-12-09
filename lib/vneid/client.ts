/**
 * Browser-side helpers for the VNeID signing flow (components/signing/vneid/).
 * Pure functions plus one fetch wrapper -- no React, so they are unit-tested
 * directly (lib/vneid/client.test.ts).
 */

import type { RemoteSignState, VneidCertificate } from '../cas/CasProvider';

export type { RemoteSignState, VneidCertificate };

/** The digits of what was typed, at most 12 (VNeID only takes a 12-digit CCCD). */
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

/** The `remoteSign` statuses after which nothing more will happen on VNeID's side. */
const ENDED_REMOTE_STATUSES = new Set(['REJECTED', 'FAILED', 'CANCELLED']);

/**
 * What a polled `remoteSign` means for the wizard:
 * - `waiting`: sent, the person has not answered yet (or CAS is finishing);
 * - `expired`: the 5-minute window passed but it can be sent again (1.10);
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
export function formatCountdown(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** "001234567890" -> "0012 **** 7890": what the waiting screen shows (and
 * what is kept in sessionStorage) -- enough to recognise, not the full CCCD. */
export function maskCccd(digits: string): string {
  const value = cccdDigits(digits);
  return value.length === 12 ? `${value.slice(0, 4)} **** ${value.slice(8)}` : '';
}

/** The i18n key for a failed /api/vneid/* or /api/sign/request call. */
export function vneidErrorKey(error: string | undefined): string {
  switch (error) {
    case 'RATE_LIMITED':
    case 'CAS_RATE_LIMITED':
      return 'vneid.errors.rateLimited';
    case 'VNEID_PROVIDER_BUSY':
      return 'vneid.errors.providerBusy';
    case 'VNEID_NOT_PERMITTED':
      return 'vneid.errors.notPermitted';
    case 'VNEID_LOOKUP_EXPIRED':
      return 'vneid.errors.lookupExpired';
    case 'VNEID_CREDENTIAL_INVALID':
      return 'vneid.errors.credentialInvalid';
    case 'VNEID_CREDIT_REQUIRED':
      return 'vneid.errors.creditRequired';
    default:
      return 'vneid.errors.generic';
  }
}
