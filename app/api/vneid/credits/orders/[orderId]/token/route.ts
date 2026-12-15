import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import {
  NO_STORE,
  casErrorCode,
  casProviderOrResponse,
  jsonError,
  readCccd,
  readJsonObject,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

const ORDER_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * POST /api/vneid/credits/orders/{orderId}/token -- the `creditAccessToken`
 * of a PAID credit order, for the CCCD (citizen ID) it was bought for. The
 * browser keeps it (3 days) and the user is told to save it: every
 * `POST /api/vneid/credits/check` and `POST /api/vneid/certs/lookup` needs it.
 *
 * A CAS order does not say which CCCD it is for, so the CCCD in the body is
 * checked by calling CAS `POST /esign/credits/check` with the token: a
 * mismatch is 403 VNEID_CREDIT_ACCESS_DENIED and the token is not returned.
 * That check's result comes back too (`hasCredit`, `availableCredits`).
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ orderId: string }> }
): Promise<Response> {
  const rateLimit = checkRateLimit(`vneid-order-token:${clientIpFromRequest(request)}`, {
    limit: 10,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const { orderId } = await params;
  if (!ORDER_ID.test(orderId)) {
    return jsonError(400, 'INVALID_ORDER_ID', 'orderId must be the id returned when the order was created');
  }
  const body = await readJsonObject(request);
  if (!body) return jsonError(400, 'INVALID_JSON', 'Expected a JSON object body');
  const identificationNumber = readCccd(body.identificationNumber);
  if (!identificationNumber) {
    return jsonError(400, 'INVALID_IDENTIFICATION_NUMBER', 'identificationNumber must be 12 digits');
  }

  const { provider, response } = casProviderOrResponse('vneid:orders:token');
  if (response) return response;
  try {
    const order = await provider.getCreditOrder(orderId);
    if (order.status !== 'PAID') {
      return jsonError(409, 'VNEID_ORDER_NOT_PAID', 'Đơn mua lượt ký chưa được thanh toán.');
    }
    const creditAccessToken = order.creditAccessToken;
    if (!creditAccessToken) {
      return jsonError(502, 'CAS_ORDER_TOKEN_FAILED', 'Không lấy được mã lượt ký. Vui lòng thử lại sau.');
    }
    // Throws E_SIGN_CREDIT_ACCESS_DENIED when the order is for another CCCD.
    const { hasCredit, availableCredits } = await provider.checkCredits(
      identificationNumber,
      creditAccessToken
    );
    return Response.json(
      {
        creditAccessToken,
        hasCredit,
        ...(availableCredits !== null ? { availableCredits } : {}),
      },
      { headers: NO_STORE }
    );
  } catch (error) {
    if (casErrorCode(error) === 'E_SIGN_CREDIT_ORDER_NOT_FOUND') {
      return jsonError(404, 'VNEID_ORDER_NOT_FOUND', 'Không tìm thấy đơn mua lượt ký.');
    }
    if (provider.isCreditAccessDeniedError(error)) {
      return jsonError(403, 'VNEID_CREDIT_ACCESS_DENIED', 'Đơn này không phải của số CCCD đã nhập.');
    }
    return vneidCasErrorResponse(error, provider, 'vneid:orders:token', {
      error: 'CAS_ORDER_TOKEN_FAILED',
      message: 'Không lấy được mã lượt ký. Vui lòng thử lại sau.',
    });
  }
}
