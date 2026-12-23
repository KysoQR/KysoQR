import forge from 'node-forge';
import { describe, expect, it } from 'vitest';
import { BundledRootStore } from './BundledRootStore';
import { getBundledIntermediateCerts } from './bundledIntermediates';

/**
 * Checks the real files in `lib/trustStore/intermediates/` against the real
 * bundled roots: every bundled intermediate must be signed by a bundled root
 * (otherwise it can never help build a valid chain), and none may itself be
 * a trust anchor (an intermediate in `roots/` would be trusted
 * unconditionally, even after its issuer revoked it).
 */
describe('bundled intermediate CA certificates', () => {
  const intermediates = getBundledIntermediateCerts();
  const store = new BundledRootStore();
  const roots = store.getTrustedRootPems().map((pem) => forge.pki.certificateFromPem(pem));

  it('includes CMC-CA RS (its leaf certs carry no AIA caIssuers URL)', () => {
    const cmc = intermediates.find((c) => c.subject.getField('CN')?.value === 'CMC-CA RS');
    expect(cmc).toBeDefined();
    const ski = cmc!.extensions.find((e: { name?: string }) => e.name === 'subjectKeyIdentifier') as
      | { subjectKeyIdentifier?: string }
      | undefined;
    expect(ski?.subjectKeyIdentifier?.toUpperCase()).toBe('B3BC22BBAF6D3DB1E1D4285A245D7CAE44CE0D2C');
  });

  it('includes the six Ban Cơ yếu Chính phủ sub-CAs, each under its own root generation', () => {
    const cn = (c: forge.pki.Certificate, field: 'subject' | 'issuer') =>
      Buffer.from(c[field].getField('CN')?.value ?? '', 'binary').toString('utf8');
    const byCn = (name: string) => intermediates.find((c) => cn(c, 'subject') === name);
    const expected: [string, string][] = [
      ['Co quan chung thuc so Chinh phu', 'Co quan chung thuc so chuyen dung Chinh phu (RootCA)'],
      ['Co quan chung thuc so Dang Cong san', 'Co quan chung thuc so chuyen dung Chinh phu (RootCA)'],
      ['Co quan chung thuc so Bo Tai chinh', 'Co quan chung thuc so chuyen dung Chinh phu (RootCA)'],
      ['CA phục vụ các cơ quan Nhà nước G2', 'RootCA chuyên dùng Chính phủ G2'],
      ['CA phục vụ các cơ quan Đảng G2', 'RootCA chuyên dùng Chính phủ G2'],
      ['CA phục vụ cho dịch vụ phần mềm G2', 'RootCA chuyên dùng Chính phủ G2'],
    ];
    for (const [subject, issuer] of expected) {
      const cert = byCn(subject);
      expect(cert, subject).toBeDefined();
      expect(cn(cert!, 'issuer')).toBe(issuer);
      const root = roots.find((r) => cn(r, 'subject') === issuer);
      expect(root, issuer).toBeDefined();
      expect(root!.verify(cert!)).toBe(true);
    }
  });

  it('every bundled intermediate is a CA signed by a bundled root', () => {
    expect(intermediates.length).toBeGreaterThan(0);
    for (const cert of intermediates) {
      const bc = cert.extensions.find((e: { name?: string }) => e.name === 'basicConstraints') as
        | { cA?: boolean }
        | undefined;
      expect(bc?.cA).toBe(true);
      const signedByRoot = roots.some((root) => {
        try {
          return root.verify(cert);
        } catch {
          return false;
        }
      });
      expect(signedByRoot).toBe(true);
    }
  });

  it('no bundled intermediate is a trust anchor', () => {
    for (const cert of intermediates) {
      expect(store.isTrustedRoot(forge.pki.certificateToPem(cert))).toBe(false);
    }
  });
});
