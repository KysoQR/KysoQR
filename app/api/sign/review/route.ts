import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import { NO_STORE, casProviderOrResponse, vneidCasErrorResponse } from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

/**
 * POST /api/sign/review -- start "Yêu cầu đã trình ký": a QR (valid 3
 * minutes, `qrExpiresAt`) a member of the business scans with Cas ID to
 * open the list of business workflows it has submitted through KysoQR.
 * Then poll `GET /api/sign/review/{reviewToken}` until it is CONFIRMED.
 * Proxies CAS `POST /esign/request-status` with `review = true`.
 */
export async function POST(request: Request): Promise<Response> {
  const rateLimit = checkRateLimit(`sign-review:${clientIpFromRequest(request)}`, {
    limit: 10,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const { provider, response } = casProviderOrResponse('sign:review');
  if (response) return response;
  try {
    const review = await provider.startReview();
    return Response.json({ review }, { headers: NO_STORE });
  } catch (error) {
    return vneidCasErrorResponse(error, provider, 'sign:review', {
      error: 'CAS_REVIEW_FAILED',
      message: 'Không tạo được mã QR xem lại. Vui lòng thử lại sau.',
    });
  }
}
