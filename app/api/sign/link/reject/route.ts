import { CasESignError } from '@/lib/cas/CasEsignProvider';
import { readSignLinkRequest, resolveSignStep, signLinkErrorResponse } from '@/lib/signLinkRoute';
import { NO_STORE, casProviderOrResponse, jsonError, vneidCasErrorResponse } from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

const FAILURE = {
  error: 'CAS_ACTION_FAILED',
  message: 'Không thể gửi yêu cầu từ chối ký. Vui lòng thử lại sau.',
};

/** CAS's limit on `reason` (it goes into the stop email). */
const MAX_REASON = 500;

/**
 * POST /api/sign/link/reject -- the signer of a business workflow's VNeID
 * step declines from the emailed link (`/s/{linkToken}/`). Body
 * `{ linkToken, identificationNumber, reason? }`.
 *
 * The step comes from the link (resolveSignStep), never from the browser;
 * then CAS `POST /esign/request-action` with `action = REJECT`. This stops
 * the WHOLE workflow (no credit refund to the business), so the page asks
 * for confirmation first. Allowed while VNeID still waits for the signer's
 * confirmation (WAITING_USER); not once the send carries a signature
 * (ACTION_NOT_ALLOWED).
 */
export async function POST(request: Request): Promise<Response> {
  const input = await readSignLinkRequest(request);
  if (input instanceof Response) return input;
  const rawReason = input.body.reason;
  if (rawReason !== undefined && rawReason !== null && typeof rawReason !== 'string') {
    return jsonError(400, 'INVALID_REJECT_REASON', 'reason must be a string');
  }
  const reason = typeof rawReason === 'string' ? rawReason.trim() : '';
  if (reason.length > MAX_REASON) {
    return jsonError(400, 'INVALID_REJECT_REASON', `reason must be at most ${MAX_REASON} characters`);
  }

  const { provider, response } = casProviderOrResponse('sign:link:reject');
  if (response) return response;
  const step = await resolveSignStep(provider, input, 'sign:link:reject', FAILURE);
  if (step instanceof Response) return step;

  try {
    await provider.rejectStep(step.stepId, input.identificationNumber, reason || null);
    return Response.json({ rejected: true }, { headers: NO_STORE });
  } catch (error) {
    if (provider.isActionNotAllowedError(error)) {
      return jsonError(409, 'ACTION_NOT_ALLOWED', 'Bước này không còn từ chối được: đã có chữ ký hoặc quy trình đã dừng.');
    }
    if (error instanceof CasESignError && error.errorCode === 'E_SIGN_REQUEST_NOT_FOUND') {
      return jsonError(404, 'SIGN_LINK_INVALID', 'Link ký không hợp lệ hoặc yêu cầu ký đã kết thúc.');
    }
    return signLinkErrorResponse(error, provider) ?? vneidCasErrorResponse(error, provider, 'sign:link:reject', FAILURE);
  }
}
