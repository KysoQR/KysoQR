import { describe, expect, it } from 'vitest';
import {
  cccdDigits,
  certSummary,
  defaultCertificate,
  formatCccd,
  formatCountdown,
  NO_CERT_RECHECK_MS,
  noCertWindowStart,
  formatVnd,
  httpsUrlOrNull,
  isCompleteCccd,
  linkStepEndedKey,
  linkStepError,
  linkStepPhase,
  maskCccd,
  parseCertSummary,
  previewCreditToken,
  remoteSignErrorKey,
  remoteSignOutcome,
  vneidErrorKey,
  type RemoteSignState,
  type VneidCertificate,
} from './client';

const remote = (patch: Partial<RemoteSignState>): RemoteSignState => ({
  provider: 'VNEID',
  status: 'WAITING_USER',
  sendCount: 1,
  maxSends: 3,
  canSend: false,
  sentAt: null,
  expiresAt: null,
  canResend: false,
  canCancel: true,
  nextSendCredits: null,
  errorCode: null,
  errorMessage: null,
  ...patch,
});

const cert = (credentialId: string, selectable: boolean): VneidCertificate => ({
  credentialId,
  serialNumber: '5401****0718',
  holderName: null,
  issuer: 'CMC CA',
  provider: null,
  validFrom: null,
  validTo: null,
  selectable,
});

describe('CCCD input', () => {
  it('keeps digits only, at most 12', () => {
    expect(cccdDigits('0012 3456-7890 99')).toBe('001234567890');
  });
  it('groups 4-4-4', () => {
    expect(formatCccd('001234567890')).toBe('0012 3456 7890');
    expect(formatCccd('00123')).toBe('0012 3');
    expect(formatCccd('0012')).toBe('0012');
  });
  it('needs exactly 12 digits', () => {
    expect(isCompleteCccd('001234567890')).toBe(true);
    expect(isCompleteCccd('123456789')).toBe(false);
  });
});

describe('formatting', () => {
  it('formats VND and countdowns', () => {
    expect(formatVnd(10000)).toBe('10.000đ');
    expect(formatCountdown(299)).toBe('4:59');
    expect(formatCountdown(-3)).toBe('0:00');
  });
});

describe('noCertWindowStart', () => {
  const t0 = 1_000_000;
  it('the first lookup opens the window', () => {
    expect(noCertWindowStart(null, t0)).toBe(t0);
  });
  it('a recheck inside the 5 minutes keeps the first lookup time', () => {
    expect(noCertWindowStart(t0, t0 + 60_000)).toBe(t0);
    expect(noCertWindowStart(t0, t0 + NO_CERT_RECHECK_MS - 1)).toBe(t0);
  });
  it('a lookup after the 5 minutes opens a new window', () => {
    expect(noCertWindowStart(t0, t0 + NO_CERT_RECHECK_MS)).toBe(t0 + NO_CERT_RECHECK_MS);
  });
});

describe('defaultCertificate', () => {
  it('picks the first selectable certificate', () => {
    expect(defaultCertificate([cert('a', false), cert('b', true), cert('c', true)])?.credentialId).toBe('b');
    expect(defaultCertificate([cert('a', false)])).toBeNull();
  });
});

describe('remoteSignOutcome', () => {
  it('waits while sending / waiting / processing', () => {
    for (const status of ['SENDING', 'WAITING_USER', 'PROCESSING', 'COMPLETED', 'CANCELLING']) {
      expect(remoteSignOutcome(remote({ status })).kind).toBe('waiting');
    }
    expect(remoteSignOutcome(null).kind).toBe('waiting');
  });
  it('offers a resend when expired and resendable', () => {
    expect(remoteSignOutcome(remote({ status: 'EXPIRED', canResend: true }))).toEqual({ kind: 'expired' });
    expect(remoteSignOutcome(remote({ status: 'EXPIRED', canResend: false }))).toEqual({
      kind: 'failed',
      status: 'EXPIRED',
    });
  });
  it('maps the end states', () => {
    expect(remoteSignOutcome(remote({ status: 'REJECTED' }))).toEqual({ kind: 'failed', status: 'REJECTED' });
    expect(remoteSignOutcome(remote({ status: 'FAILED', errorCode: 'ESIGN_VNEID_REJECTED' }))).toEqual({
      kind: 'failed',
      status: 'REJECTED',
    });
    expect(remoteSignOutcome(remote({ status: 'FAILED', errorCode: 'ESIGN_VNEID_EXPIRED' }))).toEqual({
      kind: 'failed',
      status: 'EXPIRED',
    });
    expect(remoteSignOutcome(remote({ status: 'CANCELLED' }))).toEqual({ kind: 'failed', status: 'FAILED' });
  });
});

describe('remoteSignErrorKey', () => {
  it('has a message for each documented code only', () => {
    expect(remoteSignErrorKey('VNEID_CERT_NOT_ACTIVATED')).toBe('vneid.errors.VNEID_CERT_NOT_ACTIVATED');
    expect(remoteSignErrorKey('SOMETHING_NEW')).toBeNull();
    expect(remoteSignErrorKey(null)).toBeNull();
  });
});

describe('certificate summary', () => {
  it('drops the session-only credentialId and round-trips through JSON', () => {
    const summary = certSummary(cert('cred-1', true));
    expect(summary).not.toHaveProperty('credentialId');
    expect(parseCertSummary(JSON.stringify(summary))).toEqual(summary);
  });

  it('is null when missing or garbled', () => {
    expect(parseCertSummary(null)).toBeNull();
    expect(parseCertSummary('{oops')).toBeNull();
    expect(parseCertSummary('{"holderName":"A"}')).toBeNull();
  });
});

describe('httpsUrlOrNull', () => {
  it('keeps absolute https URLs only', () => {
    expect(httpsUrlOrNull('https://pay.payos.vn/web/abc')).toBe('https://pay.payos.vn/web/abc');
    expect(httpsUrlOrNull('http://pay.payos.vn/web/abc')).toBeNull();
    expect(httpsUrlOrNull('javascript:alert(1)')).toBeNull();
    expect(httpsUrlOrNull('/relative')).toBeNull();
    expect(httpsUrlOrNull(null)).toBeNull();
  });
});

describe('maskCccd', () => {
  it('hides the middle 4 digits', () => {
    expect(maskCccd('001234567890')).toBe('001******890');
    expect(maskCccd('123')).toBe('');
  });
});

describe('previewCreditToken', () => {
  it('shows only a leading prefix followed by bullets', () => {
    expect(previewCreditToken('')).toBe('');
    expect(previewCreditToken('abc')).toBe('a••••');
    expect(previewCreditToken('tok-ord-1')).toBe('tok-••••');
    expect(previewCreditToken('tok-079099000678')).toBe('tok-0790••••');
    expect(previewCreditToken('vneid_ct_1234567890abcdef')).toBe('vneid_ct_123••••');
  });
});

describe('linkStepPhase', () => {
  it.each([
    [null, 'idle'],
    [{ status: 'NOT_SENT', canSend: true }, 'idle'],
    [{ status: 'SENDING' }, 'sending'],
    [{ status: 'WAITING_USER' }, 'waiting'],
    [{ status: 'SOMETHING_NEW' }, 'waiting'],
    [{ status: 'PROCESSING' }, 'processing'],
    [{ status: 'COMPLETED' }, 'signed'],
    [{ status: 'CANCELLED' }, 'cancelled'],
    [{ status: 'EXPIRED', canSend: true }, 'retry'],
    [{ status: 'REJECTED', canSend: true }, 'retry'],
    [{ status: 'FAILED', canSend: false }, 'ended'],
  ] as const)('%j → %s', (remoteSign, phase) => {
    expect(linkStepPhase(remoteSign)).toBe(phase);
  });
});

describe('linkStepError', () => {
  it('names why the last send ended -- from CAS, never guessed', () => {
    const key = (rs: Parameters<typeof linkStepError>[0]) => linkStepError(rs).key;
    expect(key({ status: 'REJECTED' })).toBe('signLink.sign.rejected');
    expect(key({ status: 'EXPIRED' })).toBe('signLink.sign.expired');
    expect(key({ status: 'FAILED', errorCode: 'ESIGN_VNEID_EXPIRED' })).toBe('signLink.sign.expired');
    expect(key({ status: 'FAILED', errorCode: 'VNEID_CERT_INVALID' })).toBe('vneid.errors.VNEID_CERT_INVALID');
    expect(key({ status: 'FAILED', errorCode: 'VNEID_PROVIDER_FAILED' })).toBe('vneid.errors.VNEID_PROVIDER_FAILED');
    // A code without a step message of its own (credit refunds don't apply to a step): shown as is.
    expect(linkStepError({ status: 'FAILED', errorCode: 'ESIGN_EMBED_FAILED' })).toEqual({
      key: 'signLink.sign.failedCode',
      values: { code: 'ESIGN_EMBED_FAILED' },
    });
    expect(key({ status: 'FAILED' })).toBe('signLink.sign.failed');
  });

  it('"all sends used" only when the counts say so', () => {
    expect(linkStepEndedKey({ status: 'FAILED', sendCount: 5, maxSends: 5 })).toBe('signLink.sign.ended');
    expect(linkStepEndedKey({ status: 'FAILED', sendCount: 1, maxSends: 5 })).toBe('signLink.sign.cannotResend');
    expect(linkStepEndedKey({ status: 'FAILED' })).toBe('signLink.sign.cannotResend');
  });
});

describe('vneidErrorKey (step sends)', () => {
  it('vneidErrorKey knows the VNEID_STEP send errors', () => {
    expect(vneidErrorKey('VNEID_SEND_LIMIT')).toBe('vneid.errors.sendLimit');
    expect(vneidErrorKey('ACTION_NOT_ALLOWED')).toBe('vneid.errors.actionNotAllowed');
  });

  it('vneidErrorKey knows credit access token errors', () => {
    expect(vneidErrorKey('VNEID_CREDIT_ACCESS_DENIED')).toBe('vneid.errors.creditAccessDenied');
    expect(vneidErrorKey('INVALID_CREDIT_ACCESS_TOKEN')).toBe('vneid.errors.invalidCreditToken');
  });
});
