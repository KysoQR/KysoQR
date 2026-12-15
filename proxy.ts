import { NextResponse, type NextRequest } from 'next/server';

/**
 * Pages use a trailing slash (`/verify/`, `/opensource/`, and the docs page
 * at `/api/`). Route handlers stay without one (`/api/sign/request`).
 * Next's own trailing-slash redirect is disabled so it cannot rewrite those
 * POSTs. `NextResponse.redirect` would put the slash back, so the Location
 * header is set on a plain response.
 */
function redirectTo(request: NextRequest, pathname: string) {
  const proto = request.headers.get('x-forwarded-proto') ?? 'http';
  const host = request.headers.get('host') ?? 'localhost';
  return new Response(null, {
    status: 308,
    headers: { Location: `${proto}://${host}${pathname}${request.nextUrl.search}` },
  });
}

function denyFraming(response: NextResponse): void {
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Content-Security-Policy', "frame-ancestors 'none'");
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname.startsWith('/_next') || pathname.startsWith('/api/')) {
    if (pathname.startsWith('/api/') && pathname !== '/api/' && pathname.endsWith('/')) {
      return redirectTo(request, pathname.replace(/\/+$/, ''));
    }
    return NextResponse.next();
  }

  // Static files (`/why.html`, images, OpenAPI yaml) keep the URL they are served at.
  if (pathname.includes('.')) return NextResponse.next();

  if (pathname !== '/' && !pathname.endsWith('/')) {
    return redirectTo(request, `${pathname}/`);
  }

  // Signing links (`/s/{linkToken}/`): the token in the URL guards the
  // signer's file, so it must never leak through a Referer, a cache or a
  // search index. Neither it nor the business's request list
  // (`/requests/`) may be framed by another site: both carry one-click
  // actions (reject, cancel) a hidden frame could trick a user into.
  if (pathname.startsWith('/s/')) {
    const response = NextResponse.next();
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    denyFraming(response);
    return response;
  }
  if (pathname === '/requests/') {
    const response = NextResponse.next();
    denyFraming(response);
    return response;
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image).*)'],
};
