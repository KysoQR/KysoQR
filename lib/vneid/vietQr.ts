/**
 * Reads the transfer note out of a VietQR payload (EMVCo TLV: 2-digit tag,
 * 2-digit length, value). The note sits in tag 62 (additional data), sub-tag
 * 08 (purpose of transaction) -- the text the bank app pre-fills, e.g.
 * "Luot ky 0123456789ABCDEF" (Vietnamese for "signing credits" + an order
 * code). CAS sends the payload but not the note on its own.
 */
function readTlv(payload: string): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  while (i + 4 <= payload.length) {
    const tag = payload.slice(i, i + 2);
    const len = Number(payload.slice(i + 2, i + 4));
    if (!/^\d{2}$/.test(tag) || !Number.isInteger(len) || i + 4 + len > payload.length) break;
    out.set(tag, payload.slice(i + 4, i + 4 + len));
    i += 4 + len;
  }
  return out;
}

/** The transfer note of a VietQR payload, or null when it carries none. */
export function vietQrNote(payload: string | null | undefined): string | null {
  if (!payload) return null;
  const additional = readTlv(payload).get('62');
  if (!additional) return null;
  const note = readTlv(additional).get('08')?.trim();
  return note ? note : null;
}
