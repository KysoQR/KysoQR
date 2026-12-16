import { CasESignError, sanitizeLogText } from '../cas/CasEsignProvider';
import type { CasProvider } from '../cas/CasProvider';
import { getCasProvider } from '../cas/getCasProvider';
import { casErrorDetail } from '../casErrorDetail';
import { isTimeoutError } from '../fetchWithTimeout';
import { CERT_UNAVAILABLE_RETRY_S } from './client';

/**
 * Shared plumbing for the VNeID routes (`app/api/vneid/**`, `/api/sign/action`,
 * and the VNeID branch of `/api/sign/request`).
 *
 * lib/openapi.test.ts reads each route's error codes from its source; a route
 * that calls `casProviderOrResponse(` is counted as able to return
 * CAS_NOT_CONFIGURED, and one that calls `vneidCasErrorResponse(` as able to
 * return every code in VNEID_CAS_ERROR_CODES (plus the literal `failure`
 * code it passes in, which the test reads from the route itself).
 */

export const NO_STORE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

/** VNeID only accepts a 12-digit CCCD (citizen ID), not the old 9-digit CMND ID card. */
export const CCCD_PATTERN = /^\d{12}$/;

/** The CCCD with spaces stripped (the UI groups it 4-4-4), or null if it is
 * not exactly 12 digits. */
export function readCccd(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/\s+/g, '');
  return CCCD_PATTERN.test(digits) ? digits : null;
}

/** CAS caps `creditAccessToken` at 512 characters. */
export const CREDIT_ACCESS_TOKEN_MAX = 512;

/** The trimmed `creditAccessToken` (from a paid credit order, see
 * `POST /api/vneid/credits/orders/{orderId}/token`), or null if it is
 * missing, empty, too long, or holds whitespace / control characters. */
export function readCreditAccessToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const token = value.trim();
  if (!token || token.length > CREDIT_ACCESS_TOKEN_MAX) return null;
  return /^[\x21-\x7e]+$/.test(token) ? token : null;
}

/** Largest JSON body a route reads (the biggest real one, an invoice, is ~1KB). */
export const MAX_JSON_BODY_BYTES = 64 * 1024;

/** The body as text, or null once it passes `maxBytes` -- read as a stream
 * and stopped there, so a huge (or endless chunked) body is never buffered. */
async function readTextCapped(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A JSON object body (at most MAX_JSON_BODY_BYTES), or null when it is not
 * one -- malformed, not an object, or too big (the route answers 400 INVALID_JSON). */
export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await readTextCapped(request, MAX_JSON_BODY_BYTES);
    if (text === null) return null;
    const body: unknown = JSON.parse(text);
    return body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function jsonError(
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): Response {
  return Response.json({ error, message, ...extra }, { status, headers: { ...NO_STORE, ...headers } });
}

/** The CAS client, or a ready 500 CAS_NOT_CONFIGURED when the server lacks
 * its CAS_ESIGN_* variables. */
export function casProviderOrResponse(
  tag: string
): { provider: CasProvider; response?: undefined } | { provider?: undefined; response: Response } {
  try {
    return { provider: getCasProvider() };
  } catch (error) {
    console.error(
      `[${tag}] CAS provider unavailable`,
      sanitizeLogText(error instanceof Error ? error.message : String(error))
    );
    return {
      response: jsonError(
        500,
        'CAS_NOT_CONFIGURED',
        'Máy chủ chưa được cấu hình đầy đủ để ký số. Vui lòng liên hệ quản trị viên.'
      ),
    };
  }
}

/** Codes `vneidCasErrorResponse` can return besides the route's own `failure` code. */
export const VNEID_CAS_ERROR_CODES = [
  'CAS_RATE_LIMITED',
  'VNEID_NOT_PERMITTED',
  'VNEID_PROVIDER_BUSY',
] as const;

/** CAS's own errorCode on a failed call, if any. */
export function casErrorCode(error: unknown): string | undefined {
  return error instanceof CasESignError ? error.errorCode : undefined;
}

/**
 * For the certificate lookup routes: VNeID refused the lookup because the
 * citizen's certificate is not activated yet (CAS answers 400
 * `E_SIGN_VNEID_CERT_NOT_ACTIVATED`, VNeID status 4030) → 409
 * VNEID_CERT_UNAVAILABLE with `Retry-After: CERT_UNAVAILABLE_RETRY_S`:
 * the user's state, not an outage, and retrying at once only spams VNeID.
 * null for any other error.
 *
 * lib/openapi.test.ts counts a route calling `certUnavailableResponse(` as
 * able to return VNEID_CERT_UNAVAILABLE.
 */
export function certUnavailableResponse(
  error: unknown,
  provider: CasProvider,
  tag: string
): Response | null {
  if (!provider.isCertNotActivatedError(error)) return null;
  logCasError(tag, error, 'warn');
  return jsonError(
    409,
    'VNEID_CERT_UNAVAILABLE',
    'Bạn có chứng thư số chưa kích hoạt, vui lòng kích hoạt chứng thư số trên VNeID.',
    { detail: casErrorDetail(error) },
    { 'Retry-After': String(CERT_UNAVAILABLE_RETRY_S) }
  );
}

/** Logs a failed CAS call; `warn` for an expected user-side state. */
export function logCasError(tag: string, error: unknown, level: 'error' | 'warn' = 'error'): void {
  const log = level === 'warn' ? console.warn : console.error;
  if (error instanceof CasESignError) {
    log(`[${tag}] CAS call failed`, {
      status: error.status,
      errorCode: error.errorCode,
      errorType: error.errorType,
      casRequestId: error.casRequestId,
      message: sanitizeLogText(error.message),
    });
    return;
  }
  log(`[${tag}] CAS call failed`, sanitizeLogText(error instanceof Error ? error.message : String(error)));
}

/**
 * The response for a CAS failure the route did not handle itself:
 * - CAS rate limit → 429 CAS_RATE_LIMITED (with `Retry-After` when CAS sent one);
 * - this KysoQR client lacks the `esign:vneid` scope → 502 VNEID_NOT_PERMITTED;
 * - certificate provider down / CAS queue busy → 503 VNEID_PROVIDER_BUSY;
 * - anything else → 502 with the route's own `failure` code.
 */
export function vneidCasErrorResponse(
  error: unknown,
  provider: CasProvider,
  tag: string,
  failure: { error: string; message: string }
): Response {
  if (provider.isRateLimitedError(error)) {
    const retryAfter = error instanceof CasESignError ? error.retryAfterSeconds : undefined;
    return jsonError(
      429,
      'CAS_RATE_LIMITED',
      'CAS is rate-limiting this client',
      {},
      retryAfter ? { 'Retry-After': String(retryAfter) } : {}
    );
  }
  logCasError(tag, error);
  if (error instanceof CasESignError && error.errorCode === 'APP_NOT_PERMITTED_ACCESS') {
    return jsonError(
      502,
      'VNEID_NOT_PERMITTED',
      'Máy chủ KysoQR chưa được CAS cấp quyền ký VNeID.',
      { detail: casErrorDetail(error) }
    );
  }
  if (provider.isProviderBusyError(error)) {
    return jsonError(
      503,
      'VNEID_PROVIDER_BUSY',
      'Hệ thống VNeID đang bận. Vui lòng thử lại sau ít phút.',
      { detail: casErrorDetail(error) }
    );
  }
  return jsonError(
    502,
    failure.error,
    isTimeoutError(error) ? 'CAS không phản hồi kịp thời. Vui lòng thử lại sau.' : failure.message,
    { detail: casErrorDetail(error) }
  );
}

/** Where payOS sends the user back after paying or cancelling. Must sit
 * under a redirect URI registered for this KysoQR client with CAS; built
 * from PUBLIC_BASE_URL when set (behind a proxy the request's own origin
 * may be an internal address), else from the request. Plain paths only:
 * CAS rejects redirect URIs containing ",", "?" or "#", so "cancelled" is a
 * path segment rather than a query flag. Register `{base}/vneid/payment-return/`. */
export function paymentReturnUrls(request: Request): { returnUrl: string; cancelUrl: string } {
  const base = (process.env.PUBLIC_BASE_URL || new URL(request.url).origin).replace(/\/+$/, '');
  return {
    returnUrl: `${base}/vneid/payment-return/`,
    cancelUrl: `${base}/vneid/payment-return/cancelled/`,
  };
}
