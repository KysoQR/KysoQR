import { MAX_UPLOAD_SIZE_MB } from '@/components/signing/constants';
import { isValidPdfUpload } from '@/lib/pdfValidation';
import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import { getTrustStore } from '@/lib/trustStore/getTrustStore';
import { sanitizeLogText } from '@/lib/cas/CasEsignProvider';
import {
  type DetailedVerificationResult,
  MAX_SIGNATURES_PER_PDF,
  TooManySignaturesError,
  verifyPdfSignaturesDetailed,
} from '@/lib/verification/verifyPdfSignatures';
import { runWithAbortSignal } from '@/lib/verification/abortScope';
import { createVerifyGate } from '@/lib/verification/verifyGate';

export const runtime = 'nodejs';

const MAX_UPLOAD_SIZE_BYTES = MAX_UPLOAD_SIZE_MB * 1024 * 1024;
/** Room for the multipart envelope around the file (boundaries, headers). */
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

/** At most 4 verifications at once per process, each answered within 45s
 * (see lib/verification/verifyGate.ts). Kept strict on purpose: loosen when
 * real traffic needs it. */
const gate = createVerifyGate({ maxConcurrent: 4, deadlineMs: 45_000 });

function unavailable(body: { error: string; message: string }): Response {
  return Response.json(body, { status: 503, headers: { 'Retry-After': '5' } });
}

function badRequest(code: string, message: string): Response {
  return Response.json({ error: code, message }, { status: 400 });
}

/** One server-log line per signature that is not SIGNED_VALID, with the
 * technical reason (`detail`) the client never sees. Signer names are left
 * out on purpose; the certificate serial is enough to identify the cert. */
function logVerificationProblems(entries: DetailedVerificationResult[], fileLength: number): void {
  for (const { result, detail } of entries) {
    if (result.status === 'SIGNED_VALID') continue;
    console.warn(`[verify:upload] signature #${result.position ?? '?'} -> ${result.status}`, {
      message: result.message,
      signedAt: result.signedAt,
      fileLength,
      ...detail,
    });
  }
}

/**
 * POST /api/verify/upload.
 *
 * The real cryptographic verification entry point: fully stateless, public,
 * no DB/CAS credential needed. For each CMS signature found in the uploaded
 * PDF, verifies `SignerInfo.signature` with the leaf cert's public key (the
 * fix for the original missing-crypto-check vulnerability), checks content
 * integrity (messageDigest + PDF Shadow Attack guard), and builds+verifies
 * the certificate chain against the bundled trust store at signing time.
 *
 * This route has no CAS/auth gate in front of it and is the heaviest-CPU
 * public route in the app, so the file-size cap is enforced here before any
 * parsing is attempted -- the client already rejects oversized files before
 * ever reaching the network, but that check can be bypassed by calling this
 * API directly.
 */
export async function POST(request: Request): Promise<Response> {
  const rateLimit = checkRateLimit(`verify-upload:${clientIpFromRequest(request)}`, {
    limit: 20,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  // Refuse an oversized body from its declared length, before reading it.
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_SIZE_BYTES + MULTIPART_OVERHEAD_BYTES) {
    return badRequest('FILE_TOO_LARGE', `File exceeds the ${MAX_UPLOAD_SIZE_MB}MB limit`);
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return badRequest('INVALID_MULTIPART', 'Expected multipart/form-data body');
  }

  const file = form.get('file');
  if (!(file instanceof File)) {
    return badRequest('NO_FILE_UPLOADED', 'Missing required "file" field');
  }

  if (file.size > MAX_UPLOAD_SIZE_BYTES) {
    return badRequest('FILE_TOO_LARGE', `File exceeds the ${MAX_UPLOAD_SIZE_MB}MB limit`);
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  if (!isValidPdfUpload(buffer, file.name, file.type)) {
    return badRequest('INVALID_PDF', 'Uploaded file is not a valid PDF');
  }

  try {
    const outcome = await gate.run((signal) =>
      runWithAbortSignal(signal, () => verifyPdfSignaturesDetailed(buffer, getTrustStore()))
    );
    if (outcome.kind === 'busy') {
      return unavailable({
        error: 'SERVER_BUSY',
        message: 'Too many verifications in progress, please retry shortly',
      });
    }
    if (outcome.kind === 'timeout') {
      console.warn('[verify:upload] verification timed out', { fileLength: buffer.length });
      return unavailable({
        error: 'VERIFICATION_TIMEOUT',
        message: 'Verification took too long, please retry later',
      });
    }
    const detailed = outcome.value;
    logVerificationProblems(detailed, buffer.length);
    return Response.json({ signatures: detailed.map((entry) => entry.result) });
  } catch (error) {
    if (error instanceof TooManySignaturesError) {
      return badRequest(
        'TOO_MANY_SIGNATURES',
        `The PDF carries ${error.count} signatures; at most ${MAX_SIGNATURES_PER_PDF} can be verified`
      );
    }
    // Fail closed: an unexpected error verifying an untrusted upload must
    // never be reported as "no signatures found" (which the UI treats as
    // silent/no-op) -- surface it as a hard failure instead.
    console.error(
      '[verify:upload] verification crashed:',
      sanitizeLogText(error instanceof Error ? (error.stack ?? error.message) : String(error))
    );
    return Response.json(
      { error: 'VERIFICATION_FAILED', message: 'Failed to verify the uploaded PDF' },
      { status: 500 }
    );
  }
}
