import { expect, test } from '@playwright/test';
import {
  CCCD_NO_CERT,
  CCCD_WITH_CERT,
  FakeCas,
  certificate,
  checkCccd,
  inMinutes,
  methodDialog,
  paymentDialog,
  picker,
  sendToVneid,
  signButton,
  startVneid,
  uploadSample,
} from './support/fakeCas';

/**
 * Personal VNeID signing (TC-CN-001…022 of the "KysoQR VNeID Flow" test
 * plan), against a fake CAS. Where CAS's API differs from that plan, the
 * expected result follows the API (see the plan's "Xung đột" table):
 * - TC-CN-003: no captcha (CAS rate-limits instead, TC-CN-008);
 * - TC-CN-006: the certificate lookup needs a credit first;
 * - TC-CN-016: "Gửi lại" is free or costs a credit per `nextSendCredits`.
 * Payment (TC-CN-012…014, 022) is in vneid-payment.spec.ts.
 */

let cas: FakeCas;
test.beforeEach(async ({ page }) => {
  cas = new FakeCas().credit(CCCD_WITH_CERT);
  await cas.install(page);
});

test('TC-CN-001 · loading a PDF asks how to sign', async ({ page }) => {
  await uploadSample(page);
  const dialog = methodDialog(page);
  await expect(dialog).toBeVisible({ timeout: 60_000 });
  await expect(dialog.getByRole('button', { name: /Tự ký qua VNeID/ })).toContainText(
    '10.000đ/lượt ký'
  );
  // Two cards, VNeID then the business workflow; Cas ID is a small link below.
  await expect(
    dialog.getByRole('button', { name: /^(Tự ký qua VNeID|Trình ký qua VNeID)$/ })
  ).toHaveText([/Tự ký qua VNeID/, /Trình ký qua VNeID/]);
  await expect(dialog.getByText('Miễn phí lượt ký đầu tiên trên kysoqr.com')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Trình ký qua VNeID' })).toContainText(
    '10.000đ/lượt ký'
  );
  await expect(dialog.getByRole('button', { name: 'Hoặc ký qua Cas ID' })).toBeVisible();
  await expect(dialog.getByText('Mới', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Sắp có')).toHaveCount(0);
});

test('"Đổi cách ký" reopens the choice', async ({ page }) => {
  await startVneid(page);
  await expect(page.getByText('Ký cá nhân bằng VNeID')).toBeVisible();
  await page.getByRole('button', { name: 'Đổi cách ký' }).click();
  await methodDialog(page)
    .getByRole('button', { name: /Hoặc ký qua Cas ID/ })
    .click();
  await expect(page.getByText('Ký bằng Cas ID')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Ký$/ })).toBeVisible();
});

test('TC-CN-003 · CCCD takes digits only, grouped 4-4-4; "Ký qua VNeID" needs all 12', async ({
  page,
}) => {
  await startVneid(page);
  const input = page.locator('#vneid-cccd');
  const check = signButton(page);
  await expect(page.getByRole('button', { name: 'Kiểm tra', exact: true })).toHaveCount(0);
  await input.fill('0790990');
  await expect(check).toBeDisabled();
  await expect(page.getByText('CCCD phải đủ 12 số.')).toBeVisible();
  // Pasted with separators and a stray letter.
  await input.fill('0790-9900 06a78');
  await expect(input).toHaveValue('0790 9900 0678');
  await expect(check).toBeEnabled();
  await expect(input).toHaveAttribute('inputmode', 'numeric');
});

test('TC-CN-004 · a CCCD with certificates and a credit goes straight to the picker', async ({
  page,
}) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await expect(picker(page)).toBeVisible();
  await expect(page.getByText('Có 2 chứng thư số trên VNeID')).toBeVisible();
  await expect(page.getByTestId('vneid-credits-left')).toHaveText(
    'Số lượt ký còn lại: 1 lượt'
  );
  await expect(signButton(page)).toBeEnabled();
  expect(cas.calls.creditChecks).toEqual([CCCD_WITH_CERT]);
  expect(cas.calls.lookups).toEqual([CCCD_WITH_CERT]);
});

test('TC-CN-005 · the VNeID pane shows before any box, but signing waits for one', async ({
  page,
}) => {
  await startVneid(page, { placeBox: false });
  await page.locator('#vneid-cccd').fill(CCCD_WITH_CERT);
  await expect(signButton(page)).toBeDisabled();
  expect(cas.calls.creditChecks).toEqual([]);
  // The "Thêm vị trí ký" right under the CCCD places a box like the toolbar's.
  await page.getByTestId('vneid-placement').click();
  await expect(page.getByText('Chữ ký #1').first()).toBeVisible();
  await signButton(page).click();
  await expect(picker(page)).toBeVisible();
});

test('TC-CN-006 · a CCCD without a certificate gets the registration guide (credit kept)', async ({
  page,
}) => {
  cas.credit(CCCD_NO_CERT);
  await startVneid(page);
  await checkCccd(page, CCCD_NO_CERT);
  await expect(page.getByText('Bạn chưa có chứng thư số trên VNeID.')).toBeVisible();
  await expect(page.getByText('Kích hoạt chứng thư chữ ký số')).toBeVisible();
  // Locked for 5 minutes from this first lookup (CAS answers the same until then).
  await expect(page.getByRole('button', { name: /Kiểm tra lại \([45]:\d\d\)/ })).toBeDisabled();
  await expect(signButton(page)).toBeDisabled();
});

test('TC-CN-007 · after registering a certificate, "Kiểm tra lại" finds it', async ({ page }) => {
  await page.clock.install();
  cas.credit(CCCD_NO_CERT);
  await startVneid(page);
  await checkCccd(page, CCCD_NO_CERT);
  await expect(page.getByText('Bạn chưa có chứng thư số trên VNeID.')).toBeVisible();
  cas.certs.set(CCCD_NO_CERT, [certificate()]);
  // Still locked after 30 s: the window is 5 minutes from the first lookup.
  await page.clock.fastForward('00:31');
  await expect(page.getByRole('button', { name: /Kiểm tra lại \(4:\d\d\)/ })).toBeDisabled();
  await page.clock.fastForward('04:30');
  await page.getByRole('button', { name: 'Kiểm tra lại', exact: true }).click();
  await expect(page.getByText('Có 1 chứng thư số trên VNeID')).toBeVisible();
  await expect(signButton(page)).toBeEnabled();
});

test('TC-CN-008 · CAS rate limit: "Thử lại sau mm:ss", then usable again', async ({ page }) => {
  await startVneid(page);
  cas.nextCheckReply = {
    status: 429,
    json: { error: 'CAS_RATE_LIMITED', message: 'slow down' },
    headers: { 'Retry-After': '3' },
  };
  await checkCccd(page, CCCD_WITH_CERT);
  await expect(page.getByRole('alert').filter({ hasText: /Thử lại sau 0:0\d/ })).toBeVisible();
  const check = signButton(page);
  await expect(check).toBeDisabled();
  await expect(check).toBeEnabled({ timeout: 10_000 });
  await check.click();
  await expect(picker(page)).toBeVisible();
  await expect(page.getByText('Có 2 chứng thư số trên VNeID')).toBeVisible();
});

test('VNeID busy / not permitted show their own message', async ({ page }) => {
  await startVneid(page);
  cas.nextCheckReply = { status: 503, json: { error: 'VNEID_PROVIDER_BUSY', message: 'busy' } };
  await checkCccd(page, CCCD_WITH_CERT);
  await expect(
    page.getByRole('alert').filter({ hasText: 'Hệ thống VNeID đang bận' })
  ).toBeVisible();
  cas.nextLookupReply = { status: 502, json: { error: 'VNEID_NOT_PERMITTED', message: 'scope' } };
  await signButton(page).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'chưa được CAS cấp quyền ký VNeID' })
  ).toBeVisible();
});

test('TC-CN-009 · changing the CCCD after a check means checking again', async ({ page }) => {
  cas.credit('079099000679');
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await picker(page).getByRole('button', { name: 'Huỷ' }).click();
  await page.locator('#vneid-cccd').fill('079099000679');
  await expect(page.getByText('Có 2 chứng thư số trên VNeID')).toHaveCount(0);
  await signButton(page).click();
  expect(cas.calls.creditChecks).toEqual([CCCD_WITH_CERT, '079099000679']);
});

test('TC-CN-010 · the picker only lets a valid certificate be chosen', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  const dialog = picker(page);
  const radios = dialog.getByRole('radio');
  await expect(radios).toHaveCount(3);
  await expect(radios.nth(0)).toHaveAttribute('aria-checked', 'true');
  await expect(radios.nth(2)).toBeDisabled();
  await expect(radios.nth(2)).toContainText('Không dùng được');
  await radios.nth(1).click();
  await expect(radios.nth(1)).toHaveAttribute('aria-checked', 'true');
  await dialog.getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
  await expect(page.getByText('Chờ xác nhận trên VNeID')).toBeVisible();
  expect(cas.calls.signRequests[0]).toMatchObject({
    provider: 'VNEID',
    identificationNumber: CCCD_WITH_CERT,
    lookupId: 'lk-0678',
    credentialId: 'cred-viettel',
  });
  expect(cas.calls.signRequests[0]?.taxCode).toBeUndefined();
  expect(cas.calls.signRequests[0]?.signType).toBeUndefined();
});

test('TC-CN-011 · "Huỷ" in the picker sends nothing', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await picker(page).getByRole('button', { name: 'Huỷ' }).click();
  await expect(picker(page)).toHaveCount(0);
  await expect(signButton(page)).toBeEnabled();
  expect(cas.calls.signRequests).toHaveLength(0);
  // The result is reused: the picker reopens without a new check.
  await signButton(page).click();
  await expect(picker(page)).toBeVisible();
  expect(cas.calls.creditChecks).toHaveLength(1);
});

test('a lookup that expired before sending asks for a new check', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await page.route('**/api/sign/request', (route) =>
    route.fulfill({ status: 410, json: { error: 'VNEID_LOOKUP_EXPIRED', message: 'expired' } })
  );
  await picker(page).getByRole('button', { name: 'Gửi yêu cầu ký' }).click();
  await expect(
    page.getByText('Kết quả kiểm tra đã hết hạn. Vui lòng bấm Ký qua VNeID để kiểm tra lại.')
  ).toBeVisible();
  await expect(signButton(page)).toBeEnabled();
});

test('waiting screen: countdown, VNeID steps, no QR; F5 keeps it without a new request', async ({
  page,
}) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await sendToVneid(page);
  // Sending opens the guide popup: intro, the VNeID steps and the countdown.
  const guide = page.getByRole('dialog', { name: 'Chờ xác nhận trên VNeID' });
  await expect(
    guide.getByText('Yêu cầu ký đã được gửi tới ứng dụng VNeID của CCCD 0790 **** 0678.')
  ).toBeVisible();
  await expect(guide.getByText('Mở thông báo yêu cầu ký số.')).toBeVisible();
  await expect(guide.getByText(/^[45]:\d\d$/)).toBeVisible();
  // Closed: the waiting pane keeps the countdown, still no QR.
  await guide.getByRole('button').filter({ hasText: /^Đóng$/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('main').getByText(/^[45]:\d\d$/)).toBeVisible();
  await expect(page.getByText('Xác nhận trên VNeID để ký').first()).toBeVisible();
  // Nothing more than the masked CCCD is kept in the tab.
  expect(await page.evaluate(() => sessionStorage.getItem('kysoqr.vneidCccd'))).toBe(
    '0790 **** 0678'
  );

  await page.reload();
  await expect(page.getByText('Chờ xác nhận trên VNeID')).toBeVisible({ timeout: 30_000 });
  // Only the waiting guide is back -- not the certificate picker (no second send).
  await expect(picker(page)).toHaveCount(0);
  expect(cas.calls.signRequests).toHaveLength(1);
});

test('TC-CN-015 · confirmed on VNeID: signed, "Phương thức: VNeID · CMC CA"', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await sendToVneid(page);
  cas.setRemote({ status: 'COMPLETED', canCancel: false }, 'SIGNED');
  await expect(page.getByText('VNeID · CMC CA')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('kysoqr.com#E2E1-TEST').first()).toBeVisible();

  const recent = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('kysoqr.recentSignatures') ?? '[]')
  );
  expect(recent[0]).toMatchObject({
    code: 'kysoqr.com#E2E1-TEST',
    provider: 'VNEID',
    issuer: 'CMC CA',
  });
  // A fresh tab (a reload would reopen this session): the recent list marks it VNeID.
  const home = await page.context().newPage();
  await home.goto('/');
  await expect(
    home.getByRole('button', { name: /sample\.pdf/ }).getByText('VNeID', { exact: true })
  ).toBeVisible();
});

test('TC-CN-016 · 5 minutes without confirming: "Gửi lại" free, then costing a credit', async ({
  page,
}) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await sendToVneid(page);
  cas.setRemote({
    status: 'EXPIRED',
    canResend: true,
    canCancel: false,
    nextSendCredits: 0,
    expiresAt: inMinutes(-0.1),
  });
  await expect(page.getByText('Hết thời gian chờ xác nhận')).toBeVisible();
  await page.getByRole('button', { name: 'Gửi lại (miễn phí)' }).click();
  await expect(page.getByText('Chờ xác nhận trên VNeID')).toBeVisible();
  await expect(page.getByText('Lần gửi 2/3')).toBeVisible();
  expect(cas.calls.actions).toEqual(['RESEND']);

  cas.setRemote({
    status: 'EXPIRED',
    canResend: true,
    canCancel: false,
    nextSendCredits: 1,
    expiresAt: inMinutes(-0.1),
  });
  await expect(page.getByRole('button', { name: 'Gửi lại (tốn 1 lượt ký)' })).toBeVisible();
});

test('expired with no resend left ends the round', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await sendToVneid(page);
  cas.setRemote({
    status: 'EXPIRED',
    canResend: false,
    canCancel: false,
    errorCode: 'ESIGN_VNEID_EXPIRED',
  });
  const notice = page.getByRole('dialog', { name: 'Yêu cầu ký đã hết hạn' });
  await expect(notice).toContainText('không xác nhận trên VNeID kịp thời');
});

test('TC-CN-017 · declined on VNeID: not signed, VNeID wording', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await sendToVneid(page);
  cas.setRemote({ status: 'REJECTED', canCancel: false, errorCode: 'ESIGN_VNEID_REJECTED' });
  const notice = page.getByRole('dialog', { name: 'Yêu cầu ký đã bị từ chối' });
  await expect(notice).toContainText('Người ký đã từ chối trên ứng dụng VNeID');
  // "Ký lại": same file and box, VNeID still chosen.
  await notice.getByRole('button', { name: 'Ký lại' }).click();
  await expect(page.getByText('Ký cá nhân bằng VNeID')).toBeVisible();
  await expect(page.locator('#vneid-cccd')).toBeVisible();
});

test('TC-CN-018/019 · provider failure refunds the credit; next time it is 0đ', async ({
  page,
}) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await sendToVneid(page);
  cas.setRemote({
    status: 'FAILED',
    canCancel: false,
    errorCode: 'ESIGN_CERT_PROVIDER_UNAVAILABLE',
  });
  const notice = page.getByRole('dialog', { name: 'Ký không thành công' });
  await expect(notice).toContainText('Lượt ký đã được hoàn lại');
  await notice.getByRole('button', { name: 'Ký lại' }).click();
  // The credit is still there (CAS refunded it): no payment asked.
  await checkCccd(page, CCCD_WITH_CERT);
  await expect(page.getByTestId('vneid-credits-left')).toHaveText(
    'Số lượt ký còn lại: 1 lượt'
  );
  await expect(page.getByRole('button', { name: 'Mua lượt ký' })).toHaveCount(0);
});

test('TC-CN-020 · a credit only counts for its own CCCD', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, '079099009999');
  // No credit: the payment dialog opens right away.
  await expect(paymentDialog(page)).toBeVisible();
  await expect(paymentDialog(page).getByText('10.000đ/lượt (đã gồm VAT)')).toBeVisible();
  await expect(page.getByTestId('vneid-credits-left')).toHaveText('Số lượt ký còn lại: 0 lượt');
  // No credit -> no lookup (CAS would answer 402).
  expect(cas.calls.lookups).toEqual([]);
});

test('a request already sent to VNeID offers no "Huỷ yêu cầu"', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT);
  await sendToVneid(page);
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Huỷ yêu cầu' })).toHaveCount(0);
  // The popup's own "Đóng" (the header's X is labelled "Đóng" too).
  await page.getByRole('dialog').getByRole('button').filter({ hasText: /^Đóng$/ }).click();
  await expect(page.getByRole('button', { name: 'Huỷ yêu cầu' })).toHaveCount(0);
  expect(cas.calls.actions).toEqual([]);
});
