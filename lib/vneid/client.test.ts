import { describe, expect, it } from 'vitest';
import {
  cccdDigits,
  defaultCertificate,
  formatCccd,
  formatCountdown,
  formatVnd,
  isCompleteCccd,
  maskCccd,
  remoteSignErrorKey,
  remoteSignOutcome,
  type RemoteSignState,
  type VneidCertificate,
} from './client';

const remote = (patch: Partial<RemoteSignState>): RemoteSignState => ({
  provider: 'VNEID',
  status: 'WAITING_USER',
  sendCount: 1,
  maxSends: 3,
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

describe('maskCccd', () => {
  it('hides the middle 4 digits', () => {
    expect(maskCccd('001234567890')).toBe('0012 **** 7890');
    expect(maskCccd('123')).toBe('');
  });
});
