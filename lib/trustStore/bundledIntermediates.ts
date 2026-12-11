import path from 'node:path';
import type forge from 'node-forge';
import { loadCertsFromBase64Manifest, loadCertsFromDirectory } from './certBundleLoader';
import { generatedIntermediateCerts } from './generated/intermediateCerts.generated';

const INTERMEDIATES_DIR = path.join(process.cwd(), 'lib', 'trustStore', 'intermediates');

let cachedCerts: forge.pki.Certificate[] | null = null;

/**
 * Intermediate CA certificates bundled in `lib/trustStore/intermediates/`
 * (see its README): chain-building candidates for CAs whose signer
 * certificates neither come with their issuer in the CMS nor carry an AIA
 * `caIssuers` URL (e.g. CMC-CA RS). NOT trust anchors -- never feed these
 * into a CA store; `certChainVerifier.ts` only splices them into the chain,
 * where they still have to verify up to a bundled root.
 *
 * Same union as `BundledRootStore.ts`: a live directory read (VPS, tests)
 * plus the build-time manifest (Cloudflare Workers, no filesystem).
 */
export function getBundledIntermediateCerts(): forge.pki.Certificate[] {
  if (!cachedCerts) {
    cachedCerts = [
      ...loadCertsFromDirectory(INTERMEDIATES_DIR),
      ...loadCertsFromBase64Manifest(generatedIntermediateCerts),
    ];
  }
  return cachedCerts;
}

/** Test-only: clear the cached bundle so a test can reload under different files. */
export function resetBundledIntermediatesCacheForTests(): void {
  cachedCerts = null;
}
