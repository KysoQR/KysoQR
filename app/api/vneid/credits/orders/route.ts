import type { CreditOrderInvoice } from '@/lib/cas/CasProvider';
import { checkRateLimit, clientIpFromRequest, rateLimitedResponse } from '@/lib/rateLimit';
import {
  NO_STORE,
  casErrorCode,
  casProviderOrResponse,
  jsonError,
  paymentReturnUrls,
  readCccd,
  readJsonObject,
  vneidCasErrorResponse,
} from '@/lib/vneid/routeSupport';

export const runtime = 'nodejs';

const INVOICE_LIMITS: Record<keyof CreditOrderInvoice, number> = {
  buyerName: 255,
  buyerCompanyName: 255,
  buyerTaxCode: 20,
  buyerAddress: 500,
  buyerEmail: 255,
  buyerPhone: 16,
};
const TAX_CODE = /^(\d{10}|\d{10}-\d{3}|\d{12})$/;
const PHONE = /^\+?\d{8,15}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The invoice block, trimmed with empty fields dropped; undefined = no
 * invoice; a string = what is wrong with it. */
function readInvoice(raw: unknown): CreditOrderInvoice | undefined | string {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'invoice must be an object';
  const invoice: CreditOrderInvoice = {};
  for (const [key, max] of Object.entries(INVOICE_LIMITS) as [keyof CreditOrderInvoice, number][]) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') return `invoice.${key} must be a string`;
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (trimmed.length > max) return `invoice.${key} must be at most ${max} characters`;
    invoice[key] = trimmed;
  }
  if (invoice.buyerTaxCode && !TAX_CODE.test(invoice.buyerTaxCode)) {
    return 'invoice.buyerTaxCode must be 10 digits, 10 digits + "-" + 3 digits, or 12 digits';
  }
  if (invoice.buyerPhone && !PHONE.test(invoice.buyerPhone)) {
    return 'invoice.buyerPhone must be 8-15 digits, optionally starting with +';
  }
  if (invoice.buyerEmail && !EMAIL.test(invoice.buyerEmail)) return 'invoice.buyerEmail is not an email';
  return Object.keys(invoice).length > 0 ? invoice : undefined;
}

/**
 * POST /api/vneid/credits/orders -- buy VNeID signing credits for a CCCD (citizen ID).
 * Proxies CAS `POST /esign/credits/orders`: returns the payOS checkout link
 * and the VietQR payload, valid 15 minutes. Every call creates a NEW order,
 * so the client must reuse a pending order instead of calling again (e.g.
 * after F5). `returnUrl`/`cancelUrl` are built here, never taken from the
 * client. There is no webhook: poll `GET /api/vneid/credits/orders/{orderId}`.
 */
export async function POST(request: Request): Promise<Response> {
  // Money is involved and each call creates an order: keep this tight.
  const rateLimit = checkRateLimit(`vneid-orders:${clientIpFromRequest(request)}`, {
    limit: 5,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitedResponse(rateLimit.retryAfterSeconds);

  const body = await readJsonObject(request);
  if (!body) return jsonError(400, 'INVALID_JSON', 'Expected a JSON object body');
  const identificationNumber = readCccd(body.identificationNumber);
  if (!identificationNumber) {
    return jsonError(400, 'INVALID_IDENTIFICATION_NUMBER', 'identificationNumber must be 12 digits');
  }
  const quantity = body.quantity === undefined ? 1 : body.quantity;
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    return jsonError(400, 'INVALID_QUANTITY', 'quantity must be an integer from 1 to 100');
  }
  const invoice = readInvoice(body.invoice);
  if (typeof invoice === 'string') return jsonError(400, 'INVALID_INVOICE', invoice);

  const { provider, response } = casProviderOrResponse('vneid:orders:create');
  if (response) return response;
  try {
    const order = await provider.createCreditOrder({
      identificationNumber,
      quantity,
      ...paymentReturnUrls(request),
      invoice,
    });
    return Response.json({ order }, { headers: NO_STORE });
  } catch (error) {
    if (casErrorCode(error) === 'E_SIGN_CREDIT_NOT_ON_SALE') {
      return jsonError(409, 'VNEID_CREDIT_NOT_ON_SALE', 'Lượt ký VNeID chưa mở bán.');
    }
    return vneidCasErrorResponse(error, provider, 'vneid:orders:create', {
      error: 'CAS_ORDER_FAILED',
      message: 'Không tạo được mã thanh toán. Vui lòng thử lại sau.',
    });
  }
}
