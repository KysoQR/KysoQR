import forge from 'node-forge';
import { describe, expect, it } from 'vitest';
import type { TrustStore } from '../trustStore/TrustStore';
import { buildSignedContract, cosign } from './pdfRevision/testPdfBuilder';
import {
  MAX_SIGNATURES_PER_PDF,
  TooManySignaturesError,
  verifyPdfSignatures,
  verifyPdfSignaturesDetailed,
} from './verifyPdfSignatures';

/**
 * Builds small but structurally real signed PDFs (signature dictionaries with
 * a /ByteRange that excludes their own /Contents, as a signer would write
 * them) to exercise document-level behaviour: several signatures per file,
 * incremental revisions and unsupported SubFilters.
 */

const CONTENTS_HEX_LENGTH = 8192;
const RANGE_PLACEHOLDER = '[0000000000 0000000000 0000000000 0000000000]';

function buildSelfSignedCert(commonName = 'PDF Test Signer') {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date('2024-01-01T00:00:00Z');
  cert.validity.notAfter = new Date('2030-01-01T00:00:00Z');
  const attrs = [{ name: 'commonName', value: commonName }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert, privateKey: keys.privateKey };
}

function signatureObject(objectNumber: number, subFilter: string): string {
  return (
    `${objectNumber} 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /${subFilter} ` +
    `/ByteRange ${RANGE_PLACEHOLDER} /Contents <${'0'.repeat(CONTENTS_HEX_LENGTH)}> >>\nendobj\n`
  );
}

/** Fills in the /ByteRange of the signature dictionary that starts at
 * `objectOffset` so it covers the whole buffer except that dictionary's own
 * /Contents hex string; returns the covered range. */
function fillByteRange(pdf: Buffer, objectOffset: number): [number, number, number, number] {
  const contentsOpen = pdf.indexOf('<', pdf.indexOf('/Contents', objectOffset));
  const contentsClose = pdf.indexOf('>', contentsOpen) + 1;
  const range: [number, number, number, number] = [
    0,
    contentsOpen,
    contentsClose,
    pdf.length - contentsClose,
  ];
  const rangeText = `[${range.map((n) => String(n).padStart(10, '0')).join(' ')}]`;
  pdf.write(rangeText, pdf.indexOf(RANGE_PLACEHOLDER, objectOffset), 'latin1');
  return range;
}

function writeContents(pdf: Buffer, objectOffset: number, der: Buffer): void {
  const contentsOpen = pdf.indexOf('<', pdf.indexOf('/Contents', objectOffset));
  pdf.write(der.toString('hex'), contentsOpen + 1, 'latin1');
}

function signDetached(
  signedBytes: Buffer,
  cert: forge.pki.Certificate,
  privateKey: forge.pki.rsa.PrivateKey
): Buffer {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p7 = forge.pkcs7.createSignedData() as any;
  p7.content = forge.util.createBuffer(signedBytes.toString('binary'));
  p7.addCertificate(cert);
  p7.addSigner({
    key: privateKey,
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() },
    ],
  });
  p7.sign({ detached: true });
  return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
}

/**
 * Revision 1: a normal RSA signature (adbe.pkcs7.detached).
 * Revision 2 (incremental update): a PAdES-LTA document timestamp
 * (ETSI.RFC3161) covering the whole file, as signing tools append it.
 */
function buildPdfWithDocumentTimestamp(cert: forge.pki.Certificate, privateKey: forge.pki.rsa.PrivateKey) {
  const header = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n';
  const revision1 = Buffer.from(`${header}${signatureObject(2, 'adbe.pkcs7.detached')}%%EOF\n`, 'latin1');
  const sig1Offset = header.length;
  const [a, b, c, d] = fillByteRange(revision1, sig1Offset);
  const signed = Buffer.concat([revision1.subarray(a, a + b), revision1.subarray(c, c + d)]);
  writeContents(revision1, sig1Offset, signDetached(signed, cert, privateKey));

  const revision2 = Buffer.from(`${signatureObject(3, 'ETSI.RFC3161')}%%EOF\n`, 'latin1');
  const pdf = Buffer.concat([revision1, revision2]);
  fillByteRange(pdf, revision1.length);
  // The timestamp token itself is never parsed (unsupported SubFilter).
  writeContents(pdf, revision1.length, Buffer.from('3003020100', 'hex'));
  return pdf;
}

/** `count` incremental revisions, each adding one ordinary signature that
 * covers the whole file as it was at that point -- like signing the same
 * document over and over with "Tiếp tục ký". */
function buildPdfWithSequentialSignatures(
  count: number,
  cert: forge.pki.Certificate,
  privateKey: forge.pki.rsa.PrivateKey
): Buffer {
  let pdf = buildSignedContract({ cert, privateKey });
  for (let i = 1; i < count; i += 1) pdf = cosign(pdf, i, { cert, privateKey });
  return pdf;
}

function appendSignedRevision(
  prefix: Buffer,
  objectNumber: number,
  cert: forge.pki.Certificate,
  privateKey: forge.pki.rsa.PrivateKey,
  options: { corruptSignature?: boolean; rangeOverride?: [number, number, number, number] } = {}
): Buffer {
  const pdf = Buffer.concat([
    prefix,
    Buffer.from(`${signatureObject(objectNumber, 'adbe.pkcs7.detached')}%%EOF\n`, 'latin1'),
  ]);
  const offset = prefix.length;
  let range: [number, number, number, number];
  if (options.rangeOverride) {
    range = options.rangeOverride;
    const rangeText = `[${range.map((n) => String(n).padStart(10, '0')).join(' ')}]`;
    pdf.write(rangeText, pdf.indexOf(RANGE_PLACEHOLDER, offset), 'latin1');
  } else {
    range = fillByteRange(pdf, offset);
  }
  const [a, b, c, d] = range;
  const signed = Buffer.concat([pdf.subarray(a, a + b), pdf.subarray(c, c + d)]);
  const der = signDetached(signed, cert, privateKey);
  if (options.corruptSignature) {
    der[der.length - 10] = (der[der.length - 10] ?? 0) ^ 0xff;
  }
  writeContents(pdf, offset, der);
  return pdf;
}

describe('verifyPdfSignatures — many signatures in one file', () => {
  const { cert, privateKey } = buildSelfSignedCert();
  const certPem = forge.pki.certificateToPem(cert);
  const trustStore: TrustStore = {
    isConfigured: () => true,
    isTrustedRoot: (pem) => pem.trim() === certPem.trim(),
    getTrustedRootPems: () => [certPem],
  };

  it('verifies every one of 12 valid signatures, in file order', async () => {
    const results = await verifyPdfSignatures(
      buildPdfWithSequentialSignatures(12, cert, privateKey),
      trustStore
    );

    expect(results).toHaveLength(12);
    expect(results.map((r) => r.status)).toEqual(Array(12).fill('SIGNED_VALID'));
    expect(results.map((r) => r.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it(`refuses a file with more than ${MAX_SIGNATURES_PER_PDF} signatures as a whole`, async () => {
    await expect(
      verifyPdfSignatures(
        buildPdfWithSequentialSignatures(MAX_SIGNATURES_PER_PDF + 1, cert, privateKey),
        trustStore
      )
    ).rejects.toBeInstanceOf(TooManySignaturesError);
  });

  it('refuses too many signatures before decoding any of them', async () => {
    // 20 bytes of upload per entry, each of which would copy the 4MB /Contents.
    const pdf = Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Type /Sig /SubFilter /adbe.pkcs7.detached /Contents <3080${'00'.repeat(4_000_000)}>\n` +
        `${'/ByteRange [0 1 2 3]\n'.repeat(400)}>>\nendobj\n%%EOF\n`,
      'latin1'
    );
    const before = process.memoryUsage().arrayBuffers;
    const started = Date.now();
    await expect(verifyPdfSignatures(pdf, trustStore)).rejects.toMatchObject({ count: 400 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(50_000_000);
  });

  it('refuses several /ByteRange entries that share one /Contents', async () => {
    const pdf = Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Type /Sig /SubFilter /adbe.pkcs7.detached /Contents <3080${'00'.repeat(64)}>\n` +
        `${'/ByteRange [0 1 2 3]\n'.repeat(MAX_SIGNATURES_PER_PDF)}>>\nendobj\n%%EOF\n`,
      'latin1'
    );
    const detailed = await verifyPdfSignaturesDetailed(pdf, trustStore);
    expect(detailed).toHaveLength(1);
    expect(detailed[0]!.result.status).toBe('SIGNATURE_INVALID');
    expect(detailed[0]!.detail?.reason).toBe('MALFORMED_SIGNATURE_DICTIONARY');
  });

  it('flags ALL signatures when bytes are appended after the newest signature', async () => {
    const pdf = Buffer.concat([
      buildPdfWithSequentialSignatures(12, cert, privateKey),
      Buffer.from('99 0 obj\n<< /Injected true >>\nendobj\n', 'latin1'),
    ]);
    const detailed = await verifyPdfSignaturesDetailed(pdf, trustStore);

    expect(detailed).toHaveLength(12);
    expect(detailed.every((entry) => entry.result.status === 'CONTENT_DIGEST_MISMATCH')).toBe(true);
    expect(detailed.every((entry) => entry.result.contentIntact === false)).toBe(true);
    expect(detailed.every((entry) => entry.detail?.reason === 'BYTES_AFTER_LAST_SIGNATURE')).toBe(true);
  });
});

describe('verifyPdfSignatures — unsupported SubFilters', () => {
  const { cert, privateKey } = buildSelfSignedCert();
  const certPem = forge.pki.certificateToPem(cert);
  const trustStore: TrustStore = {
    isConfigured: () => true,
    isTrustedRoot: (pem) => pem.trim() === certPem.trim(),
    getTrustedRootPems: () => [certPem],
  };

  it('does not treat an unverified ETSI.RFC3161 document timestamp as vouching for whole-file integrity', async () => {
    const detailed = await verifyPdfSignaturesDetailed(
      buildPdfWithDocumentTimestamp(cert, privateKey),
      trustStore
    );

    expect(detailed).toHaveLength(2);
    expect(detailed[0]!.result.status).toBe('CONTENT_DIGEST_MISMATCH');
    expect(detailed[0]!.result.contentIntact).toBe(false);
    expect(detailed[0]!.detail).toMatchObject({
      reason: 'UNVERIFIED_SUBSEQUENT_REVISION',
      unverifiedSubsequentStatus: 'UNSUPPORTED_SUBFILTER',
    });
    expect(detailed[1]!.result.status).toBe('UNSUPPORTED_SUBFILTER');
    expect(detailed[1]!.result.message).toMatch(/Document timestamp/);
  });

  it('blocks shadow attack where tampered content is followed by a dummy ETSI.RFC3161 covering EOF', async () => {
    const header = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Amount (100M) >>\nendobj\n', 'latin1');
    const rev1 = appendSignedRevision(header, 2, cert, privateKey);
    const tampered = Buffer.concat([rev1, Buffer.from('99 0 obj\n<< /Tampered (1B) >>\nendobj\n', 'latin1')]);
    const pdf = Buffer.concat([tampered, Buffer.from(`${signatureObject(3, 'ETSI.RFC3161')}%%EOF\n`, 'latin1')]);
    fillByteRange(pdf, tampered.length);
    writeContents(pdf, tampered.length, Buffer.from('3003020100', 'hex'));

    const detailed = await verifyPdfSignaturesDetailed(pdf, trustStore);

    expect(detailed).toHaveLength(2);
    expect(detailed[0]!.result.status).toBe('CONTENT_DIGEST_MISMATCH');
    expect(detailed[0]!.result.contentIntact).toBe(false);
    expect(detailed[0]!.detail).toMatchObject({
      reason: 'UNVERIFIED_SUBSEQUENT_REVISION',
      unverifiedSubsequentStatus: 'UNSUPPORTED_SUBFILTER',
    });
    expect(detailed[1]!.result.status).toBe('UNSUPPORTED_SUBFILTER');
  });

  it('keeps the shadow-attack guard when bytes are appended after an unsupported last entry', async () => {
    const pdf = Buffer.concat([
      buildPdfWithDocumentTimestamp(cert, privateKey),
      Buffer.from('4 0 obj\n<< /Injected true >>\nendobj\n', 'latin1'),
    ]);
    const detailed = await verifyPdfSignaturesDetailed(pdf, trustStore);

    expect(detailed[0]!.result.status).toBe('CONTENT_DIGEST_MISMATCH');
    expect(detailed[0]!.result.contentIntact).toBe(false);
    expect(detailed[0]!.detail?.reason).toBe('BYTES_AFTER_LAST_SIGNATURE');
    expect(detailed[1]!.result.status).toBe('UNSUPPORTED_SUBFILTER');
  });
});

describe('verifyPdfSignatures — shadow attack & byte-range coverage guards', () => {
  const trusted = buildSelfSignedCert('Trusted Test Signer');
  const rogue = buildSelfSignedCert('Rogue Test Signer');
  const trustedPem = forge.pki.certificateToPem(trusted.cert);
  const trustStore: TrustStore = {
    isConfigured: () => true,
    isTrustedRoot: (pem) => pem.trim() === trustedPem.trim(),
    getTrustedRootPems: () => [trustedPem],
  };

  it('flags S1 when followed by tampered update and a SIGNATURE_INVALID S2 covering EOF', async () => {
    const header = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Amount (100M) >>\nendobj\n', 'latin1');
    const rev1 = appendSignedRevision(header, 2, trusted.cert, trusted.privateKey);
    const tampered = Buffer.concat([rev1, Buffer.from('99 0 obj\n<< /Tampered (1B) >>\nendobj\n', 'latin1')]);
    const pdf = appendSignedRevision(tampered, 3, trusted.cert, trusted.privateKey, {
      corruptSignature: true,
    });

    const detailed = await verifyPdfSignaturesDetailed(pdf, trustStore);

    expect(detailed).toHaveLength(2);
    expect(detailed[0]!.result.status).toBe('CONTENT_DIGEST_MISMATCH');
    expect(detailed[0]!.result.contentIntact).toBe(false);
    expect(detailed[0]!.detail).toMatchObject({
      reason: 'UNVERIFIED_SUBSEQUENT_REVISION',
      unverifiedSubsequentStatus: 'SIGNATURE_INVALID',
    });
    expect(detailed[1]!.result.status).toBe('SIGNATURE_INVALID');
  });

  it('flags S1 when followed by tampered update and a ROOT_NOT_TRUSTED S2 covering EOF', async () => {
    const header = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Amount (100M) >>\nendobj\n', 'latin1');
    const rev1 = appendSignedRevision(header, 2, trusted.cert, trusted.privateKey);
    const tampered = Buffer.concat([rev1, Buffer.from('99 0 obj\n<< /Tampered (1B) >>\nendobj\n', 'latin1')]);
    const pdf = appendSignedRevision(tampered, 3, rogue.cert, rogue.privateKey);

    const detailed = await verifyPdfSignaturesDetailed(pdf, trustStore);

    expect(detailed).toHaveLength(2);
    expect(detailed[0]!.result.status).toBe('CONTENT_DIGEST_MISMATCH');
    expect(detailed[0]!.result.contentIntact).toBe(false);
    expect(detailed[0]!.detail).toMatchObject({
      reason: 'UNVERIFIED_SUBSEQUENT_REVISION',
      unverifiedSubsequentStatus: 'ROOT_NOT_TRUSTED',
    });
    expect(detailed[1]!.result.status).toBe('ROOT_NOT_TRUSTED');
    expect(detailed[1]!.result.contentIntact).toBe(true);
  });

  it('preserves ROOT_NOT_TRUSTED with contentIntact: true for a single untrusted signature covering EOF', async () => {
    const header = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1');
    const pdf = appendSignedRevision(header, 2, rogue.cert, rogue.privateKey);

    const detailed = await verifyPdfSignaturesDetailed(pdf, trustStore);

    expect(detailed).toHaveLength(1);
    expect(detailed[0]!.result.status).toBe('ROOT_NOT_TRUSTED');
    expect(detailed[0]!.result.contentIntact).toBe(true);
  });

  it('rejects a ByteRange with a > 0 (skipped leading bytes)', async () => {
    const header = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Fake true >>\nendobj\n', 'latin1');
    const base = Buffer.concat([
      header,
      Buffer.from(`${signatureObject(2, 'adbe.pkcs7.detached')}%%EOF\n`, 'latin1'),
    ]);
    const contentsOpen = base.indexOf('<', base.indexOf('/Contents', header.length));
    const contentsClose = base.indexOf('>', contentsOpen) + 1;
    const skip = 8;
    const pdf = appendSignedRevision(header, 2, trusted.cert, trusted.privateKey, {
      rangeOverride: [skip, contentsOpen - skip, contentsClose, base.length - contentsClose],
    });

    const detailed = await verifyPdfSignaturesDetailed(pdf, trustStore);

    expect(detailed).toHaveLength(1);
    expect(detailed[0]!.result.status).toBe('CONTENT_DIGEST_MISMATCH');
    expect(detailed[0]!.result.contentIntact).toBe(false);
    expect(detailed[0]!.detail?.reason).toBe('INVALID_BYTE_RANGE_GEOMETRY');
  });

  it('rejects a ByteRange whose excluded gap is wider than /Contents', async () => {
    const header = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1');
    const base = Buffer.concat([
      header,
      Buffer.from(`${signatureObject(2, 'adbe.pkcs7.detached')}%%EOF\n`, 'latin1'),
    ]);
    const contentsOpen = base.indexOf('<', base.indexOf('/Contents', header.length));
    const contentsClose = base.indexOf('>', contentsOpen) + 1;
    const pdf = appendSignedRevision(header, 2, trusted.cert, trusted.privateKey, {
      rangeOverride: [0, contentsOpen, contentsClose + 4, base.length - (contentsClose + 4)],
    });

    const detailed = await verifyPdfSignaturesDetailed(pdf, trustStore);

    expect(detailed).toHaveLength(1);
    expect(detailed[0]!.result.status).toBe('CONTENT_DIGEST_MISMATCH');
    expect(detailed[0]!.result.contentIntact).toBe(false);
    expect(detailed[0]!.detail?.reason).toBe('INVALID_BYTE_RANGE_GEOMETRY');
  });
});
