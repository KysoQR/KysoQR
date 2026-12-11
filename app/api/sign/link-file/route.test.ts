import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CasESignError, CasEsignProvider } from '@/lib/cas/CasEsignProvider';

/**
 * POST /api/sign/link-file against a fake CAS that keeps CasEsignProvider's
 * real error classifiers: input checks, the PDF passthrough, and how CAS's
 * signing-link errors map to our codes.
 */

const cas = Object.assign(Object.create(CasEsignProvider.prototype) as CasEsignProvider, {
  downloadFileByLink: vi.fn(),
});
vi.mock('@/lib/cas/getCasProvider', () => ({ getCasProvider: () => cas }));
const fake = cas as unknown as Record<string, unknown>;

const { POST } = await import('./route');

const TOKEN = '3f9c2a7e5b1d4c8a9e0f6b2d7a1c5e3f9b8d4a6c2e7f1b5d3a9c8e0f4b6d2a7e';
const CCCD = '001099012345';
const PDF = new TextEncoder().encode('%PDF-1.4 test');

let ip = 0;
const post = (body: unknown) =>
  POST(
    new Request('http://127.0.0.1:3000/api/sign/link-file', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.8.${Math.floor(++ip / 250)}.${ip % 250}` },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
const casError = (status: number, errorCode: string, casMessage?: string) =>
  new CasESignError(`CasESign /esign/download-file failed: ${status} ${errorCode}`, { status, errorCode, casMessage });
const read = async (response: Response) => ({ status: response.status, body: await response.json() });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('POST /api/sign/link-file', () => {
  it('returns the PDF inline, CCCD forwarded without the grouping spaces', async () => {
    fake.downloadFileByLink = vi.fn(async () => ({ bytes: PDF, contentType: 'application/pdf' }));
    const res = await post({ linkToken: TOKEN, identificationNumber: '0010 9901 2345' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toMatch(/^inline/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
    expect(cas.downloadFileByLink).toHaveBeenCalledWith(TOKEN, CCCD);
  });

  it.each([
    ['not JSON', 'nope', 'INVALID_JSON'],
    ['no token', { identificationNumber: CCCD }, 'INVALID_LINK_TOKEN'],
    ['a short token', { linkToken: 'abc', identificationNumber: CCCD }, 'INVALID_LINK_TOKEN'],
    ['a dotted token', { linkToken: `${TOKEN.slice(0, 30)}.pdf`, identificationNumber: CCCD }, 'INVALID_LINK_TOKEN'],
    ['a 9-digit ID', { linkToken: TOKEN, identificationNumber: '123456789' }, 'INVALID_IDENTIFICATION_NUMBER'],
  ])('400 for %s, CAS never called', async (_label, body, code) => {
    fake.downloadFileByLink = vi.fn();
    const res = await read(await post(body));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(code);
    expect(cas.downloadFileByLink).not.toHaveBeenCalled();
  });

  it('wrong CCCD → 400 SIGN_LINK_SIGNER_MISMATCH carrying CAS\'s tries-left message', async () => {
    fake.downloadFileByLink = vi.fn(async () =>
      Promise.reject(casError(400, 'E_SIGN_SIGNER_MISMATCH', 'CCCD không khớp. Còn 2 lần thử.'))
    );
    const res = await read(await post({ linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 400, body: { error: 'SIGN_LINK_SIGNER_MISMATCH', message: 'CCCD không khớp. Còn 2 lần thử.' } });
  });

  it.each([
    ['E_SIGN_LINK_LOCKED', 423, 'SIGN_LINK_LOCKED'],
    ['E_SIGN_LINK_EXPIRED', 410, 'SIGN_LINK_EXPIRED'],
    ['E_SIGN_LINK_INVALID', 404, 'SIGN_LINK_INVALID'],
  ])('%s → %i %s', async (casCode, status, code) => {
    fake.downloadFileByLink = vi.fn(async () => Promise.reject(casError(400, casCode)));
    const res = await read(await post({ linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status, body: { error: code } });
  });

  it.each(['E_SIGN_FILE_NOT_FOUND', 'E_SIGN_STORAGE_UNAVAILABLE'])('%s → 503 SIGN_LINK_FILE_UNAVAILABLE', async (casCode) => {
    fake.downloadFileByLink = vi.fn(async () => Promise.reject(casError(500, casCode)));
    const res = await read(await post({ linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 503, body: { error: 'SIGN_LINK_FILE_UNAVAILABLE' } });
  });

  it('any other CAS failure → 502 CAS_LINK_FILE_FAILED', async () => {
    fake.downloadFileByLink = vi.fn(async () => Promise.reject(casError(500, 'BOOM')));
    const res = await read(await post({ linkToken: TOKEN, identificationNumber: CCCD }));
    expect(res).toMatchObject({ status: 502, body: { error: 'CAS_LINK_FILE_FAILED' } });
  });

  it('never logs the CCCD', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fake.downloadFileByLink = vi.fn(async () => Promise.reject(casError(500, 'BOOM')));
    await post({ linkToken: TOKEN, identificationNumber: CCCD });
    expect(JSON.stringify(log.mock.calls)).not.toContain(CCCD);
  });
});
