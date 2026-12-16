import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CasESignError, CasEsignProvider } from '@/lib/cas/CasEsignProvider';

/**
 * The VNeID routes (`/api/vneid/**` and `/api/sign/action`) against a fake
 * CAS: input validation, what is forwarded, and how CAS errors map to our
 * codes. The fake keeps CasEsignProvider's real error classifiers, so a
 * CasESignError here is judged exactly as in production.
 */

const cas = Object.assign(Object.create(CasEsignProvider.prototype) as CasEsignProvider, {
  checkCredits: vi.fn(),
  getCreditPricing: vi.fn(),
  createCreditOrder: vi.fn(),
  getCreditOrder: vi.fn(),
  lookupCertificates: vi.fn(),
  getCertificateLookup: vi.fn(),
  requestAction: vi.fn(),
  startReview: vi.fn(),
  getReview: vi.fn(),
});
vi.mock('@/lib/cas/getCasProvider', () => ({ getCasProvider: () => cas }));
/** Same object, for swapping in fakes that return trimmed-down fixtures. */
const fake = cas as unknown as Record<string, unknown>;

const check = await import('./credits/check/route');
const pricing = await import('./credits/pricing/route');
const orders = await import('./credits/orders/route');
const orderById = await import('./credits/orders/[orderId]/route');
const orderToken = await import('./credits/orders/[orderId]/token/route');
const lookup = await import('./certs/lookup/route');
const lookupById = await import('./certs/lookup/[lookupId]/route');
const action = await import('../sign/action/route');
const review = await import('../sign/review/route');
const reviewList = await import('../sign/review/list/route');

const CCCD = '001099012345';
const CT = 'v1.eyJhIjo3fQ.sig';
let ip = 0;
const headers = () => ({ 'x-forwarded-for': `10.9.${Math.floor(++ip / 250)}.${ip % 250}` });
const postJson = (url: string, body: unknown) =>
  new Request(`http://127.0.0.1:3000${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers() },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const get = (url: string) => new Request(`http://127.0.0.1:3000${url}`, { headers: headers() });
const params = <T>(value: T) => ({ params: Promise.resolve(value) });
const casError = (status: number, errorCode: string, retryAfterSeconds?: number) =>
  new CasESignError(`CasESign failed: ${status} ${errorCode}`, { status, errorCode, retryAfterSeconds });
const read = async (response: Response) => ({ status: response.status, body: await response.json() });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/vneid/credits/check', () => {
  it('forwards the CCCD with the 4-4-4 grouping spaces removed', async () => {
    fake.checkCredits = vi.fn(async () => ({ hasCredit: true, availableCredits: 3 }));
    const res = await read(await check.POST(postJson('/api/vneid/credits/check', { identificationNumber: '0010 9901 2345', creditAccessToken: CT })));
    expect(res).toEqual({ status: 200, body: { hasCredit: true, availableCredits: 3 } });
    expect(cas.checkCredits).toHaveBeenCalledWith(CCCD, CT);
  });

  it('leaves availableCredits out when CAS did not send it', async () => {
    fake.checkCredits = vi.fn(async () => ({ hasCredit: false, availableCredits: null }));
    const res = await read(await check.POST(postJson('/api/vneid/credits/check', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res).toEqual({ status: 200, body: { hasCredit: false } });
  });

  it.each([
    ['not JSON', 'nope', 'INVALID_JSON'],
    ['an array', [], 'INVALID_JSON'],
    ['a 9-digit old ID', { identificationNumber: '123456789' }, 'INVALID_IDENTIFICATION_NUMBER'],
    ['letters', { identificationNumber: '00109901234a' }, 'INVALID_IDENTIFICATION_NUMBER'],
    ['no creditAccessToken', { identificationNumber: CCCD }, 'INVALID_CREDIT_ACCESS_TOKEN'],
    ['a blank creditAccessToken', { identificationNumber: CCCD, creditAccessToken: '  ' }, 'INVALID_CREDIT_ACCESS_TOKEN'],
    ['a 513-character creditAccessToken', { identificationNumber: CCCD, creditAccessToken: 'a'.repeat(513) }, 'INVALID_CREDIT_ACCESS_TOKEN'],
    ['a creditAccessToken with spaces inside', { identificationNumber: CCCD, creditAccessToken: 'a b' }, 'INVALID_CREDIT_ACCESS_TOKEN'],
  ])('400 for %s, CAS never called', async (_label, body, code) => {
    fake.checkCredits = vi.fn();
    const res = await read(await check.POST(postJson('/api/vneid/credits/check', body)));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(code);
    expect(cas.checkCredits).not.toHaveBeenCalled();
  });

  it('CAS rate limit → 429 CAS_RATE_LIMITED with CAS\'s Retry-After', async () => {
    fake.checkCredits = vi.fn(async () => Promise.reject(casError(429, 'RATE_LIMIT', 30)));
    const response = await check.POST(postJson('/api/vneid/credits/check', { identificationNumber: CCCD, creditAccessToken: CT }));
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('30');
    expect((await response.json()).error).toBe('CAS_RATE_LIMITED');
  });

  it('missing esign:vneid scope → 502 VNEID_NOT_PERMITTED', async () => {
    fake.checkCredits = vi.fn(async () => Promise.reject(casError(403, 'APP_NOT_PERMITTED_ACCESS')));
    const res = await read(await check.POST(postJson('/api/vneid/credits/check', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('VNEID_NOT_PERMITTED');
    expect(res.body.detail.casErrorCode).toBe('APP_NOT_PERMITTED_ACCESS');
  });

  it('wrong / expired token → 403 VNEID_CREDIT_ACCESS_DENIED', async () => {
    fake.checkCredits = vi.fn(async () => Promise.reject(casError(403, 'E_SIGN_CREDIT_ACCESS_DENIED')));
    const res = await read(await check.POST(postJson('/api/vneid/credits/check', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res).toMatchObject({ status: 403, body: { error: 'VNEID_CREDIT_ACCESS_DENIED' } });
  });

  it('any other CAS failure → 502 CAS_CREDITS_FAILED', async () => {
    fake.checkCredits = vi.fn(async () => Promise.reject(casError(500, 'BOOM')));
    const res = await read(await check.POST(postJson('/api/vneid/credits/check', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('CAS_CREDITS_FAILED');
  });
});

describe('GET /api/vneid/credits/pricing', () => {
  it('returns the pricing with a short shared cache', async () => {
    const value = { pricingId: 'p', name: 'VNeID signing credit', unitPrice: 10000, currency: 'VND', minQuantity: 1, maxQuantity: 100 };
    fake.getCreditPricing = vi.fn(async () => value);
    const response = await pricing.GET(get('/api/vneid/credits/pricing'));
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(await read(response)).toEqual({ status: 200, body: { pricing: value } });
  });

  it('not on sale → 409', async () => {
    fake.getCreditPricing = vi.fn(async () => Promise.reject(casError(400, 'E_SIGN_CREDIT_NOT_ON_SALE')));
    const res = await read(await pricing.GET(get('/api/vneid/credits/pricing')));
    expect(res).toMatchObject({ status: 409, body: { error: 'VNEID_CREDIT_NOT_ON_SALE' } });
  });
});

describe('POST /api/vneid/credits/orders', () => {
  const ORDER = { orderId: 'o-1', status: 'PENDING', quantity: 1, amount: 10000, currency: 'VND' };

  it('defaults to 1 credit and builds return URLs from the request origin', async () => {
    fake.createCreditOrder = vi.fn(async () => ORDER);
    const res = await read(await orders.POST(postJson('/api/vneid/credits/orders', { identificationNumber: CCCD })));
    expect(res).toEqual({ status: 200, body: { order: ORDER } });
    expect(cas.createCreditOrder).toHaveBeenCalledWith({
      identificationNumber: CCCD,
      quantity: 1,
      returnUrl: 'http://127.0.0.1:3000/vneid/payment-return/',
      cancelUrl: 'http://127.0.0.1:3000/vneid/payment-return/cancelled/',
      invoice: undefined,
    });
  });

  it('PUBLIC_BASE_URL wins over the request origin; client URLs are ignored', async () => {
    vi.stubEnv('PUBLIC_BASE_URL', 'https://kysoqr.com/');
    fake.createCreditOrder = vi.fn(async () => ORDER);
    await orders.POST(
      postJson('/api/vneid/credits/orders', { identificationNumber: CCCD, returnUrl: 'https://evil.test/' })
    );
    expect(cas.createCreditOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        returnUrl: 'https://kysoqr.com/vneid/payment-return/',
        cancelUrl: 'https://kysoqr.com/vneid/payment-return/cancelled/',
      })
    );
  });

  it.each([0, 101, 1.5, '2'])('quantity %j → 400 INVALID_QUANTITY', async (quantity) => {
    fake.createCreditOrder = vi.fn();
    const res = await read(await orders.POST(postJson('/api/vneid/credits/orders', { identificationNumber: CCCD, quantity })));
    expect(res).toMatchObject({ status: 400, body: { error: 'INVALID_QUANTITY' } });
    expect(cas.createCreditOrder).not.toHaveBeenCalled();
  });

  it('invoice: trimmed, empty fields dropped, all-empty means no invoice', async () => {
    fake.createCreditOrder = vi.fn(async () => ORDER);
    await orders.POST(
      postJson('/api/vneid/credits/orders', {
        identificationNumber: CCCD,
        invoice: { buyerName: ' Nguyen Van A ', buyerEmail: '', buyerTaxCode: '0101010101-001' },
      })
    );
    expect(vi.mocked(cas.createCreditOrder).mock.calls[0]![0].invoice).toEqual({
      buyerName: 'Nguyen Van A',
      buyerTaxCode: '0101010101-001',
    });

    await orders.POST(postJson('/api/vneid/credits/orders', { identificationNumber: CCCD, invoice: { buyerName: '  ' } }));
    expect(vi.mocked(cas.createCreditOrder).mock.calls[1]![0].invoice).toBeUndefined();
  });

  it.each([
    [{ buyerEmail: 'not-an-email' }],
    [{ buyerTaxCode: '123' }],
    [{ buyerPhone: '12' }],
    [{ buyerName: 1 }],
    ['invoice'],
  ])('bad invoice %j → 400 INVALID_INVOICE', async (invoice) => {
    fake.createCreditOrder = vi.fn();
    const res = await read(await orders.POST(postJson('/api/vneid/credits/orders', { identificationNumber: CCCD, invoice })));
    expect(res).toMatchObject({ status: 400, body: { error: 'INVALID_INVOICE' } });
  });

  it('a CAS failure (e.g. unregistered redirect URI) → 502 CAS_ORDER_FAILED', async () => {
    fake.createCreditOrder = vi.fn(async () => Promise.reject(casError(400, 'INVALID_PARAM')));
    const res = await read(await orders.POST(postJson('/api/vneid/credits/orders', { identificationNumber: CCCD })));
    expect(res).toMatchObject({ status: 502, body: { error: 'CAS_ORDER_FAILED', detail: { casErrorCode: 'INVALID_PARAM' } } });
  });
});

describe('GET /api/vneid/credits/orders/{orderId}', () => {
  it('returns the order, never its creditAccessToken', async () => {
    fake.getCreditOrder = vi.fn(async () => ({ orderId: 'o-1', status: 'PAID', creditAccessToken: CT }));
    const res = await read(await orderById.GET(get('/api/vneid/credits/orders/o-1'), params({ orderId: 'o-1' })));
    expect(res).toEqual({ status: 200, body: { order: { orderId: 'o-1', status: 'PAID' } } });
  });

  it('malformed id → 400, CAS never called', async () => {
    fake.getCreditOrder = vi.fn();
    const res = await read(await orderById.GET(get('/api/vneid/credits/orders/x'), params({ orderId: '../x' })));
    expect(res).toMatchObject({ status: 400, body: { error: 'INVALID_ORDER_ID' } });
    expect(cas.getCreditOrder).not.toHaveBeenCalled();
  });

  it('unknown order → 404', async () => {
    fake.getCreditOrder = vi.fn(async () => Promise.reject(casError(400, 'E_SIGN_CREDIT_ORDER_NOT_FOUND')));
    const res = await read(await orderById.GET(get('/api/vneid/credits/orders/o-2'), params({ orderId: 'o-2' })));
    expect(res).toMatchObject({ status: 404, body: { error: 'VNEID_ORDER_NOT_FOUND' } });
  });
});

describe('POST /api/vneid/credits/orders/{orderId}/token', () => {
  const call = (orderId: string, body: unknown) =>
    orderToken.POST(postJson(`/api/vneid/credits/orders/${orderId}/token`, body), params({ orderId }));

  it('PAID and the CCCD matches → the token and the credit check', async () => {
    fake.getCreditOrder = vi.fn(async () => ({ orderId: 'o-1', status: 'PAID', creditAccessToken: CT }));
    fake.checkCredits = vi.fn(async () => ({ hasCredit: true, availableCredits: 5 }));
    const res = await read(await call('o-1', { identificationNumber: '0010 9901 2345' }));
    expect(res).toEqual({ status: 200, body: { creditAccessToken: CT, hasCredit: true, availableCredits: 5 } });
    expect(cas.checkCredits).toHaveBeenCalledWith(CCCD, CT);
  });

  it('the order is for another CCCD → 403, no token', async () => {
    fake.getCreditOrder = vi.fn(async () => ({ orderId: 'o-1', status: 'PAID', creditAccessToken: CT }));
    fake.checkCredits = vi.fn(async () => Promise.reject(casError(403, 'E_SIGN_CREDIT_ACCESS_DENIED')));
    const res = await read(await call('o-1', { identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 403, body: { error: 'VNEID_CREDIT_ACCESS_DENIED' } });
    expect(JSON.stringify(res.body)).not.toContain(CT);
  });

  it('not PAID yet → 409 VNEID_ORDER_NOT_PAID, no credit check', async () => {
    fake.getCreditOrder = vi.fn(async () => ({ orderId: 'o-1', status: 'PENDING', creditAccessToken: null }));
    fake.checkCredits = vi.fn();
    const res = await read(await call('o-1', { identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 409, body: { error: 'VNEID_ORDER_NOT_PAID' } });
    expect(cas.checkCredits).not.toHaveBeenCalled();
  });

  it('PAID but CAS sent no token → 502 CAS_ORDER_TOKEN_FAILED', async () => {
    fake.getCreditOrder = vi.fn(async () => ({ orderId: 'o-1', status: 'PAID', creditAccessToken: null }));
    const res = await read(await call('o-1', { identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 502, body: { error: 'CAS_ORDER_TOKEN_FAILED' } });
  });

  it.each([
    ['a malformed id', '../x', { identificationNumber: CCCD }, 'INVALID_ORDER_ID'],
    ['not JSON', 'o-1', 'nope', 'INVALID_JSON'],
    ['a bad CCCD', 'o-1', { identificationNumber: '123' }, 'INVALID_IDENTIFICATION_NUMBER'],
  ])('400 for %s, CAS never called', async (_label, orderId, body, code) => {
    fake.getCreditOrder = vi.fn();
    const res = await read(await call(orderId, body));
    expect(res).toMatchObject({ status: 400, body: { error: code } });
    expect(cas.getCreditOrder).not.toHaveBeenCalled();
  });

  it('unknown order → 404', async () => {
    fake.getCreditOrder = vi.fn(async () => Promise.reject(casError(400, 'E_SIGN_CREDIT_ORDER_NOT_FOUND')));
    const res = await read(await call('o-2', { identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 404, body: { error: 'VNEID_ORDER_NOT_FOUND' } });
  });
});

describe('POST /api/vneid/certs/lookup', () => {
  it('returns the lookup, sending the CCCD\'s creditAccessToken', async () => {
    const certLookup = { lookupId: 'l-1', provider: 'VNEID', expiresAt: null, total: 0, certificates: [] };
    fake.lookupCertificates = vi.fn(async () => certLookup);
    const res = await read(await lookup.POST(postJson('/api/vneid/certs/lookup', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res).toEqual({ status: 200, body: { certLookup } });
    expect(cas.lookupCertificates).toHaveBeenCalledWith(CCCD, { creditAccessToken: CT });
  });

  it('no creditAccessToken → 400, CAS never called', async () => {
    fake.lookupCertificates = vi.fn();
    const res = await read(await lookup.POST(postJson('/api/vneid/certs/lookup', { identificationNumber: CCCD })));
    expect(res).toMatchObject({ status: 400, body: { error: 'INVALID_CREDIT_ACCESS_TOKEN' } });
    expect(cas.lookupCertificates).not.toHaveBeenCalled();
  });

  it('wrong / expired token → 403 VNEID_CREDIT_ACCESS_DENIED', async () => {
    fake.lookupCertificates = vi.fn(async () => Promise.reject(casError(403, 'E_SIGN_CREDIT_ACCESS_DENIED')));
    const res = await read(await lookup.POST(postJson('/api/vneid/certs/lookup', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res).toMatchObject({ status: 403, body: { error: 'VNEID_CREDIT_ACCESS_DENIED' } });
  });

  it('no credit → 402 VNEID_CREDIT_REQUIRED', async () => {
    fake.lookupCertificates = vi.fn(async () => Promise.reject(casError(402, 'E_SIGN_CREDIT_REQUIRED')));
    const res = await read(await lookup.POST(postJson('/api/vneid/certs/lookup', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res).toMatchObject({ status: 402, body: { error: 'VNEID_CREDIT_REQUIRED' } });
  });

  it('lookup queue busy (a CAS 429) → 503 VNEID_PROVIDER_BUSY, not a rate limit', async () => {
    fake.lookupCertificates = vi.fn(async () => Promise.reject(casError(429, 'E_SIGN_VNEID_LOOKUP_BUSY')));
    const res = await read(await lookup.POST(postJson('/api/vneid/certs/lookup', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res).toMatchObject({ status: 503, body: { error: 'VNEID_PROVIDER_BUSY' } });
  });

  it('certificate not activated on VNeID (CAS 400) → 409 VNEID_CERT_UNAVAILABLE, retry after 60s', async () => {
    fake.lookupCertificates = vi.fn(async () => Promise.reject(casError(400, 'E_SIGN_VNEID_CERT_NOT_ACTIVATED')));
    const response = await lookup.POST(postJson('/api/vneid/certs/lookup', { identificationNumber: CCCD, creditAccessToken: CT }));
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(await read(response)).toMatchObject({ status: 409, body: { error: 'VNEID_CERT_UNAVAILABLE' } });
  });

  it('certificate provider down → still 503 VNEID_PROVIDER_BUSY', async () => {
    fake.lookupCertificates = vi.fn(async () => Promise.reject(casError(400, 'E_SIGN_CERT_PROVIDER_UNAVAILABLE')));
    const res = await read(await lookup.POST(postJson('/api/vneid/certs/lookup', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res).toMatchObject({ status: 503, body: { error: 'VNEID_PROVIDER_BUSY' } });
  });

  it('each IP gets 6 lookups a minute', async () => {
    fake.lookupCertificates = vi.fn(async () => ({ lookupId: 'l', certificates: [] }));
    const fixed = { 'x-forwarded-for': '10.250.0.1', 'content-type': 'application/json' };
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const response = await lookup.POST(
        new Request('http://127.0.0.1:3000/api/vneid/certs/lookup', {
          method: 'POST',
          headers: fixed,
          body: JSON.stringify({ identificationNumber: CCCD, creditAccessToken: CT }),
        })
      );
      statuses.push(response.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 429]);
  });
});

describe('GET /api/vneid/certs/lookup/{lookupId}', () => {
  it('expired lookup → 410 VNEID_LOOKUP_EXPIRED', async () => {
    fake.getCertificateLookup = vi.fn(async () => Promise.reject(casError(400, 'E_SIGN_VNEID_LOOKUP_NOT_FOUND')));
    const res = await read(await lookupById.GET(get('/api/vneid/certs/lookup/l-1'), params({ lookupId: 'l-1' })));
    expect(res).toMatchObject({ status: 410, body: { error: 'VNEID_LOOKUP_EXPIRED' } });
  });
});

describe('POST /api/sign/action', () => {
  it('forwards RESEND and returns CAS\'s transitional state', async () => {
    const result = { signRequestId: 's-1', action: 'RESEND', remoteSign: { status: 'SENDING' } };
    fake.requestAction = vi.fn(async () => result);
    const res = await read(await action.POST(postJson('/api/sign/action', { signRequestId: 's-1', action: 'RESEND' })));
    expect(res).toEqual({ status: 200, body: result });
    expect(cas.requestAction).toHaveBeenCalledWith('s-1', 'RESEND');
  });

  it.each([
    [{ action: 'RESEND' }, 'MISSING_SIGN_REQUEST_ID'],
    [{ signRequestId: 'x'.repeat(51), action: 'RESEND' }, 'MISSING_SIGN_REQUEST_ID'],
    [{ signRequestId: 's-1', action: 'PAY' }, 'INVALID_ACTION'],
    [{ signRequestId: 's-1' }, 'INVALID_ACTION'],
  ])('%j → 400 %s', async (body, code) => {
    fake.requestAction = vi.fn();
    const res = await read(await action.POST(postJson('/api/sign/action', body)));
    expect(res).toMatchObject({ status: 400, body: { error: code } });
    expect(cas.requestAction).not.toHaveBeenCalled();
  });

  it.each([
    [casError(402, 'E_SIGN_CREDIT_REQUIRED'), 402, 'VNEID_CREDIT_REQUIRED'],
    [casError(400, 'E_SIGN_ACTION_NOT_ALLOWED'), 409, 'ACTION_NOT_ALLOWED'],
    [casError(400, 'E_SIGN_ACTION_NOT_SUPPORTED'), 409, 'ACTION_NOT_ALLOWED'],
    [casError(400, 'E_SIGN_REQUEST_NOT_FOUND'), 404, 'SIGN_REQUEST_NOT_FOUND'],
    [casError(400, 'E_SIGN_QUEUE_UNAVAILABLE'), 503, 'VNEID_PROVIDER_BUSY'],
  ])('CAS %s → %i %s', async (error, status, code) => {
    fake.requestAction = vi.fn(async () => Promise.reject(error));
    const res = await read(await action.POST(postJson('/api/sign/action', { signRequestId: 's-1', action: 'RESEND' })));
    expect(res).toMatchObject({ status, body: { error: code } });
  });
});

describe('POST /api/sign/action -- business workflow', () => {
  it.each(['REFRESH_QR', 'UNLOCK_LINK', 'NEW_LINK', 'CANCEL'])('forwards %s', async (name) => {
    const result = { signRequestId: 'wf-1', action: name, remoteSign: null, qrContent: 'q2', qrExpiresAt: 't2' };
    fake.requestAction = vi.fn(async () => result);
    const res = await read(await action.POST(postJson('/api/sign/action', { signRequestId: 'wf-1', action: name })));
    expect(res).toEqual({ status: 200, body: result });
    expect(cas.requestAction).toHaveBeenCalledWith('wf-1', name);
  });
});

describe('POST /api/sign/review', () => {
  it('returns the review QR', async () => {
    const start = { reviewToken: 'tok-1234567890abcdef', status: 'PENDING', qrContent: 'q', qrExpiresAt: 't' };
    fake.startReview = vi.fn(async () => start);
    const res = await read(await review.POST(postJson('/api/sign/review', {})));
    expect(res).toEqual({ status: 200, body: { review: start } });
  });

  it('a CAS failure → 502 CAS_REVIEW_FAILED', async () => {
    fake.startReview = vi.fn(async () => Promise.reject(casError(500, 'E_INTERNAL')));
    const res = await read(await review.POST(postJson('/api/sign/review', {})));
    expect(res).toMatchObject({ status: 502, body: { error: 'CAS_REVIEW_FAILED' } });
  });
});

describe('POST /api/sign/review/list', () => {
  const TOKEN = 'tok-1234567890abcdef';

  it('forwards the token and page', async () => {
    const list = { reviewToken: TOKEN, status: 'CONFIRMED', total: 0, page: 2, items: [] };
    fake.getReview = vi.fn(async () => list);
    const res = await read(await reviewList.POST(postJson('/api/sign/review/list', { reviewToken: TOKEN, page: 2 })));
    expect(res).toEqual({ status: 200, body: { review: list } });
    expect(cas.getReview).toHaveBeenCalledWith(TOKEN, 2);
  });

  it.each([
    ['short', 1, 'INVALID_REVIEW_TOKEN'],
    [TOKEN, 0, 'INVALID_PAGE'],
    [TOKEN, 'abc', 'INVALID_PAGE'],
  ])('%s page=%s → 400 %s', async (token, page, code) => {
    fake.getReview = vi.fn();
    const res = await read(await reviewList.POST(postJson('/api/sign/review/list', { reviewToken: token, page })));
    expect(res).toMatchObject({ status: 400, body: { error: code } });
    expect(cas.getReview).not.toHaveBeenCalled();
  });

  it('expired token → 404 REVIEW_TOKEN_INVALID', async () => {
    fake.getReview = vi.fn(async () => Promise.reject(casError(400, 'E_SIGN_REVIEW_TOKEN_INVALID')));
    const res = await read(await reviewList.POST(postJson('/api/sign/review/list', { reviewToken: TOKEN })));
    expect(res).toMatchObject({ status: 404, body: { error: 'REVIEW_TOKEN_INVALID' } });
  });

  it('takes the token only from the body, never the URL', async () => {
    fake.getReview = vi.fn();
    const res = await read(await reviewList.POST(postJson(`/api/sign/review/list?reviewToken=${TOKEN}`, {})));
    expect(res).toMatchObject({ status: 400, body: { error: 'INVALID_REVIEW_TOKEN' } });
    expect(cas.getReview).not.toHaveBeenCalled();
  });
});

describe('CAS not configured', () => {
  it('500 CAS_NOT_CONFIGURED instead of throwing', async () => {
    vi.resetModules();
    vi.doMock('@/lib/cas/getCasProvider', () => ({
      getCasProvider: () => {
        throw new Error('Invalid environment configuration');
      },
    }));
    const fresh = await import('./credits/check/route');
    const res = await read(await fresh.POST(postJson('/api/vneid/credits/check', { identificationNumber: CCCD, creditAccessToken: CT })));
    expect(res).toMatchObject({ status: 500, body: { error: 'CAS_NOT_CONFIGURED' } });
    vi.doUnmock('@/lib/cas/getCasProvider');
  });
});
