import { readSignLinkRequest, signLinkErrorResponse } from '@/lib/signLinkRoute';
import { NO_STORE, casProviderOrResponse, vneidCasErrorResponse } from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

/**
 * POST /api/sign/link-file -- the PDF behind a signing link CAS emailed to a
 * business-workflow signer (`/s/{linkToken}/`). Body `{ linkToken,
 * identificationNumber }`; proxies CAS `POST /esign/download-file`.
 * mode SIGN: the copy awaiting this signer (earlier signatures in) -- the
 * very file that will be signed. mode DOWNLOAD: the final copy.
 *
 * POST so the CCCD (citizen ID) never lands in a URL or an access log; it is forwarded,
 * never stored or logged. Rate limit shared with /api/sign/link.
 */
export async function POST(request: Request): Promise<Response> {
  const input = await readSignLinkRequest(request);
  if (input instanceof Response) return input;

  const { provider, response } = casProviderOrResponse('sign:link-file');
  if (response) return response;
  try {
    const result = await provider.downloadFileByLink(input.linkToken, input.identificationNumber);
    return new Response(Buffer.from(result.bytes), {
      status: 200,
      headers: {
        ...NO_STORE,
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="document.pdf"',
      },
    });
  } catch (error) {
    return (
      signLinkErrorResponse(error, provider) ??
      vneidCasErrorResponse(error, provider, 'sign:link-file', {
        error: 'CAS_LINK_FILE_FAILED',
        message: 'Không thể tải tài liệu. Vui lòng thử lại sau.',
      })
    );
  }
}
