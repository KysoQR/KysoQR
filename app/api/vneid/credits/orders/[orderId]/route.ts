import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import {
  NO_STORE,
  casErrorCode,
  casProviderOrResponse,
  jsonError,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

const ORDER_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * GET /api/vneid/credits/orders/{orderId} -- the payment status of an order
 * created by `POST /api/vneid/credits/orders`. Poll every 3-5 seconds while
 * `PENDING`/`PROCESSING`; `PAID` means the credits are on the CCCD (citizen ID).
 * Never carries `creditAccessToken`: anyone holding the orderId could read
 * it here. The token comes from `POST .../{orderId}/token`, which checks the CCCD.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ orderId: string }> }
): Promise<Response> {
  const rateLimit = checkRateLimit(`vneid-order-status:${clientIpFromRequest(request)}`, {
    limit: 60,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const { orderId } = await params;
  if (!ORDER_ID.test(orderId)) {
    return jsonError(400, 'INVALID_ORDER_ID', 'orderId must be the id returned when the order was created');
  }

  const { provider, response } = casProviderOrResponse('vneid:orders:get');
  if (response) return response;
  try {
    // `undefined` is left out of the JSON: the token never reaches the browser here.
    const order = { ...(await provider.getCreditOrder(orderId)), creditAccessToken: undefined };
    return Response.json({ order }, { headers: NO_STORE });
  } catch (error) {
    if (casErrorCode(error) === 'E_SIGN_CREDIT_ORDER_NOT_FOUND') {
      return jsonError(404, 'VNEID_ORDER_NOT_FOUND', 'Không tìm thấy đơn mua lượt ký.');
    }
    return vneidCasErrorResponse(error, provider, 'vneid:orders:get', {
      error: 'CAS_ORDER_STATUS_FAILED',
      message: 'Không kiểm tra được trạng thái thanh toán. Vui lòng thử lại sau.',
    });
  }
}
