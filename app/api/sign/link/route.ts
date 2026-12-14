import { readSignLinkRequest, signLinkErrorResponse } from '@/lib/signLinkRoute';
import { NO_STORE, casProviderOrResponse, vneidCasErrorResponse } from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

/**
 * POST /api/sign/link -- the first call of the signing page `/s/{linkToken}/`
 * once the signer typed their CCCD (citizen ID). Proxies CAS `POST /esign/request-status`
 * with `{ linkToken, identificationNumber }`: checks the CCCD is this step's
 * signer (a wrong one counts toward CAS's 3-try lock) and says what the link
 * is for -- `mode` SIGN (their turn) or DOWNLOAD (workflow done).
 *
 * The parent request id is dropped: the page only ever needs the step's.
 * The CCCD is forwarded, never stored or logged. Rate limit shared with
 * /api/sign/link-file.
 */
export async function POST(request: Request): Promise<Response> {
  const input = await readSignLinkRequest(request);
  if (input instanceof Response) return input;

  const { provider, response } = casProviderOrResponse('sign:link');
  if (response) return response;
  try {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { parentSignRequestId, ...status } = await provider.getSignLinkStatus(
      input.linkToken,
      input.identificationNumber
    );
    return Response.json(status, { headers: NO_STORE });
  } catch (error) {
    return (
      signLinkErrorResponse(error, provider) ??
      vneidCasErrorResponse(error, provider, 'sign:link', {
        error: 'CAS_LINK_STATUS_FAILED',
        message: 'Không thể mở link ký. Vui lòng thử lại sau.',
      })
    );
  }
}
