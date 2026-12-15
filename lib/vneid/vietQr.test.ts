import { describe, expect, it } from 'vitest';
import { vietQrNote } from './vietQr';

const tlv = (tag: string, value: string) => `${tag}${String(value.length).padStart(2, '0')}${value}`;

describe('vietQrNote', () => {
  it('reads tag 62 / sub-tag 08', () => {
    const payload =
      tlv('00', '01') +
      tlv('01', '12') +
      tlv('38', tlv('00', 'A000000727') + tlv('01', tlv('00', '970422') + tlv('01', 'VQRQ0000TEST'))) +
      tlv('53', '704') +
      tlv('54', '2000') +
      tlv('58', 'VN') +
      tlv('62', tlv('08', 'Luot ky 0123456789ABCDEF')) +
      tlv('63', 'ABCD');
    expect(vietQrNote(payload)).toBe('Luot ky 0123456789ABCDEF');
  });

  it('null without a note, an empty or a broken payload', () => {
    expect(vietQrNote(tlv('00', '01') + tlv('54', '2000'))).toBeNull();
    expect(vietQrNote(tlv('62', tlv('05', 'REF')))).toBeNull();
    expect(vietQrNote(null)).toBeNull();
    expect(vietQrNote('')).toBeNull();
    expect(vietQrNote('0002')).toBeNull();
  });
});
