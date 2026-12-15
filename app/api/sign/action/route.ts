import { REQUEST_ACTIONS, type RequestAction } from '@/lib/cas/CasProvider';
import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import {
  NO_STORE,
  casErrorCode,
  casProviderOrResponse,
  jsonError,
  readJsonObject,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

/**
 * POST /api/sign/action -- act on a VNeID signing request or a business
 * workflow (where a business sends a document to several people to sign).
 * Proxies CAS `POST /esign/request-action`; asynchronous, the final state
 * comes from `GET /api/sign/status` (`remoteSign`).
 *
 * - RESEND: only when `remoteSign.canResend`. At most 3 sends: the 2nd is
 *   free, the 3rd costs 1 credit (`remoteSign.nextSendCredits`); without
 *   one → 402 VNEID_CREDIT_REQUIRED.
 * - CANCEL: only when `remoteSign.canCancel`; the reserved credit is
 *   refunded, a send already delivered to VNeID is not. On a business
 *   workflow: while AWAITING_AUTH, or RUNNING before the current step is
 *   signed (`workflow.canCancel`) → `workflow.status = CANCELLING`.
 * - REFRESH_QR (workflow, `canRefreshQr`): a new 3-minute confirm QR
 *   (`qrContent`, `qrExpiresAt`).
 * - UNLOCK_LINK (workflow, `canUnlockLink`): reopen the current VNEID
 *   step's link, locked after 3 wrong CCCD (citizen ID) entries.
 * - NEW_LINK (workflow, `canNewLink`): email the current VNEID step a new link.
 */
export async function POST(request: Request): Promise<Response> {
  const rateLimit = checkRateLimit(`sign-action:${clientIpFromRequest(request)}`, {
    limit: 10,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const body = await readJsonObject(request);
  if (!body) return jsonError(400, 'INVALID_JSON', 'Expected a JSON object body');
  const signRequestId = body.signRequestId;
  if (typeof signRequestId !== 'string' || !signRequestId || signRequestId.length > 50) {
    return jsonError(400, 'MISSING_SIGN_REQUEST_ID', 'signRequestId is required (at most 50 characters)');
  }
  const action = body.action;
  if (typeof action !== 'string' || !REQUEST_ACTIONS.includes(action as RequestAction)) {
    return jsonError(400, 'INVALID_ACTION', `action must be one of ${REQUEST_ACTIONS.join(', ')}`);
  }

  const { provider, response } = casProviderOrResponse('sign:action');
  if (response) return response;
  try {
    const result = await provider.requestAction(signRequestId, action as RequestAction);
    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    if (provider.isCreditRequiredError(error)) {
      return jsonError(402, 'VNEID_CREDIT_REQUIRED', 'Số CCCD này đã hết lượt ký. Vui lòng mua thêm lượt rồi gửi lại.');
    }
    const code = casErrorCode(error);
    if (code === 'E_SIGN_REQUEST_NOT_FOUND') {
      return jsonError(404, 'SIGN_REQUEST_NOT_FOUND', 'Không tìm thấy yêu cầu ký.');
    }
    if (code === 'E_SIGN_ACTION_NOT_ALLOWED' || code === 'E_SIGN_ACTION_NOT_SUPPORTED') {
      return jsonError(409, 'ACTION_NOT_ALLOWED', 'Yêu cầu ký đang ở trạng thái không cho phép thao tác này.');
    }
    return vneidCasErrorResponse(error, provider, 'sign:action', {
      error: 'CAS_ACTION_FAILED',
      message: 'Không thực hiện được thao tác. Vui lòng thử lại sau.',
    });
  }
}
