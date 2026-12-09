/**
 * Port to the CAS e-signing API (Model B, document-push). One implementation,
 * `CasEsignProvider` — real HTTP calls to the CAS e-signing backend.
 *
 * Shapes below mirror x-sign-api's cas-esign/types.ts as closely as possible;
 * the business rules each real call must honor are enforced in the route
 * handlers that call this interface and in CasEsignProvider itself.
 */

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
  /** Business workflow ("trình ký doanh nghiệp"): 1..10 ordered steps, each
   * carrying its own boxes -- top-level `signatureFields`/`taxCode`/
   * `signType`/`identificationNumber` are then ignored by CAS (and not sent).
   * Never combined with `provider`. */
  steps?: WorkflowStepInput[] | null;
  /** Partner's template code (≤64), shown in the business review list. */
  templateKey?: string | null;
}

export const WORKFLOW_STEP_METHODS = ['VNEID', 'CASID_ORG'] as const;
/** `VNEID`: a person signs with their VNeID certificate via a link CAS
 * emails them. `CASID_ORG`: the business signs with Cas ID. */
export type WorkflowStepMethod = (typeof WORKFLOW_STEP_METHODS)[number];

export interface WorkflowStepInput {
  method: WorkflowStepMethod;
  role?: string | null;
  /** VNEID only (required, 12 digits, unique across VNEID steps). */
  identificationNumber?: string | null;
  /** VNEID only (required): where CAS emails the signing link. */
  email?: string | null;
  signatureFields: CasSignatureField[];
}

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

/** One "lượt ký" is spent per VNeID send; credits belong to a CCCD. */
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
  errorCode: RemoteSignErrorCode | string | null;
  errorMessage: string | null;
}

// ---------------------------------------------------------------------------
// Business workflow ("Doanh nghiệp · Trình ký qua VNeID")
// ---------------------------------------------------------------------------

export const WORKFLOW_STATUSES = [
  'AWAITING_AUTH',
  'RUNNING',
  'COMPLETED',
  'STOPPED',
  'EXPIRED',
  'CANCELLED',
] as const;
/** `CANCELLING` comes back from request-action right after a CANCEL. Kept
 * open: an unknown future status must not crash the UI. */
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number] | 'CANCELLING';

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
  rejectReason: string | null;
  locked: boolean;
  linkExpiresAt: string | null;
  remoteSign: { status: string | null; sentAt: string | null; expiresAt: string | null; errorCode: string | null } | null;
}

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
 * Mirrors the real CAS `request-status` response. `orgIdSigned`/`expiresIn` are
 * NOT documented on CAS's official API reference — treat both as unconfirmed
 * until verified against a real sandbox call.
 */
export interface RequestStatusResult {
  signRequestId: string;
  state: string;
  lastUpdatedAt: string | null;
  signedAt: string | null;
  identityKey: string | null;
  identityKeyExpiresAt: string | null;
  /** Unconfirmed against official CAS docs — optional, UI must tolerate absence. */
  orgIdSigned?: string | null;
  /** Unconfirmed against official CAS docs — optional, UI must tolerate absence. */
  expiresIn?: number | null;
  /** VNeID personal signing only. */
  remoteSign?: RemoteSignState | null;
  /** Business workflow only. */
  workflow?: WorkflowView | null;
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
  getSigningRound(orgIdSigned: string): Promise<SigningRoundResult>;

  // VNeID personal signing (needs the `esign:vneid` scope on this client).
  /** Whether this CCCD has at least 1 credit left (CAS never returns the balance). */
  checkCredits(identificationNumber: string): Promise<{ hasCredit: boolean }>;
  getCreditPricing(): Promise<CreditPricing>;
  createCreditOrder(input: CreateCreditOrderInput): Promise<CreditOrder>;
  getCreditOrder(orderId: string): Promise<CreditOrder>;
  /** Needs ≥1 credit on the CCCD, else 402 (see isCreditRequiredError). */
  lookupCertificates(identificationNumber: string): Promise<CertLookupResult>;
  getCertificateLookup(lookupId: string): Promise<CertLookupResult>;
  requestAction(signRequestId: string, action: RequestAction): Promise<RequestActionResult>;

  // Business workflow review ("Yêu cầu đã trình ký").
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
  /** `E_SIGN_VNEID_LOOKUP_NOT_FOUND`: lookup session gone/expired -- look up again. */
  isLookupNotFoundError(error: unknown): boolean;
  /** Certificate provider down (`E_SIGN_CERT_PROVIDER_UNAVAILABLE`) or the
   * lookup/action queue busy (`E_SIGN_VNEID_LOOKUP_BUSY`, `E_SIGN_QUEUE_UNAVAILABLE`). */
  isProviderBusyError(error: unknown): boolean;
  /** `E_SIGN_WORKFLOW_STEPS_INVALID`: CAS refused the `steps` list. */
  isWorkflowStepsInvalidError(error: unknown): boolean;
  /** `E_SIGN_REVIEW_TOKEN_INVALID`: review token unknown or expired. */
  isReviewTokenInvalidError(error: unknown): boolean;
}
