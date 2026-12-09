import { expect, test } from '@playwright/test';
import {
  FakeCas,
  businessDialog,
  businessSubmit,
  composeLaborContract,
  fillSigner,
  methodDialog,
  signerRow,
  startBusiness,
} from './support/fakeCas';

/**
 * "Doanh nghiệp · Trình ký qua VNeID", business side (TC-DN-*, TC-RUN-*).
 * Per the API (not the mockup): each VNeID signer needs an email (CAS emails
 * the link), there is no per-step link to copy, and the business name is
 * only known once it confirmed on Cas ID.
 */

let cas: FakeCas;
test.beforeEach(async ({ page }) => {
  cas = new FakeCas();
  await cas.install(page);
});

const boxLabels = (page: import('@playwright/test').Page) =>
  page
    .locator('[data-field-label]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-field-label')));

test.describe('compose (TC-DN)', () => {
  test('TC-DN-001/002 · business card → HĐLĐ template: 3 signers in order, credits = VNeID signers', async ({
    page,
  }) => {
    await startBusiness(page);
    await expect(page.getByLabel('Mẫu quy trình')).toHaveValue('labor_contract');
    const rows = page.getByTestId('business-compose').getByRole('listitem');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('Người lao động');
    await expect(rows.nth(1)).toContainText('Giám đốc');
    await expect(rows.nth(2)).toContainText('Công ty');
    await expect(rows.nth(2)).toContainText('Xác thực bằng Cas ID khi bấm Trình ký');
    await expect(page.getByTestId('business-credits')).toHaveText(
      'Lượt cần dùng: 2 lượt (2 người ký VNeID)'
    );

    // Another template: fewer signers, fewer credits.
    await page.getByLabel('Mẫu quy trình').selectOption('contract_annex');
    await expect(rows).toHaveCount(2);
    await expect(page.getByTestId('business-credits')).toHaveText(
      'Lượt cần dùng: 1 lượt (1 người ký VNeID)'
    );
  });

  test('TC-DN-003 · each signer places boxes in their own color and label', async ({ page }) => {
    await startBusiness(page);
    await signerRow(page, 'Người lao động')
      .getByRole('button', { name: 'Thêm ô ký cho Người lao động' })
      .click();
    await signerRow(page, 'Công ty').getByRole('button', { name: 'Thêm ô ký cho Công ty' }).click();
    await expect.poll(() => boxLabels(page)).toEqual(['Người lao động', 'Công ty']);
    await expect(page.locator('[data-field-label="Người lao động"]')).toHaveCSS(
      'border-top-color',
      'rgb(37, 99, 235)'
    );
    await expect(page.locator('[data-field-label="Công ty"]')).toHaveCSS(
      'border-top-color',
      'rgb(0, 168, 94)'
    );
    await expect(signerRow(page, 'Người lao động')).toContainText('1 ô ký');
    // The toolbar button adds for the last chosen signer.
    await page.getByRole('button', { name: 'Chọn vị trí ký' }).click();
    await expect(signerRow(page, 'Công ty')).toContainText('2 ô ký');
  });

  test('TC-DN-004 · reorder with the arrows; the order is what is sent', async ({ page }) => {
    await startBusiness(page);
    await composeLaborContract(page);
    await signerRow(page, 'Công ty').getByRole('button', { name: 'Đưa Công ty lên trước' }).click();
    const rows = page.getByTestId('business-compose').getByRole('listitem');
    await expect(rows.nth(1)).toContainText('Công ty');
    await businessSubmit(page).click();
    await expect(businessDialog(page, 'Xác thực doanh nghiệp để trình ký')).toBeVisible();
    const steps = JSON.parse(cas.calls.signRequests[0]!.steps!) as {
      method: string;
      role: string;
    }[];
    expect(steps.map((s) => s.role)).toEqual(['Người lao động', 'Công ty', 'Giám đốc']);
  });

  test('TC-DN-005..008 · 2.2a: missing CCCD/email, duplicate CCCD, no box block the submit', async ({
    page,
  }) => {
    await startBusiness(page);
    await businessSubmit(page).click();
    await expect(page.getByTestId('business-compose').getByRole('alert')).toHaveText(
      'Cần CCCD không trùng, email hợp lệ và mỗi người ít nhất 1 ô ký.'
    );
    await expect(signerRow(page, 'Người lao động')).toContainText('Nhập số CCCD.');
    await expect(signerRow(page, 'Người lao động')).toContainText('Nhập email nhận link ký.');
    await expect(signerRow(page, 'Công ty')).toContainText('Chưa có ô ký.');

    await fillSigner(page, 'Người lao động', '001099012345', 'nld@example.com');
    await fillSigner(page, 'Giám đốc', '0010 9901 2345', 'not-an-email');
    await expect(signerRow(page, 'Giám đốc')).toContainText('Trùng CCCD với bước 1.');
    await expect(signerRow(page, 'Giám đốc')).toContainText('Email không hợp lệ.');
    await businessSubmit(page).click();
    expect(cas.calls.signRequests).toHaveLength(0);

    await signerRow(page, 'Giám đốc').getByLabel('Số CCCD của Giám đốc').fill('001099099999');
    await signerRow(page, 'Giám đốc')
      .getByLabel('Email nhận link ký của Giám đốc')
      .fill('gd@example.com');
    await signerRow(page, 'Công ty').getByRole('button', { name: 'Thêm ô ký cho Công ty' }).click();
    await businessSubmit(page).click();
    await expect(businessDialog(page)).toBeVisible();
  });

  test('TC-DN-009 · boxes placed before choosing the business flow go to the first signer', async ({
    page,
  }) => {
    await startBusiness(page);
    await page.getByRole('button', { name: 'Đổi cách ký' }).click();
    await methodDialog(page)
      .getByRole('button', { name: /Hoặc ký qua Cas ID/ })
      .click();
    await page.getByRole('button', { name: 'Chọn vị trí ký' }).click();
    await page.getByRole('button', { name: 'Đổi cách ký' }).click();
    await methodDialog(page)
      .getByRole('button', { name: /Trình ký qua VNeID/ })
      .click();
    await expect(signerRow(page, 'Người lao động')).toContainText('1 ô ký');
  });

  test('TC-DN-010/011 · submit sends steps + templateKey; QR 2.3 with countdown, credits and the lock warning', async ({
    page,
  }) => {
    await startBusiness(page);
    await composeLaborContract(page);
    await businessSubmit(page).click();

    const dialog = businessDialog(page, 'Xác thực doanh nghiệp để trình ký');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('business-qr-countdown')).toHaveText(
      /Mã hết hạn sau [23]:\d\d/
    );
    await expect(dialog).toContainText('Lượt cần dùng: 2 lượt');
    await expect(dialog).toContainText('Sau khi xác nhận, quy trình bị khoá');

    const sent = cas.calls.signRequests[0]!;
    expect(sent.templateKey).toBe('labor_contract');
    expect(sent.signatureFields).toBeUndefined();
    const steps = JSON.parse(sent.steps!) as Record<string, unknown>[];
    expect(steps).toHaveLength(3);
    expect(steps[0]).toMatchObject({
      method: 'VNEID',
      identificationNumber: '001099012345',
      email: 'nld@example.com',
    });
    expect(steps[2]).toMatchObject({ method: 'CASID_ORG', role: 'Công ty' });
    expect(steps[2]).not.toHaveProperty('identificationNumber');
    // The CCCD/email are never kept in the browser.
    const stored = await page.evaluate(() =>
      JSON.stringify({ ...sessionStorage, ...localStorage })
    );
    expect(stored).not.toContain('001099012345');
    expect(stored).not.toContain('nld@example.com');
  });

  test('TC-DN-012 · QR expired → "Làm mới mã QR" asks CAS for a new one', async ({ page }) => {
    await startBusiness(page);
    await composeLaborContract(page);
    // The confirm QR comes back already expired.
    await page.route('**/api/sign/request', (route) =>
      route.fulfill({
        json: {
          signRequestId: 'SR-WF-1',
          state: 'NEW',
          qrContent: 'https://casid.vn/confirm/old',
          qrExpiresAt: new Date(Date.now() - 1000).toISOString(),
          workflow: { status: 'AWAITING_AUTH', totalSteps: 3 },
        },
      })
    );
    cas.workflow = null;
    await businessSubmit(page).click();
    const dialog = businessDialog(page, 'Xác thực doanh nghiệp để trình ký');
    await expect(dialog.getByText('Mã QR đã hết hạn.')).toBeVisible();
    // A workflow for the fake to act on.
    cas.workflow = {
      kind: 'BUSINESS',
      status: 'AWAITING_AUTH',
      currentStep: 0,
      totalSteps: 3,
      creditsUsed: 0,
      business: null,
      confirmedAt: null,
      stopReason: null,
      steps: [],
      canRefreshQr: true,
      canCancel: true,
      canUnlockLink: false,
      canNewLink: false,
    };
    await dialog.getByRole('button', { name: 'Làm mới mã QR' }).click();
    await expect(dialog.getByTestId('business-qr-countdown')).toHaveText(
      /Mã hết hạn sau [23]:\d\d/
    );
    expect(cas.calls.actions).toEqual(['REFRESH_QR']);
  });
});

test.describe('running (TC-RUN)', () => {
  async function submitted(page: import('@playwright/test').Page) {
    await startBusiness(page);
    await composeLaborContract(page);
    await businessSubmit(page).click();
    await expect(businessDialog(page, 'Xác thực doanh nghiệp để trình ký')).toBeVisible();
  }

  test('TC-RUN-001/002 · confirmed → "Đang ký 1/3", the company name, email sent to the first signer', async ({
    page,
  }) => {
    await submitted(page);
    cas.confirmWorkflow();
    const dialog = businessDialog(page, 'Trạng thái trình ký');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(dialog).toContainText('Đang ký 1/3');
    await expect(dialog).toContainText('Doanh nghiệp: CÔNG TY TNHH E2E');
    await expect(dialog).toContainText('Đã gửi email tới n***@example.com');
    await expect(dialog).toContainText('CCCD 001******345');
    await dialog.getByRole('button', { name: 'Đóng' }).click();
    // The right pane keeps the status; "Xem thông tin ký" reopens it.
    await expect(page.getByTestId('business-status')).toContainText('Đang ký 1/3');
    await page.getByRole('button', { name: 'Xem thông tin ký' }).click();
    await expect(dialog).toBeVisible();
  });

  test('TC-RUN-005 · link locked → "Mở khoá" / "Tạo link mới"', async ({ page }) => {
    await submitted(page);
    cas.confirmWorkflow();
    cas.setStep(1, { status: 'LOCKED', locked: true });
    cas.setWorkflow({ canUnlockLink: true, canNewLink: true });
    const dialog = businessDialog(page, 'Trạng thái trình ký');
    await expect(dialog.getByText('Người ký nhập sai CCCD 3 lần nên link bị khoá.')).toBeVisible({
      timeout: 15_000,
    });
    await dialog.getByRole('button', { name: 'Mở khoá' }).click();
    await expect(dialog.getByText('Đã mở khoá link.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Mở khoá' })).toHaveCount(0, {
      timeout: 15_000,
    });
    await dialog.getByRole('button', { name: 'Tạo link mới' }).click();
    await expect(dialog.getByText('Đã gửi link mới qua email.')).toBeVisible();
    expect(cas.calls.actions).toEqual(['UNLOCK_LINK', 'NEW_LINK']);
  });

  test('TC-RUN-008 · a signer refuses → stopped; "Trình ký lại từ đầu" keeps the file, boxes and signers', async ({
    page,
  }) => {
    await submitted(page);
    cas.confirmWorkflow();
    cas.setStep(1, { status: 'REJECTED', rejectReason: 'Sai thông tin' });
    cas.setWorkflow({ status: 'STOPPED', canCancel: false, canNewLink: false });
    const pane = page.getByTestId('business-status');
    await expect(pane).toContainText('Có người ký từ chối nên quy trình đã dừng.', {
      timeout: 15_000,
    });
    await expect(pane).toContainText('Lý do: Sai thông tin');
    await expect(businessDialog(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Trình ký lại từ đầu' }).click();
    await expect(page.getByTestId('business-compose')).toBeVisible();
    await expect(
      signerRow(page, 'Người lao động').getByLabel('Số CCCD của Người lao động')
    ).toHaveValue('0010 9901 2345');
    await expect.poll(() => boxLabels(page)).toEqual(['Người lao động', 'Giám đốc', 'Công ty']);
  });

  test('TC-RUN-009 · cancel (with confirmation) → cancelled', async ({ page }) => {
    await submitted(page);
    cas.confirmWorkflow();
    const dialog = businessDialog(page, 'Trạng thái trình ký');
    await expect(dialog).toContainText('Đang ký 1/3', { timeout: 15_000 });
    await dialog.getByRole('button', { name: 'Huỷ yêu cầu' }).click();
    await expect(dialog).toContainText('Người chưa ký sẽ không ký được nữa.');
    await dialog.getByRole('button', { name: 'Huỷ yêu cầu' }).click();
    expect(cas.calls.actions).toEqual(['CANCEL']);
    cas.setWorkflow({ status: 'CANCELLED' });
    await expect(page.getByTestId('business-status')).toContainText('Yêu cầu trình ký đã bị huỷ.', {
      timeout: 15_000,
    });
  });

  test('TC-RUN-010 · everyone signed → the signed file opens, listed as "Trình ký"', async ({
    page,
  }) => {
    await submitted(page);
    cas.confirmWorkflow();
    for (const order of [1, 2, 3])
      cas.setStep(order, { status: 'SIGNED', signedAt: new Date().toISOString() });
    cas.setWorkflow({ status: 'COMPLETED', currentStep: 3 }, 'SIGNED');
    await expect(page.getByText('Ký thành công')).toBeVisible({ timeout: 20_000 });
    const recent = await page.evaluate(() => localStorage.getItem('kysoqr.recentSignatures'));
    expect(recent).toContain('"provider":"BUSINESS"');
  });

  test('TC-RUN-011 · F5 while waiting comes back to the QR, nothing submitted twice', async ({
    page,
  }) => {
    await submitted(page);
    await page.reload();
    await expect(businessDialog(page, 'Xác thực doanh nghiệp để trình ký')).toBeVisible({
      timeout: 30_000,
    });
    await businessDialog(page).getByRole('button', { name: 'Đóng' }).click();
    await expect(page.getByTestId('business-status')).toContainText('Chờ doanh nghiệp xác nhận');
    // Colors survive the reload (roles only -- no CCCD/email stored).
    await expect.poll(() => boxLabels(page)).toEqual(['Người lao động', 'Giám đốc', 'Công ty']);
    expect(cas.calls.signRequests).toHaveLength(1);
  });
});
