import { expect, test, type Page } from '@playwright/test';
import {
  CCCD_WITH_CERT,
  FakeCas,
  SAMPLE_PDF,
  checkCccd,
  paymentDialog,
  sendToVneid,
  signButton,
  startVneid,
} from './support/fakeCas';

/**
 * Buying VNeID credits (TC-CN-012…014, 022). CAS needs a credit before the
 * certificate lookup, so payment comes BEFORE choosing a certificate (the
 * plan's conflict #2); CAS has no payment webhook, so the page polls the
 * order and the payOS return page nudges it from another tab.
 */

let cas: FakeCas;
test.beforeEach(async ({ page }) => {
  cas = new FakeCas(); // no credits anywhere
  await cas.install(page);
});

async function openPayment(page: Page) {
  await startVneid(page);
  // No credit: "Ký qua VNeID" opens the payment dialog by itself.
  await checkCccd(page, CCCD_WITH_CERT);
  await expect(paymentDialog(page)).toBeVisible();
  await expect(paymentDialog(page)).toContainText('Lưu ý: Lượt ký sẽ được gắn với CCCD này, bạn có thể dùng lại nếu chưa ký hết.');
  return paymentDialog(page);
}

test('order form: quantity, total, optional VAT invoice checked before sending', async ({ page }) => {
  const dialog = await openPayment(page);
  await expect(dialog.getByText('Cho CCCD 0790 **** 0678')).toBeVisible();
  // Packages: 1 / 5 / 10 credits at the CAS unit price (no discount), or custom.
  const packages = dialog.getByRole('radio');
  await expect(packages).toHaveText([
    /1 lượt ký trên VNeID\s*10\.000đ/,
    /5 lượt ký trên VNeID\s*50\.000đ/,
    /10 lượt ký trên VNeID\s*100\.000đ/,
    /Tuỳ chọn\s*10\.000đ \/ lượt/,
  ]);
  await expect(packages.nth(0)).toHaveAttribute('aria-checked', 'true');
  await dialog.getByRole('radio', { name: /Tuỳ chọn/ }).click();
  await expect(dialog.getByTestId('vneid-quantity')).toHaveText('2');
  await dialog.getByRole('button', { name: 'Thêm 1 lượt' }).click();
  await expect(dialog.getByTestId('vneid-quantity')).toHaveText('3');
  await expect(dialog.getByText('30.000đ')).toBeVisible();
  await dialog.getByRole('radio', { name: /^5 lượt/ }).click();
  // The quantity row stays, read-only outside "Tuỳ chọn".
  await expect(dialog.getByTestId('vneid-quantity')).toHaveText('5');
  await expect(dialog.getByRole('button', { name: 'Thêm 1 lượt' })).toBeDisabled();

  await dialog.getByLabel('Cần xuất hoá đơn VAT').check();
  await dialog.getByLabel('Mã số thuế').fill('123');
  await expect(dialog.getByText('Mã số thuế phải là 10 số')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Tạo mã thanh toán' })).toBeDisabled();
  await dialog.getByLabel('Mã số thuế').fill('0312345678');
  await dialog.getByLabel('Tên đơn vị').fill('  Công ty A  ');
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();

  await expect(dialog.getByText('Đang chờ thanh toán…')).toBeVisible();
  await expect(dialog.getByText(/Mã thanh toán hết hạn sau 1[45]:\d\d/)).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Mở trang thanh toán payOS' })).toHaveAttribute(
    'href',
    'https://pay.payos.vn/web/e2e-test'
  );
  // The browser never sends return/cancel URLs: the server builds them.
  expect(cas.calls.orderCreates).toEqual([
    {
      identificationNumber: CCCD_WITH_CERT,
      quantity: 5,
      invoice: { buyerCompanyName: 'Công ty A', buyerTaxCode: '0312345678' },
    },
  ]);
});

test('TC-CN-012 · paid (via the payOS return page in another tab): credit -> certificates -> sign', async ({
  page,
  context,
}) => {
  const dialog = await openPayment(page);
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();
  // The transfer note, read from the VietQR payload (tag 62 / 08).
  await expect(dialog.getByText('Luot ky ORD1')).toBeVisible();

  cas.setOrderStatus('ord-1', 'PAID');
  const returnTab = await context.newPage();
  await cas.install(returnTab);
  await returnTab.goto('/vneid/payment-return/?code=00&status=PAID&orderCode=123');
  await expect(returnTab.getByRole('heading', { name: 'Thanh toán thành công' })).toBeVisible();
  await expect(returnTab.getByText('ord-1')).toBeVisible();

  // The signing tab moves on by itself: dialog closes, CCCD is re-checked.
  await expect(page.getByText('Có 2 chứng thư số trên VNeID')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('vneid-credits-left')).toHaveText('Số lượt ký còn lại: 1 lượt');
  await expect(paymentDialog(page)).toHaveCount(0);
  await expect(signButton(page)).toBeEnabled();
  expect(await page.evaluate(() => localStorage.getItem('kysoqr.vneidPendingOrder'))).toBeNull();
  await sendToVneid(page);
});

test('TC-CN-013 · unpaid for 15 minutes: new code, document and CCCD kept', async ({ page }) => {
  const dialog = await openPayment(page);
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();
  cas.setOrderStatus('ord-1', 'EXPIRED');
  await expect(dialog.getByText('Mã thanh toán đã hết hạn')).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán mới' }).click();
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();
  await expect(dialog.getByText('Luot ky ORD2')).toBeVisible();
  await dialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(page.locator('#vneid-cccd')).toHaveValue('0790 9900 0678');
  await expect(page.getByText('Chữ ký #1').first()).toBeVisible();
});

test('TC-CN-014 · wrong amount: no credit, support with the order id, nothing sent', async ({ page }) => {
  const dialog = await openPayment(page);
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();
  cas.setOrderStatus('ord-1', 'UNDERPAID');
  await expect(dialog.getByText('Số tiền chuyển chưa đủ')).toBeVisible({ timeout: 10_000 });
  await expect(dialog).toContainText('mã đơn ord-1');
  await dialog.getByRole('button', { name: 'Đóng', exact: true }).last().click();
  await expect(paymentDialog(page)).toHaveCount(0);
  expect(cas.calls.signRequests).toHaveLength(0);
});

test('TC-CN-022 · reopening or reloading never creates a second order', async ({ page }) => {
  let dialog = await openPayment(page);
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();

  // Close and press "Ký qua VNeID" again: the same order comes back.
  await dialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(page.getByText('Số CCCD này chưa có lượt ký')).toHaveCount(0);
  await signButton(page).click();
  await expect(paymentDialog(page).getByText('VQRQE2ETEST')).toBeVisible();

  // F5 (the document is gone after a reload: load it again, same CCCD).
  await page.reload();
  await page.setInputFiles('#home-file-input', SAMPLE_PDF);
  await page.getByRole('dialog', { name: 'Bạn muốn ký tài liệu này thế nào?' }).getByRole('button', { name: /Tự ký qua VNeID/ }).click();
  await page.getByTestId('toolbar-add-field').click();
  await checkCccd(page, CCCD_WITH_CERT);
  dialog = paymentDialog(page);
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();
  expect(cas.calls.orderCreates).toHaveLength(1);

  // A different CCCD does not reuse it.
  await dialog.getByRole('button', { name: 'Đóng' }).first().click();
  await checkCccd(page, '079099001111');
  await expect(paymentDialog(page).getByRole('button', { name: 'Tạo mã thanh toán' })).toBeVisible();
});

test('payOS cancel page without a stored order explains what to do', async ({ page }) => {
  await page.goto('/vneid/payment-return/cancelled/');
  await expect(page.getByRole('heading', { name: 'Bạn đã huỷ thanh toán' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Về trang ký tài liệu' })).toHaveAttribute('href', '/');
});
