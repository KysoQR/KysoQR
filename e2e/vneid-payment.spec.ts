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
 * Buying VNeID credits. CAS needs a credit before the certificate lookup, so
 * payment comes BEFORE choosing a certificate; CAS has no payment webhook, so
 * the page polls the order and the payOS return page nudges it from another
 * tab.
 */

let cas: FakeCas;
test.beforeEach(async ({ page }) => {
  cas = new FakeCas(); // no credits anywhere
  await cas.install(page);
});

async function openPayment(page: Page) {
  await startVneid(page);
  // No credit: "Sign via VNeID" opens the payment dialog by itself.
  await checkCccd(page, CCCD_WITH_CERT);
  await expect(paymentDialog(page)).toBeVisible();
  await expect(paymentDialog(page)).toContainText('Lưu ý: Lượt ký sẽ được gắn với CCCD này, bạn có thể dùng lại trong 90 ngày kể từ ngày mua nếu chưa ký hết.');
  return paymentDialog(page);
}

test('order form: quantity, total, optional VAT invoice checked before sending', async ({ page }) => {
  const dialog = await openPayment(page);
  await expect(dialog.getByText('Cho CCCD 079******678')).toBeVisible();
  // Packages: 3 / 5 / 10 credits at the CAS unit price (no discount), no custom quantity.
  const packages = dialog.getByRole('radio');
  await expect(packages).toHaveText([
    /3 lượt ký trên VNeID\s*30\.000đ/,
    /5 lượt ký trên VNeID\s*50\.000đ/,
    /10 lượt ký trên VNeID\s*100\.000đ/,
  ]);
  await expect(packages.nth(0)).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.getByTestId('vneid-quantity')).toHaveText('3');
  await expect(dialog.getByTestId('vneid-validity')).toHaveText('90 ngày kể từ ngày mua');
  await dialog.getByRole('radio', { name: /^5 lượt/ }).click();
  await expect(dialog.getByTestId('vneid-quantity')).toHaveText('5');
  await expect(dialog.getByRole('button', { name: 'Thêm 1 lượt' })).toHaveCount(0);

  await dialog.getByLabel('Cần xuất hoá đơn VAT').check();
  await dialog.getByLabel('Mã số thuế').fill('123');
  await expect(dialog.getByText('Mã số thuế phải là 10 số')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Tạo mã thanh toán' })).toBeDisabled();
  await dialog.getByLabel('Mã số thuế').fill('0312345678');
  await dialog.getByLabel('Tên đơn vị').fill('  Company A  ');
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
      invoice: { buyerCompanyName: 'Company A', buyerTaxCode: '0312345678' },
    },
  ]);
});

test('paid (via the payOS return page in another tab): shows token, copy, download .txt, then certificates -> sign', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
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

  // The signing tab stays on the payment popup showing the credit token to save.
  await expect(dialog.getByRole('heading', { name: 'Thanh toán thành công' })).toBeVisible({
    timeout: 20_000,
  });
  const tokenField = dialog.locator('#vneid-paid-token');
  await expect(tokenField).toHaveValue('tok-ord-1');
  await expect(tokenField).toHaveAttribute('readonly', '');
  await expect(
    dialog.getByText('Lưu mã này ở nơi an toàn, không chia sẻ. Trình duyệt chỉ nhớ 3 ngày.')
  ).toBeVisible();

  await dialog.getByRole('button', { name: 'Sao chép' }).click();
  await expect(dialog.getByRole('button', { name: 'Đã sao chép' })).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: 'Tải file .txt' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('kysoqr-vneid-ma-luot-ky-0678.txt');

  // "Continue signing" waits for "I have saved my token".
  await expect(dialog.getByRole('button', { name: 'Tiếp tục ký' })).toBeDisabled();
  await dialog.getByTestId('vneid-token-saved-confirm').check();
  await dialog.getByRole('button', { name: 'Tiếp tục ký' }).click();
  await expect(page.getByText('Có 2 chứng thư số trên VNeID')).toBeVisible({ timeout: 20_000 });
  // The first package is 3 credits now (3 / 5 / 10).
  await expect(page.getByTestId('vneid-credits-left')).toHaveText('Số lượt ký còn lại: 3 lượt');
  await expect(paymentDialog(page)).toHaveCount(0);
  await expect(signButton(page)).toBeEnabled();
  expect(await page.evaluate(() => localStorage.getItem('kysoqr.vneidPendingOrder'))).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem('kysoqr.vneidCreditTokens'))).not.toBeNull();
  await sendToVneid(page);
});

test('if signing tab was closed before PAID, entering the CCCD later recovers the token popup', async ({
  page,
  context,
}) => {
  const dialog = await openPayment(page);
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();
  // Close the signing tab (navigate away) before the order becomes PAID.
  await page.goto('/verify');

  cas.setOrderStatus('ord-1', 'PAID');
  const returnTab = await context.newPage();
  await cas.install(returnTab);
  await returnTab.goto('/vneid/payment-return/?code=00&status=PAID&orderCode=123');
  await expect(returnTab.getByRole('heading', { name: 'Thanh toán thành công' })).toBeVisible();
  expect(await returnTab.evaluate(() => localStorage.getItem('kysoqr.vneidPaidOrder'))).toContain(
    'ord-1'
  );

  // The signing tab is really closed now (its sessionStorage -- the draft --
  // goes with it): a new tab, load PDF, enter the CCCD -> recovers the token popup.
  await page.close();
  const signingTab = await context.newPage();
  await cas.install(signingTab);
  await signingTab.goto('/');
  await signingTab.setInputFiles('#home-file-input', SAMPLE_PDF);
  await signingTab
    .getByRole('dialog', { name: 'Bạn muốn ký tài liệu này thế nào?' })
    .getByRole('button', { name: /Tự ký qua VNeID/ })
    .click();
  await signingTab.locator('#vneid-cccd').fill(CCCD_WITH_CERT);
  const recoveredDialog = paymentDialog(signingTab);
  await expect(recoveredDialog.locator('#vneid-paid-token')).toHaveValue('tok-ord-1', {
    timeout: 15_000,
  });
});

test('unpaid for 15 minutes: new code, document and citizen ID kept', async ({ page }) => {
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

test('wrong amount: no credit, support with the order id, nothing sent', async ({ page }) => {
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

test('reopening or reloading never creates a second order', async ({ page }) => {
  let dialog = await openPayment(page);
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();

  // Close and press "Sign via VNeID" again: the same order comes back.
  await dialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(page.getByText('Số CCCD này chưa có lượt ký')).toHaveCount(0);
  await signButton(page).click();
  await expect(paymentDialog(page).getByText('VQRQE2ETEST')).toBeVisible();

  // F5: the round comes back from its payment draft (document, box, CCCD)
  // and the dialog reopens on the same order -- nothing to load again.
  await page.reload();
  dialog = paymentDialog(page);
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();
  await expect(page.locator('#vneid-cccd')).toHaveValue('0790 9900 0678');
  await expect(page.getByText('Chữ ký #1').first()).toBeVisible();
  expect(cas.calls.orderCreates).toHaveLength(1);

  // A different CCCD does not reuse it.
  await dialog.getByRole('button', { name: 'Đóng' }).first().click();
  await checkCccd(page, '079099001111');
  await expect(paymentDialog(page).getByRole('button', { name: 'Tạo mã thanh toán' })).toBeVisible();
});

test('back to home keeps the round as "Chờ thanh toán": a reload stays home, the chip resumes it', async ({
  page,
}) => {
  const dialog = await openPayment(page);
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();
  await dialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(paymentDialog(page)).toHaveCount(0);

  // Logo → home: the round waiting for its payment is offered first.
  await page
    .getByRole('link', { name: /KysoQR/ })
    .first()
    .click();
  await expect(page.getByTestId('home-payment-draft')).toContainText('Chờ thanh toán');

  // F5 on the home page stays there: the draft is parked, not resumed.
  await page.reload();
  await expect(page.locator('#home-file-input')).toBeAttached();
  await expect(page.getByTestId('home-payment-draft')).toContainText('Chờ thanh toán');

  // The chip brings the document, its box and the CCCD back, order still waiting.
  await page.getByTestId('home-payment-draft').click();
  await expect(page.locator('#vneid-cccd')).toHaveValue('0790 9900 0678');
  await expect(page.getByText('Chữ ký #1').first()).toBeVisible();
  await expect(page.getByTestId('vneid-pending-order')).toBeVisible();
  expect(cas.calls.orderCreates).toHaveLength(1);
});

/** Would leaving the tab now prompt? A cancelable `beforeunload` comes back
 * default-prevented only when a listener asks the browser to confirm. */
function leaveArmed(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
}

test('asks before leaving while the order is unpaid or its token not saved', async ({
  page,
  context,
}) => {
  const dialog = await openPayment(page);
  await expect.poll(() => leaveArmed(page)).toBe(false);
  await dialog.getByRole('button', { name: 'Tạo mã thanh toán' }).click();
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();
  await expect.poll(() => leaveArmed(page)).toBe(true);

  // Dialog closed, order still waiting: closing the tab would lose the draft
  // and the CCCD, so the browser still asks (a real prompt, dismissed = stay).
  await dialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(page.getByTestId('vneid-pending-order')).toBeVisible();
  await expect.poll(() => leaveArmed(page)).toBe(true);
  const prompt = new Promise<string>((resolve) => {
    page.once('dialog', (d) => {
      resolve(d.type());
      void d.dismiss();
    });
  });
  await page.close({ runBeforeUnload: true });
  expect(await prompt).toBe('beforeunload');
  expect(page.isClosed()).toBe(false);
  await expect(page.locator('#vneid-cccd')).toHaveValue('0790 9900 0678');

  // Paid: the token is on screen, but leaving is only quiet once it is ticked as saved.
  await page.getByTestId('vneid-pending-order').getByRole('button', { name: 'Mở lại' }).click();
  await expect(dialog.getByText('VQRQE2ETEST')).toBeVisible();
  cas.setOrderStatus('ord-1', 'PAID');
  const returnTab = await context.newPage();
  await cas.install(returnTab);
  await returnTab.goto('/vneid/payment-return/?code=00&status=PAID&orderCode=123');
  await expect(dialog.locator('#vneid-paid-token')).toHaveValue('tok-ord-1', { timeout: 20_000 });
  await expect.poll(() => leaveArmed(page)).toBe(true);

  const saved = dialog.getByTestId('vneid-token-saved-confirm');
  await saved.check();
  await expect.poll(() => leaveArmed(page)).toBe(false);
  await saved.uncheck();
  await expect.poll(() => leaveArmed(page)).toBe(true);
  await saved.check();
  await expect.poll(() => leaveArmed(page)).toBe(false);

  await dialog.getByRole('button', { name: 'Tiếp tục ký' }).click();
  await expect(paymentDialog(page)).toHaveCount(0);
  await expect(page.getByTestId('vneid-pending-order')).toHaveCount(0);
  await expect.poll(() => leaveArmed(page)).toBe(false);
});

test('payOS cancel page without a stored order explains what to do', async ({ page }) => {
  await page.goto('/vneid/payment-return/cancelled/');
  await expect(page.getByRole('heading', { name: 'Bạn đã huỷ thanh toán' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Về trang ký tài liệu' })).toHaveAttribute('href', '/');
});
