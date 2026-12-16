import { readSignLinkRequest, resolveSignStep, signLinkErrorResponse } from '@/lib/signLinkRoute';
import { casErrorDetail } from '@/lib/casErrorDetail';
import {
  CERT_UNAVAILABLE_HEADERS,
  CERT_UNAVAILABLE_MESSAGE,
  NO_STORE,
  casProviderOrResponse,
  isCertUnavailableError,
  jsonError,
  logCasError,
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
    const linkError = signLinkErrorResponse(error, provider);
    if (linkError) return linkError;
    if (isCertUnavailableError(error)) {
      logCasError('sign:link:certs', error);
      return jsonError(
        503,
        'VNEID_CERT_UNAVAILABLE',
        CERT_UNAVAILABLE_MESSAGE,
        { detail: casErrorDetail(error) },
        CERT_UNAVAILABLE_HEADERS
      );
    }
    return vneidCasErrorResponse(error, provider, 'sign:link:certs', FAILURE);
  }
}
