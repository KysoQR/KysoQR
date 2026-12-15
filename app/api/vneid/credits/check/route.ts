import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import {
  NO_STORE,
  casProviderOrResponse,
  jsonError,
  readCccd,
  readCreditAccessToken,
  readJsonObject,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

/**
 * POST /api/vneid/credits/check -- does this CCCD (citizen ID) have at least 1 VNeID
 * signing credit left, and how many can it use right now? Proxies CAS
 * `POST /esign/credits/check` (`availableCredits` is left out when CAS
 * doesn't send it). Needs the CCCD's `creditAccessToken` (from
 * `POST /api/vneid/credits/orders/{orderId}/token`); a wrong / expired one is
 * 403 VNEID_CREDIT_ACCESS_DENIED. The CCCD and token are forwarded, never
 * stored or logged.
 */
export async function POST(request: Request): Promise<Response> {
  const rateLimit = checkRateLimit(`vneid-credits-check:${clientIpFromRequest(request)}`, {
    limit: 20,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const body = await readJsonObject(request);
  if (!body) return jsonError(400, 'INVALID_JSON', 'Expected a JSON object body');
  const identificationNumber = readCccd(body.identificationNumber);
  if (!identificationNumber) {
    return jsonError(400, 'INVALID_IDENTIFICATION_NUMBER', 'identificationNumber must be 12 digits');
  }
  const creditAccessToken = readCreditAccessToken(body.creditAccessToken);
  if (!creditAccessToken) {
    return jsonError(400, 'INVALID_CREDIT_ACCESS_TOKEN', 'creditAccessToken is required (at most 512 characters)');
  }

  const { provider, response } = casProviderOrResponse('vneid:credits:check');
  if (response) return response;
  try {
    const { hasCredit, availableCredits } = await provider.checkCredits(
      identificationNumber,
      creditAccessToken
    );
    return Response.json(
      { hasCredit, ...(availableCredits !== null ? { availableCredits } : {}) },
      { headers: NO_STORE }
    );
  } catch (error) {
    if (provider.isCreditAccessDeniedError(error)) {
      return jsonError(403, 'VNEID_CREDIT_ACCESS_DENIED', 'Mã lượt ký không đúng hoặc đã hết hạn.');
    }
    return vneidCasErrorResponse(error, provider, 'vneid:credits:check', {
      error: 'CAS_CREDITS_FAILED',
      message: 'Không thể kiểm tra lượt ký. Vui lòng thử lại sau.',
    });
  }
}
