import forge from 'node-forge';
import { describe, expect, it } from 'vitest';
import type { TrustStore } from '../trustStore/TrustStore';
import {
  buildSelfSignedSigner,
  buildSignedContract,
  CONTRACT,
  cosign,
  OBJECT_STREAM_NUM,
  repackObjectStream,
  streamBody,
  widgetBody,
} from './pdfRevision/testPdfBuilder';
import { verifyPdfSignaturesDetailed } from './verifyPdfSignatures';

/**
 * A later signer who changes what an earlier signer signed, then signs the
 * result with a perfectly valid, trusted certificate. The earlier signature
 * still matches its own bytes, but the document on screen is no longer the
 * one its signer agreed to.
 */
const partyA = buildSelfSignedSigner('Party A');
const partyB = buildSelfSignedSigner('Party B');
const roots = [partyA, partyB].map(({ cert }) => forge.pki.certificateToPem(cert).trim());
const trustStore: TrustStore = {
  isConfigured: () => true,
  isTrustedRoot: (pem) => roots.includes(pem.trim()),
  getTrustedRootPems: () => roots,
};

const verify = (pdf: Buffer) => verifyPdfSignaturesDetailed(pdf, trustStore);
const signedByA = buildSignedContract(partyA);

describe('verifyPdfSignatures — valid later signatures', () => {
  it('keeps the first signature intact when the second signer only signs', async () => {
    const [first, second] = await verify(cosign(signedByA, 1, partyB));

    expect(first!.result).toMatchObject({
      status: 'SIGNED_VALID',
      contentIntact: true,
      changesAfterSigning: 'SIGNATURES_ONLY',
    });
    expect(second!.result).toMatchObject({ status: 'SIGNED_VALID', contentIntact: true });
    expect(second!.result.changesAfterSigning).toBeUndefined();
    expect(second!.result.laterSignatureBoxes).toBeUndefined();
  });

  it('lists the boxes added later, so a reader can check what they cover', async () => {
    const [first] = await verify(cosign(signedByA, 1, partyB));

    expect(first!.result.laterSignatureBoxes).toHaveLength(1);
    const [box] = first!.result.laterSignatureBoxes!;
    expect(box).toMatchObject({ signaturePosition: 2, page: 1 });
    // Rect [65 100 245 180] on a 600x800 page, measured from the top.
    expect(box!.xRatio).toBeCloseTo(65 / 600);
    expect(box!.yRatio).toBeCloseTo(620 / 800);
    expect(box!.widthRatio).toBeCloseTo(0.3);
    expect(box!.heightRatio).toBeCloseTo(0.1);
  });

  it('flags the first signature when the second signer replaced the page content', async () => {
    const [first, second] = await verify(
      cosign(signedByA, 1, partyB, { 4: CONTRACT.text('900.000.000.000') })
    );

    expect(first!.result).toMatchObject({
      status: 'CONTENT_DIGEST_MISMATCH',
      contentIntact: false,
      changesAfterSigning: 'CONTENT_CHANGED',
    });
    expect(first!.detail).toMatchObject({ reason: 'CONTENT_CHANGED_BY_LATER_REVISION' });
    expect(second!.result).toMatchObject({ status: 'SIGNED_VALID', contentIntact: true });
  });

  it('flags the first signature when the second signer replaced a whole object stream', async () => {
    const packed = buildSignedContract(partyA, {}, { xref: 'stream' });
    const [first, second] = await verify(
      cosign(packed, 1, partyB, {
        [OBJECT_STREAM_NUM]: repackObjectStream(packed, {
          13: CONTRACT.page('', { contents: '40 0 R' }),
        }),
        40: CONTRACT.text('900.000.000.000'),
      })
    );

    expect(first!.result).toMatchObject({
      status: 'CONTENT_DIGEST_MISMATCH',
      contentIntact: false,
      changesAfterSigning: 'CONTENT_CHANGED',
    });
    expect(second!.result.status).toBe('SIGNED_VALID');
  });

  it('flags the first signature when the second signer covered the page with an annotation', async () => {
    const [first] = await verify(
      cosign(signedByA, 1, partyB, {
        3: CONTRACT.page('8 0 R 20 0 R 22 0 R 40 0 R'),
        40: '<< /Type /Annot /Subtype /Stamp /F 4 /Rect [50 690 560 725] /AP << /N 41 0 R >> >>',
        41: streamBody('1 g 0 0 510 35 re f', '/Type /XObject /Subtype /Form /BBox [0 0 510 35]'),
      })
    );

    expect(first!.result.changesAfterSigning).toBe('CONTENT_CHANGED');
    expect(first!.result.contentIntact).toBe(false);
  });

  it('flags every signature made before the change and none made after it', async () => {
    const two = cosign(signedByA, 1, partyB);
    const three = cosign(two, 2, partyB, { 4: CONTRACT.text('900.000.000.000') });
    const results = (await verify(cosign(three, 3, partyA))).map((entry) => entry.result);

    expect(results.map((r) => r.status)).toEqual([
      'CONTENT_DIGEST_MISMATCH',
      'CONTENT_DIGEST_MISMATCH',
      'SIGNED_VALID',
      'SIGNED_VALID',
    ]);
    expect(results.map((r) => r.changesAfterSigning)).toEqual([
      'CONTENT_CHANGED',
      'CONTENT_CHANGED',
      'SIGNATURES_ONLY',
      undefined,
    ]);
    expect(results[2]!.laterSignatureBoxes!.map((box) => box.signaturePosition)).toEqual([4]);
  });

  it('collects the boxes of every later signature', async () => {
    const pdf = cosign(cosign(signedByA, 1, partyB), 2, partyA);
    const results = (await verify(pdf)).map((entry) => entry.result);

    expect(results.map((r) => r.status)).toEqual(Array(3).fill('SIGNED_VALID'));
    expect(results[0]!.laterSignatureBoxes!.map((box) => box.signaturePosition)).toEqual([2, 3]);
    expect(results[1]!.laterSignatureBoxes!.map((box) => box.signaturePosition)).toEqual([3]);
  });

  it('leaves the box list out when the later signature is invisible', async () => {
    const [first] = await verify(
      cosign(signedByA, 1, partyB, { 22: widgetBody(1, { rect: '0 0 0 0' }) })
    );

    expect(first!.result.changesAfterSigning).toBe('SIGNATURES_ONLY');
    expect(first!.result.laterSignatureBoxes).toBeUndefined();
  });

  it('does not vouch for the first signature when the later revision cannot be read', async () => {
    const [first, second] = await verify(
      cosign(signedByA, 1, partyB, {}, { trailer: '/Encrypt << /Filter /Standard >>' })
    );

    expect(first!.result).toMatchObject({
      status: 'CONTENT_DIGEST_MISMATCH',
      contentIntact: false,
      changesAfterSigning: 'UNDETERMINED',
    });
    expect(first!.detail).toMatchObject({ reason: 'LATER_REVISION_NOT_UNDERSTOOD' });
    expect(second!.result.status).toBe('SIGNED_VALID');
  });
});
