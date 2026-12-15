import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubmitDocumentInput } from '@/lib/cas/CasProvider';

/**
 * `signType` (PERSONAL / BUSINESS / omitted) replaced `signerType`: what the
 * route accepts, and what it forwards to CAS.
 */

const submitDocument = vi.fn(async (input: SubmitDocumentInput) => ({
  signRequestId: input.signRequestId,
  signToken: 't',
  qrContent: 'https://example.test/qr',
  state: 'NEW',
}));

const errorCode = (error: unknown) => (error as { errorCode?: string })?.errorCode;
vi.mock('@/lib/cas/getCasProvider', () => ({
  getCasProvider: () => ({
    submitDocument,
    isPersonNotFoundError: (e: unknown) => errorCode(e) === 'E_SIGN_PERSON_NOT_FOUND',
    isRateLimitedError: () => false,
    isCertificateNotFoundError: () => false,
    isCreditRequiredError: (e: unknown) => errorCode(e) === 'E_SIGN_CREDIT_REQUIRED',
    isLookupNotFoundError: (e: unknown) => errorCode(e) === 'E_SIGN_VNEID_LOOKUP_NOT_FOUND',
    isCredentialInvalidError: (e: unknown) => errorCode(e) === 'E_SIGN_VNEID_CREDENTIAL_INVALID',
    isProviderBusyError: () => false,
    isWorkflowStepsInvalidError: (e: unknown) => errorCode(e) === 'E_SIGN_WORKFLOW_STEPS_INVALID',
  }),
}));

const { POST } = await import('./route');

const PDF = new File([new TextEncoder().encode('%PDF-1.4\n%%EOF\n')], 'hop-dong.pdf', {
  type: 'application/pdf',
});
const FIELDS = JSON.stringify([
  { page: 1, xRatio: 0.5, yRatio: 0.7, widthRatio: 0.3, heightRatio: 0.1 },
]);

let ipCounter = 0;
async function post(fields: Record<string, string>) {
  const form = new FormData();
  form.append('file', PDF);
  form.append('signatureFields', FIELDS);
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const request = new Request('http://127.0.0.1:3000/api/sign/request', {
    method: 'POST',
    body: form,
    headers: { 'x-forwarded-for': `10.2.0.${++ipCounter % 250}` },
  });
  const response = await POST(request);
  return { response, body: await response.json() };
}
const sent = () => submitDocument.mock.calls.at(-1)?.[0];

beforeEach(() => {
  submitDocument.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('POST /api/sign/request -- signType', () => {
  it('omitted: no signType and no tax code sent to CAS (the signer chooses)', async () => {
    const { response } = await post({ taxCode: '0101010101' });
    expect(response.status).toBe(200);
    expect(sent()?.signType).toBeNull();
    expect(sent()?.taxCode).toBeNull();
  });

  it('PERSONAL: forwarded, a tax code is ignored', async () => {
    const { response } = await post({ signType: 'PERSONAL', taxCode: '0101010101' });
    expect(response.status).toBe(200);
    expect(sent()?.signType).toBe('PERSONAL');
    expect(sent()?.taxCode).toBeNull();
  });

  it('BUSINESS without a tax code: forwarded, no tax code (any business certificate)', async () => {
    const { response } = await post({ signType: 'BUSINESS' });
    expect(response.status).toBe(200);
    expect(sent()?.signType).toBe('BUSINESS');
    expect(sent()?.taxCode).toBeNull();
  });

  it('BUSINESS with a tax code: both forwarded', async () => {
    const { response } = await post({ signType: 'BUSINESS', taxCode: '0101010101-001' });
    expect(response.status).toBe(200);
    expect(sent()?.signType).toBe('BUSINESS');
    expect(sent()?.taxCode).toBe('0101010101-001');
  });

  it('an unknown signType is a 400, CAS is never called', async () => {
    const { response, body } = await post({ signType: 'individual' });
    expect(response.status).toBe(400);
    expect(body).toEqual({
      error: 'INVALID_SIGNER_CONFIG',
      message: 'signType must be "PERSONAL" or "BUSINESS"',
    });
    expect(submitDocument).not.toHaveBeenCalled();
  });

  it('the old signerType field is rejected with a pointer to signType', async () => {
    const { response, body } = await post({ signerType: 'individual' });
    expect(response.status).toBe(400);
    expect(body.error).toBe('INVALID_SIGNER_CONFIG');
    expect(body.message).toContain('signType');
    expect(submitDocument).not.toHaveBeenCalled();
  });

  it('BUSINESS with a malformed tax code is a 400', async () => {
    const { response, body } = await post({ signType: 'BUSINESS', taxCode: '123' });
    expect(response.status).toBe(400);
    expect(body.message).toMatch(/taxCode must be 10 digits/);
    expect(submitDocument).not.toHaveBeenCalled();
  });
});

describe('POST /api/sign/request -- provider=VNEID', () => {
  const VNEID = {
    provider: 'VNEID',
    identificationNumber: '0010 9901 2345',
    lookupId: '0e7a5c2b-3f4d-4b8a-9c1e-2d3f4a5b6c7d',
    credentialId: 'q3Zp8sXk1aB2c3D4',
  };

  it('forwards provider, the 12-digit CCCD, lookupId and credentialId; no signType, no QR back', async () => {
    submitDocument.mockImplementationOnce(
      async (input: SubmitDocumentInput) =>
        ({
          signRequestId: input.signRequestId,
          state: 'NEW',
          provider: 'VNEID',
          remoteSign: { status: 'SENDING', sendCount: 0, maxSends: 3 },
        }) as never
    );
    const { response, body } = await post({ ...VNEID, signType: 'PERSONAL' });
    expect(response.status).toBe(200);
    expect(sent()).toMatchObject({
      provider: 'VNEID',
      identificationNumber: '001099012345',
      lookupId: VNEID.lookupId,
      credentialId: VNEID.credentialId,
      signType: null,
      taxCode: null,
    });
    expect(body).toEqual({
      signRequestId: sent()?.signRequestId,
      state: 'NEW',
      provider: 'VNEID',
      remoteSign: { status: 'SENDING', sendCount: 0, maxSends: 3 },
    });
    expect(body.qrContent).toBeUndefined();
  });

  it.each([
    [{ signType: 'BUSINESS' }, 'INVALID_SIGNER_CONFIG'],
    [{ taxCode: '0101010101' }, 'INVALID_SIGNER_CONFIG'],
    [{ identificationNumber: '123456789' }, 'INVALID_SIGNER_CONFIG'],
    [{ identificationNumber: '' }, 'INVALID_SIGNER_CONFIG'],
    [{ lookupId: '' }, 'INVALID_VNEID_CREDENTIAL'],
    [{ lookupId: '../x' }, 'INVALID_VNEID_CREDENTIAL'],
    [{ credentialId: '' }, 'INVALID_VNEID_CREDENTIAL'],
    [{ provider: 'MYSIGN' }, 'INVALID_PROVIDER'],
  ])('%j → 400 %s, CAS never called', async (override, code) => {
    const { response, body } = await post({ ...VNEID, ...override });
    expect(response.status).toBe(400);
    expect(body.error).toBe(code);
    expect(submitDocument).not.toHaveBeenCalled();
  });

  it.each([
    ['E_SIGN_CREDIT_REQUIRED', 402, 'VNEID_CREDIT_REQUIRED'],
    ['E_SIGN_VNEID_LOOKUP_NOT_FOUND', 410, 'VNEID_LOOKUP_EXPIRED'],
    ['E_SIGN_VNEID_CREDENTIAL_INVALID', 409, 'VNEID_CREDENTIAL_INVALID'],
  ])('CAS %s → %i %s, no QR-only retry', async (casCode, status, code) => {
    const { CasESignError } = await import('@/lib/cas/CasEsignProvider');
    submitDocument.mockImplementationOnce(async () => {
      throw new CasESignError('x', { status: 400, errorCode: casCode });
    });
    const { response, body } = await post(VNEID);
    expect(response.status).toBe(status);
    expect(body.error).toBe(code);
    expect(submitDocument).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/sign/request -- business workflow (steps)', () => {
  const box = { page: 1, xRatio: 0.1, yRatio: 0.7, widthRatio: 0.3, heightRatio: 0.1 };
  const vneidStep = (cccd: string, email = 'a@example.com') => ({
    method: 'VNEID',
    role: 'Worker',
    identificationNumber: cccd,
    email,
    signatureFields: [box],
  });
  const orgStep = { method: 'CASID_ORG', role: 'Company', signatureFields: [box] };
  const postSteps = async (steps: unknown, extra: Record<string, string> = {}) => {
    const form = new FormData();
    form.append('file', PDF);
    form.append('steps', typeof steps === 'string' ? steps : JSON.stringify(steps));
    for (const [key, value] of Object.entries(extra)) form.append(key, value);
    const response = await POST(
      new Request('http://127.0.0.1:3000/api/sign/request', {
        method: 'POST',
        body: form,
        headers: { 'x-forwarded-for': `10.3.0.${++ipCounter % 250}` },
      })
    );
    return { response, body: await response.json() };
  };

  it('forwards the steps (boxes in CAS convention), templateKey; returns the confirm QR + workflow', async () => {
    submitDocument.mockImplementationOnce(async (input) => ({
      signRequestId: input.signRequestId,
      signToken: 't',
      state: 'NEW',
      qrContent: 'https://example.test/confirm',
      qrExpiresAt: '2026-12-08T03:03:00.000Z',
      workflow: { status: 'AWAITING_AUTH', totalSteps: 2 },
    }));
    const { response, body } = await postSteps([vneidStep('0010 9901 2345'), orgStep], {
      templateKey: 'hdld',
    });
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      qrContent: 'https://example.test/confirm',
      qrExpiresAt: '2026-12-08T03:03:00.000Z',
      workflow: { status: 'AWAITING_AUTH', totalSteps: 2 },
    });
    const input = sent()!;
    expect(input.templateKey).toBe('hdld');
    expect(input.signType).toBeUndefined();
    expect(input.steps).toHaveLength(2);
    expect(input.steps?.[0]).toMatchObject({
      method: 'VNEID',
      identificationNumber: '001099012345',
      email: 'a@example.com',
    });
    expect(input.steps?.[1]).toMatchObject({
      method: 'CASID_ORG',
      identificationNumber: null,
      email: null,
    });
    // Y flipped to CAS's bottom-left origin: 1 - 0.7 - 0.1.
    expect(input.steps?.[0]?.signatureFields[0]?.yRatio).toBeCloseTo(0.2);
  });

  const casIdStep = {
    method: 'CAS_ID',
    role: 'Employee',
    identificationNumber: '0010 9901 2345',
    signatureFields: [box],
  };

  it('a CAS_ID step (employee signing with Cas ID) forwards its CCCD, no email', async () => {
    const { response } = await postSteps([casIdStep, orgStep]);
    expect(response.status).toBe(200);
    const input = sent()!;
    expect(input.steps?.[0]).toMatchObject({
      method: 'CAS_ID',
      identificationNumber: '001099012345',
      email: null,
    });
    expect(input.steps?.[1]).toMatchObject({ method: 'CASID_ORG', identificationNumber: null });
  });

  it('CAS E_SIGN_PERSON_NOT_FOUND (CCCD without a Cas ID account) → 400 WORKFLOW_SIGNER_NOT_FOUND', async () => {
    const { CasESignError } = await import('@/lib/cas/CasEsignProvider');
    submitDocument.mockImplementationOnce(async () => {
      throw new CasESignError('x', { status: 400, errorCode: 'E_SIGN_PERSON_NOT_FOUND' });
    });
    const { response, body } = await postSteps([casIdStep, orgStep]);
    expect(response.status).toBe(400);
    expect(body.error).toBe('WORKFLOW_SIGNER_NOT_FOUND');
    expect(submitDocument).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['not JSON', '{oops'],
    ['empty', []],
    ['11 steps', Array.from({ length: 11 }, () => orgStep)],
    ['bad method', [{ ...orgStep, method: 'SMS' }]],
    ['VNEID without CCCD', [{ ...vneidStep(''), identificationNumber: undefined }]],
    ['VNEID without email', [vneidStep('001099012345', '')]],
    ['VNEID bad email', [vneidStep('001099012345', 'a@b')]],
    ['duplicate CCCD', [vneidStep('001099012345'), vneidStep('001099012345', 'c@example.com')]],
    ['CASID_ORG with CCCD', [{ ...orgStep, identificationNumber: '001099012345' }]],
    ['CASID_ORG with email', [{ ...orgStep, email: 'a@example.com' }]],
    ['CAS_ID without CCCD', [{ ...orgStep, method: 'CAS_ID' }]],
    ['CAS_ID bad CCCD', [{ ...orgStep, method: 'CAS_ID', identificationNumber: '12345' }]],
    [
      'CAS_ID with email',
      [
        {
          ...orgStep,
          method: 'CAS_ID',
          identificationNumber: '001099012345',
          email: 'a@example.com',
        },
      ],
    ],
    [
      'CCCD repeated between VNEID and CAS_ID',
      [
        vneidStep('001099012345'),
        { ...orgStep, method: 'CAS_ID', identificationNumber: '001099012345' },
      ],
    ],
    ['a step without boxes', [{ ...orgStep, signatureFields: [] }]],
    ['role too long', [{ ...orgStep, role: 'x'.repeat(101) }]],
  ])('%s → 400 WORKFLOW_STEPS_INVALID, CAS never called', async (_name, steps) => {
    const { response, body } = await postSteps(steps);
    expect(response.status).toBe(400);
    expect(body.error).toBe('WORKFLOW_STEPS_INVALID');
    expect(submitDocument).not.toHaveBeenCalled();
  });

  it('steps with provider → 400', async () => {
    const { body } = await postSteps([orgStep], { provider: 'VNEID' });
    expect(body.error).toBe('WORKFLOW_STEPS_INVALID');
  });

  it('a bad templateKey → 400', async () => {
    const { body } = await postSteps([orgStep], { templateKey: 'has space' });
    expect(body.error).toBe('WORKFLOW_STEPS_INVALID');
  });

  it('CAS refusing the steps → 400 WORKFLOW_STEPS_INVALID', async () => {
    submitDocument.mockImplementationOnce(async () =>
      Promise.reject(Object.assign(new Error('x'), { errorCode: 'E_SIGN_WORKFLOW_STEPS_INVALID' }))
    );
    const { response, body } = await postSteps([orgStep]);
    expect(response.status).toBe(400);
    expect(body.error).toBe('WORKFLOW_STEPS_INVALID');
  });
});
