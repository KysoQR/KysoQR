import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import {
  casErrorCode,
  casProviderOrResponse,
  jsonError,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

/**
 * GET /api/vneid/credits/pricing -- the price of one VNeID signing credit
 * (VND, VAT included) and how many can be bought per order. Proxies CAS
 * `GET /esign/credits/pricing`; the UI shows the price from here, never a
 * hardcoded one.
 */
export async function GET(request: Request): Promise<Response> {
  const rateLimit = checkRateLimit(`vneid-pricing:${clientIpFromRequest(request)}`, {
    limit: 30,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const { provider, response } = casProviderOrResponse('vneid:pricing');
  if (response) return response;
  try {
    const pricing = await provider.getCreditPricing();
    return Response.json(
      { pricing },
      // Same for every visitor and changes rarely: a short shared cache is fine.
      { headers: { 'Cache-Control': 'public, max-age=60', 'X-Content-Type-Options': 'nosniff' } }
    );
  } catch (error) {
    if (casErrorCode(error) === 'E_SIGN_CREDIT_NOT_ON_SALE') {
      return jsonError(409, 'VNEID_CREDIT_NOT_ON_SALE', 'Lượt ký VNeID chưa mở bán.');
    }
    return vneidCasErrorResponse(error, provider, 'vneid:pricing', {
      error: 'CAS_PRICING_FAILED',
      message: 'Không thể lấy bảng giá lượt ký. Vui lòng thử lại sau.',
    });
  }
}
