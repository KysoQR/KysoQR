import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type Page, type Route } from '@playwright/test';
import type {
  CertLookupResult,
  CreditOrder,
  RemoteSignState,
  ReviewItem,
  VneidCertificate,
  WorkflowStepView,
  WorkflowView,
} from '@/lib/cas/CasProvider';

export const SAMPLE_PDF = fileURLToPath(new URL('../fixtures/sample.pdf', import.meta.url));
const SAMPLE_PDF_BYTES = readFileSync(SAMPLE_PDF);

export const CCCD_WITH_CERT = '079099000678';
export const CCCD_NO_CERT = '012345678901';

export const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

export const certificate = (patch: Partial<VneidCertificate> = {}): VneidCertificate => ({
  credentialId: 'cred-cmc',
  serialNumber: '5401****0718',
  holderName: 'NGUYỄN *** AN',
  issuer: 'CMC CA',
  provider: null,
  validFrom: '2025-01-01T00:00:00Z',
  validTo: '2027-06-30T00:00:00Z',
  selectable: true,
  ...patch,
});

/** 3 certificates, 1 expired: those of CCCD_WITH_CERT. */
export const THREE_CERTS: VneidCertificate[] = [
  certificate(),
  certificate({ credentialId: 'cred-viettel', issuer: 'Viettel MySign', serialNumber: '5402****1111' }),
  certificate({
    credentialId: 'cred-vnpt-old',
    issuer: 'VNPT SmartCA',
    serialNumber: '5403****2222',
    validTo: '2024-01-01T00:00:00Z',
    selectable: false,
  }),
];

const remoteSign = (patch: Partial<RemoteSignState> = {}): RemoteSignState => ({
  provider: 'VNEID',
  status: 'WAITING_USER',
  sendCount: 1,
  maxSends: 3,
  canSend: false,
  sentAt: new Date().toISOString(),
  expiresAt: inMinutes(5),
  canResend: false,
  canCancel: true,
  nextSendCredits: 0,
  errorCode: null,
  errorMessage: null,
  ...patch,
});

type Reply = { status: number; json: unknown; headers?: Record<string, string> };

const maskCccd = (cccd: string) => (cccd.length === 12 ? `${cccd.slice(0, 3)}******${cccd.slice(-3)}` : null);
const maskEmail = (email: string) => (email.includes('@') ? `${email[0]}***@${email.split('@')[1]}` : null);

/** A row of the business's review list. */
export const reviewItem = (patch: Partial<ReviewItem> = {}): ReviewItem => ({
  signRequestId: `WF-${Math.random().toString(36).slice(2, 8)}`,
  documentName: 'Employment contract.pdf',
  templateKey: 'employee_director_company',
  status: 'RUNNING',
  currentStep: 1,
  totalSteps: 3,
  createdAt: new Date().toISOString(),
  completedAt: null,
  steps: [
    { order: 1, role: 'Nhân viên', method: 'VNEID', status: 'ACTIVE', signer: '001******345', signedAt: null },
    { order: 2, role: 'Giám đốc', method: 'VNEID', status: 'WAITING', signer: '001******999', signedAt: null },
    { order: 3, role: 'Công ty', method: 'CASID_ORG', status: 'WAITING', signer: null, signedAt: null },
  ],
  ...patch,
});

/**
 * A stateful stand-in for CAS, served by intercepting KysoQR's own `/api/*`
 * routes in the browser. Tests change its state (credits per CCCD,
 * certificates, the round's `remoteSign`, orders) and read what the page sent.
 */
export class FakeCas {
  unitPrice = 10_000;
  /** Credits per CCCD. */
  credits = new Map<string, number>();
  /** Credit access token per CCCD. */
  tokens = new Map<string, string>();
  /** Certificates per CCCD (none = no certificate on VNeID). */
  certs = new Map<string, VneidCertificate[]>([[CCCD_WITH_CERT, THREE_CERTS]]);
  /** One-off answer for the next credits/check or certs/lookup call. */
  nextCheckReply: Reply | null = null;
  nextLookupReply: Reply | null = null;

  /** The VNeID round (after sign/request). */
  remote: RemoteSignState = remoteSign();
  /** Overall CAS state mapped to KysoQR's status: PENDING / SIGNED / ... */
  overall = 'PENDING';

  orders = new Map<string, CreditOrder>();
  private orderSeq = 0;

  /** The business workflow (after a sign/request with `steps`). */
  workflow: WorkflowView | null = null;
  private qrSeq = 0;
  /** The review session: PENDING until `confirmReview()`. */
  review = {
    status: 'PENDING',
    items: [] as ReviewItem[],
    total: 0,
    sessionMinutes: 30,
    business: { name: 'CÔNG TY TNHH E2E', taxCode: '0312345678' },
  };
  /** One-off answer for the next review-list call. */
  nextReviewReply: Reply | null = null;

  /** What the page sent. */
  readonly calls = {
    creditChecks: [] as string[],
    lookups: [] as string[],
    orderCreates: [] as Record<string, unknown>[],
    signRequests: [] as Record<string, string>[],
    actions: [] as string[],
    reviewStarts: 0,
    reviewPages: [] as number[],
  };

  credit(cccd: string, count = 1, token = `tok-${cccd}`) {
    this.credits.set(cccd, count);
    this.tokens.set(cccd, token);
    return this;
  }

  tokenOf(cccd: string): string {
    return this.tokens.get(cccd) ?? '';
  }

  /** The round on VNeID's side moves on (a status poll picks it up within ~4 s). */
  setRemote(patch: Partial<RemoteSignState>, overall?: string) {
    this.remote = { ...this.remote, ...patch };
    if (overall) this.overall = overall;
  }

  /** The workflow moves on (a status poll picks it up within ~4 s). */
  setWorkflow(patch: Partial<WorkflowView>, overall?: string) {
    if (!this.workflow) throw new Error('no workflow yet');
    this.workflow = { ...this.workflow, ...patch };
    if (overall) this.overall = overall;
  }

  setStep(order: number, patch: Partial<WorkflowStepView>) {
    if (!this.workflow) throw new Error('no workflow yet');
    this.workflow = {
      ...this.workflow,
      steps: this.workflow.steps.map((step) => (step.order === order ? { ...step, ...patch } : step)),
    };
  }

  /** The business confirmed on Cas ID: step 1 starts -- by email link
   * unless the test says the signer already has a Cas ID. */
  confirmWorkflow(channel: 'EMAIL' | 'CAS_ID' = 'EMAIL') {
    this.setWorkflow({
      status: 'RUNNING',
      currentStep: 1,
      business: { name: 'CÔNG TY TNHH E2E', taxCode: '0312345678' },
      confirmedAt: new Date().toISOString(),
      canRefreshQr: false,
      canCancel: true,
      canNewLink: true,
    });
    this.setStep(1, { status: 'ACTIVE', notifyChannel: channel });
  }

  confirmReview(items: ReviewItem[], total = items.length) {
    this.review = { ...this.review, status: 'CONFIRMED', items, total };
  }

  setOrderStatus(orderId: string, status: string) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`no order ${orderId}`);
    const creditAccessToken =
      status === 'PAID' ? (order.creditAccessToken ?? `tok-${orderId}`) : order.creditAccessToken;
    this.orders.set(orderId, { ...order, status, creditAccessToken });
    if (status === 'PAID') {
      const cccd = (order as CreditOrder & { cccd?: string }).cccd;
      if (cccd) {
        this.credits.set(cccd, (this.credits.get(cccd) ?? 0) + order.quantity);
        if (creditAccessToken) this.tokens.set(cccd, creditAccessToken);
      }
    }
  }

  async install(page: Page) {
    const json = (route: Route, reply: Reply) =>
      route.fulfill({ status: reply.status, json: reply.json, headers: reply.headers });

    await page.route('**/api/verify/upload', (route) => route.fulfill({ json: { signatures: [] } }));
    await page.route('**/api/verify/signing-round/**', (route) =>
      route.fulfill({ status: 404, json: { error: 'NOT_FOUND', message: 'not faked' } })
    );

    await page.route('**/api/vneid/credits/pricing', (route) =>
      route.fulfill({
        json: {
          pricing: { pricingId: 'p-1', name: 'VNeID', unitPrice: this.unitPrice, currency: 'VND', minQuantity: 1, maxQuantity: 100 },
        },
      })
    );

    await page.route('**/api/vneid/credits/check', (route) => {
      const body = (route.request().postDataJSON() ?? {}) as {
        identificationNumber?: unknown;
        creditAccessToken?: unknown;
      };
      const cccd = String(body.identificationNumber ?? '');
      const token = String(body.creditAccessToken ?? '');
      this.calls.creditChecks.push(cccd);
      const once = this.nextCheckReply;
      this.nextCheckReply = null;
      if (once) return json(route, once);
      const expectedToken = this.tokens.get(cccd);
      if (!token || !expectedToken || token !== expectedToken) {
        return route.fulfill({
          status: 403,
          json: {
            error: 'VNEID_CREDIT_ACCESS_DENIED',
            message: 'Mã lượt ký không đúng hoặc đã hết hạn.',
          },
        });
      }
      const availableCredits = this.credits.get(cccd) ?? 0;
      return route.fulfill({ json: { hasCredit: availableCredits > 0, availableCredits } });
    });

    await page.route('**/api/vneid/certs/lookup', (route) => {
      const body = (route.request().postDataJSON() ?? {}) as {
        identificationNumber?: unknown;
        creditAccessToken?: unknown;
      };
      const cccd = String(body.identificationNumber ?? '');
      const token = String(body.creditAccessToken ?? '');
      this.calls.lookups.push(cccd);
      const once = this.nextLookupReply;
      this.nextLookupReply = null;
      if (once) return json(route, once);
      const expectedToken = this.tokens.get(cccd);
      if (!token || !expectedToken || token !== expectedToken) {
        return route.fulfill({
          status: 403,
          json: {
            error: 'VNEID_CREDIT_ACCESS_DENIED',
            message: 'Mã lượt ký không đúng hoặc đã hết hạn.',
          },
        });
      }
      if ((this.credits.get(cccd) ?? 0) < 1) {
        return route.fulfill({ status: 402, json: { error: 'VNEID_CREDIT_REQUIRED', message: 'no credit' } });
      }
      const certificates = this.certs.get(cccd) ?? [];
      const certLookup: CertLookupResult = {
        lookupId: `lk-${cccd.slice(-4)}`,
        provider: 'VNEID',
        expiresAt: inMinutes(15),
        total: certificates.length,
        certificates,
      };
      return route.fulfill({ json: { certLookup } });
    });

    await page.route('**/api/vneid/credits/orders', (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      this.calls.orderCreates.push(body);
      const quantity = Number(body.quantity ?? 1);
      const orderId = `ord-${++this.orderSeq}`;
      const order: CreditOrder & { cccd?: string } = {
        orderId,
        status: 'PENDING',
        quantity,
        amount: this.unitPrice * quantity,
        currency: 'VND',
        checkoutUrl: 'https://pay.payos.vn/web/e2e-test',
        qrCode: vietQr(this.unitPrice * quantity, `Luot ky ${orderId.replace('-', '').toUpperCase()}`),
        bin: '970422',
        accountNumber: 'VQRQE2ETEST',
        accountName: 'CONG TY TEST',
        expiredAt: inMinutes(15),
        paidAt: null,
        creditedAt: null,
        creditAccessToken: null,
        cccd: String(body.identificationNumber ?? ''),
      };
      this.orders.set(orderId, order);
      const publicOrder = { ...order, creditAccessToken: undefined };
      delete (publicOrder as Record<string, unknown>).cccd;
      return route.fulfill({ json: { order: publicOrder } });
    });

    await page.route('**/api/vneid/credits/orders/*', (route) => {
      const orderId = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop() ?? '');
      const order = this.orders.get(orderId);
      if (!order) {
        return route.fulfill({ status: 404, json: { error: 'VNEID_ORDER_NOT_FOUND', message: 'not found' } });
      }
      const publicOrder = { ...order, creditAccessToken: undefined };
      delete (publicOrder as Record<string, unknown>).cccd;
      return route.fulfill({ json: { order: publicOrder } });
    });

    await page.route('**/api/vneid/credits/orders/*/token', (route) => {
      const parts = new URL(route.request().url()).pathname.split('/');
      const orderId = decodeURIComponent(parts[parts.length - 2] ?? '');
      const cccd = String(route.request().postDataJSON()?.identificationNumber ?? '');
      const order = this.orders.get(orderId) as (CreditOrder & { cccd?: string }) | undefined;
      if (!order) {
        return route.fulfill({ status: 404, json: { error: 'VNEID_ORDER_NOT_FOUND', message: 'not found' } });
      }
      if (order.status !== 'PAID') {
        return route.fulfill({ status: 409, json: { error: 'VNEID_ORDER_NOT_PAID', message: 'not paid' } });
      }
      if (!order.cccd || order.cccd !== cccd) {
        return route.fulfill({
          status: 403,
          json: { error: 'VNEID_CREDIT_ACCESS_DENIED', message: 'wrong cccd' },
        });
      }
      const availableCredits = this.credits.get(cccd) ?? 0;
      return route.fulfill({
        json: {
          creditAccessToken: order.creditAccessToken,
          hasCredit: availableCredits > 0,
          availableCredits,
        },
      });
    });

    await page.route('**/api/sign/request', (route) => {
      const body = route.request().postDataBuffer()?.toString('utf8') ?? '';
      const fields: Record<string, string> = {};
      for (const [, name = '', value = ''] of body.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)/g)) {
        if (name !== 'file') fields[name] = value;
      }
      this.calls.signRequests.push(fields);
      if (fields.steps) {
        const steps = JSON.parse(fields.steps) as {
          method: string;
          role?: string;
          identificationNumber?: string;
          email?: string;
        }[];
        this.workflow = {
          kind: 'BUSINESS',
          status: 'AWAITING_AUTH',
          currentStep: 0,
          totalSteps: steps.length,
          creditsUsed: 0,
          business: null,
          confirmedAt: null,
          stopReason: null,
          steps: steps.map((step, index) => ({
            order: index + 1,
            role: step.role ?? null,
            method: step.method,
            status: 'WAITING',
            signer: step.identificationNumber ? maskCccd(step.identificationNumber) : null,
            email: step.email ? maskEmail(step.email) : null,
            signedAt: null,
            orgIdSigned: null,
            rejectReason: null,
            locked: false,
            linkExpiresAt: null,
            notifyChannel: null,
            remoteSign: null,
          })),
          canRefreshQr: true,
          canCancel: true,
          canUnlockLink: false,
          canNewLink: false,
        };
        return route.fulfill({
          json: {
            signRequestId: 'SR-WF-1',
            state: 'NEW',
            qrContent: `https://casid.vn/confirm/e2e-${++this.qrSeq}`,
            qrExpiresAt: inMinutes(3),
            workflow: { status: 'AWAITING_AUTH', totalSteps: steps.length },
          },
        });
      }
      if (fields.provider === 'VNEID') {
        this.remote = remoteSign({ status: 'SENDING' });
        return route.fulfill({
          json: { signRequestId: 'SR-VNEID-1', state: 'NEW', provider: 'VNEID', remoteSign: this.remote },
        });
      }
      return route.fulfill({
        json: { signRequestId: 'SR-CASID-1', state: 'NEW', qrContent: 'https://casid.vn/sign/e2e-test' },
      });
    });

    await page.route('**/api/sign/status*', (route) => {
      const signed = this.overall === 'SIGNED';
      return route.fulfill({
        json: {
          status: this.overall,
          expiresIn: 300,
          ...(this.workflow ? { workflow: this.workflow } : { remoteSign: this.remote }),
          ...(signed
            ? {
                identityKey: 'idk-e2e',
                identityKeyExpiresAt: inMinutes(60 * 24),
                orgIdSigned: 'kysoqr.com#E2E1-TEST',
              }
            : {}),
        },
      });
    });

    await page.route('**/api/sign/action', (route) => {
      const { action, signRequestId } = route.request().postDataJSON() as { action: string; signRequestId: string };
      this.calls.actions.push(action);
      if (this.workflow) {
        if (action === 'REFRESH_QR') {
          return route.fulfill({
            json: {
              signRequestId,
              action,
              remoteSign: null,
              qrContent: `https://casid.vn/confirm/e2e-${++this.qrSeq}`,
              qrExpiresAt: inMinutes(3),
            },
          });
        }
        if (action === 'CANCEL') {
          this.setWorkflow({ status: 'CANCELLING', canCancel: false });
          return route.fulfill({ json: { signRequestId, action, remoteSign: null, workflow: { status: 'CANCELLING' } } });
        }
        const order = this.workflow.currentStep;
        this.setStep(order, { status: 'ACTIVE', locked: false });
        this.setWorkflow({ canUnlockLink: false });
        return route.fulfill({ json: { signRequestId, action, remoteSign: null, step: { order, status: 'ACTIVE' } } });
      }
      if (action === 'RESEND') {
        this.remote = remoteSign({ status: 'SENDING', sendCount: (this.remote.sendCount ?? 1) + 1, expiresAt: inMinutes(5) });
      } else {
        this.remote = { ...this.remote, status: 'CANCELLING', canCancel: false };
      }
      return route.fulfill({ json: { signRequestId, action, remoteSign: this.remote } });
    });

    await page.route('**/api/sign/review', (route) => {
      this.calls.reviewStarts++;
      this.review = { ...this.review, status: 'PENDING' };
      return route.fulfill({
        json: {
          review: {
            reviewToken: 'rv-e2e-token-0123456789',
            status: 'PENDING',
            qrContent: 'https://casid.vn/review/e2e',
            qrExpiresAt: inMinutes(3),
          },
        },
      });
    });

    await page.route('**/api/sign/review/list', (route) => {
      const body = (route.request().postDataJSON() ?? {}) as { reviewToken?: string; page?: number };
      const pageNo = body.page ?? 1;
      this.calls.reviewPages.push(pageNo);
      const once = this.nextReviewReply;
      this.nextReviewReply = null;
      if (once) return json(route, once);
      const token = body.reviewToken ?? '';
      if (this.review.status !== 'CONFIRMED') {
        return route.fulfill({
          json: { review: { reviewToken: token, status: 'PENDING', sessionExpiresAt: null, business: null, total: 0, page: pageNo, items: [] } },
        });
      }
      return route.fulfill({
        json: {
          review: {
            reviewToken: token,
            status: 'CONFIRMED',
            sessionExpiresAt: inMinutes(this.review.sessionMinutes),
            business: this.review.business,
            total: this.review.total,
            page: pageNo,
            items: this.review.items,
          },
        },
      });
    });

    await page.route('**/api/sign/download*', (route) =>
      route.fulfill({ status: 200, contentType: 'application/pdf', body: SAMPLE_PDF_BYTES })
    );
  }
}

/** Fresh home page (no history/session), PDF loaded. */
export async function uploadSample(page: Page) {
  await page.goto('/');
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload();
  await page.setInputFiles('#home-file-input', SAMPLE_PDF);
}

export function methodDialog(page: Page) {
  return page.getByRole('dialog', { name: 'Bạn muốn ký tài liệu này thế nào?' });
}

/** Upload -> sign personally via VNeID -> (optionally) place one box. */
export async function startVneid(page: Page, { placeBox = true } = {}) {
  await uploadSample(page);
  const dialog = methodDialog(page);
  await expect(dialog, 'VNeID popup missing: is the server running with NEXT_PUBLIC_VNEID_ENABLED=1?').toBeVisible({
    timeout: 60_000,
  });
  await dialog.getByRole('button', { name: /Tự ký qua VNeID/ }).click();
  await page.locator('canvas').first().waitFor({ timeout: 60_000 });
  if (placeBox) await placeSignatureBox(page);
}

export async function placeSignatureBox(page: Page) {
  await page.getByTestId('toolbar-add-field').click();
  await expect(page.getByText('Chữ ký #1').first()).toBeVisible();
}

/** Type a CCCD (and optionally a credit token) and press "Sign via VNeID": checks
 * credits + certificates and opens what comes next (certificate picker or payment dialog). */
export async function checkCccd(page: Page, cccd: string, token?: string) {
  await page.locator('#vneid-cccd').fill(cccd);
  if (token !== undefined) {
    await page.locator('#vneid-credit-token').fill(token);
  }
  await signButton(page).click();
}

export function signButton(page: Page) {
  return page.getByRole('button', { name: 'Ký qua VNeID' });
}

export function picker(page: Page) {
  return page.getByRole('dialog', { name: 'Chọn chứng thư số để ký' });
}

export function paymentDialog(page: Page) {
  return page.getByRole('dialog', { name: 'Mua lượt ký VNeID' });
}

/** The "no certificate on VNeID" popup, with the registration guide. */
export function noCertDialog(page: Page) {
  return page.getByRole('dialog', { name: 'Bạn chưa có chứng thư số trên VNeID.' });
}

/** From a checked CCCD with a certificate: pick the default one and send.
 * The picker opens by itself once the check finds a credit + certificate. */
export async function sendToVneid(page: Page) {
  await expect(picker(page)).toBeVisible();
  await picker(page).getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
  await expect(page.getByText('Chờ xác nhận trên VNeID')).toBeVisible();
}

/** Upload -> start a business workflow via VNeID. */
export async function startBusiness(page: Page) {
  await uploadSample(page);
  const dialog = methodDialog(page);
  await expect(dialog, 'VNeID popup missing: is the server running with NEXT_PUBLIC_VNEID_ENABLED=1?').toBeVisible({
    timeout: 60_000,
  });
  await dialog.getByRole('button', { name: /Trình ký qua VNeID/ }).click();
  await page.locator('canvas').first().waitFor({ timeout: 60_000 });
  await expect(page.getByTestId('business-compose')).toBeVisible();
}

export function signerRow(page: Page, role: string) {
  return page.getByTestId('business-compose').getByRole('listitem').filter({ hasText: role });
}

/** Fill a VNeID signer's CCCD + email and give them one box. */
export async function fillSigner(page: Page, role: string, cccd: string, email: string) {
  const row = signerRow(page, role);
  // Roles that default to Cas ID (the director) need VNeID picked for an email.
  const picker = row.getByRole('button', { name: `Cách ký của ${role}` });
  if ((await picker.count()) > 0) {
    await picker.click();
    await row.getByRole('menuitemradio', { name: 'VNeID' }).click();
  }
  await row.getByLabel(`Số CCCD của ${role}`).fill(cccd);
  await row.getByLabel(`Email nhận link ký của ${role}`).fill(email);
  await row.getByRole('button', { name: `Thêm ô ký cho ${role}` }).click();
}

export function businessSubmit(page: Page) {
  return page.getByRole('button', { name: 'Trình ký ngay' });
}

/** Picks a workflow template (default: `employee`, 1 signer). */
export async function selectTemplate(page: Page, key: 'employee' | 'employee_company' | 'employee_director_company') {
  await page.getByLabel('Mẫu quy trình').selectOption(key);
}

/** The employee - director - company template fully composed: 2 VNeID signers + the company, one box each. */
export async function composeFullWorkflow(page: Page) {
  await selectTemplate(page, 'employee_director_company');
  await fillSigner(page, 'Nhân viên', '001099012345', 'nld@example.com');
  await fillSigner(page, 'Giám đốc', '001099099999', 'gd@example.com');
  await signerRow(page, 'Công ty').getByRole('button', { name: 'Thêm ô ký cho Công ty' }).click();
}

export function businessDialog(page: Page, name: RegExp | string = /Xác thực doanh nghiệp để trình ký|Trạng thái trình ký/) {
  return page.getByRole('dialog', { name });
}

/** A well-formed VietQR payload (EMVCo TLV); the transfer note in tag 62 / sub-tag 08. */
function vietQr(amount: number, note: string): string {
  const tlv = (tag: string, value: string) => `${tag}${String(value.length).padStart(2, '0')}${value}`;
  return (
    tlv('00', '01') +
    tlv('01', '12') +
    tlv('38', tlv('00', 'A000000727') + tlv('01', tlv('00', '970422') + tlv('01', 'VQRQE2ETEST')) + tlv('02', 'QRIBFTTA')) +
    tlv('53', '704') +
    tlv('54', String(amount)) +
    tlv('58', 'VN') +
    tlv('62', tlv('08', note)) +
    '6304ABCD'
  );
}
