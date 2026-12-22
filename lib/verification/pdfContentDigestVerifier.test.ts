import { createHash } from 'node:crypto';
import forge from 'node-forge';
import { describe, expect, it } from 'vitest';
import { verifyPdfContentDigest } from './pdfContentDigestVerifier';

function buildSelfSignedCert() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date('2024-01-01T00:00:00Z');
  cert.validity.notAfter = new Date('2030-01-01T00:00:00Z');
  const attrs = [{ name: 'commonName', value: 'Digest Test Signer' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert, privateKey: keys.privateKey };
}

function buildCmsAsn1(
  content: Buffer,
  cert: forge.pki.Certificate,
  privateKey: forge.pki.rsa.PrivateKey,
  digestOid: string,
  authenticatedAttributes?: Array<{ type: string; value?: unknown }>
): forge.asn1.Asn1 {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p7 = forge.pkcs7.createSignedData() as any;
  p7.content = forge.util.createBuffer(content.toString('binary'));
  p7.addCertificate(cert);
  p7.addSigner({
    key: privateKey,
    certificate: cert,
    digestAlgorithm: digestOid,
    authenticatedAttributes: authenticatedAttributes ?? [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date('2026-01-01T00:00:00Z') },
    ],
  });
  p7.sign({ detached: true });
  return p7.toAsn1();
}

function toDer(asn1: forge.asn1.Asn1): Buffer {
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
}

function getSignedDataFields(contentInfo: forge.asn1.Asn1): forge.asn1.Asn1[] {
  const wrapper = (contentInfo.value as forge.asn1.Asn1[])[1]!.value as forge.asn1.Asn1[];
  return wrapper[0]!.value as forge.asn1.Asn1[];
}

function getAuthAttrsNode(contentInfo: forge.asn1.Asn1): forge.asn1.Asn1 {
  const sdFields = getSignedDataFields(contentInfo);
  const signerInfos = sdFields[sdFields.length - 1]!.value as forge.asn1.Asn1[];
  const siChildren = signerInfos[0]!.value as forge.asn1.Asn1[];
  return siChildren.find(
    (c) => c.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && c.type === 0
  )!;
}

function algIdNode(oid: string): forge.asn1.Asn1 {
  return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.OID,
      false,
      forge.asn1.oidToDer(oid).getBytes()
    ),
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
  ]);
}

function replaceMessageDigest(contentInfo: forge.asn1.Asn1, newDigest: Buffer): void {
  const authAttrs = getAuthAttrsNode(contentInfo);
  for (const attr of authAttrs.value as forge.asn1.Asn1[]) {
    const attrChildren = attr.value as forge.asn1.Asn1[];
    const oid = forge.asn1.derToOid(attrChildren[0]!.value as string);
    if (oid === forge.pki.oids.messageDigest) {
      const setNode = attrChildren[1]!;
      (setNode.value as forge.asn1.Asn1[])[0] = forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OCTETSTRING,
        false,
        newDigest.toString('binary')
      );
    }
  }
}

describe('verifyPdfContentDigest', () => {
  const { cert, privateKey } = buildSelfSignedCert();
  const content = Buffer.from('signed pdf byte range content');
  const byteRange: [number, number, number, number] = [0, content.length, content.length, 0];

  it.each([
    ['SHA-256', forge.pki.oids.sha256!],
    ['SHA-384', forge.pki.oids.sha384!],
    ['SHA-512', forge.pki.oids.sha512!],
  ])('accepts %s when SignerInfo.digestAlgorithm matches', (_name, oid) => {
    const asn1 = buildCmsAsn1(content, cert, privateKey, oid);
    expect(verifyPdfContentDigest(content, toDer(asn1), byteRange)).toEqual({ ok: true });
  });

  it('ignores unsigned outer SignedData.digestAlgorithms[0] MD5 confusion attack', () => {
    const asn1 = buildCmsAsn1(content, cert, privateKey, forge.pki.oids.sha256!);
    const sdFields = getSignedDataFields(asn1);
    const digestAlgs = sdFields.find(
      (n) => n.tagClass === forge.asn1.Class.UNIVERSAL && n.type === forge.asn1.Type.SET
    )!;
    (digestAlgs.value as forge.asn1.Asn1[])[0] = algIdNode(forge.pki.oids.md5!);
    replaceMessageDigest(asn1, createHash('md5').update(content).digest());

    expect(verifyPdfContentDigest(content, toDer(asn1), byteRange)).toEqual({
      ok: false,
      reason: 'CONTENT_DIGEST_MISMATCH',
    });
  });

  it('accepts a valid SHA-256 signature when outer SignedData.digestAlgorithms lists [SHA-1, SHA-256]', () => {
    const asn1 = buildCmsAsn1(content, cert, privateKey, forge.pki.oids.sha256!);
    const sdFields = getSignedDataFields(asn1);
    const digestAlgs = sdFields.find(
      (n) => n.tagClass === forge.asn1.Class.UNIVERSAL && n.type === forge.asn1.Type.SET
    )!;
    (digestAlgs.value as forge.asn1.Asn1[]).unshift(algIdNode(forge.pki.oids.sha1!));

    expect(verifyPdfContentDigest(content, toDer(asn1), byteRange)).toEqual({ ok: true });
  });

  it.each([
    ['SHA-1', forge.pki.oids.sha1!],
    ['MD5', forge.pki.oids.md5!],
  ])('rejects weak SignerInfo.digestAlgorithm (%s) when signedAttrs is present', (_name, oid) => {
    const asn1 = buildCmsAsn1(content, cert, privateKey, oid);
    expect(verifyPdfContentDigest(content, toDer(asn1), byteRange)).toEqual({
      ok: false,
      reason: 'WEAK_OR_UNSUPPORTED_DIGEST_ALGORITHM',
    });
  });

  it('rejects duplicate messageDigest attributes', () => {
    const asn1 = buildCmsAsn1(content, cert, privateKey, forge.pki.oids.sha256!);
    const authAttrs = getAuthAttrsNode(asn1);
    const attrs = authAttrs.value as forge.asn1.Asn1[];
    const mdAttr = attrs.find(
      (attr) => forge.asn1.derToOid((attr.value as forge.asn1.Asn1[])[0]!.value as string) === forge.pki.oids.messageDigest
    )!;
    attrs.push(mdAttr);

    expect(verifyPdfContentDigest(content, toDer(asn1), byteRange)).toEqual({
      ok: false,
      reason: 'MALFORMED_MESSAGE_DIGEST',
    });
  });

  it('rejects multi-valued messageDigest SET', () => {
    const asn1 = buildCmsAsn1(content, cert, privateKey, forge.pki.oids.sha256!);
    const authAttrs = getAuthAttrsNode(asn1);
    const mdAttr = (authAttrs.value as forge.asn1.Asn1[]).find(
      (attr) => forge.asn1.derToOid((attr.value as forge.asn1.Asn1[])[0]!.value as string) === forge.pki.oids.messageDigest
    )!;
    const setValues = (mdAttr.value as forge.asn1.Asn1[])[1]!.value as forge.asn1.Asn1[];
    setValues.push(
      forge.asn1.create(
        forge.asn1.Class.UNIVERSAL,
        forge.asn1.Type.OCTETSTRING,
        false,
        Buffer.alloc(32, 0xaa).toString('binary')
      )
    );

    expect(verifyPdfContentDigest(content, toDer(asn1), byteRange)).toEqual({
      ok: false,
      reason: 'MALFORMED_MESSAGE_DIGEST',
    });
  });

  it('preserves early ok: true for legacy no-signedAttrs SHA-1 signatures (FastCA compatibility)', () => {
    const asn1 = buildCmsAsn1(content, cert, privateKey, forge.pki.oids.sha1!, []);
    expect(verifyPdfContentDigest(content, toDer(asn1), byteRange)).toEqual({ ok: true });
  });
});
