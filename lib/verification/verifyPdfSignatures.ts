import type { SignatureFieldProps } from '../domain/SignatureField';
import type { TrustStore } from '../trustStore/TrustStore';
import { parseCertificateInfo } from './certParser';
import { parseCmsMessage } from './cmsAsn1';
import type { AiaInFlight } from './aiaCertFetcher';
import { type AiaFailure, type ChainCertInfo, verifyCertificateChainFromCmsBuffer } from './certChainVerifier';
import { verifyPdfContentDigest } from './pdfContentDigestVerifier';
import {
  type ExtractCmsSuccess,
  extractAllCmsFromSignedPdf,
  isLastSignatureCoveringWholeFile,
  isValidByteRangeForContents,
} from './pdfSignatureExtractor';
import { diffSignedRevisions, type RevisionStep } from './pdfRevision/revisionDiff';
import { verifySignerInfoSignature } from './signatureVerifier';
import { extractSigningTimeFromCms } from './signingTimeExtraction';

export type VerificationStatus =
  | 'SIGNED_VALID'
  | 'CONTENT_DIGEST_MISMATCH'
  | 'CHAIN_VALIDATION_FAILED'
  | 'ROOT_NOT_TRUSTED'
  | 'SIGNATURE_INVALID'
  | 'TRUST_STORE_NOT_CONFIGURED'
  | 'UNSUPPORTED_SUBFILTER'
  | 'UNSUPPORTED_ALGORITHM';

export interface VerificationCertificate {
  subject: string;
  issuer: string;
  serialNumber: string;
  validFrom: string;
  validTo: string;
}

/**
 * What the file gained after a signature, when valid later signatures cover it:
 * - `SIGNATURES_ONLY`: nothing but those signatures.
 * - `CONTENT_CHANGED`: something this signer signed was changed.
 * - `UNDETERMINED`: the update could not be read reliably, so it can't be
 *   shown to be harmless.
 */
export type ChangesAfterSigning = 'SIGNATURES_ONLY' | 'CONTENT_CHANGED' | 'UNDETERMINED';

/** A visible box added by a later signature, placed as in `SignatureFieldProps`. */
export interface LaterSignatureBox extends SignatureFieldProps {
  /** `position` of the signature that added it. */
  signaturePosition: number;
}

/** Verification outcome for one CMS signature/revision inside a PDF. */
export interface VerificationResult {
  status: VerificationStatus;
  message: string;
  signedAt?: string | undefined;
  certificate?: VerificationCertificate | undefined;
  certificateChain?: ChainCertInfo[] | undefined;
  certificateChainRootNotInTrustStore?: boolean | undefined;
  /** Informational only -- does not affect `status`. A signature stays
   * SIGNED_VALID forever once its certificate was valid AT SIGNING TIME;
   * this just tells the UI the certificate has since expired as of "now". */
  certificateExpiredNow?: boolean | undefined;
  contentIntact?: boolean | undefined;
  /** Only when valid later signatures cover the rest of the file. */
  changesAfterSigning?: ChangesAfterSigning | undefined;
  /** Where later signatures draw on the pages. What such a box shows is not
   * judged: a reader should look whether one hides part of the text. */
  laterSignatureBoxes?: LaterSignatureBox[] | undefined;
  /** 1-based position of this signature in the file (oldest = 1). */
  position?: number | undefined;
}

/** Technical "why" behind a non-valid verdict, for the server log only --
 * never sent to the client. */
export type VerificationLogDetail = Record<string, string | number | boolean | number[] | undefined>;

export interface DetailedVerificationResult {
  result: VerificationResult;
  detail?: VerificationLogDetail | undefined;
}

function toVerificationCertificate(
  cert: import('node-forge').pki.Certificate
): VerificationCertificate {
  const parsed = parseCertificateInfo(cert);
  return {
    subject: parsed.subjectFull,
    issuer: parsed.issuerFull,
    serialNumber: parsed.serialNumber,
    validFrom: parsed.validFrom.toISOString(),
    validTo: parsed.validTo.toISOString(),
  };
}

/** Server-log summary of failed intermediate-certificate downloads, e.g.
 * "http://ca.example/sub.crt: Guarded fetch to ca.example timed out (1 attempt)".
 * Exported for tests only. */
export function describeAiaFailures(failures: AiaFailure[] | undefined): string | undefined {
  if (!failures || failures.length === 0) return undefined;
  return failures
    .map((f) => {
      const tries = f.attempts ? ` (${f.attempts} attempt${f.attempts === 1 ? '' : 's'})` : '';
      return `${f.url ?? '(no URL)'}: ${f.error}${tries}${f.stale ? ', used expired cached copy' : ''}`;
    })
    .join('; ');
}

async function verifyOneSignature(
  pdfBytes: Buffer,
  extracted: ExtractCmsSuccess,
  trustStore: TrustStore,
  aiaInFlight?: AiaInFlight
): Promise<DetailedVerificationResult> {
  const { cmsDer, byteRange, contentsRange, dictSigningTime } = extracted;

  const sigCheck = verifySignerInfoSignature(cmsDer, pdfBytes, byteRange);
  const certificate = sigCheck.leafCertificate
    ? toVerificationCertificate(sigCheck.leafCertificate)
    : undefined;

  let signedAt = dictSigningTime;
  try {
    signedAt = extractSigningTimeFromCms(parseCmsMessage(cmsDer)) ?? dictSigningTime;
  } catch {
    // keep dictSigningTime fallback
  }

  if (!sigCheck.ok && sigCheck.reason === 'UNSUPPORTED_KEY_ALGORITHM') {
    return {
      result: {
        status: 'UNSUPPORTED_ALGORITHM',
        message: `The signature uses an unsupported key algorithm (${sigCheck.keyAlgorithm ?? 'unknown'}).`,
        signedAt,
      },
      detail: { reason: sigCheck.reason, keyAlgorithm: sigCheck.keyAlgorithm },
    };
  }

  if (!sigCheck.ok) {
    return {
      result: {
        status: 'SIGNATURE_INVALID',
        message:
          'The signature could not be cryptographically verified against the signer’s certificate.',
        signedAt,
        certificate,
      },
      detail: { reason: sigCheck.reason, certSerial: certificate?.serialNumber },
    };
  }

  // Content-integrity check: the /ByteRange must start at byte 0 and exclude
  // strictly this signature's own /Contents hex string, and the CMS
  // messageDigest must match a fresh hash of those byte ranges. Whole-file
  // coverage across multiple revisions is enforced in pass 2 of
  // `verifyPdfSignaturesDetailed` once every revision's verdict is known.
  const byteRangeGeometryOk = isValidByteRangeForContents(
    byteRange,
    contentsRange,
    pdfBytes.length
  );
  const digestCheck = verifyPdfContentDigest(pdfBytes, cmsDer, byteRange);
  if (!byteRangeGeometryOk || !digestCheck.ok) {
    return {
      result: {
        status: 'CONTENT_DIGEST_MISMATCH',
        message: 'The PDF content does not match what was actually signed.',
        signedAt,
        certificate,
        contentIntact: false,
      },
      detail: {
        reason: !byteRangeGeometryOk ? 'INVALID_BYTE_RANGE_GEOMETRY' : digestCheck.reason,
        byteRange: [...byteRange],
        signedEnd: byteRange[2] + byteRange[3],
        fileLength: pdfBytes.length,
        certSerial: certificate?.serialNumber,
      },
    };
  }

  if (!trustStore.isConfigured()) {
    return {
      result: {
        status: 'TRUST_STORE_NOT_CONFIGURED',
        message:
          'The server trust store is not configured; the certificate chain could not be anchored.',
        signedAt,
        certificate,
        contentIntact: true,
      },
      detail: { reason: 'TRUST_STORE_EMPTY' },
    };
  }

  const signedAtDate = signedAt ? new Date(signedAt) : undefined;
  const validityCheckDate =
    signedAtDate && !Number.isNaN(signedAtDate.getTime()) ? signedAtDate : undefined;
  const chainResult = await verifyCertificateChainFromCmsBuffer(
    cmsDer,
    trustStore,
    validityCheckDate,
    aiaInFlight,
    sigCheck.leafCertificate
  );

  if (!chainResult) {
    return {
      result: {
        status: 'CHAIN_VALIDATION_FAILED',
        message: 'The PDF signature contains no valid certificate chain.',
        signedAt,
        certificate,
        contentIntact: true,
      },
      detail: { reason: 'NO_CERTIFICATE_CHAIN', certSerial: certificate?.serialNumber },
    };
  }

  if (!chainResult.valid) {
    if (chainResult.rootNotInTrustStore) {
      // The vulnerability this replaces: the legacy verifier treated this
      // exact case as still SIGNED_VALID. An untrusted root is now always
      // its own distinct, non-valid status.
      return {
        result: {
          status: 'ROOT_NOT_TRUSTED',
          message:
            'The signature and content are cryptographically valid, but the root CA is not in the trust store.',
          signedAt,
          certificate,
          certificateChain: chainResult.chain,
          certificateChainRootNotInTrustStore: true,
          certificateExpiredNow: chainResult.certificateExpiredNow,
          contentIntact: true,
        },
        detail: {
          reason: 'ROOT_NOT_IN_TRUST_STORE',
          rootIssuer: chainResult.chain[chainResult.chain.length - 1]?.issuer,
          certSerial: certificate?.serialNumber,
          // Why the chain may have stopped short (log only, never sent to the client).
          aiaError: describeAiaFailures(chainResult.aiaFailures),
        },
      };
    }

    return {
      result: {
        status: 'CHAIN_VALIDATION_FAILED',
        message: chainResult.error ?? 'The signature certificate chain is invalid.',
        signedAt,
        certificate,
        certificateChain: chainResult.chain,
        contentIntact: true,
      },
      detail: {
        reason: 'CHAIN_INVALID',
        error: chainResult.error,
        chainLength: chainResult.chain.length,
        certSerial: certificate?.serialNumber,
        aiaError: describeAiaFailures(chainResult.aiaFailures),
        criticalExtensions: chainResult.criticalExtensions?.join(' | '),
      },
    };
  }

  return {
    result: {
      status: 'SIGNED_VALID',
      message: chainResult.certificateExpiredNow
        ? 'The signature was valid at signing time; the certificate has since expired.'
        : 'The signature, content, and certificate chain are all valid.',
      signedAt,
      certificate,
      certificateChain: chainResult.chain,
      certificateExpiredNow: chainResult.certificateExpiredNow,
      contentIntact: true,
    },
  };
}

/**
 * How many signatures are verified at the same time. Every signature in the
 * file IS verified (real contracts can carry many), but each one can fan out
 * into several outbound network calls (AIA intermediate-CA fetch + OCSP +
 * CRL, each SSRF-guarded but still real requests) -- running them all at
 * once would let a PDF stuffed with hundreds of signatures fire a burst of
 * outbound requests in one go. A small pool keeps that bounded.
 */
const VERIFY_CONCURRENCY = 4;

/** `Promise.all(items.map(fn))`, but with at most `limit` calls in flight;
 * results keep the input order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Verify every CMS signature embedded in a PDF, independent of any DB/CAS
 * lookup -- the real cryptographic verification entry point.
 *
 * Each signature is verified independently: an unexpected error while
 * processing one (e.g. a malformed embedded certificate) produces a
 * SIGNATURE_INVALID entry for that signature rather than failing the whole
 * request. An unsigned PDF returns an empty array (not an error).
 */
export async function verifyPdfSignatures(
  pdfBytes: Buffer,
  trustStore: TrustStore
): Promise<VerificationResult[]> {
  const detailed = await verifyPdfSignaturesDetailed(pdfBytes, trustStore);
  return detailed.map((entry) => entry.result);
}

/**
 * Most signatures (and document timestamps) one PDF may carry. Each one costs
 * CPU and can fan out into outbound certificate downloads, so a file stuffed
 * with hundreds of them must not tie the server up: such a file is refused
 * as a whole (400 TOO_MANY_SIGNATURES) instead of being verified partly.
 */
export const MAX_SIGNATURES_PER_PDF = 30;

export class TooManySignaturesError extends Error {
  constructor(readonly count: number) {
    super(`The PDF carries ${count} signatures; at most ${MAX_SIGNATURES_PER_PDF} are verified`);
    this.name = 'TooManySignaturesError';
  }
}

function toWholeFileCoverageMismatch(
  entry: DetailedVerificationResult,
  extracted: ExtractCmsSuccess,
  fileLength: number,
  reason: 'BYTES_AFTER_LAST_SIGNATURE' | 'UNVERIFIED_SUBSEQUENT_REVISION',
  unverifiedSubsequentStatus?: VerificationStatus
): DetailedVerificationResult {
  const { byteRange } = extracted;
  return {
    result: {
      status: 'CONTENT_DIGEST_MISMATCH',
      message:
        reason === 'UNVERIFIED_SUBSEQUENT_REVISION'
          ? 'The PDF has unverified changes or entries after this signature, so whole-file integrity cannot be confirmed.'
          : 'The PDF content does not match what was actually signed.',
      signedAt: entry.result.signedAt,
      certificate: entry.result.certificate,
      contentIntact: false,
      position: entry.result.position,
    },
    detail: {
      reason,
      byteRange: [...byteRange],
      signedEnd: byteRange[2] + byteRange[3],
      fileLength,
      certSerial: entry.result.certificate?.serialNumber,
      ...(unverifiedSubsequentStatus ? { unverifiedSubsequentStatus } : {}),
    },
  };
}

/**
 * Verdict for a signature whose later revisions are all validly signed: they
 * may add signatures, not change what this signer signed. A later signer's
 * certificate only proves who made the update, not that it is harmless.
 */
function withLaterRevisions(
  entry: DetailedVerificationResult,
  extracted: ExtractCmsSuccess,
  fileLength: number,
  index: number,
  steps: RevisionStep[]
): DetailedVerificationResult {
  // steps[i] leads from signature i to signature i + 1 (position i + 2).
  const later = steps.slice(index).map((step, i) => ({ step, signaturePosition: index + i + 2 }));
  const bad =
    later.find(({ step }) => step.kind === 'content-changed') ??
    later.find(({ step }) => step.kind === 'undetermined');

  if (!bad || bad.step.kind === 'signatures-only') {
    const boxes = later.flatMap(({ step, signaturePosition }) =>
      step.kind === 'signatures-only' ? step.boxes.map((box) => ({ signaturePosition, ...box })) : []
    );
    return {
      ...entry,
      result: {
        ...entry.result,
        changesAfterSigning: 'SIGNATURES_ONLY',
        ...(boxes.length > 0 ? { laterSignatureBoxes: boxes } : {}),
      },
    };
  }

  const changed = bad.step.kind === 'content-changed';
  const { byteRange } = extracted;
  return {
    result: {
      status: 'CONTENT_DIGEST_MISMATCH',
      message: changed
        ? 'The PDF content was changed after this signature, before a later one was added.'
        : 'The PDF was updated after this signature in a way that could not be checked, so its content cannot be confirmed.',
      signedAt: entry.result.signedAt,
      certificate: entry.result.certificate,
      contentIntact: false,
      changesAfterSigning: changed ? 'CONTENT_CHANGED' : 'UNDETERMINED',
      position: entry.result.position,
    },
    detail: {
      reason: changed ? 'CONTENT_CHANGED_BY_LATER_REVISION' : 'LATER_REVISION_NOT_UNDERSTOOD',
      change: bad.step.reason,
      laterSignaturePosition: bad.signaturePosition,
      byteRange: [...byteRange],
      signedEnd: byteRange[2] + byteRange[3],
      fileLength,
      certSerial: entry.result.certificate?.serialNumber,
    },
  };
}

/** Same as `verifyPdfSignatures`, plus a log-only `detail` per entry
 * explaining any non-valid verdict (see `VerificationLogDetail`). */
export async function verifyPdfSignaturesDetailed(
  pdfBytes: Buffer,
  trustStore: TrustStore
): Promise<DetailedVerificationResult[]> {
  const extraction = extractAllCmsFromSignedPdf(pdfBytes, MAX_SIGNATURES_PER_PDF);
  if (!extraction.ok) {
    if (extraction.error.kind === 'NO_SIGNATURE_FIELD_FOUND') return [];
    if (extraction.error.kind === 'TOO_MANY_SIGNATURES') {
      throw new TooManySignaturesError(extraction.error.count);
    }
    return [
      {
        result: {
          status: 'SIGNATURE_INVALID',
          message: 'The PDF signature structure is malformed and could not be parsed.',
        },
        detail: { reason: extraction.error.kind },
      },
    ];
  }

  const all = extraction.values;
  // Signatures of this one PDF share intermediate-certificate downloads (one
  // fetch per CA, not one per signature); never shared across requests.
  const aiaInFlight: AiaInFlight = new Map();

  // Pass 1: verify every entry independently.
  const verifiedEntries = await mapWithConcurrency(
    all,
    VERIFY_CONCURRENCY,
    async (value, index): Promise<DetailedVerificationResult> => {
      const verified: DetailedVerificationResult = value.supported
        ? await verifyOneSignature(pdfBytes, value, trustStore, aiaInFlight).catch(
            (error: unknown) => ({
              result: {
                status: 'SIGNATURE_INVALID',
                message: 'An unexpected error occurred while verifying this signature.',
              },
              detail: {
                reason: 'UNEXPECTED_ERROR',
                error: error instanceof Error ? error.message : String(error),
              },
            })
          )
        : { result: unsupportedSubFilterResult(value), detail: { subFilter: value.subFilter } };
      return { ...verified, result: { ...verified.result, position: index + 1 } };
    }
  );

  // Pass 2: enforce PDF Shadow Attack whole-file coverage.
  // An earlier signature whose own ByteRange ends before EOF can only report
  // whole-file integrity (`contentIntact: true`) if the last entry reaches EOF,
  // every subsequent revision in the file verified as `SIGNED_VALID`, AND none
  // of those revisions did more than add a signature (see `revisionDiff.ts`).
  const lastCoversWholeFile = isLastSignatureCoveringWholeFile(all, pdfBytes.length);
  let revisionSteps: RevisionStep[] | undefined;

  return verifiedEntries.map((entry, index) => {
    if (entry.result.contentIntact !== true) return entry;
    const extracted = all[index]!;
    const entryEnd = extracted.byteRange[2] + extracted.byteRange[3];
    if (entryEnd === pdfBytes.length) return entry;

    if (!lastCoversWholeFile) {
      return toWholeFileCoverageMismatch(
        entry,
        extracted,
        pdfBytes.length,
        'BYTES_AFTER_LAST_SIGNATURE'
      );
    }

    const unverifiedSubsequent = verifiedEntries
      .slice(index + 1)
      .find((later) => later.result.status !== 'SIGNED_VALID');
    if (unverifiedSubsequent) {
      return toWholeFileCoverageMismatch(
        entry,
        extracted,
        pdfBytes.length,
        'UNVERIFIED_SUBSEQUENT_REVISION',
        unverifiedSubsequent.result.status
      );
    }

    revisionSteps ??= diffSignedRevisions(
      pdfBytes,
      all.map(({ byteRange, contentsRange }) => ({
        end: byteRange[2] + byteRange[3],
        contentsStart: contentsRange.start,
      }))
    );
    return withLaterRevisions(entry, extracted, pdfBytes.length, index, revisionSteps);
  });
}

/** One entry whose SubFilter this pipeline can't verify -- reported on its
 * own, without failing the other signatures in the document. */
function unsupportedSubFilterResult(value: ExtractCmsSuccess): VerificationResult {
  const isDocumentTimestamp = value.subFilter.toLowerCase() === 'etsi.rfc3161';
  return {
    status: 'UNSUPPORTED_SUBFILTER',
    message: isDocumentTimestamp
      ? 'Document timestamp (PAdES-LTA, ETSI.RFC3161): timestamps are not verified yet.'
      : `The PDF uses an unsupported digital signature format (${value.subFilter}).`,
    signedAt: value.dictSigningTime,
  };
}
