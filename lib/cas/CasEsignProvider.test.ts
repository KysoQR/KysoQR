import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CasESignError, CasEsignProvider, toRemoteSignState, toWorkflowView } from './CasEsignProvider';

/**
 * The VNeID additions to the CAS client: each call hits the documented
 * path/method/body, and responses are read defensively (missing fields
 * defaulted, never `undefined` flags).
 */

const BASE = 'https://cas.example.test/api/';
const CCCD = '001099012345';

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
let calls: Call[] = [];
let nextResponse: () => Response;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

beforeEach(() => {
  calls = [];
  nextResponse = () => json({ requestId: 'r' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const body = init.body;
      calls.push({
        url,
        method: init.method ?? 'GET',
        headers: (init.headers ?? {}) as Record<string, string>,
        body:
          typeof body === 'string' ? JSON.parse(body) : body instanceof FormData ? body : undefined,
      });
      return nextResponse();
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const provider = () => new CasEsignProvider(BASE, 'client-id', 'secret');
const lastCall = () => calls.at(-1)!;

describe('credits', () => {
  it('checkCredits POSTs the CCCD and reads hasCredit', async () => {
    nextResponse = () => json({ requestId: 'r', hasCredit: true });
    await expect(provider().checkCredits(CCCD)).resolves.toEqual({ hasCredit: true });
    expect(lastCall().url).toBe(`${BASE}esign/credits/check`);
    expect(lastCall().method).toBe('POST');
    expect(lastCall().body).toEqual({ identificationNumber: CCCD });
    expect(lastCall().headers['x-client-id']).toBe('client-id');
  });

  it('checkCredits treats a missing hasCredit as false', async () => {
    nextResponse = () => json({ requestId: 'r' });
    await expect(provider().checkCredits(CCCD)).resolves.toEqual({ hasCredit: false });
  });

  it('getCreditPricing GETs the pricing', async () => {
    nextResponse = () =>
      json({
        requestId: 'r',
        pricing: { pricingId: 'p', name: 'Lượt ký VNeID', unitPrice: 10000, currency: 'VND', minQuantity: 1, maxQuantity: 100 },
      });
    await expect(provider().getCreditPricing()).resolves.toEqual({
      pricingId: 'p',
      name: 'Lượt ký VNeID',
      unitPrice: 10000,
      currency: 'VND',
      minQuantity: 1,
      maxQuantity: 100,
    });
    expect(lastCall().url).toBe(`${BASE}esign/credits/pricing`);
    expect(lastCall().method).toBe('GET');
  });

  it('getCreditPricing rejects a response without a unit price', async () => {
    nextResponse = () => json({ requestId: 'r', pricing: {} });
    await expect(provider().getCreditPricing()).rejects.toThrow(/unitPrice/);
  });

  const ORDER = {
    orderId: '5b0f3c1a-2d4e-4f6a-8b9c-0d1e2f3a4b5c',
    status: 'PENDING',
    quantity: 1,
    amount: 10000,
    currency: 'VND',
    checkoutUrl: 'https://pay.payos.vn/web/x',
    qrCode: '000201...',
    expiredAt: '2026-12-08T03:15:00.000Z',
  };

  it('createCreditOrder sends the documented body, invoice only when given', async () => {
    nextResponse = () => json({ requestId: 'r', order: ORDER });
    const order = await provider().createCreditOrder({
      identificationNumber: CCCD,
      quantity: 1,
      returnUrl: 'https://kysoqr.com/vneid/payment-return/',
      cancelUrl: 'https://kysoqr.com/vneid/payment-return/?cancel=1',
    });
    expect(lastCall().url).toBe(`${BASE}esign/credits/orders`);
    expect(lastCall().body).toEqual({
      identificationNumber: CCCD,
      quantity: 1,
      returnUrl: 'https://kysoqr.com/vneid/payment-return/',
      cancelUrl: 'https://kysoqr.com/vneid/payment-return/?cancel=1',
    });
    expect(order).toMatchObject({ orderId: ORDER.orderId, status: 'PENDING', amount: 10000 });
    // Fields CAS left out come back as null, not undefined.
    expect(order.bin).toBeNull();
    expect(order.paidAt).toBeNull();

    await provider().createCreditOrder({
      identificationNumber: CCCD,
      quantity: 2,
      returnUrl: 'https://a/',
      cancelUrl: 'https://a/',
      invoice: { buyerName: 'A', buyerEmail: 'a@example.test' },
    });
    expect((lastCall().body as Record<string, unknown>).invoice).toEqual({
      buyerName: 'A',
      buyerEmail: 'a@example.test',
    });
  });

  it('getCreditOrder GETs by an encoded orderId', async () => {
    nextResponse = () => json({ requestId: 'r', order: { ...ORDER, status: 'PAID' } });
    const order = await provider().getCreditOrder('a/b');
    expect(lastCall().url).toBe(`${BASE}esign/credits/orders/a%2Fb`);
    expect(order.status).toBe('PAID');
  });

  it('an order response without orderId is an error', async () => {
    nextResponse = () => json({ requestId: 'r', order: { status: 'PAID' } });
    await expect(provider().getCreditOrder('x')).rejects.toThrow(/orderId/);
  });
});

describe('certificate lookup', () => {
  const LOOKUP = {
    lookupId: '0e7a5c2b-3f4d-4b8a-9c1e-2d3f4a5b6c7d',
    provider: 'VNEID',
    expiresAt: '2026-12-08T03:15:00.000Z',
    total: 2,
    certificates: [
      { credentialId: 'c1', serialNumber: '5401****0718', holderName: 'NGUYỄN *** AN', issuer: 'VNeID CA', provider: 'VNEID', validFrom: null, validTo: '2035-01-01T00:00:00.000Z', selectable: true },
      { credentialId: 'c2', serialNumber: '9999****0000', selectable: false },
      { serialNumber: 'no-credential-id' },
    ],
  };

  it('lookupCertificates POSTs provider + CCCD and drops unusable entries', async () => {
    nextResponse = () => json({ requestId: 'r', certLookup: LOOKUP });
    const result = await provider().lookupCertificates(CCCD);
    expect(lastCall().url).toBe(`${BASE}esign/certs/lookup`);
    expect(lastCall().body).toEqual({ provider: 'VNEID', identificationNumber: CCCD });
    expect(result.lookupId).toBe(LOOKUP.lookupId);
    expect(result.certificates.map((c) => c.credentialId)).toEqual(['c1', 'c2']);
    expect(result.certificates[1]).toMatchObject({ selectable: false, issuer: null, holderName: null });
  });

  it('an empty list is a valid "no certificate" answer', async () => {
    nextResponse = () =>
      json({ requestId: 'r', certLookup: { lookupId: 'l', provider: 'VNEID', total: 0, certificates: [] } });
    const result = await provider().lookupCertificates(CCCD);
    expect(result.total).toBe(0);
    expect(result.certificates).toEqual([]);
  });

  it('getCertificateLookup GETs by lookupId', async () => {
    nextResponse = () => json({ requestId: 'r', certLookup: LOOKUP });
    await provider().getCertificateLookup('l-1');
    expect(lastCall().url).toBe(`${BASE}esign/certs/lookup/l-1`);
    expect(lastCall().method).toBe('GET');
  });
});

describe('submitDocument with provider = VNEID', () => {
  it('appends provider, lookupId and credentialId; no QR expected back', async () => {
    nextResponse = () =>
      json({
        requestId: 'r',
        pushSignRequestDocument: {
          signRequestId: 's-1',
          state: 'NEW',
          provider: 'VNEID',
          remoteSign: { status: 'SENDING', sendCount: 0, maxSends: 3 },
        },
      });
    const result = await provider().submitDocument({
      signRequestId: 's-1',
      signatureFields: [],
      documentName: 'Hop dong thue nha',
      identificationNumber: CCCD,
      provider: 'VNEID',
      lookupId: 'l-1',
      credentialId: 'c1',
      file: { buffer: Buffer.from('%PDF-1.4'), filename: 'a.pdf' },
    });
    const form = lastCall().body as FormData;
    expect(form.get('provider')).toBe('VNEID');
    expect(form.get('lookupId')).toBe('l-1');
    expect(form.get('credentialId')).toBe('c1');
    expect(form.get('identificationNumber')).toBe(CCCD);
    expect(form.get('taxCode')).toBeNull();
    expect(form.get('signType')).toBeNull();
    expect(result.qrContent).toBeUndefined();
    expect(result.remoteSign?.status).toBe('SENDING');
  });

  it('Cas ID submits carry none of the VNeID fields', async () => {
    nextResponse = () =>
      json({ requestId: 'r', pushSignRequestDocument: { signRequestId: 's', signToken: 't', state: 'NEW', qrContent: 'q' } });
    await provider().submitDocument({
      signRequestId: 's',
      signatureFields: [],
      documentName: 'Hop dong thue nha',
      file: { buffer: Buffer.from('%PDF-1.4'), filename: 'a.pdf' },
    });
    const form = lastCall().body as FormData;
    expect(form.get('provider')).toBeNull();
    expect(form.get('lookupId')).toBeNull();
    expect(form.get('credentialId')).toBeNull();
  });
});

describe('requestStatus / requestAction', () => {
  it('requestStatus fills every remoteSign field', async () => {
    nextResponse = () =>
      json({
        requestId: 'r',
        signRequestStatus: {
          signRequestId: 's',
          state: 'NEW',
          remoteSign: { provider: 'VNEID', status: 'EXPIRED', sendCount: 1, canResend: true, nextSendCredits: 0 },
        },
      });
    const result = await provider().requestStatus('s');
    expect(result.remoteSign).toEqual({
      provider: 'VNEID',
      status: 'EXPIRED',
      sendCount: 1,
      maxSends: null,
      sentAt: null,
      expiresAt: null,
      canResend: true,
      canCancel: false,
      nextSendCredits: 0,
      errorCode: null,
      errorMessage: null,
    });
  });

  it('requestStatus leaves Cas ID results without remoteSign', async () => {
    nextResponse = () =>
      json({ requestId: 'r', signRequestStatus: { signRequestId: 's', state: 'COMPLETED' } });
    const result = await provider().requestStatus('s');
    expect(result.remoteSign).toBeUndefined();
  });

  it('requestAction POSTs signRequestId + action and reads the transitional state', async () => {
    nextResponse = () =>
      json({
        requestId: 'r',
        requestAction: { signRequestId: 's', action: 'CANCEL', remoteSign: { status: 'CANCELLING' } },
      });
    const result = await provider().requestAction('s', 'CANCEL');
    expect(lastCall().url).toBe(`${BASE}esign/request-action`);
    expect(lastCall().body).toEqual({ signRequestId: 's', action: 'CANCEL' });
    expect(result.remoteSign?.status).toBe('CANCELLING');
  });

  it('toRemoteSignState ignores non-objects', () => {
    expect(toRemoteSignState(null)).toBeNull();
    expect(toRemoteSignState('x')).toBeNull();
  });
});

describe('error classification', () => {
  const fail = async (status: number, errorCode: string, headers: Record<string, string> = {}) => {
    nextResponse = () => json({ requestId: 'r', errorCode, errorMessage: 'm' }, status, headers);
    return provider()
      .lookupCertificates(CCCD)
      .then(
        () => {
          throw new Error('expected a rejection');
        },
        (error: unknown) => error
      );
  };

  it('402 E_SIGN_CREDIT_REQUIRED', async () => {
    const error = await fail(402, 'E_SIGN_CREDIT_REQUIRED');
    expect(provider().isCreditRequiredError(error)).toBe(true);
    expect(provider().isRateLimitedError(error)).toBe(false);
  });

  it('lookup expired', async () => {
    const error = await fail(400, 'E_SIGN_VNEID_LOOKUP_NOT_FOUND');
    expect(provider().isLookupNotFoundError(error)).toBe(true);
  });

  it('429 RATE_LIMIT carries the retry-after seconds', async () => {
    const error = await fail(429, 'RATE_LIMIT', { 'x-ratelimit-retry-after': '42' });
    expect(provider().isRateLimitedError(error)).toBe(true);
    expect(provider().isProviderBusyError(error)).toBe(false);
    expect((error as CasESignError).retryAfterSeconds).toBe(42);
  });

  it('429 E_SIGN_VNEID_LOOKUP_BUSY is "busy", not our rate limit', async () => {
    const error = await fail(429, 'E_SIGN_VNEID_LOOKUP_BUSY');
    expect(provider().isProviderBusyError(error)).toBe(true);
    expect(provider().isRateLimitedError(error)).toBe(false);
  });

  it('certificate provider unavailable is "busy"', async () => {
    const error = await fail(400, 'E_SIGN_CERT_PROVIDER_UNAVAILABLE');
    expect(provider().isProviderBusyError(error)).toBe(true);
  });
});

describe('business workflow', () => {
  const field = { page: 1, xRatio: 0.1, yRatio: 0.2, widthRatio: 0.3, heightRatio: 0.08, fieldType: 'SIGNATURE' as const };

  it('submitDocument sends `steps` (and templateKey) instead of the top-level signing fields', async () => {
    nextResponse = () =>
      json({
        requestId: 'r',
        pushSignRequestDocument: {
          signRequestId: 's',
          state: 'NEW',
          qrContent: 'q',
          qrExpiresAt: '2026-12-08T03:03:00.000Z',
          workflow: { status: 'AWAITING_AUTH', totalSteps: 2 },
        },
      });
    const result = await provider().submitDocument({
      signRequestId: 's',
      signatureFields: [],
      documentName: 'Hop dong lao dong',
      signType: 'BUSINESS',
      taxCode: '0312345678',
      identificationNumber: CCCD,
      templateKey: 'hdld',
      steps: [
        { method: 'VNEID', role: 'Người lao động', identificationNumber: CCCD, email: 'a@b.vn', signatureFields: [field] },
        { method: 'CASID_ORG', role: 'Công ty', identificationNumber: CCCD, email: 'x@y.vn', signatureFields: [field] },
      ],
      file: { buffer: Buffer.from('%PDF-1.4'), filename: 'a.pdf' },
    });
    const form = lastCall().body as FormData;
    expect(JSON.parse(String(form.get('steps')))).toEqual([
      { method: 'VNEID', role: 'Người lao động', identificationNumber: CCCD, email: 'a@b.vn', signatureFields: [field] },
      // CASID_ORG never carries a CCCD or email, even if the caller passed one.
      { method: 'CASID_ORG', role: 'Công ty', signatureFields: [field] },
    ]);
    expect(form.get('templateKey')).toBe('hdld');
    expect(form.get('signatureFields')).toBeNull();
    expect(form.get('taxCode')).toBeNull();
    expect(form.get('signType')).toBeNull();
    expect(form.get('identificationNumber')).toBeNull();
    expect(result.qrExpiresAt).toBe('2026-12-08T03:03:00.000Z');
    expect(result.workflow).toEqual({ status: 'AWAITING_AUTH', totalSteps: 2 });
  });

  it('requestStatus normalizes `workflow`, steps sorted by order', async () => {
    nextResponse = () =>
      json({
        requestId: 'r',
        signRequestStatus: {
          signRequestId: 's',
          state: 'PROCESSING',
          workflow: {
            kind: 'BUSINESS',
            status: 'RUNNING',
            currentStep: 2,
            totalSteps: 2,
            creditsUsed: 1,
            business: { name: 'CTY A', taxCode: '0312345678' },
            canCancel: true,
            canUnlockLink: true,
            steps: [
              { order: 2, method: 'CASID_ORG', status: 'ACTIVE' },
              { order: 1, role: 'Bên B', method: 'VNEID', status: 'LOCKED', signer: '001******345', email: 'a***@b.vn', locked: true },
            ],
          },
        },
      });
    const { workflow } = await provider().requestStatus('s');
    expect(workflow?.status).toBe('RUNNING');
    expect(workflow?.business).toEqual({ name: 'CTY A', taxCode: '0312345678' });
    expect(workflow?.canCancel).toBe(true);
    expect(workflow?.canRefreshQr).toBe(false);
    expect(workflow?.steps.map((s) => s.order)).toEqual([1, 2]);
    expect(workflow?.steps[0]).toMatchObject({ status: 'LOCKED', locked: true, email: 'a***@b.vn', remoteSign: null });
  });

  it('toWorkflowView defaults a bare object', () => {
    expect(toWorkflowView(null)).toBeNull();
    expect(toWorkflowView({})).toMatchObject({
      kind: 'BUSINESS',
      status: 'AWAITING_AUTH',
      currentStep: 0,
      totalSteps: 0,
      steps: [],
      canNewLink: false,
    });
  });

  it('requestAction REFRESH_QR / NEW_LINK read the new QR and step', async () => {
    nextResponse = () =>
      json({ requestId: 'r', requestAction: { signRequestId: 's', action: 'REFRESH_QR', qrContent: 'q2', qrExpiresAt: 't2' } });
    const refreshed = await provider().requestAction('s', 'REFRESH_QR');
    expect(lastCall().body).toEqual({ signRequestId: 's', action: 'REFRESH_QR' });
    expect(refreshed).toMatchObject({ qrContent: 'q2', qrExpiresAt: 't2', remoteSign: null, step: null });

    nextResponse = () =>
      json({ requestId: 'r', requestAction: { signRequestId: 's', action: 'NEW_LINK', step: { order: 1, status: 'ACTIVE' } } });
    const relinked = await provider().requestAction('s', 'NEW_LINK');
    expect(relinked.step).toEqual({ order: 1, status: 'ACTIVE' });
  });

  it('startReview asks request-status for a review QR', async () => {
    nextResponse = () =>
      json({ requestId: 'r', signRequestStatus: { reviewToken: 'tok-1234567890abcdef', status: 'PENDING', qrContent: 'q', qrExpiresAt: 't' } });
    await expect(provider().startReview()).resolves.toEqual({
      reviewToken: 'tok-1234567890abcdef',
      status: 'PENDING',
      qrContent: 'q',
      qrExpiresAt: 't',
    });
    expect(lastCall().url).toBe(`${BASE}esign/request-status`);
    expect(lastCall().body).toEqual({ review: true });
  });

  it('getReview reads the confirmed list', async () => {
    nextResponse = () =>
      json({
        requestId: 'r',
        signRequestStatus: {
          reviewToken: 'tok',
          status: 'CONFIRMED',
          sessionExpiresAt: 't',
          business: { name: 'CTY A', taxCode: '0312345678' },
          total: 1,
          page: 2,
          items: [
            {
              signRequestId: 's1',
              documentName: 'HĐLĐ',
              status: 'RUNNING',
              currentStep: 1,
              totalSteps: 2,
              createdAt: 'c',
              steps: [{ order: 2, method: 'CASID_ORG', status: 'WAITING' }, { order: 1, method: 'VNEID', status: 'ACTIVE' }],
            },
            { documentName: 'no id -- dropped' },
          ],
        },
      });
    const list = await provider().getReview('tok', 2);
    expect(lastCall().body).toEqual({ reviewToken: 'tok', page: 2 });
    expect(list.status).toBe('CONFIRMED');
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.steps.map((s) => s.order)).toEqual([1, 2]);
  });

  it('classifies the workflow / review errors', async () => {
    nextResponse = () => json({ requestId: 'r', errorCode: 'E_SIGN_REVIEW_TOKEN_INVALID' }, 400);
    const error = await provider().getReview('tok').catch((e: unknown) => e);
    expect(provider().isReviewTokenInvalidError(error)).toBe(true);
    expect(provider().isWorkflowStepsInvalidError(error)).toBe(false);
    expect(provider().isWorkflowStepsInvalidError(new CasESignError('x', { errorCode: 'E_SIGN_WORKFLOW_STEPS_INVALID' }))).toBe(true);
  });
});
