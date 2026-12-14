import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CasESignError, CasEsignProvider } from '@/lib/cas/CasEsignProvider';
import type { SignLinkStatus } from '@/lib/cas/CasProvider';

/**
 * POST /api/sign/link against a fake CAS that keeps CasEsignProvider's real
 * error classifiers: input checks, what reaches the browser, and the
 * signing-link error mapping.
 */

const cas = Object.assign(Object.create(CasEsignProvider.prototype) as CasEsignProvider, {
  getSignLinkStatus: vi.fn(),
  requestStatus: vi.fn(),
});
vi.mock('@/lib/cas/getCasProvider', () => ({ getCasProvider: () => cas }));
const fake = cas as unknown as Record<string, unknown>;

const { POST } = await import('./route');

const TOKEN = '3f9c2a7e5b1d4c8a9e0f6b2d7a1c5e3f9b8d4a6c2e7f1b5d3a9c8e0f4b6d2a7e';
const CCCD = '001099012345';
const STATUS: SignLinkStatus = {
  mode: 'SIGN',
  signRequestId: 'wf-uuid-2',
  parentSignRequestId: 'KSQ-PARENT-1',
  documentName: 'Hop dong lao dong',
  business: { name: 'CTY A', taxCode: '0312345678' },
  step: {
    order: 2,
    totalSteps: 3,
    role: 'Worker',
    signer: '001******345',
    status: 'ACTIVE',
    linkExpiresAt: '2026-12-17T03:00:00.000Z',
    orgIdSigned: null,
    signatureFields: [
      { page: 1, xRatio: 0.05, yRatio: 0.8, widthRatio: 0.4, heightRatio: 0.08, fieldType: 'SIGNATURE' },
    ],
  },
  workflowStatus: 'RUNNING',
  remoteSign: {
    status: 'NOT_SENT',
    sentAt: null,
    expiresAt: null,
    errorCode: null,
    sendCount: 0,
    maxSends: 5,
    canSend: true,
  },
};

let ip = 0;
const post = (body: unknown) =>
  POST(
    new Request('http://127.0.0.1:3000/api/sign/link', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.7.${Math.floor(++ip / 250)}.${ip % 250}` },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
const casError = (status: number, errorCode: string, casMessage?: string) =>
  new CasESignError(`CasESign /esign/request-status failed: ${status} ${errorCode}`, { status, errorCode, casMessage });
const read = async (response: Response) => ({ status: response.status, body: await response.json() });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('POST /api/sign/link', () => {
  it('returns the link status without the parent request id, attaching sanitized workflowSteps when available', async () => {
    fake.getSignLinkStatus = vi.fn(async () => STATUS);
    fake.requestStatus = vi.fn(async () => ({
      state: 'PENDING',
      workflow: {
        kind: 'BUSINESS',
        status: 'RUNNING',
        currentStep: 2,
        totalSteps: 2,
        creditsUsed: 1,
        business: null,
        confirmedAt: null,
        stopReason: null,
        canRefreshQr: false,
        canCancel: true,
        canUnlockLink: false,
        canNewLink: false,
        steps: [
          {
            order: 1,
            role: 'Công ty',
            method: 'CASID_ORG',
            status: 'SIGNED',
            signer: null,
            email: 'boss@example.com',
            signedAt: '2026-12-14T10:00:00Z',
            orgIdSigned: 'kysoqr.com#STEP1',
            rejectReason: null,
            locked: false,
            linkExpiresAt: null,
            notifyChannel: 'CAS_ID',
            remoteSign: null,
          },
        ],
      },
    }));
    const res = await post({ linkToken: TOKEN, identificationNumber: '0010 9901 2345' });
    const { status, body } = await read(res);
    expect(status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(cas.getSignLinkStatus).toHaveBeenCalledWith(TOKEN, CCCD);
    expect(cas.requestStatus).toHaveBeenCalledWith('KSQ-PARENT-1');
    expect(body).not.toHaveProperty('parentSignRequestId');
    expect(body).toMatchObject({
      mode: 'SIGN',
      signRequestId: 'wf-uuid-2',
      step: { order: 2, totalSteps: 3 },
      workflowSteps: [
        {
          order: 1,
          role: 'Công ty',
          method: 'CASID_ORG',
          status: 'SIGNED',
          signer: null,
          signedAt: '2026-12-14T10:00:00Z',
          orgIdSigned: 'kysoqr.com#STEP1',
        },
      ],
    });
    expect(body.workflowSteps[0]).not.toHaveProperty('email');
  });

  it('still succeeds when fetching workflowSteps fails', async () => {
    fake.getSignLinkStatus = vi.fn(async () => STATUS);
    fake.requestStatus = vi.fn(async () => Promise.reject(new Error('network')));
    const res = await post({ linkToken: TOKEN, identificationNumber: '0010 9901 2345' });
    const { status, body } = await read(res);
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('parentSignRequestId');
    expect(body).not.toHaveProperty('workflowSteps');
  });

  it.each([
    ['not JSON', 'nope', 'INVALID_JSON'],
    ['a short token', { linkToken: 'abc', identificationNumber: CCCD }, 'INVALID_LINK_TOKEN'],
    ['a 9-digit ID', { linkToken: TOKEN, identificationNumber: '123456789' }, 'INVALID_IDENTIFICATION_NUMBER'],
  ])('400 for %s, CAS never called', async (_label, body, code) => {
    fake.getSignLinkStatus = vi.fn();
    const res = await read(await post(body));
    expect(res).toMatchObject({ status: 400, body: { error: code } });
    expect(cas.getSignLinkStatus).not.toHaveBeenCalled();
  });

  it.each([
    ['E_SIGN_SIGNER_MISMATCH', 400, 'SIGN_LINK_SIGNER_MISMATCH'],
    ['E_SIGN_LINK_LOCKED', 423, 'SIGN_LINK_LOCKED'],
    ['E_SIGN_LINK_EXPIRED', 410, 'SIGN_LINK_EXPIRED'],
    ['E_SIGN_LINK_INVALID', 404, 'SIGN_LINK_INVALID'],
  ])('%s → %i %s', async (casCode, status, code) => {
    fake.getSignLinkStatus = vi.fn(async () => Promise.reject(casError(400, casCode, 'Số CCCD không đúng. Còn 2 lần thử')));
    const res = await read(await post({ linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status, body: { error: code } });
    if (code === 'SIGN_LINK_SIGNER_MISMATCH') expect(res.body.message).toBe('Số CCCD không đúng. Còn 2 lần thử');
  });

  it('any other CAS failure → 502 CAS_LINK_STATUS_FAILED, CCCD never logged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fake.getSignLinkStatus = vi.fn(async () => Promise.reject(casError(500, 'BOOM')));
    const res = await read(await post({ linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 502, body: { error: 'CAS_LINK_STATUS_FAILED' } });
    expect(JSON.stringify(log.mock.calls)).not.toContain(CCCD);
  });
});
