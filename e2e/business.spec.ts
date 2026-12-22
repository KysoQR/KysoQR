import { expect, test } from '@playwright/test';
import {
  FakeCas,
  businessDialog,
  businessSubmit,
  composeFullWorkflow,
  fillSigner,
  methodDialog,
  selectTemplate,
  signerRow,
  startBusiness,
} from './support/fakeCas';

/**
 * Business signing workflows via VNeID, from the business's side. Following
 * CAS's API: each VNeID signer needs an email (CAS emails the link), there is
 * no per-step link to copy, and the business name is only known once it has
 * confirmed on Cas ID.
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

test.describe('compose', () => {
  test('3 templates, employee only by default; signers in order, credits = VNeID signers', async ({
    page,
  }) => {
    await startBusiness(page);
    const template = page.getByLabel('Mẫu quy trình');
    await expect(template).toHaveValue('employee');
    await expect(template.locator('option')).toHaveText([
      'Nhân viên ký',
      'Nhân viên ký - Công ty ký',
      'Nhân viên ký - Giám đốc ký - Công ty ký',
    ]);
    const rows = page.getByTestId('business-compose').getByRole('listitem');
    await expect(rows).toHaveCount(1);
    await expect(rows.nth(0)).toContainText('Nhân viên');

    await selectTemplate(page, 'employee_director_company');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('Nhân viên');
    await expect(rows.nth(1)).toContainText('Giám đốc');
    await expect(rows.nth(2)).toContainText('Công ty');

    // Another template: fewer signers.
    await selectTemplate(page, 'employee_company');
    await expect(rows).toHaveCount(2);
  });

  test('each signer places boxes in their own color and label', async ({ page }) => {
    await startBusiness(page);
    await selectTemplate(page, 'employee_company');
    await signerRow(page, 'Nhân viên')
      .getByRole('button', { name: 'Thêm ô ký cho Nhân viên' })
      .click();
    await signerRow(page, 'Công ty').getByRole('button', { name: 'Thêm ô ký cho Công ty' }).click();
    await expect.poll(() => boxLabels(page)).toEqual(['Nhân viên', 'Công ty']);
    await expect(page.locator('[data-field-label="Nhân viên"]')).toHaveCSS(
      'border-top-color',
      'rgb(37, 99, 235)'
    );
    await expect(page.locator('[data-field-label="Công ty"]')).toHaveCSS(
      'border-top-color',
      'rgb(0, 168, 94)'
    );
    await expect(page.locator('[data-field-label="Nhân viên"]')).toHaveCount(1);
    // The toolbar button adds for the last chosen signer.
    await page.getByTestId('toolbar-add-field').click();
    await expect(page.locator('[data-field-label="Công ty"]')).toHaveCount(2);
    // The left pane lists the boxes per signer, each with its sign method.
    await expect(page.locator('[data-field-group="Nhân viên"] li')).toHaveCount(1);
    await expect(page.locator('[data-field-group="Công ty"] li')).toHaveCount(2);
    await expect(page.locator('[data-field-group="Công ty"] img[data-method="CASID_ORG"]')).toBeVisible();
    await expect(signerRow(page, 'Nhân viên').locator('img[data-method="VNEID"]')).toBeVisible();
  });

  test('reorder by drag and drop; the order is what is sent', async ({ page }) => {
    await startBusiness(page);
    await composeFullWorkflow(page);
    const rows = page.getByTestId('business-compose').getByRole('listitem');
    await signerRow(page, 'Công ty').dragTo(rows.nth(1));
    await expect(rows.nth(1)).toContainText('Công ty');
    await businessSubmit(page).click();
    await expect(businessDialog(page, 'Xác thực doanh nghiệp để trình ký')).toBeVisible();
    const steps = JSON.parse(cas.calls.signRequests[0]!.steps!) as {
      method: string;
      role: string;
    }[];
    expect(steps.map((s) => s.role)).toEqual(['Nhân viên', 'Công ty', 'Giám đốc']);
  });

  test('a missing citizen ID or email, a duplicate citizen ID or a missing box blocks the submit', async ({
    page,
  }) => {
    await startBusiness(page);
    await selectTemplate(page, 'employee_director_company');
    await businessSubmit(page).click();
    // Each field says what's wrong; no summary line under the list.
    await expect(page.getByText('Cần CCCD không trùng')).toHaveCount(0);
    await expect(signerRow(page, 'Nhân viên')).toContainText('Nhập số CCCD.');
    await expect(signerRow(page, 'Nhân viên')).toContainText('Nhập email nhận link ký.');
    await expect(signerRow(page, 'Công ty')).toContainText('Chưa có ô ký');

    await fillSigner(page, 'Nhân viên', '001099012345', 'nld@example.com');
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

  test('one press on the middle of "+" right after typing adds the box', async ({ page }) => {
    await startBusiness(page);
    const row = signerRow(page, 'Nhân viên');
    await row.getByLabel('Email nhận link ký của Nhân viên').fill('nld@example.com');
    await row.getByRole('button', { name: 'Thêm ô ký cho Nhân viên' }).click();
    await expect(page.locator('[data-field-label="Nhân viên"]')).toHaveCount(1);
  });

  test('the example popup keeps focus inside, closes on Esc and gives focus back', async ({
    page,
  }) => {
    await startBusiness(page);
    const opener = page.getByRole('button', { name: 'Xem ví dụ' });
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Luồng ký đang chọn' });
    // A VNeID signer with a Cas ID account gets no email: the popup says so.
    await expect(dialog).toContainText('Người đã có tài khoản Cas ID');
    const stops = await dialog.locator('a[href], button').count();
    for (let i = 0; i <= stops; i += 1) {
      await page.keyboard.press('Tab');
      expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test('boxes placed before choosing the business flow go to the first signer', async ({
    page,
  }) => {
    await startBusiness(page);
    await page.getByRole('button', { name: 'Đổi cách ký' }).click();
    await methodDialog(page)
      .getByRole('button', { name: 'Ký qua Cas ID', exact: true })
      .click();
    await page.getByTestId('toolbar-add-field').click();
    await page.getByRole('button', { name: 'Đổi cách ký' }).click();
    await methodDialog(page)
      .getByRole('button', { name: /Trình ký qua VNeID/ })
      .click();
    await expect(page.locator('[data-field-label="Nhân viên"]')).toHaveCount(1);
  });

  test('submit sends steps + templateKey; the confirmation QR shows a countdown and the credits', async ({
    page,
  }) => {
    await startBusiness(page);
    await composeFullWorkflow(page);
    await businessSubmit(page).click();

    const dialog = businessDialog(page, 'Xác thực doanh nghiệp để trình ký');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('business-qr-countdown')).toHaveText(
      /Mã hết hạn sau [23]:\d\d/
    );
    await expect(dialog).toContainText('Lượt cần dùng: 2 lượt');
    await expect(dialog).not.toContainText('Sau khi xác nhận, quy trình bị khoá');

    const sent = cas.calls.signRequests[0]!;
    expect(sent.templateKey).toBe('employee_director_company');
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

  test('an expired QR can be refreshed, asking CAS for a new one', async ({ page }) => {
    await startBusiness(page);
    await composeFullWorkflow(page);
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

test.describe('running', () => {
  async function submitted(page: import('@playwright/test').Page) {
    await startBusiness(page);
    await composeFullWorkflow(page);
    await businessSubmit(page).click();
    await expect(businessDialog(page, 'Xác thực doanh nghiệp để trình ký')).toBeVisible();
  }

  test('confirmed → signing 1/3, the company name, email sent to the first signer', async ({
    page,
  }) => {
    await submitted(page);
    cas.confirmWorkflow();
    const dialog = businessDialog(page, 'Trạng thái trình ký');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(dialog).toContainText('Đang ký 1/3');
    await expect(dialog).toContainText('CÔNG TY TNHH E2E');
    // Notified by email: the step says so, with where the link went.
    await expect(dialog.locator('[data-step="1"] [data-channel="EMAIL"]')).toHaveText('Ký qua email');
    await expect(dialog).toContainText('Đã gửi link ký tới n***@example.com');
    await expect(dialog.locator('[data-step="1"]')).toContainText('Đã gửi link, chờ ký');
    await expect(dialog).toContainText('CCCD 001******345');
    await dialog.getByRole('button', { name: 'Đóng' }).click();
    // The right pane keeps the status; "view signing details" reopens it.
    await expect(page.getByTestId('business-status')).toContainText('Đang ký 1/3');
    await page.getByRole('button', { name: 'Xem thông tin ký' }).click();
    await expect(dialog).toBeVisible();
  });

  test('a locked link can be unlocked or replaced with a new one', async ({ page }) => {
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

  test('a signer who has Cas ID is notified in the app: no email, no link actions', async ({
    page,
  }) => {
    await submitted(page);
    cas.confirmWorkflow('CAS_ID');
    cas.setWorkflow({ canUnlockLink: true, canNewLink: true });
    const dialog = businessDialog(page, 'Trạng thái trình ký');
    const step = dialog.locator('[data-step="1"]');
    await expect(step.locator('[data-channel="CAS_ID"]')).toHaveText('Ký qua Cas ID', { timeout: 15_000 });
    await expect(step).toContainText('Chờ ký trên Cas ID');
    await expect(step).toContainText('Đã báo trong ứng dụng Cas ID');
    await expect(step).not.toContainText('n***@example.com');
    await expect(dialog.getByRole('button', { name: 'Mở khoá' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Tạo link mới' })).toHaveCount(0);
    // Steps not started yet carry no channel.
    await expect(dialog.locator('[data-step="2"] [data-channel]')).toHaveCount(0);
  });

  test('a signer refuses → stopped; starting over keeps the file, boxes and signers', async ({
    page,
  }) => {
    await submitted(page);
    cas.confirmWorkflow();
    cas.setStep(1, { status: 'REJECTED', rejectReason: 'Sai thông tin' });
    cas.setWorkflow({ status: 'STOPPED', canCancel: false, canNewLink: false });
    const pane = page.getByTestId('business-status');
    await expect(pane).toContainText('Đã dừng', { timeout: 15_000 });
    await expect(pane).not.toContainText('Có người ký từ chối nên quy trình đã dừng.');
    await expect(pane).toContainText('Lý do: Sai thông tin');
    await expect(businessDialog(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Trình ký lại từ đầu' }).click();
    await expect(page.getByTestId('business-compose')).toBeVisible();
    await expect(
      signerRow(page, 'Nhân viên').getByLabel('Số CCCD của Nhân viên')
    ).toHaveValue('0010 9901 2345');
    await expect.poll(() => boxLabels(page)).toEqual(['Nhân viên', 'Giám đốc', 'Công ty']);
  });

  test('cancel (with confirmation) → cancelled', async ({ page }) => {
    await submitted(page);
    cas.confirmWorkflow();
    const dialog = businessDialog(page, 'Trạng thái trình ký');
    await expect(dialog).toContainText('Đang ký 1/3', { timeout: 15_000 });
    await dialog.getByRole('button', { name: 'Huỷ yêu cầu' }).click();
    await expect(dialog).toContainText('Người chưa ký sẽ không ký được nữa.');
    // The confirmation's "Close" button (the dialog header's X is labelled "Close" too).
    await expect(dialog.getByRole('button').filter({ hasText: /^Đóng$/ })).toBeVisible();
    await dialog.getByRole('button', { name: 'Xác nhận', exact: true }).click();
    expect(cas.calls.actions).toEqual(['CANCEL']);
    cas.setWorkflow({ status: 'CANCELLED' });
    await expect(page.getByTestId('business-status')).toContainText('Đã huỷ', {
      timeout: 15_000,
    });
    // A cancelled request shows its steps without their own status.
    await expect(page.getByTestId('business-status')).not.toContainText('Chờ tới lượt');
  });

  test('everyone signed → the signed file opens, listed as a business workflow', async ({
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

  test('F5 while waiting comes back to the QR, nothing submitted twice', async ({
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
    await expect.poll(() => boxLabels(page)).toEqual(['Nhân viên', 'Giám đốc', 'Công ty']);
    expect(cas.calls.signRequests).toHaveLength(1);
  });
});
