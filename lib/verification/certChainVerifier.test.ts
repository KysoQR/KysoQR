import forge from 'node-forge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TrustStore } from '../trustStore/TrustStore';
import type { AiaFetchOutcome } from './aiaCertFetcher';

/**
 * Proves the dynamic AIA-based issuer-discovery mechanism
 * (`certChainVerifier.ts`'s `spliceDiscoveredIssuers`), plus its bundled
 * fallback (`lib/trustStore/intermediates/`, mocked below): when a CMS only embeds the
 * leaf certificate (mirrors the real CMC-CA case), the missing intermediate
 * is now discovered by calling out to `aiaCertFetcher.ts`'s
 * `fetchCaIssuerCertificates` -- mocked here so this file stays focused on
 * chain-building *logic* (splice order, cycle/bound safety, the real
 * cryptographic re-verification of whatever gets spliced in). The network,
 * SSRF-guard, and parsing layer itself is covered separately and thoroughly
 * in `aiaCertFetcher.test.ts` against a real local server.
 *
 * Uses entirely synthetic root/intermediate/leaf certificates, not the real
 * bundled root files.
 */

const mockFetchCaIssuerCertificates =
  vi.fn<(cert: forge.pki.Certificate) => Promise<AiaFetchOutcome>>();

vi.mock('./aiaCertFetcher', () => ({
  fetchCaIssuerCertificates: (cert: forge.pki.Certificate) => mockFetchCaIssuerCertificates(cert),
}));

/** OCSP/CRL checks, counted: an untrusted chain must never trigger them. */
const mockCheckOcsp = vi.fn(async () => null);
const mockCheckCrl = vi.fn(async () => null);
vi.mock('./revocationChecker', () => ({
  checkOcsp: () => mockCheckOcsp(),
  checkCrl: () => mockCheckCrl(),
}));

/** Stand-in for `lib/trustStore/intermediates/` (empty unless a test sets it). */
let bundledIntermediates: forge.pki.Certificate[] = [];
vi.mock('../trustStore/bundledIntermediates', () => ({
  getBundledIntermediateCerts: () => bundledIntermediates,
}));

const { verifyCertificateChainFromCmsBuffer } = await import('./certChainVerifier');

function createCert(
  subjectCN: string,
  issuerAttrs: forge.pki.CertificateField[],
  publicKey: forge.pki.rsa.PublicKey,
  signingKey: forge.pki.rsa.PrivateKey,
  options: { isCa: boolean; extraExtensions?: object[] }
): forge.pki.Certificate {
  const cert = forge.pki.createCertificate();
  cert.publicKey = publicKey;
  cert.serialNumber = Math.floor(Math.random() * 1_000_000)
    .toString(16)
    .padStart(2, '0');
  cert.validity.notBefore = new Date('2024-01-01T00:00:00Z');
  cert.validity.notAfter = new Date('2030-01-01T00:00:00Z');
  cert.setSubject([{ name: 'commonName', value: subjectCN }]);
  cert.setIssuer(issuerAttrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: options.isCa },
    { name: 'keyUsage', keyCertSign: options.isCa, digitalSignature: true },
    ...(options.extraExtensions ?? []),
  ]);
  cert.sign(signingKey, forge.md.sha256.create());
  return cert;
}

function buildDetachedCmsDer(
  leafCert: forge.pki.Certificate,
  leafKey: forge.pki.rsa.PrivateKey,
  extraCerts: forge.pki.Certificate[] = []
): Buffer {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p7 = forge.pkcs7.createSignedData() as any;
  p7.content = forge.util.createBuffer('the exact bytes that were signed');
  p7.addCertificate(leafCert);
  for (const extra of extraCerts) p7.addCertificate(extra);
  p7.addSigner({
    key: leafKey,
    certificate: leafCert,
    digestAlgorithm: forge.pki.oids.sha256!,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date('2026-01-01T00:00:00Z') },
    ],
  });
  p7.sign({ detached: true });
  return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
}

function outcome(certs: forge.pki.Certificate[], url = 'https://example.test/issuer.cer'): AiaFetchOutcome {
  return { certs, url: certs.length > 0 ? url : null };
}

afterEach(() => {
  mockFetchCaIssuerCertificates.mockReset();
  mockCheckOcsp.mockClear();
  mockCheckCrl.mockClear();
  bundledIntermediates = [];
});

describe('certChainVerifier: dynamic AIA-based issuer discovery', () => {
  it('a full chain to a root the trust store does not know -> no OCSP/CRL check (its URLs are anyone\'s to set)', async () => {
    const rogueRootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rogueRoot = createCert(
      'Rogue Root CA',
      [{ name: 'commonName', value: 'Rogue Root CA' }],
      rogueRootKeys.publicKey,
      rogueRootKeys.privateKey,
      { isCa: true }
    );
    const intermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const intermediate = createCert(
      'Rogue Intermediate CA',
      rogueRoot.subject.attributes,
      intermediateKeys.publicKey,
      rogueRootKeys.privateKey,
      { isCa: true }
    );
    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leaf = createCert('Rogue Signer', intermediate.subject.attributes, leafKeys.publicKey, intermediateKeys.privateKey, {
      isCa: false,
    });
    mockFetchCaIssuerCertificates.mockResolvedValue(outcome([]));

    const otherRootPem = '-----BEGIN CERTIFICATE-----\nnot-this-one\n-----END CERTIFICATE-----';
    const result = await verifyCertificateChainFromCmsBuffer(
      buildDetachedCmsDer(leaf, leafKeys.privateKey, [intermediate, rogueRoot]),
      { isConfigured: () => true, isTrustedRoot: (pem) => pem === otherRootPem, getTrustedRootPems: () => [otherRootPem] },
      new Date('2026-01-01T00:00:00Z')
    );

    expect(result?.valid).toBe(false);
    expect(result?.chain.length).toBeGreaterThanOrEqual(2);
    expect(mockCheckOcsp).not.toHaveBeenCalled();
    expect(mockCheckCrl).not.toHaveBeenCalled();
  });

  it('completes and verifies a chain when the CMS only embeds the leaf, fetching the intermediate via AIA (mirrors the real CMC-CA case)', async () => {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );

    const intermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const intermediateCert = createCert(
      'Test Intermediate CA',
      rootCert.subject.attributes,
      intermediateKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );

    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert(
      'Test Signer',
      intermediateCert.subject.attributes,
      leafKeys.publicKey,
      intermediateKeys.privateKey,
      { isCa: false }
    );

    mockFetchCaIssuerCertificates.mockResolvedValue(outcome([intermediateCert]));

    const cmsDer = buildDetachedCmsDer(leafCert, leafKeys.privateKey);
    const rootPem = forge.pki.certificateToPem(rootCert);
    const fakeTrustStore: TrustStore = {
      isConfigured: () => true,
      isTrustedRoot: (pem) => pem === rootPem,
      getTrustedRootPems: () => [rootPem],
    };

    const result = await verifyCertificateChainFromCmsBuffer(cmsDer, fakeTrustStore, new Date('2026-01-01T00:00:00Z'));

    expect(result?.valid).toBe(true);
    // A chain that reached a trusted root gets its OCSP/CRL checks.
    expect(mockCheckOcsp).toHaveBeenCalled();
    expect(mockCheckCrl).toHaveBeenCalled();
    expect(result?.rootNotInTrustStore).toBe(false);
    expect(mockFetchCaIssuerCertificates).toHaveBeenCalledTimes(1);
    // leaf + AIA-fetched intermediate + root, in that order
    expect(result?.chain.map((c) => c.subject)).toEqual([
      expect.stringContaining('Test Signer'),
      expect.stringContaining('Test Intermediate CA'),
      expect.stringContaining('Test Root CA'),
    ]);
  });

  it('does not grant trust just because AIA returns a cert with a matching subject name -- it still must cryptographically verify against a bundled root', async () => {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );

    // A DIFFERENT, unrelated keypair signs the "intermediate" -- same subject
    // name a legitimate intermediate would have, but never actually issued
    // by the real root's private key (a spoofed/forged intermediate served
    // by a malicious or compromised AIA endpoint).
    const attackerKeys = forge.pki.rsa.generateKeyPair(2048);
    const spoofedIntermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const spoofedIntermediateCert = createCert(
      'Test Intermediate CA',
      rootCert.subject.attributes, // claims to be issued by the real root...
      spoofedIntermediateKeys.publicKey,
      attackerKeys.privateKey, // ...but is actually self-styled/forged
      { isCa: true }
    );

    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert(
      'Test Signer',
      spoofedIntermediateCert.subject.attributes,
      leafKeys.publicKey,
      spoofedIntermediateKeys.privateKey,
      { isCa: false }
    );

    mockFetchCaIssuerCertificates.mockResolvedValue(outcome([spoofedIntermediateCert]));

    const cmsDer = buildDetachedCmsDer(leafCert, leafKeys.privateKey);
    const rootPem = forge.pki.certificateToPem(rootCert);
    const fakeTrustStore: TrustStore = {
      isConfigured: () => true,
      isTrustedRoot: (pem) => pem === rootPem,
      getTrustedRootPems: () => [rootPem],
    };

    const result = await verifyCertificateChainFromCmsBuffer(cmsDer, fakeTrustStore, new Date('2026-01-01T00:00:00Z'));

    expect(result?.valid).toBe(false);
  });

  it('leaf whose issuer has no AIA caIssuers candidate and is not embedded in the CMS nor bundled -> ROOT_NOT_TRUSTED, not a crash', async () => {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );

    const intermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const intermediateAttrs = [{ name: 'commonName', value: 'Unreachable Intermediate CA' }];
    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert('Test Signer', intermediateAttrs, leafKeys.publicKey, intermediateKeys.privateKey, {
      isCa: false,
    });

    // Mirrors a real leaf whose AIA only has `ocsp`, not `caIssuers`.
    mockFetchCaIssuerCertificates.mockResolvedValue(outcome([]));

    const cmsDer = buildDetachedCmsDer(leafCert, leafKeys.privateKey);
    const rootPem = forge.pki.certificateToPem(rootCert);
    const fakeTrustStore: TrustStore = {
      isConfigured: () => true,
      isTrustedRoot: (pem) => pem === rootPem,
      getTrustedRootPems: () => [rootPem],
    };

    const result = await verifyCertificateChainFromCmsBuffer(cmsDer, fakeTrustStore, new Date('2026-01-01T00:00:00Z'));

    expect(result).not.toBeNull();
    expect(result?.valid).toBe(false);
    expect(result?.rootNotInTrustStore).toBe(true);
  });

  it('CMS already embeds the full chain (Viettel-CA-shaped) -> the AIA fetcher is never called', async () => {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );

    const intermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const intermediateCert = createCert(
      'Test Intermediate CA',
      rootCert.subject.attributes,
      intermediateKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );

    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert(
      'Test Signer',
      intermediateCert.subject.attributes,
      leafKeys.publicKey,
      intermediateKeys.privateKey,
      { isCa: false }
    );

    mockFetchCaIssuerCertificates.mockResolvedValue(outcome([])); // should never even be consulted

    const cmsDer = buildDetachedCmsDer(leafCert, leafKeys.privateKey, [intermediateCert]);
    const rootPem = forge.pki.certificateToPem(rootCert);
    const fakeTrustStore: TrustStore = {
      isConfigured: () => true,
      isTrustedRoot: (pem) => pem === rootPem,
      getTrustedRootPems: () => [rootPem],
    };

    const result = await verifyCertificateChainFromCmsBuffer(cmsDer, fakeTrustStore, new Date('2026-01-01T00:00:00Z'));

    expect(result?.valid).toBe(true);
    expect(mockFetchCaIssuerCertificates).not.toHaveBeenCalled();
  });

  it('cyclic AIA responses (A references B, B references A) resolve promptly without hanging, and end up invalid', async () => {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );

    const keysA = forge.pki.rsa.generateKeyPair(2048);
    const keysB = forge.pki.rsa.generateKeyPair(2048);
    // certA claims to be issued by "B", certB claims to be issued by "A" --
    // neither is self-signed, neither matches the real root: a pure cycle.
    const certA = createCert('Cycle CA A', [{ name: 'commonName', value: 'Cycle CA B' }], keysA.publicKey, keysB.privateKey, {
      isCa: true,
    });
    const certB = createCert('Cycle CA B', [{ name: 'commonName', value: 'Cycle CA A' }], keysB.publicKey, keysA.privateKey, {
      isCa: true,
    });

    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert('Test Signer', certA.subject.attributes, leafKeys.publicKey, keysA.privateKey, {
      isCa: false,
    });

    mockFetchCaIssuerCertificates.mockImplementation(async (cert) => {
      const subject = cert.subject.attributes.map((a) => a.value).join(',');
      if (subject.includes('Test Signer')) return outcome([certA]);
      if (subject.includes('Cycle CA A')) return outcome([certB]);
      return outcome([]);
    });

    const cmsDer = buildDetachedCmsDer(leafCert, leafKeys.privateKey);
    const rootPem = forge.pki.certificateToPem(rootCert);
    const fakeTrustStore: TrustStore = {
      isConfigured: () => true,
      isTrustedRoot: (pem) => pem === rootPem,
      getTrustedRootPems: () => [rootPem],
    };

    const result = await verifyCertificateChainFromCmsBuffer(cmsDer, fakeTrustStore, new Date('2026-01-01T00:00:00Z'));

    expect(result?.valid).toBe(false);
    // Bounded: the walk must stop once "Cycle CA A" reappears as its own
    // grandparent, well before MAX_PATH_BUILD_HOPS (5) would even matter.
    expect(mockFetchCaIssuerCertificates.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it('a genuinely longer chain than the hop bound fails closed rather than hanging or looping forever', async () => {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );

    // Build a real 7-tier chain: root -> tier1 -> tier2 -> ... -> tier6 -> leaf.
    // MAX_PATH_BUILD_HOPS is 5, so this cannot be fully bridged from AIA alone.
    let issuerAttrs = rootCert.subject.attributes;
    let signingKey = rootKeys.privateKey;
    const tiers: forge.pki.Certificate[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const keys = forge.pki.rsa.generateKeyPair(2048);
      const cert = createCert(`Tier ${i} CA`, issuerAttrs, keys.publicKey, signingKey, { isCa: true });
      tiers.push(cert);
      issuerAttrs = cert.subject.attributes;
      signingKey = keys.privateKey;
    }

    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert('Test Signer', issuerAttrs, leafKeys.publicKey, signingKey, { isCa: false });

    const bySubject = new Map<string, forge.pki.Certificate>();
    for (const t of [rootCert, ...tiers]) {
      bySubject.set(t.subject.attributes.map((a) => a.value).join(','), t);
    }

    mockFetchCaIssuerCertificates.mockImplementation(async (cert) => {
      const issuerKey = cert.issuer.attributes.map((a) => a.value).join(',');
      const match = bySubject.get(issuerKey);
      return outcome(match ? [match] : []);
    });

    const cmsDer = buildDetachedCmsDer(leafCert, leafKeys.privateKey);
    const rootPem = forge.pki.certificateToPem(rootCert);
    const fakeTrustStore: TrustStore = {
      isConfigured: () => true,
      isTrustedRoot: (pem) => pem === rootPem,
      getTrustedRootPems: () => [rootPem],
    };

    const result = await verifyCertificateChainFromCmsBuffer(cmsDer, fakeTrustStore, new Date('2026-01-01T00:00:00Z'));

    expect(result?.valid).toBe(false);
    expect(mockFetchCaIssuerCertificates.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it('a failed intermediate download is reported (aiaFailures + [aia] server log), not swallowed', async () => {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );
    const intermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const intermediateAttrs = [{ name: 'commonName', value: 'Flaky Intermediate CA' }];
    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert('Test Signer', intermediateAttrs, leafKeys.publicKey, intermediateKeys.privateKey, {
      isCa: false,
    });

    mockFetchCaIssuerCertificates.mockResolvedValue({
      certs: [],
      url: 'http://ca.example.test/sub.crt',
      error: 'Guarded fetch to ca.example.test timed out',
      attempts: 1,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const rootPem = forge.pki.certificateToPem(rootCert);
    const result = await verifyCertificateChainFromCmsBuffer(
      buildDetachedCmsDer(leafCert, leafKeys.privateKey),
      { isConfigured: () => true, isTrustedRoot: (pem) => pem === rootPem, getTrustedRootPems: () => [rootPem] },
      new Date('2026-01-01T00:00:00Z')
    );

    expect(result?.valid).toBe(false);
    expect(result?.rootNotInTrustStore).toBe(true);
    expect(result?.aiaFailures).toEqual([
      {
        url: 'http://ca.example.test/sub.crt',
        attempts: 1,
        error: 'Guarded fetch to ca.example.test timed out',
        stale: false,
      },
    ]);
    expect(warn).toHaveBeenCalledWith(
      '[aia] intermediate certificate download failed',
      expect.objectContaining({ url: 'http://ca.example.test/sub.crt', error: expect.stringMatching(/timed out/) })
    );
    // Display chain sent to the client stays exactly as before (no AIA detail in it).
    expect(JSON.stringify(result?.chain)).not.toContain('ca.example.test');
    warn.mockRestore();
  });
});

/** A certificatePolicies extension holding only anyPolicy. */
function anyPolicyExtension(critical: boolean): object {
  const { asn1 } = forge;
  return {
    name: 'certificatePolicies',
    critical,
    value: asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
        asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer('2.5.29.32.0').getBytes()),
      ]),
    ]),
  };
}

describe('certChainVerifier: critical extensions (Vietnam national roots issued since 2025-11)', () => {
  it('accepts a chain whose root and intermediate mark certificatePolicies / cRLDistributionPoints critical (VNPT SmartCA RS 2026 shape)', async () => {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      {
        isCa: true,
        extraExtensions: [
          anyPolicyExtension(true),
          // On the root only: a root's own revocation is never checked, so
          // this URL is never fetched.
          {
            name: 'cRLDistributionPoints',
            critical: true,
            altNames: [{ type: 6, value: 'http://crl.example.test/root.crl' }],
          },
        ],
      }
    );
    const intermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const intermediateCert = createCert(
      'Test Intermediate CA',
      rootCert.subject.attributes,
      intermediateKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true, extraExtensions: [anyPolicyExtension(true)] }
    );
    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert('Test Signer', intermediateCert.subject.attributes, leafKeys.publicKey, intermediateKeys.privateKey, {
      isCa: false,
    });

    const rootPem = forge.pki.certificateToPem(rootCert);
    const result = await verifyCertificateChainFromCmsBuffer(
      buildDetachedCmsDer(leafCert, leafKeys.privateKey, [intermediateCert]),
      { isConfigured: () => true, isTrustedRoot: (pem) => pem === rootPem, getTrustedRootPems: () => [rootPem] },
      new Date('2026-01-01T00:00:00Z')
    );

    expect(result?.valid).toBe(true);
    expect(result?.error).toBeUndefined();
    expect(result?.criticalExtensions).toBeUndefined();
    expect(result?.chain).toHaveLength(3);
    expect(mockFetchCaIssuerCertificates).not.toHaveBeenCalled();
  });

  it('still rejects any other critical extension it does not understand, and names it in the log-only summary', async () => {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );
    const intermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const intermediateCert = createCert(
      'Test Intermediate CA',
      rootCert.subject.attributes,
      intermediateKeys.publicKey,
      rootKeys.privateKey,
      {
        isCa: true,
        extraExtensions: [
          {
            id: '1.3.6.1.4.1.55555.1',
            critical: true,
            value: forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
          },
        ],
      }
    );
    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert('Test Signer', intermediateCert.subject.attributes, leafKeys.publicKey, intermediateKeys.privateKey, {
      isCa: false,
    });

    const rootPem = forge.pki.certificateToPem(rootCert);
    const result = await verifyCertificateChainFromCmsBuffer(
      buildDetachedCmsDer(leafCert, leafKeys.privateKey, [intermediateCert]),
      { isConfigured: () => true, isTrustedRoot: (pem) => pem === rootPem, getTrustedRootPems: () => [rootPem] },
      new Date('2026-01-01T00:00:00Z')
    );

    expect(result?.valid).toBe(false);
    expect(result?.rootNotInTrustStore).toBe(false);
    expect(result?.error).toBe('Certificate has an unsupported critical extension.');
    expect(result?.criticalExtensions).toEqual(['#0 (none)', '#1 1.3.6.1.4.1.55555.1', '#2 (none)']);
    // Log-only: never part of the display chain sent to the client.
    expect(JSON.stringify(result?.chain)).not.toContain('55555');
  });
});

describe('certChainVerifier: bundled intermediates (lib/trustStore/intermediates/)', () => {
  function buildHierarchy(intermediateCN = 'Bundled Intermediate CA') {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Test Root CA',
      [{ name: 'commonName', value: 'Test Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );
    const intermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const intermediateCert = createCert(
      intermediateCN,
      rootCert.subject.attributes,
      intermediateKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );
    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = createCert(
      'Test Signer',
      intermediateCert.subject.attributes,
      leafKeys.publicKey,
      intermediateKeys.privateKey,
      { isCa: false }
    );
    const rootPem = forge.pki.certificateToPem(rootCert);
    const trustStore: TrustStore = {
      isConfigured: () => true,
      isTrustedRoot: (pem) => pem === rootPem,
      getTrustedRootPems: () => [rootPem],
    };
    return { rootCert, rootKeys, intermediateCert, leafCert, leafKeys, trustStore };
  }

  it('leaf-only CMS + no caIssuers URL (CMC-CA RS shape) -> the bundled intermediate completes the chain, no AIA call', async () => {
    const { intermediateCert, leafCert, leafKeys, trustStore } = buildHierarchy();
    bundledIntermediates = [intermediateCert];
    mockFetchCaIssuerCertificates.mockResolvedValue(outcome([]));

    const cmsDer = buildDetachedCmsDer(leafCert, leafKeys.privateKey);
    const result = await verifyCertificateChainFromCmsBuffer(cmsDer, trustStore, new Date('2026-01-01T00:00:00Z'));

    expect(result?.valid).toBe(true);
    expect(result?.rootNotInTrustStore).toBe(false);
    expect(result?.chain.map((c) => c.subject)).toEqual([
      'CN=Test Signer',
      'CN=Bundled Intermediate CA',
      'CN=Test Root CA',
    ]);
    expect(mockFetchCaIssuerCertificates).not.toHaveBeenCalled();
  });

  it('a bundled intermediate with the right name but a different key (CA re-keyed) is skipped and AIA is used', async () => {
    const { rootCert, rootKeys, intermediateCert, leafCert, leafKeys, trustStore } = buildHierarchy();
    const staleKeys = forge.pki.rsa.generateKeyPair(2048);
    const staleIntermediate = createCert(
      'Bundled Intermediate CA',
      rootCert.subject.attributes,
      staleKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );
    bundledIntermediates = [staleIntermediate];
    mockFetchCaIssuerCertificates.mockResolvedValue(outcome([intermediateCert]));

    const cmsDer = buildDetachedCmsDer(leafCert, leafKeys.privateKey);
    const result = await verifyCertificateChainFromCmsBuffer(cmsDer, trustStore, new Date('2026-01-01T00:00:00Z'));

    expect(result?.valid).toBe(true);
    expect(mockFetchCaIssuerCertificates).toHaveBeenCalledTimes(1);
  });

  it('a bundled intermediate is not a trust anchor: if it does not chain to a trusted root the signature stays ROOT_NOT_TRUSTED', async () => {
    const { intermediateCert, leafCert, leafKeys } = buildHierarchy();
    bundledIntermediates = [intermediateCert];
    mockFetchCaIssuerCertificates.mockResolvedValue(outcome([]));

    // A trust store holding some unrelated root only.
    const otherRootKeys = forge.pki.rsa.generateKeyPair(2048);
    const otherRoot = createCert(
      'Unrelated Root CA',
      [{ name: 'commonName', value: 'Unrelated Root CA' }],
      otherRootKeys.publicKey,
      otherRootKeys.privateKey,
      { isCa: true }
    );
    const otherRootPem = forge.pki.certificateToPem(otherRoot);
    const trustStore: TrustStore = {
      isConfigured: () => true,
      isTrustedRoot: (pem) => pem === otherRootPem,
      getTrustedRootPems: () => [otherRootPem],
    };

    const cmsDer = buildDetachedCmsDer(leafCert, leafKeys.privateKey);
    const result = await verifyCertificateChainFromCmsBuffer(cmsDer, trustStore, new Date('2026-01-01T00:00:00Z'));

    expect(result?.valid).toBe(false);
    expect(result?.rootNotInTrustStore).toBe(true);
  });
});

describe('certChainVerifier: CertificateSet ordering, signer binding, and leaf keyUsage', () => {
  function buildChain(leafExtensions?: object[]) {
    const rootKeys = forge.pki.rsa.generateKeyPair(2048);
    const rootCert = createCert(
      'Binding Root CA',
      [{ name: 'commonName', value: 'Binding Root CA' }],
      rootKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );
    const intermediateKeys = forge.pki.rsa.generateKeyPair(2048);
    const intermediateCert = createCert(
      'Binding Intermediate CA',
      rootCert.subject.attributes,
      intermediateKeys.publicKey,
      rootKeys.privateKey,
      { isCa: true }
    );
    const leafKeys = forge.pki.rsa.generateKeyPair(2048);
    const leafCert = forge.pki.createCertificate();
    leafCert.publicKey = leafKeys.publicKey;
    leafCert.serialNumber = '01';
    leafCert.validity.notBefore = new Date('2024-01-01T00:00:00Z');
    leafCert.validity.notAfter = new Date('2030-01-01T00:00:00Z');
    leafCert.setSubject([{ name: 'commonName', value: 'Binding Signer' }]);
    leafCert.setIssuer(intermediateCert.subject.attributes);
    leafCert.setExtensions(
      leafExtensions ?? [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true },
      ]
    );
    leafCert.sign(intermediateKeys.privateKey, forge.md.sha256.create());

    const rootPem = forge.pki.certificateToPem(rootCert);
    const trustStore: TrustStore = {
      isConfigured: () => true,
      isTrustedRoot: (pem) => pem === rootPem,
      getTrustedRootPems: () => [rootPem],
    };
    return { rootCert, intermediateCert, leafCert, leafKeys, trustStore };
  }

  function buildCmsWithBag(
    signerCert: forge.pki.Certificate,
    signerKey: forge.pki.rsa.PrivateKey,
    bag: forge.pki.Certificate[]
  ): Buffer {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p7 = forge.pkcs7.createSignedData() as any;
    p7.content = forge.util.createBuffer('the exact bytes that were signed');
    for (const cert of bag) p7.addCertificate(cert);
    p7.addSigner({
      key: signerKey,
      certificate: signerCert,
      digestAlgorithm: forge.pki.oids.sha256!,
      authenticatedAttributes: [
        { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
        { type: forge.pki.oids.messageDigest },
        { type: forge.pki.oids.signingTime, value: new Date('2026-01-01T00:00:00Z') },
      ],
    });
    p7.sign({ detached: true });
    return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
  }

  it('verifies a valid chain when CMS embeds [intermediateCert, leafCert] in reversed order', async () => {
    const { intermediateCert, leafCert, leafKeys, trustStore } = buildChain();
    const cmsDer = buildCmsWithBag(leafCert, leafKeys.privateKey, [intermediateCert, leafCert]);

    const result = await verifyCertificateChainFromCmsBuffer(
      cmsDer,
      trustStore,
      new Date('2026-01-01T00:00:00Z'),
      undefined,
      leafCert
    );

    expect(result?.valid).toBe(true);
    expect(result?.chain.map((c) => c.subject)).toEqual([
      'CN=Binding Signer',
      'CN=Binding Intermediate CA',
      'CN=Binding Root CA',
    ]);
  });

  it('ignores extra unrelated certificates present in the CMS CertificateSet', async () => {
    const { intermediateCert, leafCert, leafKeys, trustStore } = buildChain();
    const unrelatedKeys = forge.pki.rsa.generateKeyPair(2048);
    const unrelatedCert = createCert(
      'Unrelated Cert',
      [{ name: 'commonName', value: 'Unrelated CA' }],
      unrelatedKeys.publicKey,
      unrelatedKeys.privateKey,
      { isCa: false }
    );
    const cmsDer = buildCmsWithBag(leafCert, leafKeys.privateKey, [
      unrelatedCert,
      intermediateCert,
      leafCert,
    ]);

    const result = await verifyCertificateChainFromCmsBuffer(
      cmsDer,
      trustStore,
      new Date('2026-01-01T00:00:00Z'),
      undefined,
      leafCert
    );

    expect(result?.valid).toBe(true);
    expect(result?.chain.map((c) => c.subject)).toEqual([
      'CN=Binding Signer',
      'CN=Binding Intermediate CA',
      'CN=Binding Root CA',
    ]);
  });

  it('rejects when signerLeafCert is untrusted even if a trusted chain sits at index 0 of the CMS bag', async () => {
    mockFetchCaIssuerCertificates.mockResolvedValue(outcome([]));
    const { intermediateCert, leafCert, trustStore } = buildChain();
    const rogueKeys = forge.pki.rsa.generateKeyPair(2048);
    const rogueCert = createCert(
      'Rogue Signer',
      [{ name: 'commonName', value: 'Rogue Root CA' }],
      rogueKeys.publicKey,
      rogueKeys.privateKey,
      { isCa: false }
    );
    const cmsDer = buildCmsWithBag(rogueCert, rogueKeys.privateKey, [
      leafCert,
      intermediateCert,
      rogueCert,
    ]);

    const result = await verifyCertificateChainFromCmsBuffer(
      cmsDer,
      trustStore,
      new Date('2026-01-01T00:00:00Z'),
      undefined,
      rogueCert
    );

    expect(result?.valid).toBe(false);
    expect(result?.rootNotInTrustStore).toBe(true);
    expect(result?.chain[0]?.subject).toBe('CN=Rogue Signer');
  });

  it('rejects a leaf certificate whose keyUsage allows only keyEncipherment (no signing bit)', async () => {
    const { intermediateCert, leafCert, leafKeys, trustStore } = buildChain([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', keyEncipherment: true, digitalSignature: false, nonRepudiation: false },
    ]);
    const cmsDer = buildCmsWithBag(leafCert, leafKeys.privateKey, [leafCert, intermediateCert]);

    const result = await verifyCertificateChainFromCmsBuffer(
      cmsDer,
      trustStore,
      new Date('2026-01-01T00:00:00Z'),
      undefined,
      leafCert
    );

    expect(result?.valid).toBe(false);
    expect(result?.error).toBe('Leaf certificate keyUsage does not permit digital signatures.');
  });

  it('accepts a leaf certificate with nonRepudiation (without digitalSignature)', async () => {
    const { intermediateCert, leafCert, leafKeys, trustStore } = buildChain([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', nonRepudiation: true, digitalSignature: false },
    ]);
    const cmsDer = buildCmsWithBag(leafCert, leafKeys.privateKey, [leafCert, intermediateCert]);

    const result = await verifyCertificateChainFromCmsBuffer(
      cmsDer,
      trustStore,
      new Date('2026-01-01T00:00:00Z'),
      undefined,
      leafCert
    );

    expect(result?.valid).toBe(true);
  });

  it('accepts a leaf certificate with no keyUsage extension', async () => {
    const { intermediateCert, leafCert, leafKeys, trustStore } = buildChain([
      { name: 'basicConstraints', cA: false },
    ]);
    const cmsDer = buildCmsWithBag(leafCert, leafKeys.privateKey, [leafCert, intermediateCert]);

    const result = await verifyCertificateChainFromCmsBuffer(
      cmsDer,
      trustStore,
      new Date('2026-01-01T00:00:00Z'),
      undefined,
      leafCert
    );

    expect(result?.valid).toBe(true);
  });
});
