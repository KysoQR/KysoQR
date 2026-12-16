import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import { casErrorDetail } from '@/lib/casErrorDetail';
import {
  CERT_UNAVAILABLE_HEADERS,
  CERT_UNAVAILABLE_MESSAGE,
  NO_STORE,
  casProviderOrResponse,
  isCertUnavailableError,
  jsonError,
  logCasError,
  readCccd,
  readCreditAccessToken,
  readJsonObject,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

/**
 * POST /api/vneid/certs/lookup -- the VNeID certificates of a CCCD (citizen ID). Proxies
 * CAS `POST /esign/certs/lookup` (provider VNEID). CAS requires the CCCD's
 * `creditAccessToken` (else 403 VNEID_CREDIT_ACCESS_DENIED) and at least 1
 * credit on the CCCD (else 402 VNEID_CREDIT_REQUIRED), and caps the whole
 * KysoQR client at 60 lookups/minute, so each IP gets only a few here.
 *
 * Returns a `lookupId` valid 15 minutes and the certificates (serial and
 * holder name already masked by CAS); pass `lookupId` + the chosen
 * `credentialId` to `POST /api/sign/request` with `provider=VNEID`.
 * An empty list means the CCCD has no VNeID certificate yet.
 */
export async function POST(request: Request): Promise<Response> {
  const ip = clientIpFromRequest(request);
  for (const [key, limit, windowMs] of [
    [`vneid-lookup:${ip}`, 6, 60_000],
    [`vneid-lookup-hour:${ip}`, 30, 60 * 60_000],
  ] as const) {
    const rateLimit = checkRateLimit(key, { limit, windowMs });
    if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);
  }

  const body = await readJsonObject(request);
  if (!body) return jsonError(400, 'INVALID_JSON', 'Expected a JSON object body');
  const identificationNumber = readCccd(body.identificationNumber);
  if (!identificationNumber) {
    return jsonError(400, 'INVALID_IDENTIFICATION_NUMBER', 'identificationNumber must be 12 digits');
  }
  const creditAccessToken = readCreditAccessToken(body.creditAccessToken);
  if (!creditAccessToken) {
    return jsonError(400, 'INVALID_CREDIT_ACCESS_TOKEN', 'creditAccessToken is required (at most 512 characters)');
  }

  const { provider, response } = casProviderOrResponse('vneid:lookup');
  if (response) return response;
  try {
    const certLookup = await provider.lookupCertificates(identificationNumber, {
      creditAccessToken,
    });
    return Response.json({ certLookup }, { headers: NO_STORE });
  } catch (error) {
    if (provider.isCreditAccessDeniedError(error)) {
      return jsonError(403, 'VNEID_CREDIT_ACCESS_DENIED', 'Mã lượt ký không đúng hoặc đã hết hạn.');
    }
    if (provider.isCreditRequiredError(error)) {
      return jsonError(402, 'VNEID_CREDIT_REQUIRED', 'Số CCCD này chưa có lượt ký. Vui lòng mua lượt trước.');
    }
    if (isCertUnavailableError(error)) {
      logCasError('vneid:lookup', error);
      return jsonError(
        503,
        'VNEID_CERT_UNAVAILABLE',
        CERT_UNAVAILABLE_MESSAGE,
        { detail: casErrorDetail(error) },
        CERT_UNAVAILABLE_HEADERS
      );
    }
    return vneidCasErrorResponse(error, provider, 'vneid:lookup', {
      error: 'CAS_LOOKUP_FAILED',
      message: 'Không tra cứu được chứng thư số. Vui lòng thử lại sau.',
    });
  }
}
