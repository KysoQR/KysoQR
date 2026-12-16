import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CasESignError, CasEsignProvider } from '@/lib/cas/CasEsignProvider';
import type { SignLinkStatus } from '@/lib/cas/CasProvider';

/**
 * POST /api/sign/link/certs, /send and /reject against a fake CAS that
 * keeps CasEsignProvider's real error classifiers. The step id must always
 * come from the link (getSignLinkStatus), never from the request body.
 */

const cas = Object.assign(Object.create(CasEsignProvider.prototype) as CasEsignProvider, {
  getSignLinkStatus: vi.fn(),
  lookupCertificates: vi.fn(),
  submitStepVneid: vi.fn(),
  rejectStep: vi.fn(),
});
vi.mock('@/lib/cas/getCasProvider', () => ({ getCasProvider: () => cas }));
const fake = cas as unknown as Record<string, unknown>;

const certs = await import('./certs/route');
const send = await import('./send/route');
const reject = await import('./reject/route');

const TOKEN = '3f9c2a7e5b1d4c8a9e0f6b2d7a1c5e3f9b8d4a6c2e7f1b5d3a9c8e0f4b6d2a7e';
const CCCD = '001099012345';
const STEP_ID = '0e7a5c2b-3f4d-4b8a-9c1e-2d3f4a5b6c7d-2';
const status = (mode: string): SignLinkStatus => ({
  mode,
  signRequestId: mode === 'SIGN' ? STEP_ID : 'KSQ-PARENT',
  parentSignRequestId: 'KSQ-PARENT',
  documentName: null,
  business: null,
  step: null,
  workflowStatus: null,
  remoteSign: null,
});
const LOOKUP = { lookupId: 'l-1', provider: 'VNEID', expiresAt: null, total: 0, certificates: [] };

let ip = 0;
const post = (handler: (r: Request) => Promise<Response>, body: unknown) =>
  handler(
    new Request('http://127.0.0.1:3000/api/sign/link/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.6.${Math.floor(++ip / 250)}.${ip % 250}` },
      body: JSON.stringify(body),
    })
  );
const casError = (status: number, errorCode: string) =>
  new CasESignError(`CasESign failed: ${status} ${errorCode}`, { status, errorCode });
const read = async (response: Response) => ({ status: response.status, body: await response.json() });
const sendBody = { linkToken: TOKEN, identificationNumber: CCCD, lookupId: 'l-1', credentialId: 'c1' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fake.getSignLinkStatus = vi.fn(async () => status('SIGN'));
});

describe('POST /api/sign/link/certs', () => {
  it('looks up with the step id found from the link, ignoring any id in the body', async () => {
    fake.lookupCertificates = vi.fn(async () => LOOKUP);
    const res = await read(await post(certs.POST, { linkToken: TOKEN, identificationNumber: CCCD, signRequestId: 'someone-else-1' }));
    expect(res).toEqual({ status: 200, body: { certLookup: LOOKUP } });
    expect(cas.getSignLinkStatus).toHaveBeenCalledWith(TOKEN, CCCD);
    expect(cas.lookupCertificates).toHaveBeenCalledWith(CCCD, { stepSignRequestId: STEP_ID });
  });

  it('mode DOWNLOAD → 409 SIGN_LINK_NOT_SIGNABLE, no lookup', async () => {
    fake.getSignLinkStatus = vi.fn(async () => status('DOWNLOAD'));
    fake.lookupCertificates = vi.fn();
    const res = await read(await post(certs.POST, { linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 409, body: { error: 'SIGN_LINK_NOT_SIGNABLE' } });
    expect(cas.lookupCertificates).not.toHaveBeenCalled();
  });

  it('a link error while resolving the step maps like /api/sign/link', async () => {
    fake.getSignLinkStatus = vi.fn(async () => Promise.reject(casError(400, 'E_SIGN_LINK_LOCKED')));
    const res = await read(await post(certs.POST, { linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 423, body: { error: 'SIGN_LINK_LOCKED' } });
  });

  it('certificate not activated on VNeID (CAS 400) → 409 VNEID_CERT_UNAVAILABLE, retry after 60s', async () => {
    fake.lookupCertificates = vi.fn(async () => Promise.reject(casError(400, 'E_SIGN_VNEID_CERT_NOT_ACTIVATED')));
    const response = await post(certs.POST, { linkToken: TOKEN, identificationNumber: CCCD });
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(await read(response)).toMatchObject({ status: 409, body: { error: 'VNEID_CERT_UNAVAILABLE' } });
  });

  it('CAS refusing the step on lookup (400) maps like /api/sign/link/send', async () => {
    const lookupFails = async (errorCode: string) => {
      fake.lookupCertificates = vi.fn(async () => Promise.reject(casError(400, errorCode)));
      return read(await post(certs.POST, { linkToken: TOKEN, identificationNumber: CCCD }));
    };
    expect(await lookupFails('E_SIGN_ACTION_NOT_ALLOWED')).toMatchObject({
      status: 409,
      body: { error: 'ACTION_NOT_ALLOWED' },
    });
    expect(await lookupFails('E_SIGN_REQUEST_NOT_FOUND')).toMatchObject({
      status: 404,
      body: { error: 'SIGN_LINK_INVALID' },
    });
    expect(await lookupFails('E_SIGN_LINK_EXPIRED')).toMatchObject({ status: 410, body: { error: 'SIGN_LINK_EXPIRED' } });
    expect(await lookupFails('E_SIGN_LINK_LOCKED')).toMatchObject({ status: 423, body: { error: 'SIGN_LINK_LOCKED' } });
    expect(await lookupFails('E_SIGN_SIGNER_MISMATCH')).toMatchObject({
      status: 400,
      body: { error: 'SIGN_LINK_SIGNER_MISMATCH' },
    });
  });

  it('lookup busy → 503 VNEID_PROVIDER_BUSY; other failure → 502 CAS_LOOKUP_FAILED', async () => {
    fake.lookupCertificates = vi.fn(async () => Promise.reject(casError(429, 'E_SIGN_VNEID_LOOKUP_BUSY')));
    expect(await read(await post(certs.POST, { linkToken: TOKEN, identificationNumber: CCCD }))).toMatchObject({
      status: 503,
      body: { error: 'VNEID_PROVIDER_BUSY' },
    });
    fake.lookupCertificates = vi.fn(async () => Promise.reject(casError(500, 'BOOM')));
    expect(await read(await post(certs.POST, { linkToken: TOKEN, identificationNumber: CCCD }))).toMatchObject({
      status: 502,
      body: { error: 'CAS_LOOKUP_FAILED' },
    });
  });
});

describe('POST /api/sign/link/send', () => {
  it('sends VNEID_STEP for the step found from the link', async () => {
    fake.submitStepVneid = vi.fn(async () => ({
      signRequestId: STEP_ID,
      state: 'NEW',
      remoteSign: { status: 'SENDING', sendCount: 1, maxSends: 5 },
    }));
    const res = await read(await post(send.POST, { ...sendBody, signRequestId: 'someone-else-1' }));
    expect(res).toMatchObject({ status: 200, body: { signRequestId: STEP_ID, remoteSign: { status: 'SENDING' } } });
    expect(cas.submitStepVneid).toHaveBeenCalledWith({
      signRequestId: STEP_ID,
      identificationNumber: CCCD,
      lookupId: 'l-1',
      credentialId: 'c1',
    });
  });

  it.each([
    ['no lookupId', { ...sendBody, lookupId: undefined }],
    ['a bad lookupId', { ...sendBody, lookupId: 'a b' }],
    ['no credentialId', { ...sendBody, credentialId: '' }],
  ])('400 INVALID_VNEID_CREDENTIAL for %s, CAS never called', async (_label, body) => {
    const res = await read(await post(send.POST, body));
    expect(res).toMatchObject({ status: 400, body: { error: 'INVALID_VNEID_CREDENTIAL' } });
    expect(cas.getSignLinkStatus).not.toHaveBeenCalled();
  });

  it.each([
    ['E_SIGN_VNEID_LOOKUP_NOT_FOUND', 410, 'VNEID_LOOKUP_EXPIRED'],
    ['E_SIGN_VNEID_CREDENTIAL_INVALID', 409, 'VNEID_CREDENTIAL_INVALID'],
    ['E_SIGN_VNEID_SEND_LIMIT', 409, 'VNEID_SEND_LIMIT'],
    ['E_SIGN_ACTION_NOT_ALLOWED', 409, 'ACTION_NOT_ALLOWED'],
    ['E_SIGN_REQUEST_NOT_FOUND', 404, 'SIGN_LINK_INVALID'],
    ['E_SIGN_SIGNER_MISMATCH', 400, 'SIGN_LINK_SIGNER_MISMATCH'],
    ['E_SIGN_LINK_EXPIRED', 410, 'SIGN_LINK_EXPIRED'],
    ['BOOM', 502, 'CAS_SUBMIT_FAILED'],
  ])('%s → %i %s', async (casCode, code, error) => {
    fake.submitStepVneid = vi.fn(async () => Promise.reject(casError(400, casCode)));
    const res = await read(await post(send.POST, sendBody));
    expect(res).toMatchObject({ status: code, body: { error } });
  });

  it('never logs the CCCD', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fake.submitStepVneid = vi.fn(async () => Promise.reject(casError(500, 'BOOM')));
    await post(send.POST, sendBody);
    expect(JSON.stringify(log.mock.calls)).not.toContain(CCCD);
  });
});

describe('POST /api/sign/link/reject', () => {
  it('rejects the step found from the link, with the trimmed reason', async () => {
    fake.rejectStep = vi.fn(async () => {});
    const res = await read(
      await post(reject.POST, { linkToken: TOKEN, identificationNumber: CCCD, reason: '  Wrong details  ', signRequestId: 'x-1' })
    );
    expect(res).toEqual({ status: 200, body: { rejected: true } });
    expect(cas.rejectStep).toHaveBeenCalledWith(STEP_ID, CCCD, 'Wrong details');
  });

  it('no reason → null', async () => {
    fake.rejectStep = vi.fn(async () => {});
    await post(reject.POST, { linkToken: TOKEN, identificationNumber: CCCD, reason: '   ' });
    expect(cas.rejectStep).toHaveBeenCalledWith(STEP_ID, CCCD, null);
  });

  it.each([
    ['a non-string reason', 5],
    ['a reason over 500 characters', 'x'.repeat(501)],
  ])('400 INVALID_REJECT_REASON for %s, CAS never called', async (_label, reason) => {
    const res = await read(await post(reject.POST, { linkToken: TOKEN, identificationNumber: CCCD, reason }));
    expect(res).toMatchObject({ status: 400, body: { error: 'INVALID_REJECT_REASON' } });
    expect(cas.getSignLinkStatus).not.toHaveBeenCalled();
  });

  it('mode DOWNLOAD → 409 SIGN_LINK_NOT_SIGNABLE, no reject', async () => {
    fake.getSignLinkStatus = vi.fn(async () => status('DOWNLOAD'));
    fake.rejectStep = vi.fn();
    const res = await read(await post(reject.POST, { linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 409, body: { error: 'SIGN_LINK_NOT_SIGNABLE' } });
    expect(cas.rejectStep).not.toHaveBeenCalled();
  });

  it.each([
    ['E_SIGN_ACTION_NOT_ALLOWED', 409, 'ACTION_NOT_ALLOWED'],
    ['E_SIGN_REQUEST_NOT_FOUND', 404, 'SIGN_LINK_INVALID'],
    ['E_SIGN_LINK_INVALID', 404, 'SIGN_LINK_INVALID'],
    ['BOOM', 502, 'CAS_ACTION_FAILED'],
  ])('%s → %i %s', async (casCode, code, error) => {
    fake.rejectStep = vi.fn(async () => Promise.reject(casError(400, casCode)));
    const res = await read(await post(reject.POST, { linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: code, body: { error } });
  });
});
