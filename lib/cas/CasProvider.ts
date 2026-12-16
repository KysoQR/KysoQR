/**
 * Port to the CAS e-signing API (Model B, document-push). One implementation,
 * `CasEsignProvider` — real HTTP calls to the CAS e-signing backend.
 *
 * Shapes below mirror x-sign-api's cas-esign/types.ts as closely as possible;
 * the business rules each real call must honor are enforced in the route
 * handlers that call this interface and in CasEsignProvider itself.
 */

import type { SignatureFieldProps } from '../domain/SignatureField';

/** A signature box in CAS's own convention (yRatio = bottom edge from page bottom). */
export interface CasSignatureField {
  page: number;
  xRatio: number;
  yRatio: number;
  widthRatio: number;
  heightRatio: number;
  fieldType: 'SIGNATURE';
}

export interface SubmitDocumentInput {
  signRequestId: string;
  signatureFields: CasSignatureField[];
  /** 10..240 chars, no control characters — caller must normalize first. */
  documentName: string;
  organizationName?: string | null;
  /** PERSONAL / BUSINESS: the signer must sign that way and can't switch in
   * Cas ID. Omit to let the signer choose. */
  signType?: 'PERSONAL' | 'BUSINESS' | null;
  /** BUSINESS only: the signer must use THIS enterprise's certificate. */
  taxCode?: string | null;
  language?: 'vi' | 'en' | null;
  file: { buffer: Buffer; filename: string; contentType?: string };
  /** Omit for QR-only signing; supply to also push a notification to Cas ID.
   * Required (12 digits) when `provider = VNEID`. */
  identificationNumber?: string | null;
  /** `VNEID`: sign with the person's VNeID certificate instead of Cas ID.
   * Needs `lookupId` + `credentialId` from `lookupCertificates`, and must
   * not carry `taxCode` or `signType = BUSINESS` (CAS rejects both). */
  provider?: SignProvider | null;
  lookupId?: string | null;
  credentialId?: string | null;
  /** Business workflow: 1..10 ordered steps, each
   * carrying its own boxes -- top-level `signatureFields`/`taxCode`/
   * `signType`/`identificationNumber` are then ignored by CAS (and not sent).
   * Never combined with `provider`. */
  steps?: WorkflowStepInput[] | null;
  /** Partner's template code (≤64), shown in the business review list. */
  templateKey?: string | null;
}

export const WORKFLOW_STEP_METHODS = ['VNEID', 'CAS_ID', 'CASID_ORG'] as const;
/** `VNEID`: a person signs with their VNeID certificate (link by email, or
 * in the Cas ID app when they have an account). `CAS_ID`: a person signs
 * only with a Cas ID certificate in the Cas ID app -- no signing page; the
 * CCCD (citizen ID) must have a Cas ID account (else E_SIGN_PERSON_NOT_FOUND).
 * `CASID_ORG`: the business signs with Cas ID. */
export type WorkflowStepMethod = (typeof WORKFLOW_STEP_METHODS)[number];

/** A method CAS reported (any string) as one we know; unknown → VNEID. */
export function toStepMethod(method: string): WorkflowStepMethod {
  return (WORKFLOW_STEP_METHODS as readonly string[]).includes(method)
    ? (method as WorkflowStepMethod)
    : 'VNEID';
}

/** Steps that name their signer by CCCD (everything but the business). */
export function methodTakesCccd(method: WorkflowStepMethod): boolean {
  return method !== 'CASID_ORG';
}

export interface WorkflowStepInput {
  method: WorkflowStepMethod;
  role?: string | null;
  /** 12 digits, unique across steps. Required for VNEID and CAS_ID; never
   * for CASID_ORG. */
  identificationNumber?: string | null;
  /** VNEID only (required): where CAS emails the signing link. */
  email?: string | null;
  signatureFields: CasSignatureField[];
}

/** CAS `flow`: VNEID_SELF = personal VNeID, SUBMIT = business workflow;
 * absent = Cas ID. */
export type SubmitFlow = 'VNEID_SELF' | 'SUBMIT';

/** Remote-signing providers CAS supports besides Cas ID itself. */
export type SignProvider = 'VNEID';

export interface SubmitDocumentResult {
  signRequestId: string;
  /** Cas ID signing only -- absent for VNeID. */
  signToken?: string | null;
  state: string;
  /** Cas ID signing only (e.g. https://scan2grant.bankhub.vn?signToken=...);
   * VNeID pushes straight to the VNeID app, no QR. */
  qrContent?: string | null;
  /** Set for VNeID signing. */
  provider?: SignProvider | null;
  /** VNeID only: the send state right after creation. */
  remoteSign?: { status: string; sendCount?: number; maxSends?: number } | null;
  /** Business workflow only: deadline of `qrContent` (3 minutes). */
  qrExpiresAt?: string | null;
  /** Business workflow only, e.g. {status: AWAITING_AUTH, totalSteps}. */
  workflow?: { status: string; totalSteps: number | null } | null;
}

// ---------------------------------------------------------------------------
// VNeID personal signing: credits, certificate lookup, remote-sign tracking
// ---------------------------------------------------------------------------

export interface CreditCheck {
  hasCredit: boolean;
  /** Usable now, credits held for an unfinished VNeID send already deducted. */
  availableCredits: number | null;
}

/** One signing credit is spent per VNeID send; credits belong to a CCCD. */
export interface CreditPricing {
  pricingId: string;
  name: string;
  /** VND per credit, VAT included. */
  unitPrice: number;
  currency: string;
  minQuantity: number;
  maxQuantity: number;
}

export const CREDIT_ORDER_STATUSES = [
  'PENDING',
  'PROCESSING',
  'PAID',
  'UNDERPAID',
  'EXPIRED',
  'CANCELLED',
] as const;
export type CreditOrderStatus = (typeof CREDIT_ORDER_STATUSES)[number];

export interface CreditOrder {
  orderId: string;
  /** Kept as string: an unknown future status must not crash the UI. */
  status: CreditOrderStatus | string;
  quantity: number;
  /** VND, VAT included. */
  amount: number;
  currency: string;
  /** payOS checkout page. */
  checkoutUrl: string | null;
  /** VietQR payload to render ourselves. */
  qrCode: string | null;
  bin: string | null;
  accountNumber: string | null;
  accountName: string | null;
  /** Payment deadline (15 minutes after creation). */
  expiredAt: string | null;
  paidAt: string | null;
  creditedAt: string | null;
  /** Only when `status = PAID`: what `checkCredits` / `lookupCertificates`
   * need for this order's CCCD (this app only). Each read mints a fresh one;
   * older ones stay valid until they expire (90 days by default). Never sent
   * on to the browser by the order status route. */
  creditAccessToken?: string | null;
}

export interface CreditOrderInvoice {
  buyerName?: string;
  buyerCompanyName?: string;
  buyerTaxCode?: string;
  buyerAddress?: string;
  buyerEmail?: string;
  buyerPhone?: string;
}

export interface CreateCreditOrderInput {
  identificationNumber: string;
  quantity: number;
  /** Must sit under a redirect URI registered for this app with CAS. */
  returnUrl: string;
  cancelUrl: string;
  /** Omit for no VAT invoice. */
  invoice?: CreditOrderInvoice | null;
}

export interface VneidCertificate {
  /** Temporary id, valid only inside its lookup session. */
  credentialId: string;
  /** Masked by CAS, e.g. "5401****0718". */
  serialNumber: string;
  /** Masked by CAS, e.g. "NGUYỄN *** AN". */
  holderName: string | null;
  issuer: string | null;
  provider: string | null;
  validFrom: string | null;
  validTo: string | null;
  /** false = revoked/expired, cannot sign with it. */
  selectable: boolean;
}

export interface CertLookupResult {
  /** Lookup session id, valid for 15 minutes; pass to submitDocument. */
  lookupId: string;
  provider: SignProvider | string;
  expiresAt: string | null;
  total: number;
  certificates: VneidCertificate[];
}

export const REMOTE_SIGN_STATUSES = [
  /** Business-workflow step only: nothing sent to VNeID yet. */
  'NOT_SENT',
  'SENDING',
  'WAITING_USER',
  'EXPIRED',
  'PROCESSING',
  'COMPLETED',
  'REJECTED',
  'FAILED',
  'CANCELLED',
] as const;
/** `CANCELLING` is returned by request-action right after a CANCEL, though
 * CAS's enum omits it -- so this stays an open string. */
export type RemoteSignStatus = (typeof REMOTE_SIGN_STATUSES)[number] | 'CANCELLING';

/** The 10 `remoteSign.errorCode` values CAS documents for FAILED/REJECTED. */
export const REMOTE_SIGN_ERROR_CODES = [
  'SIGN_CREDIT_INSUFFICIENT',
  'VNEID_CERT_NOT_FOUND',
  'VNEID_CERT_NOT_ACTIVATED',
  'VNEID_CERT_INVALID',
  'VNEID_CITIZEN_INFO_INVALID',
  'VNEID_REQUEST_IN_PROGRESS',
  'ESIGN_VNEID_REJECTED',
  'ESIGN_VNEID_EXPIRED',
  'ESIGN_CERT_PROVIDER_UNAVAILABLE',
  'ESIGN_EMBED_FAILED',
] as const;
export type RemoteSignErrorCode = (typeof REMOTE_SIGN_ERROR_CODES)[number];

export interface RemoteSignState {
  provider: SignProvider | string;
  status: RemoteSignStatus | string;
  sendCount: number | null;
  /** 3 per CAS docs. */
  maxSends: number | null;
  sentAt: string | null;
  /** Deadline for the person to confirm in the VNeID app. */
  expiresAt: string | null;
  canResend: boolean;
  canCancel: boolean;
  /** Credits a RESEND would cost (0 = free). */
  nextSendCredits: number | null;
  /** Business-workflow step only: the signer may send (again) via VNEID_STEP. */
  canSend: boolean;
  errorCode: RemoteSignErrorCode | string | null;
  errorMessage: string | null;
}

/** `flow = VNEID_STEP`: send a business-workflow step to the signer's
 * VNeID app. No file -- CAS signs the copy the step is waiting on. */
export interface SubmitStepVneidInput {
  /** The STEP's id (from the signing link's request-status; opaque, not
   * derived from the parent's), never the parent's. */
  signRequestId: string;
  identificationNumber: string;
  lookupId: string;
  credentialId: string;
}

export interface SubmitStepVneidResult {
  signRequestId: string;
  state: string | null;
  remoteSign: RemoteSignState | null;
}

// ---------------------------------------------------------------------------
// Business workflow via VNeID
// ---------------------------------------------------------------------------

export const WORKFLOW_STATUSES = [
  'AWAITING_AUTH',
  'RUNNING',
  'COMPLETED',
  'STOPPED',
  'EXPIRED',
  'CANCELLED',
] as const;
/** `CANCELLING` comes back from request-action right after a CANCEL,
 * `STOPPING` right after a signer's REJECT (then `STOPPED`). Kept open: an
 * unknown future status must not crash the UI. */
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number] | 'CANCELLING' | 'STOPPING';

export const WORKFLOW_STEP_STATUSES = [
  'WAITING',
  'ACTIVE',
  'LOCKED',
  'SENT',
  'SIGNED',
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
] as const;
export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number];

export interface WorkflowStepView {
  order: number;
  role: string | null;
  method: WorkflowStepMethod | string;
  /** `LOCKED`: the emailed link locked after 3 wrong CCCD entries. */
  status: WorkflowStepStatus | string;
  /** Masked CCCD, e.g. "001******345". */
  signer: string | null;
  /** Masked email, e.g. "a***@example.com". */
  email: string | null;
  signedAt: string | null;
  /** This step's code printed on its signature box, for the signing-round
   * lookup. Set once the step is SIGNED. */
  orgIdSigned: string | null;
  rejectReason: string | null;
  locked: boolean;
  linkExpiresAt: string | null;
  /** How CAS told this signer it is their turn; null until the step starts.
   * `CAS_ID`: in the Cas ID app (always for CAS_ID / CASID_ORG, and for a VNEID
   * signer who already has a Cas ID) -- no email, no `/s/` link.
   * `EMAIL`: an email with the `/s/{linkToken}` signing link. */
  notifyChannel: NotifyChannel | string | null;
  remoteSign: {
    status: string | null;
    sentAt: string | null;
    expiresAt: string | null;
    errorCode: string | null;
  } | null;
}

export type NotifyChannel = 'CAS_ID' | 'EMAIL';

export interface WorkflowBusiness {
  name: string | null;
  taxCode: string | null;
}

export interface WorkflowView {
  kind: string;
  status: WorkflowStatus | string;
  /** 0 until the business confirms on Cas ID. */
  currentStep: number;
  totalSteps: number;
  creditsUsed: number | null;
  /** Known only after the business confirms. */
  business: WorkflowBusiness | null;
  confirmedAt: string | null;
  stopReason: string | null;
  steps: WorkflowStepView[];
  canRefreshQr: boolean;
  canCancel: boolean;
  canUnlockLink: boolean;
  canNewLink: boolean;
}

/** `review: true` -- a QR the business scans with Cas ID to open its list. */
export interface ReviewStart {
  reviewToken: string;
  status: string;
  qrContent: string | null;
  qrExpiresAt: string | null;
}

export interface ReviewItemStep {
  order: number;
  role: string | null;
  method: string;
  status: string;
  signer: string | null;
  signedAt: string | null;
}

export interface ReviewItem {
  signRequestId: string;
  documentName: string;
  templateKey: string | null;
  /** Same values as `workflow.status`. */
  status: string;
  currentStep: number;
  totalSteps: number;
  createdAt: string | null;
  completedAt: string | null;
  steps: ReviewItemStep[];
}

/** `reviewToken` (+ page): PENDING until confirmed, then the list (50/page, newest first). */
export interface ReviewList {
  reviewToken: string;
  status: 'PENDING' | 'CONFIRMED' | string;
  sessionExpiresAt: string | null;
  business: WorkflowBusiness | null;
  total: number;
  page: number;
  items: ReviewItem[];
}

export type RequestAction = 'RESEND' | 'CANCEL' | 'REFRESH_QR' | 'UNLOCK_LINK' | 'NEW_LINK';
export const REQUEST_ACTIONS: readonly RequestAction[] = [
  'RESEND',
  'CANCEL',
  'REFRESH_QR',
  'UNLOCK_LINK',
  'NEW_LINK',
];

export interface RequestActionResult {
  signRequestId: string;
  action: string;
  /** Transitional state: SENDING after RESEND, CANCELLING after CANCEL. */
  remoteSign: RemoteSignState | null;
  /** Business workflow: {status: CANCELLING} after CANCEL. */
  workflow?: { status: string } | null;
  /** Business workflow: {order, status: ACTIVE} after UNLOCK_LINK / NEW_LINK. */
  step?: { order: number; status: string } | null;
  /** Business workflow: the new QR after REFRESH_QR. */
  qrContent?: string | null;
  qrExpiresAt?: string | null;
}

/**
 * Mirrors the real CAS `request-status` response. `expiresIn` is NOT
 * documented on CAS's official API reference -- treat it as unconfirmed.
 */
export interface RequestStatusResult {
  signRequestId: string;
  state: string;
  lastUpdatedAt: string | null;
  signedAt: string | null;
  identityKey: string | null;
  identityKeyExpiresAt: string | null;
  /** Code printed on the signed PDF, for the signing-round lookup. Set when
   * COMPLETED; always null for a business workflow (each step carries its
   * own in `workflow.steps[].orgIdSigned`). */
  orgIdSigned?: string | null;
  /** Unconfirmed against official CAS docs — optional, UI must tolerate absence. */
  expiresIn?: number | null;
  /** The `flow` the request was created with; absent for Cas ID. */
  flow?: SubmitFlow | string | null;
  /** VNeID personal signing only. */
  remoteSign?: RemoteSignState | null;
  /** Business workflow only. */
  workflow?: WorkflowView | null;
}

/** `E_SIGN_LINK_INVALID` (unknown link / request over), `E_SIGN_LINK_EXPIRED`,
 * `E_SIGN_LINK_LOCKED` (3 wrong CCCDs), `E_SIGN_SIGNER_MISMATCH` (wrong
 * CCCD; CAS's message says how many tries are left). */
export type SignLinkError = 'INVALID' | 'EXPIRED' | 'LOCKED' | 'SIGNER_MISMATCH';

/** A VNeID send of a business-workflow step (signing page only). Up to
 * `maxSends` (5) per step, no extra credit. */
export interface SignLinkRemoteSign {
  /** NOT_SENT | SENDING | WAITING_USER | PROCESSING | COMPLETED | EXPIRED | FAILED | REJECTED | CANCELLED */
  status: string;
  sentAt: string | null;
  expiresAt: string | null;
  errorCode: string | null;
  sendCount: number | null;
  maxSends: number | null;
  canSend: boolean;
}

export interface SignLinkStep {
  order: number | null;
  totalSteps: number | null;
  role: string | null;
  /** Masked CCCD. */
  signer: string | null;
  status: string | null;
  linkExpiresAt: string | null;
  /** This step's signing-round code, once signed. */
  orgIdSigned: string | null;
  /** The step's signature boxes, converted to the UI convention (yRatio =
   * top edge from the page top) -- the downloaded file does not carry them. */
  signatureFields: SignLinkField[];
}

export interface SignLinkField extends SignatureFieldProps {
  fieldType: 'SIGNATURE' | 'INITIAL' | 'STAMP' | string;
}

export interface SignLinkWorkflowStep {
  order: number;
  role: string | null;
  method: WorkflowStepMethod | string;
  status: WorkflowStepStatus | string;
  /** Masked CCCD, e.g. "001******345". */
  signer: string | null;
  signedAt: string | null;
  orgIdSigned: string | null;
}

/** `request-status` by `linkToken` + CCCD: checks the CCCD (a wrong one
 * counts toward the lock) and says what the link is for. */
export interface SignLinkStatus {
  /** SIGN: this person's turn. DOWNLOAD: the workflow is done, final copy only. */
  mode: 'SIGN' | 'DOWNLOAD' | string;
  /** SIGN: the STEP's id (certs/lookup, VNEID_STEP, REJECT). DOWNLOAD: the parent's. */
  signRequestId: string;
  parentSignRequestId: string | null;
  documentName: string | null;
  business: WorkflowBusiness | null;
  step: SignLinkStep | null;
  workflowStatus: string | null;
  /** SIGN only. */
  remoteSign: SignLinkRemoteSign | null;
  /** Sanitized workflow steps (no email), attached by /api/sign/link when available. */
  workflowSteps?: SignLinkWorkflowStep[];
}

export interface DownloadFileResult {
  bytes: Uint8Array;
  contentType: string;
}

export interface SigningRoundCertParty {
  commonName: string | null;
  organization?: string | null;
  country: string | null;
  taxOrCitizenId?: string | null;
}

export interface SigningRoundCertificate {
  issuer: SigningRoundCertParty;
  signer: SigningRoundCertParty;
  documentIntegrity: string;
  validFrom: string | null;
  validTo: string | null;
  signatureValidity: string;
  hasTimestamp: string;
  signedAtLong: string | null;
}

/** CAS hasn't documented this object's fields; rendered generically. */
export type SigningRoundDevice = Record<string, unknown>;

export interface SigningRoundDetail {
  device: SigningRoundDevice;
  signer: { displayName: string };
  authMethod: string;
  signedAt: string | null;
  certificate: SigningRoundCertificate;
}

export interface SigningRoundResult {
  signingRound: SigningRoundDetail | null;
}

export interface CasProvider {
  submitDocument(input: SubmitDocumentInput): Promise<SubmitDocumentResult>;
  requestStatus(signRequestId: string): Promise<RequestStatusResult>;
  downloadFile(identityKey: string): Promise<DownloadFileResult>;
  /** The PDF behind a signing link CAS emailed to a business-workflow
   * signer: the copy awaiting their signature (earlier steps' signatures
   * in), or the final one once the workflow is done. The CCCD must be that
   * step's signer -- 3 wrong tries lock the link. */
  downloadFileByLink(linkToken: string, identificationNumber: string): Promise<DownloadFileResult>;
  /** What a signing link is for (and whether the CCCD is its signer). */
  getSignLinkStatus(linkToken: string, identificationNumber: string): Promise<SignLinkStatus>;
  getSigningRound(orgIdSigned: string): Promise<SigningRoundResult>;

  // VNeID personal signing (needs the `esign:vneid` scope on this client).
  /** Whether this CCCD has at least 1 credit left, and how many it can use
   * right now (null when CAS leaves `availableCredits` out). Needs the
   * `creditAccessToken` of a paid order for this CCCD, else 403 (see
   * isCreditAccessDeniedError). */
  checkCredits(identificationNumber: string, creditAccessToken: string): Promise<CreditCheck>;
  getCreditPricing(): Promise<CreditPricing>;
  createCreditOrder(input: CreateCreditOrderInput): Promise<CreditOrder>;
  getCreditOrder(orderId: string): Promise<CreditOrder>;
  /** Personal signing: needs the CCCD's `creditAccessToken` (else 403, see
   * isCreditAccessDeniedError) and ≥1 credit on it (else 402, see
   * isCreditRequiredError). Business-workflow step: the step's
   * `stepSignRequestId` instead, no credit check. */
  lookupCertificates(
    identificationNumber: string,
    auth: { creditAccessToken: string } | { stepSignRequestId: string }
  ): Promise<CertLookupResult>;
  /** Business-workflow VNeID step: send (or resend, up to 5 times, no extra
   * credit) the step to the signer's VNeID app. */
  submitStepVneid(input: SubmitStepVneidInput): Promise<SubmitStepVneidResult>;
  getCertificateLookup(lookupId: string): Promise<CertLookupResult>;
  requestAction(signRequestId: string, action: RequestAction): Promise<RequestActionResult>;
  /** `request-action` REJECT for a business workflow's VNeID step: the step's
   * signer (CCCD) declines, which stops the whole workflow. `reason` (≤500)
   * goes into the stop email. Kept out of REQUEST_ACTIONS on purpose. */
  rejectStep(
    stepSignRequestId: string,
    identificationNumber: string,
    reason: string | null
  ): Promise<void>;

  // Business workflow review ("Submitted requests").
  startReview(): Promise<ReviewStart>;
  getReview(reviewToken: string, page?: number): Promise<ReviewList>;

  /** True when `error` is CAS's "identificationNumber is not a registered Cas ID user". */
  isPersonNotFoundError(error: unknown): boolean;
  /** True when `error` is CAS's HTTP 429 (rate limited). */
  isRateLimitedError(error: unknown): boolean;
  /** True when `error` is CAS's "signing round not found / not completed yet". */
  isSigningRoundNotFoundError(error: unknown): boolean;
  /** True when `error` is CAS's "no digital certificate on file for this
   * person" -- distinct from isPersonNotFoundError (that one triggers an
   * automatic QR-only retry; this one means the identificationNumber IS a
   * known Cas ID user, but has no CTS/certificate registered at all, so
   * retrying can't help). */
  isCertificateNotFoundError(error: unknown): boolean;
  /** HTTP 402 `E_SIGN_CREDIT_REQUIRED`: the CCCD has no credit left. */
  isCreditRequiredError(error: unknown): boolean;
  /** HTTP 403 `E_SIGN_CREDIT_ACCESS_DENIED`: `creditAccessToken` wrong,
   * missing, expired, or for another app / CCCD. */
  isCreditAccessDeniedError(error: unknown): boolean;
  /** `E_SIGN_VNEID_LOOKUP_NOT_FOUND`: lookup session gone/expired -- look up again. */
  isLookupNotFoundError(error: unknown): boolean;
  /** Certificate provider down (`E_SIGN_CERT_PROVIDER_UNAVAILABLE`) or the
   * lookup/action queue busy (`E_SIGN_VNEID_LOOKUP_BUSY`, `E_SIGN_QUEUE_UNAVAILABLE`). */
  isProviderBusyError(error: unknown): boolean;
  /** HTTP 400 `E_SIGN_VNEID_CERT_NOT_ACTIVATED` (VNeID status 4030): the
   * CCCD has a certificate, not activated yet in the VNeID app. */
  isCertNotActivatedError(error: unknown): boolean;
  /** `E_SIGN_WORKFLOW_STEPS_INVALID`: CAS refused the `steps` list. */
  isWorkflowStepsInvalidError(error: unknown): boolean;
  /** `E_SIGN_REVIEW_TOKEN_INVALID`: review token unknown or expired. */
  isReviewTokenInvalidError(error: unknown): boolean;
  /** Why CAS refused an emailed signing link, or null for any other error. */
  signLinkError(error: unknown): SignLinkError | null;
  /** `E_SIGN_VNEID_CREDENTIAL_INVALID`: the chosen certificate can't be used. */
  isCredentialInvalidError(error: unknown): boolean;
  /** `E_SIGN_VNEID_SEND_LIMIT`: this step was sent 5 times already. */
  isSendLimitError(error: unknown): boolean;
  /** `E_SIGN_ACTION_NOT_ALLOWED`: not this step's turn, a send is still open,
   * or it's already signed -- re-read the status. */
  isActionNotAllowedError(error: unknown): boolean;
}
