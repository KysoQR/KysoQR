import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import {
  NO_STORE,
  casProviderOrResponse,
  jsonError,
  readJsonObject,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_PAGE = 10_000;

/**
 * POST /api/sign/review/list -- the business's submitted workflows. Body
 * `{ reviewToken, page? }`. `status = PENDING` until the QR from
 * `POST /api/sign/review` is confirmed on Cas ID; then CONFIRMED with
 * `sessionExpiresAt` (the review session, 30 minutes), `business`, `total`,
 * `page` and `items` (newest first, 50 per page). An unknown or expired
 * token → 404 REVIEW_TOKEN_INVALID: start again with a new QR.
 *
 * POST, not GET: the token opens the business's whole list, so it travels
 * in the body and never lands in a URL, an access log or a cache.
 */
export async function POST(request: Request): Promise<Response> {
  const rateLimit = checkRateLimit(`sign-review-list:${clientIpFromRequest(request)}`, {
    limit: 60,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const body = await readJsonObject(request);
  if (!body) return jsonError(400, 'INVALID_JSON', 'Expected a JSON object body');
  const { reviewToken } = body;
  if (typeof reviewToken !== 'string' || !TOKEN_PATTERN.test(reviewToken)) {
    return jsonError(
      400,
      'INVALID_REVIEW_TOKEN',
      'reviewToken must be 16..64 letters, digits, "_" or "-"'
    );
  }
  const page = body.page === undefined || body.page === null ? 1 : body.page;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > MAX_PAGE) {
    return jsonError(400, 'INVALID_PAGE', 'page must be a positive integer');
  }

  const { provider, response } = casProviderOrResponse('sign:review-list');
  if (response) return response;
  try {
    const review = await provider.getReview(reviewToken, page);
    return Response.json({ review }, { headers: NO_STORE });
  } catch (error) {
    if (provider.isReviewTokenInvalidError(error)) {
      return jsonError(
        404,
        'REVIEW_TOKEN_INVALID',
        'Phiên xem lại không tồn tại hoặc đã hết hạn. Vui lòng quét lại mã QR.'
      );
    }
    return vneidCasErrorResponse(error, provider, 'sign:review-list', {
      error: 'CAS_REVIEW_FAILED',
      message: 'Không tải được danh sách yêu cầu. Vui lòng thử lại sau.',
    });
  }
}
