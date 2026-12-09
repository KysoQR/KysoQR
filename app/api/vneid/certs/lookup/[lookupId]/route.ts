import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import {
  NO_STORE,
  casProviderOrResponse,
  jsonError,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

const LOOKUP_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * GET /api/vneid/certs/lookup/{lookupId} -- read an earlier lookup again
 * (e.g. after F5) without a new lookup. Does not extend its 15 minutes;
 * once expired → 410 VNEID_LOOKUP_EXPIRED, look up again.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ lookupId: string }> }
): Promise<Response> {
  const rateLimit = checkRateLimit(`vneid-lookup-get:${clientIpFromRequest(request)}`, {
    limit: 30,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const { lookupId } = await params;
  if (!LOOKUP_ID.test(lookupId)) {
    return jsonError(400, 'INVALID_LOOKUP_ID', 'lookupId must be the id returned by the lookup');
  }

  const { provider, response } = casProviderOrResponse('vneid:lookup:get');
  if (response) return response;
  try {
    const certLookup = await provider.getCertificateLookup(lookupId);
    return Response.json({ certLookup }, { headers: NO_STORE });
  } catch (error) {
    if (provider.isLookupNotFoundError(error)) {
      return jsonError(410, 'VNEID_LOOKUP_EXPIRED', 'Phiên tra cứu chứng thư đã hết hạn. Vui lòng tra cứu lại.');
    }
    return vneidCasErrorResponse(error, provider, 'vneid:lookup:get', {
      error: 'CAS_LOOKUP_FAILED',
      message: 'Không đọc được danh sách chứng thư số. Vui lòng thử lại sau.',
    });
  }
}
