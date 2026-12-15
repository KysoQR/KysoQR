import { CasESignError } from './cas/CasEsignProvider';
import type { CasProvider } from './cas/CasProvider';
import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from './rateLimit';
import { isSignLinkToken } from './signLink';
import { jsonError, readCccd, readJsonObject, vneidCasErrorResponse } from './vneid/routeSupport';

/**
 * Shared plumbing for the signing-page routes (`/api/sign/link`,
 * `/api/sign/link-file`), which take a signing link's `linkToken` plus the
 * CCCD (citizen ID) the signer typed.
 *
 * lib/openapi.test.ts reads route error codes from the route source; a route
 * calling `readSignLinkRequest(` is counted as able to return every code in
 * SIGN_LINK_INPUT_CODES, one calling `signLinkErrorResponse(` every code in
 * SIGN_LINK_ERROR_CODES, and one calling `resolveSignStep(` those plus
 * SIGN_STEP_CODES.
 */

export const SIGN_LINK_INPUT_CODES = [
  'RATE_LIMITED',
  'INVALID_JSON',
  'INVALID_LINK_TOKEN',
  'INVALID_IDENTIFICATION_NUMBER',
] as const;

export const SIGN_LINK_ERROR_CODES = [
  'SIGN_LINK_SIGNER_MISMATCH',
  'SIGN_LINK_LOCKED',
  'SIGN_LINK_EXPIRED',
  'SIGN_LINK_INVALID',
  'SIGN_LINK_FILE_UNAVAILABLE',
] as const;

export const SIGN_STEP_CODES = ['SIGN_LINK_NOT_SIGNABLE'] as const;

/** CAS couldn't read the stored file -- temporary, worth a retry later. */
const FILE_UNAVAILABLE_CODES = new Set(['E_SIGN_FILE_NOT_FOUND', 'E_SIGN_STORAGE_UNAVAILABLE']);

/**
 * `{ linkToken, identificationNumber }` from the body (plus the body itself), or the response to
 * send instead. Every route that takes a CCCD for a link shares ONE per-IP
 * budget (10/min): CAS locks a link after 3 wrong CCCDs, and this keeps
 * anyone from sweeping tokens across routes.
 */
export async function readSignLinkRequest(
  request: Request
): Promise<{ linkToken: string; identificationNumber: string; body: Record<string, unknown> } | Response> {
  const rateLimit = checkRateLimit(`sign-link:${clientIpFromRequest(request)}`, {
    limit: 10,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const body = await readJsonObject(request);
  if (!body) return jsonError(400, 'INVALID_JSON', 'Expected a JSON object body');
  if (!isSignLinkToken(body.linkToken)) {
    return jsonError(400, 'INVALID_LINK_TOKEN', 'linkToken must be 20-100 letters, digits, "-" or "_"');
  }
  const identificationNumber = readCccd(body.identificationNumber);
  if (!identificationNumber) {
    return jsonError(400, 'INVALID_IDENTIFICATION_NUMBER', 'identificationNumber must be 12 digits');
  }
  return { linkToken: body.linkToken, identificationNumber, body };
}

/**
 * The step this link signs, found by the server from `linkToken` + CCCD --
 * never taken from the browser, so these routes can only act on the step
 * the link belongs to. A right CCCD doesn't count toward CAS's 3-try lock.
 * Anything but `mode = SIGN` (workflow done, link for the final copy only)
 * is 409 SIGN_LINK_NOT_SIGNABLE.
 */
export async function resolveSignStep(
  provider: CasProvider,
  input: { linkToken: string; identificationNumber: string },
  tag: string,
  failure: { error: string; message: string }
): Promise<{ stepId: string } | Response> {
  try {
    const status = await provider.getSignLinkStatus(input.linkToken, input.identificationNumber);
    if (status.mode !== 'SIGN') {
      return jsonError(409, 'SIGN_LINK_NOT_SIGNABLE', 'Link này không còn dùng để ký: quy trình đã kết thúc.');
    }
    return { stepId: status.signRequestId };
  } catch (error) {
    return signLinkErrorResponse(error, provider) ?? vneidCasErrorResponse(error, provider, tag, failure);
  }
}

/** The response for a CAS signing-link error, or null for any other error
 * (the route then falls back to vneidCasErrorResponse). */
export function signLinkErrorResponse(error: unknown, provider: CasProvider): Response | null {
  if (error instanceof CasESignError && error.errorCode && FILE_UNAVAILABLE_CODES.has(error.errorCode)) {
    return jsonError(503, 'SIGN_LINK_FILE_UNAVAILABLE', 'Tạm thời chưa đọc được tài liệu. Vui lòng thử lại sau.');
  }
  switch (provider.signLinkError(error)) {
    case 'SIGNER_MISMATCH': {
      // CAS's own (Vietnamese) message carries the number of tries left.
      const casMessage =
        error instanceof CasESignError && error.casMessage && error.casMessage.length <= 300
          ? error.casMessage
          : null;
      return jsonError(
        400,
        'SIGN_LINK_SIGNER_MISMATCH',
        casMessage ?? 'Số CCCD không khớp với người ký của link này.'
      );
    }
    case 'LOCKED':
      return jsonError(423, 'SIGN_LINK_LOCKED', 'Link ký đã bị khoá do nhập sai CCCD quá 3 lần.');
    case 'EXPIRED':
      return jsonError(410, 'SIGN_LINK_EXPIRED', 'Link ký đã hết hạn.');
    case 'INVALID':
      return jsonError(404, 'SIGN_LINK_INVALID', 'Link ký không hợp lệ hoặc yêu cầu ký đã kết thúc.');
    default:
      return null;
  }
}
