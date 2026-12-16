import { readSignLinkRequest, resolveSignStep, signLinkErrorResponse } from '@/lib/signLinkRoute';
import {
  NO_STORE,
  casErrorCode,
  casProviderOrResponse,
  certUnavailableResponse,
  jsonError,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

const FAILURE = {
  error: 'CAS_LOOKUP_FAILED',
  message: 'Không thể tra cứu chứng thư số. Vui lòng thử lại sau.',
};

/**
 * POST /api/sign/link/certs -- the signer's VNeID certificates, for signing
 * a business-workflow step from its emailed link (`/s/{linkToken}/`).
 * Body `{ linkToken, identificationNumber }`.
 *
 * The step comes from the link (resolveSignStep), never from the browser;
 * then CAS `POST /esign/certs/lookup` with the step's `signRequestId` --
 * no credit check, the business paid. The `lookupId` lives 15 minutes.
 * Rate limit shared with the other `/api/sign/link*` routes.
 *
 * With the step's `signRequestId` CAS answers 400 when the step can't be
 * signed (`E_SIGN_ACTION_NOT_ALLOWED`, `E_SIGN_REQUEST_NOT_FOUND`, the
 * link errors) -- mapped like `/api/sign/link/send` does.
 */
export async function POST(request: Request): Promise<Response> {
  const input = await readSignLinkRequest(request);
  if (input instanceof Response) return input;

  const { provider, response } = casProviderOrResponse('sign:link:certs');
  if (response) return response;
  const step = await resolveSignStep(provider, input, 'sign:link:certs', FAILURE);
  if (step instanceof Response) return step;

  try {
    const certLookup = await provider.lookupCertificates(input.identificationNumber, {
      stepSignRequestId: step.stepId,
    });
    return Response.json({ certLookup }, { headers: NO_STORE });
  } catch (error) {
    if (provider.isActionNotAllowedError(error)) {
      return jsonError(
        409,
        'ACTION_NOT_ALLOWED',
        'Bước này hiện chưa ký được: chưa tới lượt, đã ký, hoặc đang có lần gửi chưa kết thúc.'
      );
    }
    if (casErrorCode(error) === 'E_SIGN_REQUEST_NOT_FOUND') {
      return jsonError(404, 'SIGN_LINK_INVALID', 'Link ký không hợp lệ hoặc yêu cầu ký đã kết thúc.');
    }
    return (
      signLinkErrorResponse(error, provider) ??
      certUnavailableResponse(error, provider, 'sign:link:certs') ??
      vneidCasErrorResponse(error, provider, 'sign:link:certs', FAILURE)
    );
  }
}
