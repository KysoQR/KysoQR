import { CasESignError } from '@/lib/cas/CasEsignProvider';
import { readSignLinkRequest, resolveSignStep, signLinkErrorResponse } from '@/lib/signLinkRoute';
import { NO_STORE, casProviderOrResponse, jsonError, vneidCasErrorResponse } from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

const FAILURE = {
  error: 'CAS_SUBMIT_FAILED',
  message: 'Không thể gửi yêu cầu ký tới VNeID. Vui lòng thử lại sau.',
};

/** Same shapes /api/sign/request accepts for the personal VNeID flow. */
const LOOKUP_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

/**
 * POST /api/sign/link/send -- send a business-workflow step to the signer's
 * VNeID app from its emailed link (`/s/{linkToken}/`). Body `{ linkToken,
 * identificationNumber, lookupId, credentialId }` (lookup from
 * POST /api/sign/link/certs).
 *
 * The step comes from the link (resolveSignStep), never from the browser;
 * then CAS `POST /esign/request-document` with `flow = VNEID_STEP` and no
 * file. A resend is the same call (up to 5 sends a step, no extra credit),
 * allowed once `remoteSign.canSend` is true again. Track it with
 * GET /api/sign/status?signRequestId=<step id>.
 */
export async function POST(request: Request): Promise<Response> {
  const input = await readSignLinkRequest(request);
  if (input instanceof Response) return input;
  const { lookupId, credentialId } = input.body;
  if (
    typeof lookupId !== 'string' ||
    !LOOKUP_ID_PATTERN.test(lookupId) ||
    typeof credentialId !== 'string' ||
    credentialId.length < 1 ||
    credentialId.length > 64
  ) {
    return jsonError(400, 'INVALID_VNEID_CREDENTIAL', 'lookupId and credentialId from POST /api/sign/link/certs are required');
  }

  const { provider, response } = casProviderOrResponse('sign:link:send');
  if (response) return response;
  const step = await resolveSignStep(provider, input, 'sign:link:send', FAILURE);
  if (step instanceof Response) return step;

  try {
    const result = await provider.submitStepVneid({
      signRequestId: step.stepId,
      identificationNumber: input.identificationNumber,
      lookupId,
      credentialId,
    });
    return Response.json(
      { signRequestId: result.signRequestId, remoteSign: result.remoteSign ?? { status: 'SENDING' } },
      { headers: NO_STORE }
    );
  } catch (error) {
    // CAS refused this send: keep its own code for tracing (never the CCCD, i.e. the citizen ID).
    // Unhandled failures are logged by vneidCasErrorResponse.
    const refused = (): void => {
      if (error instanceof CasESignError) {
        console.warn('[sign:link:send] CAS refused the send', {
          stepId: step.stepId,
          status: error.status,
          errorCode: error.errorCode,
          casRequestId: error.casRequestId,
        });
      }
    };
    if (provider.isLookupNotFoundError(error)) {
      refused();
      return jsonError(410, 'VNEID_LOOKUP_EXPIRED', 'Phiên tra cứu chứng thư đã hết hạn. Vui lòng tra cứu lại.');
    }
    if (provider.isCredentialInvalidError(error)) {
      refused();
      return jsonError(409, 'VNEID_CREDENTIAL_INVALID', 'Chứng thư số đã chọn không dùng được. Vui lòng chọn chứng thư khác.');
    }
    if (provider.isSendLimitError(error)) {
      refused();
      return jsonError(409, 'VNEID_SEND_LIMIT', 'Đã gửi yêu cầu ký tới VNeID tối đa 5 lần cho bước này.');
    }
    if (provider.isActionNotAllowedError(error)) {
      refused();
      return jsonError(409, 'ACTION_NOT_ALLOWED', 'Bước này hiện không gửi được: chưa tới lượt, đã ký, hoặc đang có lần gửi chưa kết thúc.');
    }
    if (error instanceof CasESignError && error.errorCode === 'E_SIGN_REQUEST_NOT_FOUND') {
      refused();
      return jsonError(404, 'SIGN_LINK_INVALID', 'Link ký không hợp lệ hoặc yêu cầu ký đã kết thúc.');
    }
    const linkError = signLinkErrorResponse(error, provider);
    if (linkError) {
      refused();
      return linkError;
    }
    return vneidCasErrorResponse(error, provider, 'sign:link:send', FAILURE);
  }
}
