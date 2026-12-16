import { readPdfFromResponseBody, sanitizeLogText } from './casPayload';
import { fetchWithTimeout } from '../fetchWithTimeout';
import type {
  CasProvider,
  CertLookupResult,
  CreateCreditOrderInput,
  CreditCheck,
  CreditOrder,
  CreditPricing,
  DownloadFileResult,
  RemoteSignState,
  RequestAction,
  RequestActionResult,
  RequestStatusResult,
  ReviewItem,
  ReviewList,
  ReviewStart,
  SignLinkError,
  SignLinkField,
  SignLinkStatus,
  SubmitStepVneidInput,
  SubmitStepVneidResult,
  SigningRoundDetail,
  SigningRoundResult,
  SubmitDocumentInput,
  SubmitDocumentResult,
  WorkflowBusiness,
  WorkflowStepView,
  WorkflowView,
} from './CasProvider';
import { methodTakesCccd } from './CasProvider';
import { fromCasConvention } from '../domain/SignatureField';

/** Small JSON calls (status check, signing-round lookup) -- should be fast;
 * no reason to wait as long as an upload/download for these to fail. */
const CAS_JSON_TIMEOUT_MS = 10_000;
/** File-carrying calls (submitting a PDF, downloading the signed one back) --
 * given more room since transferring the actual bytes takes longer, especially
 * over a slow connection. */
const CAS_FILE_TIMEOUT_MS = 30_000;

const CAS_ERR_PERSON_NOT_FOUND = 'E_SIGN_PERSON_NOT_FOUND';
const CAS_ERR_SIGNING_ROUND_NOT_FOUND = 'E_SIGN_SIGNING_ROUND_NOT_FOUND';
const CAS_ERR_CERTIFICATE_NOT_FOUND = 'E_SIGN_CERTIFICATE_NOT_FOUND';
const CAS_ERR_CREDIT_REQUIRED = 'E_SIGN_CREDIT_REQUIRED';
const CAS_ERR_CREDIT_ACCESS_DENIED = 'E_SIGN_CREDIT_ACCESS_DENIED';
const CAS_ERR_LOOKUP_NOT_FOUND = 'E_SIGN_VNEID_LOOKUP_NOT_FOUND';
const CAS_ERR_LOOKUP_BUSY = 'E_SIGN_VNEID_LOOKUP_BUSY';
const CAS_ERR_CERT_NOT_ACTIVATED = 'E_SIGN_VNEID_CERT_NOT_ACTIVATED';
const CAS_ERR_WORKFLOW_STEPS_INVALID = 'E_SIGN_WORKFLOW_STEPS_INVALID';
const CAS_ERR_REVIEW_TOKEN_INVALID = 'E_SIGN_REVIEW_TOKEN_INVALID';
/** `download-file` by `linkToken`: why CAS refused the emailed link. */
const CAS_SIGN_LINK_ERRORS: Record<string, SignLinkError> = {
  E_SIGN_LINK_INVALID: 'INVALID',
  E_SIGN_LINK_EXPIRED: 'EXPIRED',
  E_SIGN_LINK_LOCKED: 'LOCKED',
  E_SIGN_SIGNER_MISMATCH: 'SIGNER_MISMATCH',
};
const CAS_PROVIDER_BUSY_CODES = new Set([
  'E_SIGN_CERT_PROVIDER_UNAVAILABLE',
  CAS_ERR_LOOKUP_BUSY,
  'E_SIGN_QUEUE_UNAVAILABLE',
]);

export class CasESignError extends Error {
  readonly status?: number;
  readonly errorCode?: string;
  readonly errorType?: string;
  readonly casRequestId?: string;
  /** From CAS's `X-RateLimit-Retry-After` header on a 429, when present. */
  readonly retryAfterSeconds?: number;
  /** CAS's own `errorMessage` (Vietnamese, user-facing), when it sent one. */
  readonly casMessage?: string;

  constructor(
    message: string,
    details: {
      status?: number;
      errorCode?: string;
      errorType?: string;
      casRequestId?: string;
      retryAfterSeconds?: number;
      casMessage?: string;
    } = {}
  ) {
    super(message);
    this.name = 'CasESignError';
    this.status = details.status;
    this.errorCode = details.errorCode;
    this.errorType = details.errorType;
    this.casRequestId = details.casRequestId;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.casMessage = details.casMessage;
  }
}

interface CasErrorBody {
  requestId?: string;
  errorCode?: string;
  errorMessage?: string;
  errorType?: string;
}

interface CasRequestDocumentResponse {
  requestId: string;
  pushSignRequestDocument?: SubmitDocumentResult;
  signRequestDocument?: SubmitDocumentResult;
}

interface CasRequestStatusResponse {
  requestId: string;
  signRequestStatus: RequestStatusResult;
}

interface CasSigningRoundResponse {
  requestId: string;
  signingRound?: SigningRoundDetail;
}

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const int = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** CAS's `remoteSign` object, with every field defaulted -- a partial
 * object (e.g. request-document's {status, sendCount, maxSends}) must not
 * leave `undefined` flags for the UI to trip on. */
export function toRemoteSignState(raw: unknown): RemoteSignState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  return {
    provider: str(r.provider) ?? 'VNEID',
    status: str(r.status) ?? 'SENDING',
    sendCount: int(r.sendCount),
    maxSends: int(r.maxSends),
    sentAt: str(r.sentAt),
    expiresAt: str(r.expiresAt),
    canResend: r.canResend === true,
    canCancel: r.canCancel === true,
    nextSendCredits: int(r.nextSendCredits),
    canSend: r.canSend === true,
    errorCode: str(r.errorCode),
    errorMessage: str(r.errorMessage),
  };
}

const records = (value: unknown): Record<string, unknown>[] =>
  (Array.isArray(value) ? value : []).filter(
    (item): item is Record<string, unknown> => !!item && typeof item === 'object'
  );

function toBusiness(raw: unknown): WorkflowBusiness | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  return { name: str(r.name), taxCode: str(r.taxCode) };
}

function toWorkflowStep(r: Record<string, unknown>, index: number): WorkflowStepView {
  const rs = r.remoteSign && typeof r.remoteSign === 'object' ? (r.remoteSign as Record<string, unknown>) : null;
  return {
    order: int(r.order) ?? index + 1,
    role: str(r.role),
    method: str(r.method) ?? 'VNEID',
    status: str(r.status) ?? 'WAITING',
    signer: str(r.signer),
    email: str(r.email),
    signedAt: str(r.signedAt),
    orgIdSigned: str(r.orgIdSigned),
    rejectReason: str(r.rejectReason),
    locked: r.locked === true,
    linkExpiresAt: str(r.linkExpiresAt),
    notifyChannel: str(r.notifyChannel),
    remoteSign: rs
      ? { status: str(rs.status), sentAt: str(rs.sentAt), expiresAt: str(rs.expiresAt), errorCode: str(rs.errorCode) }
      : null,
  };
}

/** CAS's `workflow` object (business workflow parent), every field
 * defaulted and steps sorted by `order`. */
export function toWorkflowView(raw: unknown): WorkflowView | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const steps = records(r.steps)
    .map(toWorkflowStep)
    .sort((a, b) => a.order - b.order);
  return {
    kind: str(r.kind) ?? 'BUSINESS',
    status: str(r.status) ?? 'AWAITING_AUTH',
    currentStep: int(r.currentStep) ?? 0,
    totalSteps: int(r.totalSteps) ?? steps.length,
    creditsUsed: int(r.creditsUsed),
    business: toBusiness(r.business),
    confirmedAt: str(r.confirmedAt),
    stopReason: str(r.stopReason),
    steps,
    canRefreshQr: r.canRefreshQr === true,
    canCancel: r.canCancel === true,
    canUnlockLink: r.canUnlockLink === true,
    canNewLink: r.canNewLink === true,
  };
}

function toReviewItem(r: Record<string, unknown>): ReviewItem | null {
  const signRequestId = str(r.signRequestId);
  if (!signRequestId) return null;
  return {
    signRequestId,
    documentName: str(r.documentName) ?? '',
    templateKey: str(r.templateKey),
    status: str(r.status) ?? '',
    currentStep: int(r.currentStep) ?? 0,
    totalSteps: int(r.totalSteps) ?? 0,
    createdAt: str(r.createdAt),
    completedAt: str(r.completedAt),
    steps: records(r.steps)
      .map((s, i) => ({
        order: int(s.order) ?? i + 1,
        role: str(s.role),
        method: str(s.method) ?? '',
        status: str(s.status) ?? '',
        signer: str(s.signer),
        signedAt: str(s.signedAt),
      }))
      .sort((a, b) => a.order - b.order),
  };
}

/** A signing-link step's `signatureFields`, flipped to the UI convention;
 * malformed items are skipped. */
function toSignLinkFields(raw: unknown): SignLinkField[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const field = fromCasConvention(item);
    if (!field) return [];
    const fieldType = str((item as Record<string, unknown>).fieldType) ?? 'SIGNATURE';
    return [{ ...field, fieldType }];
  });
}

/** `signRequestStatus` of a request-status call by `linkToken`, every field defaulted. */
export function toSignLinkStatus(raw: unknown): SignLinkStatus {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const signRequestId = str(r.signRequestId);
  if (!signRequestId) throw new Error('CAS signing-link status carried no signRequestId');
  const step = r.step && typeof r.step === 'object' ? (r.step as Record<string, unknown>) : null;
  const rs = r.remoteSign && typeof r.remoteSign === 'object' ? (r.remoteSign as Record<string, unknown>) : null;
  return {
    mode: str(r.mode) ?? 'SIGN',
    signRequestId,
    parentSignRequestId: str(r.parentSignRequestId),
    documentName: str(r.documentName),
    business: toBusiness(r.business),
    step: step
      ? {
          order: int(step.order),
          totalSteps: int(step.totalSteps),
          role: str(step.role),
          signer: str(step.signer),
          status: str(step.status),
          linkExpiresAt: str(step.linkExpiresAt),
          orgIdSigned: str(step.orgIdSigned),
          signatureFields: toSignLinkFields(step.signatureFields),
        }
      : null,
    workflowStatus: str(r.workflowStatus),
    remoteSign: rs
      ? {
          status: str(rs.status) ?? 'NOT_SENT',
          sentAt: str(rs.sentAt),
          expiresAt: str(rs.expiresAt),
          errorCode: str(rs.errorCode),
          sendCount: int(rs.sendCount),
          maxSends: int(rs.maxSends),
          canSend: rs.canSend === true,
        }
      : null,
  };
}

function toCreditOrder(raw: unknown): CreditOrder {
  if (!raw || typeof raw !== 'object') {
    throw new Error('CAS credit order response carried no order');
  }
  const r = raw as Record<string, unknown>;
  const orderId = str(r.orderId);
  if (!orderId) throw new Error('CAS credit order response carried no orderId');
  return {
    orderId,
    status: str(r.status) ?? 'PENDING',
    quantity: int(r.quantity) ?? 0,
    amount: int(r.amount) ?? 0,
    currency: str(r.currency) ?? 'VND',
    checkoutUrl: str(r.checkoutUrl),
    qrCode: str(r.qrCode),
    bin: str(r.bin),
    accountNumber: str(r.accountNumber),
    accountName: str(r.accountName),
    expiredAt: str(r.expiredAt),
    paidAt: str(r.paidAt),
    creditedAt: str(r.creditedAt),
    creditAccessToken: r.status === 'PAID' ? str(r.creditAccessToken) : null,
  };
}

function toCertLookup(raw: unknown): CertLookupResult {
  if (!raw || typeof raw !== 'object') {
    throw new Error('CAS certificate lookup response carried no certLookup');
  }
  const r = raw as Record<string, unknown>;
  const lookupId = str(r.lookupId);
  if (!lookupId) throw new Error('CAS certificate lookup response carried no lookupId');
  const certificates = (Array.isArray(r.certificates) ? r.certificates : [])
    .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
    .filter((c) => typeof c.credentialId === 'string' && c.credentialId.length > 0)
    .map((c) => ({
      credentialId: c.credentialId as string,
      serialNumber: str(c.serialNumber) ?? '',
      holderName: str(c.holderName),
      issuer: str(c.issuer),
      provider: str(c.provider),
      validFrom: str(c.validFrom),
      validTo: str(c.validTo),
      selectable: c.selectable === true,
    }));
  return {
    lookupId,
    provider: str(r.provider) ?? 'VNEID',
    expiresAt: str(r.expiresAt),
    total: int(r.total) ?? certificates.length,
    certificates,
  };
}

/**
 * Real CAS adapter — the only CasProvider implementation. Ported from
 * x-sign-api/src/infrastructure/external-clients/cas-esign/index.ts —
 * same auth headers, same 2-endpoint quirks (submit response entity renamed,
 * download-file's dual response shape), no behavior invented here.
 *
 * `baseUrl`/`clientId`/`apiKey` are injected by the caller (see
 * lib/cas/getCasProvider.ts, which reads them from lib/env.ts) — this class
 * never reads process.env or hardcodes any endpoint/credential itself.
 */
export class CasEsignProvider implements CasProvider {
  constructor(
    private readonly baseUrl: string,
    private readonly clientId: string,
    private readonly apiKey: string
  ) {}

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Accept: 'application/json',
      'x-client-id': this.clientId,
      'x-secret-key': this.apiKey,
      ...extra,
    };
  }

  private buildUrl(path: string): string {
    return new URL(path.replace(/^\//, ''), this.baseUrl.replace(/\/?$/, '/')).toString();
  }

  private async parseResponse(response: Response): Promise<unknown> {
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.toLowerCase().includes('application/json')) return response.json();
    const text = await response.text();
    return text.length > 0 ? text : undefined;
  }

  private toError(path: string, response: Response, body: unknown): CasESignError {
    const err = (body ?? {}) as CasErrorBody;
    const message = err.errorMessage ?? (typeof body === 'string' ? body : JSON.stringify(body));
    const retryAfter = Number(response.headers.get('x-ratelimit-retry-after'));
    return new CasESignError(
      `CasESign ${path} failed: ${response.status} ${err.errorCode ?? ''} ${message}`.trim(),
      {
        status: response.status,
        errorCode: err.errorCode,
        errorType: err.errorType,
        casRequestId: err.requestId,
        retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
        casMessage: typeof err.errorMessage === 'string' ? err.errorMessage : undefined,
      }
    );
  }

  private async postJson<TRes>(
    path: string,
    data: object,
    timeoutMs: number = CAS_JSON_TIMEOUT_MS
  ): Promise<TRes> {
    const url = this.buildUrl(path);
    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(data),
      },
      timeoutMs
    );
    const parsed = await this.parseResponse(response);
    if (!response.ok) throw this.toError(path, response, parsed);
    return parsed as TRes;
  }

  private async getJson<TRes>(
    path: string,
    timeoutMs: number = CAS_JSON_TIMEOUT_MS
  ): Promise<TRes> {
    const url = this.buildUrl(path);
    const response = await fetchWithTimeout(
      url,
      { method: 'GET', headers: this.buildHeaders() },
      timeoutMs
    );
    const parsed = await this.parseResponse(response);
    if (!response.ok) throw this.toError(path, response, parsed);
    return parsed as TRes;
  }

  async submitDocument(input: SubmitDocumentInput): Promise<SubmitDocumentResult> {
    const path = '/esign/request-document';
    const form = new FormData();
    form.append('signRequestId', input.signRequestId);
    form.append('documentName', input.documentName);
    // CAS no longer infers the flow from the fields sent: `flow` must name it,
    // and each flow rejects (E_SIGN_FLOW_INVALID) fields that belong to
    // another. SUBMIT = business workflow, VNEID_SELF = personal VNeID,
    // omitted = Cas ID (which must not carry provider/lookupId/credentialId).
    const workflow = input.steps && input.steps.length > 0 ? input.steps : null;
    const vneidSelf = !workflow && input.provider === 'VNEID';
    if (workflow) form.append('flow', 'SUBMIT');
    else if (vneidSelf) form.append('flow', 'VNEID_SELF');
    // Business workflow: boxes live in each step; the top-level
    // signatureFields/taxCode/signType/identificationNumber are not allowed.
    if (workflow) {
      form.append(
        'steps',
        JSON.stringify(
          workflow.map((step) => ({
            method: step.method,
            ...(step.role ? { role: step.role } : {}),
            ...(methodTakesCccd(step.method) ? { identificationNumber: step.identificationNumber } : {}),
            ...(step.method === 'VNEID' ? { email: step.email } : {}),
            signatureFields: step.signatureFields,
          }))
        )
      );
      if (input.templateKey) form.append('templateKey', input.templateKey);
    } else {
      form.append('signatureFields', JSON.stringify(input.signatureFields));
    }
    if (input.organizationName) form.append('organizationName', input.organizationName);
    // VNEID_SELF accepts no taxCode and signType PERSONAL only.
    if (!workflow && input.signType && !(vneidSelf && input.signType !== 'PERSONAL')) {
      form.append('signType', input.signType);
    }
    if (!workflow && !vneidSelf && input.taxCode) form.append('taxCode', input.taxCode);
    if (input.language) form.append('language', input.language);
    if (!workflow && input.identificationNumber) form.append('identificationNumber', input.identificationNumber);
    if (vneidSelf) {
      form.append('provider', 'VNEID');
      if (input.lookupId) form.append('lookupId', input.lookupId);
      if (input.credentialId) form.append('credentialId', input.credentialId);
    }
    form.append(
      'file',
      new Blob([input.file.buffer as unknown as BlobPart], {
        type: input.file.contentType ?? 'application/pdf',
      }),
      input.file.filename
    );

    const response = await fetchWithTimeout(
      this.buildUrl(path),
      {
        method: 'POST',
        headers: this.buildHeaders(),
        body: form,
      },
      CAS_FILE_TIMEOUT_MS
    );
    const parsed = (await this.parseResponse(response)) as CasRequestDocumentResponse;
    if (!response.ok) throw this.toError(path, response, parsed);

    // CAS renamed `signRequestDocument` to `pushSignRequestDocument` when it
    // merged the two submit endpoints — read both defensively.
    const result = parsed.pushSignRequestDocument ?? parsed.signRequestDocument;
    if (!result) throw new Error('CAS submit succeeded but carried no sign-request entity');
    return result;
  }

  async requestStatus(signRequestId: string): Promise<RequestStatusResult> {
    const response = await this.postJson<CasRequestStatusResponse>('/esign/request-status', {
      signRequestId,
    });
    const status = response.signRequestStatus;
    return {
      ...status,
      ...(status.remoteSign ? { remoteSign: toRemoteSignState(status.remoteSign) } : {}),
      ...(status.workflow ? { workflow: toWorkflowView(status.workflow) } : {}),
    };
  }

  async startReview(): Promise<ReviewStart> {
    const response = await this.postJson<{ signRequestStatus?: Record<string, unknown> }>(
      '/esign/request-status',
      { review: true }
    );
    const r = response.signRequestStatus ?? {};
    const reviewToken = str(r.reviewToken);
    if (!reviewToken) throw new Error('CAS review response carried no reviewToken');
    return {
      reviewToken,
      status: str(r.status) ?? 'PENDING',
      qrContent: str(r.qrContent),
      qrExpiresAt: str(r.qrExpiresAt),
    };
  }

  async getReview(reviewToken: string, page = 1): Promise<ReviewList> {
    const response = await this.postJson<{ signRequestStatus?: Record<string, unknown> }>(
      '/esign/request-status',
      { reviewToken, page }
    );
    const r = response.signRequestStatus ?? {};
    const items = records(r.items)
      .map(toReviewItem)
      .filter((item): item is ReviewItem => item !== null);
    return {
      reviewToken: str(r.reviewToken) ?? reviewToken,
      status: str(r.status) ?? 'PENDING',
      sessionExpiresAt: str(r.sessionExpiresAt),
      business: toBusiness(r.business),
      total: int(r.total) ?? items.length,
      page: int(r.page) ?? page,
      items,
    };
  }

  async checkCredits(identificationNumber: string, creditAccessToken: string): Promise<CreditCheck> {
    const response = await this.postJson<{ hasCredit?: unknown; availableCredits?: unknown }>(
      '/esign/credits/check',
      { identificationNumber, creditAccessToken }
    );
    const available = int(response.availableCredits);
    return {
      hasCredit: response.hasCredit === true,
      availableCredits: available !== null && available >= 0 ? Math.floor(available) : null,
    };
  }

  async getCreditPricing(): Promise<CreditPricing> {
    const response = await this.getJson<{ pricing?: Record<string, unknown> }>(
      '/esign/credits/pricing'
    );
    const p = response.pricing;
    const unitPrice = int(p?.unitPrice);
    if (!p || unitPrice === null) throw new Error('CAS pricing response carried no unitPrice');
    return {
      pricingId: str(p.pricingId) ?? '',
      name: str(p.name) ?? '',
      unitPrice,
      currency: str(p.currency) ?? 'VND',
      minQuantity: int(p.minQuantity) ?? 1,
      maxQuantity: int(p.maxQuantity) ?? 100,
    };
  }

  async createCreditOrder(input: CreateCreditOrderInput): Promise<CreditOrder> {
    const body: Record<string, unknown> = {
      identificationNumber: input.identificationNumber,
      quantity: input.quantity,
      returnUrl: input.returnUrl,
      cancelUrl: input.cancelUrl,
    };
    if (input.invoice && Object.keys(input.invoice).length > 0) body.invoice = input.invoice;
    const response = await this.postJson<{ order?: unknown }>('/esign/credits/orders', body);
    return toCreditOrder(response.order);
  }

  async getCreditOrder(orderId: string): Promise<CreditOrder> {
    const response = await this.getJson<{ order?: unknown }>(
      `/esign/credits/orders/${encodeURIComponent(orderId)}`
    );
    return toCreditOrder(response.order);
  }

  async lookupCertificates(
    identificationNumber: string,
    auth: { creditAccessToken: string } | { stepSignRequestId: string }
  ): Promise<CertLookupResult> {
    const response = await this.postJson<{ certLookup?: unknown }>('/esign/certs/lookup', {
      provider: 'VNEID',
      identificationNumber,
      // Business-workflow VNeID step: the step's id, no credit check (the
      // business paid). Personal signing: the CCCD's credit access token.
      ...('stepSignRequestId' in auth
        ? { signRequestId: auth.stepSignRequestId }
        : { creditAccessToken: auth.creditAccessToken }),
    });
    return toCertLookup(response.certLookup);
  }

  async submitStepVneid(input: SubmitStepVneidInput): Promise<SubmitStepVneidResult> {
    const path = '/esign/request-document';
    // Multipart like every request-document call, but with no file: CAS signs
    // the copy the step is waiting on. Only these fields -- any other one is
    // E_SIGN_FLOW_INVALID for VNEID_STEP.
    const form = new FormData();
    form.append('flow', 'VNEID_STEP');
    form.append('provider', 'VNEID');
    form.append('signRequestId', input.signRequestId);
    form.append('identificationNumber', input.identificationNumber);
    form.append('lookupId', input.lookupId);
    form.append('credentialId', input.credentialId);
    const response = await fetchWithTimeout(
      this.buildUrl(path),
      { method: 'POST', headers: this.buildHeaders(), body: form },
      CAS_JSON_TIMEOUT_MS
    );
    const parsed = (await this.parseResponse(response)) as CasRequestDocumentResponse;
    if (!response.ok) throw this.toError(path, response, parsed);
    const raw = (parsed.pushSignRequestDocument ?? parsed.signRequestDocument ?? {}) as unknown as Record<string, unknown>;
    return {
      signRequestId: str(raw.signRequestId) ?? input.signRequestId,
      state: str(raw.state),
      remoteSign: toRemoteSignState(raw.remoteSign),
    };
  }

  async getCertificateLookup(lookupId: string): Promise<CertLookupResult> {
    const response = await this.getJson<{ certLookup?: unknown }>(
      `/esign/certs/lookup/${encodeURIComponent(lookupId)}`
    );
    return toCertLookup(response.certLookup);
  }

  async requestAction(signRequestId: string, action: RequestAction): Promise<RequestActionResult> {
    const response = await this.postJson<{ requestAction?: Record<string, unknown> }>(
      '/esign/request-action',
      { signRequestId, action }
    );
    const r = response.requestAction ?? {};
    const wf = r.workflow && typeof r.workflow === 'object' ? (r.workflow as Record<string, unknown>) : null;
    const step = r.step && typeof r.step === 'object' ? (r.step as Record<string, unknown>) : null;
    return {
      signRequestId: str(r.signRequestId) ?? signRequestId,
      action: str(r.action) ?? action,
      remoteSign: toRemoteSignState(r.remoteSign),
      workflow: wf ? { status: str(wf.status) ?? '' } : null,
      step: step ? { order: int(step.order) ?? 0, status: str(step.status) ?? '' } : null,
      qrContent: str(r.qrContent),
      qrExpiresAt: str(r.qrExpiresAt),
    };
  }

  async rejectStep(stepSignRequestId: string, identificationNumber: string, reason: string | null): Promise<void> {
    await this.postJson('/esign/request-action', {
      signRequestId: stepSignRequestId,
      action: 'REJECT',
      identificationNumber,
      ...(reason ? { reason } : {}),
    });
  }

  async downloadFile(identityKey: string): Promise<DownloadFileResult> {
    return this.postForPdf({ identityKey });
  }

  async downloadFileByLink(linkToken: string, identificationNumber: string): Promise<DownloadFileResult> {
    return this.postForPdf({ linkToken, identificationNumber });
  }

  async getSignLinkStatus(linkToken: string, identificationNumber: string): Promise<SignLinkStatus> {
    const response = await this.postJson<{ signRequestStatus?: unknown }>('/esign/request-status', {
      linkToken,
      identificationNumber,
    });
    return toSignLinkStatus(response.signRequestStatus);
  }

  /** `download-file`: by `identityKey`, or by an emailed `linkToken` + the
   * signer's CCCD (citizen ID). Same response either way (PDF, or a JSON error). */
  private async postForPdf(body: Record<string, string>): Promise<DownloadFileResult> {
    const path = '/esign/download-file';
    const response = await fetchWithTimeout(
      this.buildUrl(path),
      {
        method: 'POST',
        headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      },
      CAS_FILE_TIMEOUT_MS
    );
    const raw = new Uint8Array(await response.arrayBuffer());
    const contentType = response.headers.get('content-type');

    if (!response.ok) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(raw).toString('utf8'));
      } catch {
        parsed = Buffer.from(raw).toString('utf8');
      }
      throw this.toError(path, response, parsed);
    }

    const bytes = readPdfFromResponseBody(raw, contentType);
    return { bytes, contentType: 'application/pdf' };
  }

  async getSigningRound(orgIdSigned: string): Promise<SigningRoundResult> {
    const response = await this.getJson<CasSigningRoundResponse>(
      `/esign/signing-round/${encodeURIComponent(orgIdSigned)}`
    );
    return { signingRound: response.signingRound ?? null };
  }

  isPersonNotFoundError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === CAS_ERR_PERSON_NOT_FOUND;
  }

  /** 429 from CAS's own per-client limit. The lookup queue being busy
   * (also a 429, `E_SIGN_VNEID_LOOKUP_BUSY`) is isProviderBusyError instead. */
  isRateLimitedError(error: unknown): boolean {
    return (
      error instanceof CasESignError &&
      error.status === 429 &&
      error.errorCode !== CAS_ERR_LOOKUP_BUSY
    );
  }

  isSigningRoundNotFoundError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === CAS_ERR_SIGNING_ROUND_NOT_FOUND;
  }

  isCertificateNotFoundError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === CAS_ERR_CERTIFICATE_NOT_FOUND;
  }

  isCreditRequiredError(error: unknown): boolean {
    return (
      error instanceof CasESignError &&
      (error.errorCode === CAS_ERR_CREDIT_REQUIRED || error.status === 402)
    );
  }

  isCreditAccessDeniedError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === CAS_ERR_CREDIT_ACCESS_DENIED;
  }

  isLookupNotFoundError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === CAS_ERR_LOOKUP_NOT_FOUND;
  }

  isWorkflowStepsInvalidError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === CAS_ERR_WORKFLOW_STEPS_INVALID;
  }

  isReviewTokenInvalidError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === CAS_ERR_REVIEW_TOKEN_INVALID;
  }

  isCredentialInvalidError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === 'E_SIGN_VNEID_CREDENTIAL_INVALID';
  }

  isSendLimitError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === 'E_SIGN_VNEID_SEND_LIMIT';
  }

  isActionNotAllowedError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === 'E_SIGN_ACTION_NOT_ALLOWED';
  }

  signLinkError(error: unknown): SignLinkError | null {
    if (!(error instanceof CasESignError) || !error.errorCode) return null;
    return CAS_SIGN_LINK_ERRORS[error.errorCode] ?? null;
  }

  isProviderBusyError(error: unknown): boolean {
    return (
      error instanceof CasESignError &&
      error.errorCode !== undefined &&
      CAS_PROVIDER_BUSY_CODES.has(error.errorCode)
    );
  }

  isCertNotActivatedError(error: unknown): boolean {
    return error instanceof CasESignError && error.errorCode === CAS_ERR_CERT_NOT_ACTIVATED;
  }
}

// Re-exported so route handlers/logging can redact request bodies consistently.
export { sanitizeLogText };
