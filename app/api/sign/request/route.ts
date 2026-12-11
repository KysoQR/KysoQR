import { randomUUID } from 'node:crypto';
import { CasESignError, sanitizeLogText } from '@/lib/cas/CasEsignProvider';
import { getCasProvider } from '@/lib/cas/getCasProvider';
import { isTimeoutError } from '@/lib/fetchWithTimeout';
import { casErrorDetail } from '@/lib/casErrorDetail';
import { CAS_MAX_FILE_BYTES, normalizeDocumentName } from '@/lib/documentName';
import { isValidPdfUpload } from '@/lib/pdfValidation';
import { SignatureField, SignatureFieldValidationError } from '@/lib/domain/SignatureField';
import {
  CasSignerConfig,
  CasSignerConfigValidationError,
  isSignType,
  type SignType,
} from '@/lib/domain/CasSignerConfig';
import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import { readCccd, vneidCasErrorResponse } from '@/lib/vneid/routeSupport';
import { parseWorkflowSteps, TEMPLATE_KEY_PATTERN } from '@/lib/business/workflowSteps';

export const runtime = 'nodejs';

function badRequest(code: string, message: string): Response {
  return Response.json({ error: code, message }, { status: 400 });
}

/** Server-side visibility into a failed CAS submit -- the client only ever
 * gets a short, user-facing message (see the catch block below), so without
 * this the real cause (CAS's status/errorCode/requestId, or a non-CAS
 * exception) would never show up anywhere, not even as more than a bare
 * "502" in the request-timing log line. `sanitizeLogText` strips anything
 * that looks like a CCCD/MST/phone number out of the free-text message
 * before it reaches the log. */
function logCasSubmitError(error: unknown): void {
  if (error instanceof CasESignError) {
    console.error('[sign:request] CAS submit failed', {
      status: error.status,
      errorCode: error.errorCode,
      errorType: error.errorType,
      casRequestId: error.casRequestId,
      message: sanitizeLogText(error.message),
    });
    return;
  }
  console.error(
    '[sign:request] CAS submit failed',
    sanitizeLogText(error instanceof Error ? error.message : String(error))
  );
}

/**
 * POST /api/sign/request.
 *
 * Stateless: everything CAS needs is sent in this one call, nothing is
 * written to disk. Validates the upload, normalizes documentName, rejects
 * >10MB before ever calling CAS, generates `signRequestId` here (not CAS),
 * and falls back to QR-only once if a supplied CCCD isn't a registered
 * Cas ID user.
 *
 * `provider=VNEID` signs with the person's VNeID certificate instead: needs
 * a 12-digit CCCD plus `lookupId` + `credentialId` from
 * `POST /api/vneid/certs/lookup`, always personal (no tax code, no
 * signType BUSINESS), no QR -- CAS pushes the request to the VNeID app and
 * holds 1 credit of that CCCD; progress is `remoteSign` in /api/sign/status.
 *
 * `steps` (JSON) starts a business workflow ("trình ký doanh nghiệp"): 1..10
 * ordered steps, each `VNEID` (a person, CCCD + email, signs via the link
 * CAS emails), `CAS_ID` (a person, CCCD only, signs in the Cas ID app) or
 * `CASID_ORG` (the business, via Cas ID), each with its own
 * boxes -- the top-level signatureFields/signType/taxCode/CCCD are then not
 * used. The answer is a QR (3 minutes, `qrExpiresAt`) the business scans
 * with Cas ID to confirm; progress is `workflow` in /api/sign/status.
 */
export async function POST(request: Request): Promise<Response> {
  const rateLimit = checkRateLimit(`sign-request:${clientIpFromRequest(request)}`, {
    limit: 20,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  // Refuse an oversized body from its declared length, before reading it
  // (+1MB for the multipart envelope and the other fields).
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > CAS_MAX_FILE_BYTES + 1024 * 1024) {
    return badRequest('DOCUMENT_TOO_LARGE_FOR_CAS', 'File exceeds the 10MB limit CAS enforces');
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
  if (file.size > CAS_MAX_FILE_BYTES) {
    return badRequest('DOCUMENT_TOO_LARGE_FOR_CAS', 'File exceeds the 10MB limit CAS enforces');
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  if (!isValidPdfUpload(buffer, file.name, file.type)) {
    return badRequest('INVALID_PDF', 'Uploaded file is not a valid PDF');
  }
  if (buffer.byteLength > CAS_MAX_FILE_BYTES) {
    return badRequest('DOCUMENT_TOO_LARGE_FOR_CAS', 'File exceeds the 10MB limit CAS enforces');
  }

  if (form.get('steps') !== null) return submitWorkflow(form, buffer, file.name);

  let signatureFieldsRaw: unknown;
  try {
    signatureFieldsRaw = JSON.parse(String(form.get('signatureFields') ?? '[]'));
  } catch {
    return badRequest('INVALID_SIGNATURE_FIELDS', 'signatureFields must be a JSON array');
  }
  if (!Array.isArray(signatureFieldsRaw)) {
    return badRequest('INVALID_SIGNATURE_FIELDS', 'signatureFields must be a JSON array');
  }

  let signatureFields;
  try {
    signatureFields = SignatureField.createMany(signatureFieldsRaw);
  } catch (error) {
    if (error instanceof SignatureFieldValidationError) {
      return badRequest('INVALID_SIGNATURE_FIELDS', error.message);
    }
    throw error;
  }

  // `signerType` (individual/enterprise) was replaced by CAS's own
  // `signType`; reject it loudly instead of silently ignoring an old client.
  if (form.get('signerType') !== null) {
    return badRequest(
      'INVALID_SIGNER_CONFIG',
      'signerType was replaced by signType ("PERSONAL" | "BUSINESS"; omit to let the signer choose)'
    );
  }
  const signTypeRaw = form.get('signType') || null;
  if (signTypeRaw !== null && !isSignType(signTypeRaw)) {
    return badRequest('INVALID_SIGNER_CONFIG', 'signType must be "PERSONAL" or "BUSINESS"');
  }
  const signType: SignType | null = signTypeRaw;

  const providerRaw = form.get('provider') || null;
  if (providerRaw !== null && providerRaw !== 'VNEID') {
    return badRequest('INVALID_PROVIDER', 'provider must be "VNEID" (omit it to sign with Cas ID)');
  }
  let vneid: { identificationNumber: string; lookupId: string; credentialId: string } | null = null;
  if (providerRaw === 'VNEID') {
    if (signType === 'BUSINESS' || form.get('taxCode')) {
      return badRequest(
        'INVALID_SIGNER_CONFIG',
        'provider=VNEID signs personally: taxCode and signType=BUSINESS are not allowed'
      );
    }
    const identificationNumber = readCccd(form.get('identificationNumber'));
    if (!identificationNumber) {
      return badRequest('INVALID_SIGNER_CONFIG', 'provider=VNEID requires a 12-digit identificationNumber');
    }
    const lookupId = form.get('lookupId');
    const credentialId = form.get('credentialId');
    if (
      typeof lookupId !== 'string' ||
      !/^[A-Za-z0-9-]{1,64}$/.test(lookupId) ||
      typeof credentialId !== 'string' ||
      !credentialId ||
      credentialId.length > 64
    ) {
      return badRequest(
        'INVALID_VNEID_CREDENTIAL',
        'provider=VNEID requires lookupId and credentialId from POST /api/vneid/certs/lookup'
      );
    }
    vneid = { identificationNumber, lookupId, credentialId };
  }

  const languageRaw = form.get('language') || 'vi';
  if (languageRaw !== 'vi' && languageRaw !== 'en') {
    return badRequest('INVALID_LANGUAGE', 'language must be "vi" or "en"');
  }
  const language: 'vi' | 'en' = languageRaw;

  let signerConfig: CasSignerConfig;
  try {
    signerConfig = CasSignerConfig.create({
      signType,
      // VNeID: the CCCD already normalized above (the UI groups it 4-4-4).
      identificationNumber: vneid?.identificationNumber ?? (form.get('identificationNumber') as string | null),
      taxCode: form.get('taxCode') as string | null,
      organizationName: form.get('organizationName') as string | null,
      representativeName: form.get('representativeName') as string | null,
    });
  } catch (error) {
    if (error instanceof CasSignerConfigValidationError) {
      return badRequest('INVALID_SIGNER_CONFIG', error.message);
    }
    throw error;
  }

  const documentName = normalizeDocumentName(file.name.replace(/\.pdf$/i, ''));

  let casProvider;
  try {
    casProvider = getCasProvider();
  } catch (error) {
    // Config error (e.g. a required CAS_ESIGN_* var missing on the deploy target --
    // the Cloudflare "Runtime" vs "Builds" env-var tab mixup is the classic
    // cause, see docs/DEPLOY_CLOUDFLARE.md). This used to throw straight out
    // of the route handler as an opaque 500 with no JSON body -- the client
    // couldn't tell this apart from a real network/CAS failure.
    console.error(
      '[sign:request] CAS provider unavailable',
      sanitizeLogText(error instanceof Error ? error.message : String(error))
    );
    return Response.json(
      {
        error: 'CAS_NOT_CONFIGURED',
        message: 'Máy chủ chưa được cấu hình đầy đủ để ký số. Vui lòng liên hệ quản trị viên.',
      },
      { status: 500 }
    );
  }
  const signRequestId = randomUUID();
  const shared = {
    signRequestId,
    signatureFields: signatureFields.map((field) => field.toCasConvention()),
    documentName,
    organizationName: signerConfig.organizationName,
    signType: signerConfig.signTypeForSubmission(),
    taxCode: signerConfig.taxCodeForSubmission(),
    language,
    file: { buffer, filename: `${documentName}.pdf`, contentType: 'application/pdf' },
  };

  if (vneid) {
    let submittedVneid;
    try {
      submittedVneid = await casProvider.submitDocument({
        ...shared,
        signType: null,
        taxCode: null,
        provider: 'VNEID',
        ...vneid,
      });
    } catch (error) {
      if (casProvider.isCreditRequiredError(error)) {
        return Response.json(
          { error: 'VNEID_CREDIT_REQUIRED', message: 'Số CCCD này chưa có lượt ký. Vui lòng mua lượt trước.' },
          { status: 402 }
        );
      }
      if (casProvider.isLookupNotFoundError(error)) {
        return Response.json(
          { error: 'VNEID_LOOKUP_EXPIRED', message: 'Phiên tra cứu chứng thư đã hết hạn. Vui lòng tra cứu lại.' },
          { status: 410 }
        );
      }
      if (casProvider.isCredentialInvalidError(error)) {
        return Response.json(
          { error: 'VNEID_CREDENTIAL_INVALID', message: 'Chứng thư số đã chọn không dùng được. Vui lòng chọn lại.' },
          { status: 409 }
        );
      }
      return vneidCasErrorResponse(error, casProvider, 'sign:request', {
        error: 'CAS_SUBMIT_FAILED',
        message: 'Không thể gửi yêu cầu ký tới VNeID. Vui lòng thử lại sau.',
      });
    }
    return Response.json({
      signRequestId: submittedVneid.signRequestId,
      state: submittedVneid.state,
      provider: 'VNEID',
      remoteSign: submittedVneid.remoteSign ?? { status: 'SENDING' },
    });
  }

  const identificationNumber = signerConfig.identificationNumber;
  let submitted;
  try {
    if (identificationNumber) {
      try {
        submitted = await casProvider.submitDocument({ ...shared, identificationNumber });
      } catch (error) {
        // A rejected submit never consumed the id (CAS validates the signer
        // before committing it) — safe to retry QR-only with the same id.
        if (!casProvider.isPersonNotFoundError(error)) throw error;
        submitted = await casProvider.submitDocument(shared);
      }
    } else {
      submitted = await casProvider.submitDocument(shared);
    }
  } catch (error) {
    if (casProvider.isRateLimitedError(error)) {
      return Response.json(
        { error: 'CAS_RATE_LIMITED', message: 'CAS is rate-limiting this client' },
        { status: 429 }
      );
    }
    if (casProvider.isCertificateNotFoundError(error)) {
      logCasSubmitError(error);
      return Response.json(
        {
          error: 'CAS_CERTIFICATE_NOT_FOUND',
          message: 'Không tìm thấy thông tin người dùng bên CAS.',
          detail: casErrorDetail(error),
        },
        { status: 502 }
      );
    }
    // Any other CAS failure (e.g. APP_NOT_PERMITTED_ACCESS -- a CAS
    // credential/config problem, nothing the end user caused or can fix) --
    // the raw CasESignError message is an internal, English, code-carrying
    // string never meant for an end user to read. It's still fully captured
    // by logCasSubmitError above for whoever needs to actually diagnose it,
    // AND (via `detail`) reaches the client too now, so opening DevTools on
    // a real deploy shows the same thing the server terminal would -- the
    // client only ever displays the generic `message`, though.
    logCasSubmitError(error);
    return Response.json(
      {
        error: 'CAS_SUBMIT_FAILED',
        message: isTimeoutError(error)
          ? 'CAS không phản hồi kịp thời. Vui lòng thử lại sau.'
          : 'Không thể gửi yêu cầu ký. Vui lòng thử lại sau.',
        detail: casErrorDetail(error),
      },
      { status: 502 }
    );
  }

  return Response.json({
    signRequestId: submitted.signRequestId,
    qrContent: submitted.qrContent,
    state: submitted.state,
  });
}

/** The business-workflow branch of POST /api/sign/request (`steps` given). */
async function submitWorkflow(form: FormData, buffer: Buffer, fileName: string): Promise<Response> {
  if (form.get('provider')) {
    return badRequest('WORKFLOW_STEPS_INVALID', 'steps cannot be combined with provider');
  }
  let stepsRaw: unknown;
  try {
    stepsRaw = JSON.parse(String(form.get('steps')));
  } catch {
    return badRequest('WORKFLOW_STEPS_INVALID', 'steps must be a JSON array');
  }
  const parsed = parseWorkflowSteps(stepsRaw);
  if (!parsed.ok) return badRequest('WORKFLOW_STEPS_INVALID', parsed.message);

  const templateKeyRaw = form.get('templateKey') || null;
  if (templateKeyRaw !== null && (typeof templateKeyRaw !== 'string' || !TEMPLATE_KEY_PATTERN.test(templateKeyRaw))) {
    return badRequest('WORKFLOW_STEPS_INVALID', 'templateKey must be 1..64 letters, digits, "_" or "-"');
  }
  const languageRaw = form.get('language') || 'vi';
  if (languageRaw !== 'vi' && languageRaw !== 'en') {
    return badRequest('INVALID_LANGUAGE', 'language must be "vi" or "en"');
  }

  let casProvider;
  try {
    casProvider = getCasProvider();
  } catch (error) {
    console.error(
      '[sign:request] CAS provider unavailable',
      sanitizeLogText(error instanceof Error ? error.message : String(error))
    );
    return Response.json(
      {
        error: 'CAS_NOT_CONFIGURED',
        message: 'Máy chủ chưa được cấu hình đầy đủ để ký số. Vui lòng liên hệ quản trị viên.',
      },
      { status: 500 }
    );
  }

  const documentName = normalizeDocumentName(fileName.replace(/\.pdf$/i, ''));
  let submitted;
  try {
    submitted = await casProvider.submitDocument({
      signRequestId: randomUUID(),
      signatureFields: [],
      documentName,
      language: languageRaw,
      templateKey: templateKeyRaw as string | null,
      steps: parsed.steps.map((step) => ({
        method: step.method,
        role: step.role,
        identificationNumber: step.identificationNumber,
        email: step.email,
        signatureFields: step.signatureFields.map((field) => field.toCasConvention()),
      })),
      file: { buffer, filename: `${documentName}.pdf`, contentType: 'application/pdf' },
    });
  } catch (error) {
    if (casProvider.isWorkflowStepsInvalidError(error)) {
      logCasSubmitError(error);
      return Response.json(
        {
          error: 'WORKFLOW_STEPS_INVALID',
          message: 'Danh sách người ký không hợp lệ. Vui lòng kiểm tra lại.',
          detail: casErrorDetail(error),
        },
        { status: 400 }
      );
    }
    if (casProvider.isPersonNotFoundError(error)) {
      // A CAS_ID step's CCCD has no Cas ID account.
      logCasSubmitError(error);
      return Response.json(
        {
          error: 'WORKFLOW_SIGNER_NOT_FOUND',
          message: 'Không tìm thấy CCCD này trên Cas ID.',
          detail: casErrorDetail(error),
        },
        { status: 400 }
      );
    }
    return vneidCasErrorResponse(error, casProvider, 'sign:request', {
      error: 'CAS_SUBMIT_FAILED',
      message: 'Không thể tạo yêu cầu trình ký. Vui lòng thử lại sau.',
    });
  }
  return Response.json({
    signRequestId: submitted.signRequestId,
    state: submitted.state,
    qrContent: submitted.qrContent ?? null,
    qrExpiresAt: submitted.qrExpiresAt ?? null,
    workflow: submitted.workflow ?? { status: 'AWAITING_AUTH', totalSteps: parsed.steps.length },
  });
}
