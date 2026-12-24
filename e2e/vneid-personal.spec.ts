import { expect, test } from '@playwright/test';
import {
  CCCD_NO_CERT,
  CCCD_WITH_CERT,
  FakeCas,
  SAMPLE_PDF,
  certificate,
  checkCccd,
  inMinutes,
  methodDialog,
  noCertDialog,
  paymentDialog,
  picker,
  sendToVneid,
  signButton,
  startVneid,
  uploadSample,
} from './support/fakeCas';

/**
 * Personal VNeID signing, against a fake CAS. The expected results follow
 * CAS's API:
 * - no captcha on the citizen ID check (CAS rate-limits instead);
 * - the certificate lookup needs a credit first;
 * - resending is free or costs a credit, per `nextSendCredits`.
 * Buying credits is covered in vneid-payment.spec.ts.
 */

let cas: FakeCas;
test.beforeEach(async ({ page }) => {
  cas = new FakeCas().credit(CCCD_WITH_CERT);
  await cas.install(page);
});

test('loading a PDF asks how to sign', async ({ page }) => {
  await uploadSample(page);
  const dialog = methodDialog(page);
  await expect(dialog).toBeVisible({ timeout: 60_000 });
  await expect(dialog.getByRole('button', { name: /Tự ký qua VNeID/ })).toContainText(
    '10.000đ/lượt ký'
  );
  // Three cards: Cas ID first, then VNeID, then the business workflow.
  await expect(
    dialog.getByRole('button', { name: /^(Ký qua Cas ID|Tự ký qua VNeID|Trình ký qua VNeID)$/ })
  ).toHaveText([/Ký qua Cas ID/, /Tự ký qua VNeID/, /Trình ký qua VNeID/]);
  await expect(dialog.getByText('Miễn phí lượt ký đầu tiên trên kysoqr.com')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Trình ký qua VNeID' })).toContainText(
    '10.000đ/lượt ký'
  );
  await expect(dialog.getByRole('button', { name: 'Ký qua Cas ID', exact: true })).toBeVisible();
  await expect(dialog.getByText('Mới', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Sắp có')).toHaveCount(0);
});

test('"change signing method" reopens the choice', async ({ page }) => {
  await startVneid(page);
  await expect(page.getByText('Ký cá nhân bằng VNeID')).toBeVisible();
  await page.getByRole('button', { name: 'Đổi cách ký' }).click();
  await methodDialog(page)
    .getByRole('button', { name: 'Ký qua Cas ID', exact: true })
    .click();
  await expect(page.getByText('Ký bằng Cas ID')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Ký$/ })).toBeVisible();
});

test('the citizen ID takes digits only, grouped 4-4-4; signing needs all 12', async ({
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

test('a citizen ID with certificates and a credit goes straight to the picker', async ({
  page,
}) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
  await expect(picker(page)).toBeVisible();
  await expect(page.getByText('Có 2 chứng thư số trên VNeID')).toBeVisible();
  await expect(page.getByTestId('vneid-credits-left')).toHaveText(
    'Số lượt ký còn lại: 1 lượt'
  );
  await expect(signButton(page)).toBeEnabled();
  expect(cas.calls.creditChecks).toEqual([CCCD_WITH_CERT]);
  expect(cas.calls.lookups).toEqual([CCCD_WITH_CERT]);
});

test('the VNeID pane shows before any box, but signing waits for one', async ({
  page,
}) => {
  await startVneid(page, { placeBox: false });
  await page.locator('#vneid-cccd').fill(CCCD_WITH_CERT);
  await page.locator('#vneid-credit-token').fill(cas.tokenOf(CCCD_WITH_CERT));
  await expect(signButton(page)).toBeDisabled();
  expect(cas.calls.creditChecks).toEqual([]);
  // The "add signing position" button right under the CCCD places a box like the toolbar's.
  await page.getByTestId('vneid-placement').click();
  await expect(page.getByText('Chữ ký #1').first()).toBeVisible();
  await signButton(page).click();
  await expect(picker(page)).toBeVisible();
});

test('a citizen ID without a certificate gets the registration guide (credit kept)', async ({
  page,
}) => {
  cas.credit(CCCD_NO_CERT);
  await startVneid(page);
  await checkCccd(page, CCCD_NO_CERT, cas.tokenOf(CCCD_NO_CERT));
  // The popup with the step-by-step registration guide opens by itself.
  const dialog = noCertDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Đăng ký chứng thư số trên VNeID').first()).toBeVisible();
  await expect(dialog.getByText('Bước 1/16')).toBeVisible();
  // Locked for 5 minutes from this first lookup (CAS answers the same until then).
  await expect(dialog.getByRole('button', { name: /Kiểm tra lại \([45]:\d\d\)/ })).toBeDisabled();
  // Closed: the short notice stays in the panel, same lock.
  await dialog.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Bạn chưa có chứng thư số trên VNeID.')).toBeVisible();
  await expect(page.getByRole('button', { name: /Kiểm tra lại \([45]:\d\d\)/ })).toBeDisabled();
  await expect(signButton(page)).toBeDisabled();
});

test('after registering a certificate, "check again" finds it', async ({ page }) => {
  await page.clock.install();
  cas.credit(CCCD_NO_CERT);
  await startVneid(page);
  await checkCccd(page, CCCD_NO_CERT, cas.tokenOf(CCCD_NO_CERT));
  const dialog = noCertDialog(page);
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Tiếp', exact: true }).click();
  await dialog.getByRole('button', { name: 'Tiếp', exact: true }).click();
  await expect(dialog.getByText('Bước 3/16')).toBeVisible();
  // Still locked after 30 s: the window is 5 minutes from the first lookup.
  await page.clock.fastForward('00:31');
  await expect(dialog.getByRole('button', { name: /Kiểm tra lại \(4:\d\d\)/ })).toBeDisabled();
  await page.clock.fastForward('04:30');
  // Still nothing: the popup stays open on the step the signer was reading.
  const lookupsBefore = cas.calls.lookups.length;
  await dialog.getByRole('button', { name: 'Kiểm tra lại', exact: true }).click();
  await expect.poll(() => cas.calls.lookups.length).toBe(lookupsBefore + 1);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Bước 3/16')).toBeVisible();
  // That lookup was past the first window: a new 5 minutes start from it.
  await expect(dialog.getByRole('button', { name: /Kiểm tra lại \([45]:\d\d\)/ })).toBeDisabled();
  await page.clock.fastForward('05:01');
  // Registered now: "Check again" finds it.
  cas.certs.set(CCCD_NO_CERT, [certificate()]);
  await dialog.getByRole('button', { name: 'Kiểm tra lại', exact: true }).click();
  await expect(page.getByText('Có 1 chứng thư số trên VNeID')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(signButton(page)).toBeEnabled();
});

test('CAS rate limit: a "retry in mm:ss" countdown, then usable again', async ({ page }) => {
  await startVneid(page);
  cas.nextCheckReply = {
    status: 429,
    json: { error: 'CAS_RATE_LIMITED', message: 'slow down' },
    headers: { 'Retry-After': '3' },
  };
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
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
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
  await expect(
    page.getByRole('alert').filter({ hasText: 'Hệ thống VNeID đang bận' })
  ).toBeVisible();
  cas.nextLookupReply = { status: 502, json: { error: 'VNEID_NOT_PERMITTED', message: 'scope' } };
  await signButton(page).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'chưa được CAS cấp quyền ký VNeID' })
  ).toBeVisible();
});

test('changing the citizen ID after a check clears the typed token and means checking again', async ({
  page,
}) => {
  cas.credit('079099000679');
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
  await picker(page).getByRole('button', { name: 'Huỷ' }).click();
  await page.locator('#vneid-cccd').fill('079099000679');
  await expect(page.getByText('Có 2 chứng thư số trên VNeID')).toHaveCount(0);
  await expect(page.locator('#vneid-credit-token')).toHaveValue('');
  await page.locator('#vneid-credit-token').fill(cas.tokenOf('079099000679'));
  await signButton(page).click();
  expect(cas.calls.creditChecks).toEqual([CCCD_WITH_CERT, '079099000679']);
});

test('the picker only lets a valid certificate be chosen', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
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

test('cancelling the picker sends nothing', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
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
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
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
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
  await sendToVneid(page);
  // Sending opens the guide popup: intro, the VNeID steps and the countdown.
  const guide = page.getByRole('dialog', { name: 'Chờ xác nhận trên VNeID' });
  await expect(
    guide.getByText('Yêu cầu ký đã được gửi tới ứng dụng VNeID của CCCD 079******678.')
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
    '079******678'
  );

  await page.reload();
  await expect(page.getByText('Chờ xác nhận trên VNeID')).toBeVisible({ timeout: 30_000 });
  // Only the waiting guide is back -- not the certificate picker (no second send).
  await expect(picker(page)).toHaveCount(0);
  expect(cas.calls.signRequests).toHaveLength(1);
});

test('confirmed on VNeID: signed, with "VNeID · CMC CA" as the method', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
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

test('5 minutes without confirming: resending is free, then costs a credit', async ({
  page,
}) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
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
  // No send counter ("Lần gửi 2/3") any more: dropped with the in-app guide.
  await expect(page.getByText(/Lần gửi \d+\/\d+/)).toHaveCount(0);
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
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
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

test('declined on VNeID: not signed, VNeID wording', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
  await sendToVneid(page);
  cas.setRemote({ status: 'REJECTED', canCancel: false, errorCode: 'ESIGN_VNEID_REJECTED' });
  const notice = page.getByRole('dialog', { name: 'Yêu cầu ký đã bị từ chối' });
  await expect(notice).toContainText('Người ký đã từ chối trên ứng dụng VNeID');
  // "Sign again": same file and box, VNeID still chosen.
  await notice.getByRole('button', { name: 'Ký lại' }).click();
  await expect(page.getByText('Ký cá nhân bằng VNeID')).toBeVisible();
  await expect(page.locator('#vneid-cccd')).toBeVisible();
});

test('provider failure refunds the credit; the next attempt is free', async ({
  page,
}) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
  await sendToVneid(page);
  cas.setRemote({
    status: 'FAILED',
    canCancel: false,
    errorCode: 'ESIGN_CERT_PROVIDER_UNAVAILABLE',
  });
  const notice = page.getByRole('dialog', { name: 'Ký không thành công' });
  await expect(notice).toContainText('Lượt ký đã được hoàn lại');
  await notice.getByRole('button', { name: 'Ký lại' }).click();
  // The token was cached for 3 days and the credit was refunded: no payment asked.
  await page.locator('#vneid-cccd').fill(CCCD_WITH_CERT);
  await expect(page.getByTestId('vneid-saved-token')).toBeVisible();
  await signButton(page).click();
  await expect(page.getByTestId('vneid-credits-left')).toHaveText(
    'Số lượt ký còn lại: 1 lượt'
  );
  await expect(page.getByRole('button', { name: 'Mua lượt ký' })).toHaveCount(0);
});

test('a credit only counts for its own citizen ID', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, '079099009999');
  // No credit: the payment dialog opens right away.
  await expect(paymentDialog(page)).toBeVisible();
  await expect(paymentDialog(page).getByText('10.000đ/lượt (đã gồm VAT)')).toBeVisible();
  await expect(page.getByTestId('vneid-credits-left')).toHaveText('Số lượt ký còn lại: 0 lượt');
  // No credit -> no lookup (CAS would answer 402).
  expect(cas.calls.lookups).toEqual([]);
});

test('a request already sent to VNeID offers no "cancel request" button', async ({ page }) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
  await sendToVneid(page);
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Huỷ yêu cầu' })).toHaveCount(0);
  // The popup's own "Close" button (the header's X is labelled "Close" too).
  await page.getByRole('dialog').getByRole('button').filter({ hasText: /^Đóng$/ }).click();
  await expect(page.getByRole('button', { name: 'Huỷ yêu cầu' })).toHaveCount(0);
  expect(cas.calls.actions).toEqual([]);
});

test('when certificates already exist, "Cập nhật danh sách" counts down 5 minutes then refreshes', async ({
  page,
}) => {
  await page.clock.install();
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
  const dialog = picker(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Cập nhật danh sách \([45]:\d\d\)/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: /Cập nhật danh sách \([45]:\d\d\)/ })).toHaveCount(2);

  cas.certs.set(CCCD_WITH_CERT, [
    ...cas.certs.get(CCCD_WITH_CERT)!,
    certificate({ credentialId: 'cred-new', issuer: 'VNPT SmartCA', serialNumber: '5409****9999' }),
  ]);
  await page.clock.fastForward('05:01');
  const refreshInPicker = dialog.getByRole('button', { name: 'Cập nhật danh sách', exact: true });
  await expect(refreshInPicker).toBeEnabled();
  await refreshInPicker.click();

  await expect(dialog.getByRole('radio')).toHaveCount(4);
  await expect(dialog.getByText('5409****9999')).toBeVisible();
  await expect(page.getByText('Có 3 chứng thư số trên VNeID').first()).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Cập nhật danh sách \([45]:\d\d\)/ })).toBeDisabled();
});

test('wrong credit token: shows error under token input, lets user re-enter the right one', async ({
  page,
}) => {
  await startVneid(page);
  const tokenInput = page.locator('#vneid-credit-token');
  await expect(tokenInput).toHaveAttribute('type', 'password');
  await page.getByRole('button', { name: 'Hiện mã lượt ký' }).click();
  await expect(tokenInput).toHaveAttribute('type', 'text');

  await checkCccd(page, CCCD_WITH_CERT, 'wrong-token');
  await expect(page.locator('#vneid-token-error')).toContainText('Mã lượt ký không đúng');
  await expect(paymentDialog(page)).toHaveCount(0);

  await tokenInput.fill(cas.tokenOf(CCCD_WITH_CERT));
  await signButton(page).click();
  await expect(picker(page)).toBeVisible();
  await expect(page.getByTestId('vneid-saved-token')).toBeVisible();
});

test('saved token is reused across reload and can be overridden with "Nhập mã khác"', async ({
  page,
}) => {
  await startVneid(page);
  await checkCccd(page, CCCD_WITH_CERT, cas.tokenOf(CCCD_WITH_CERT));
  await picker(page).getByRole('button', { name: 'Huỷ' }).click();

  await page.reload();
  await page.setInputFiles('#home-file-input', SAMPLE_PDF);
  await methodDialog(page).getByRole('button', { name: /Tự ký qua VNeID/ }).click();
  await page.getByTestId('toolbar-add-field').click();
  await page.locator('#vneid-cccd').fill(CCCD_WITH_CERT);
  await expect(page.getByTestId('vneid-saved-token')).toContainText(
    'Đang dùng mã lượt ký đã lưu'
  );
  await expect(page.getByTestId('vneid-saved-token')).toContainText('tok-0790••••');
  await signButton(page).click();
  await expect(picker(page)).toBeVisible();
  await picker(page).getByRole('button', { name: 'Huỷ' }).click();

  await page.getByRole('button', { name: 'Nhập mã khác' }).click();
  await expect(page.locator('#vneid-credit-token')).toBeVisible();
  // Typing a wrong manual token shows the error while keeping "Dùng mã đã lưu" available.
  await page.locator('#vneid-credit-token').fill('wrong-override');
  await signButton(page).click();
  await expect(page.locator('#vneid-token-error')).toContainText('Mã lượt ký không đúng');
  await expect(page.getByRole('button', { name: 'Dùng mã đã lưu' })).toBeVisible();
  await page.getByRole('button', { name: 'Dùng mã đã lưu' }).click();
  await expect(page.getByTestId('vneid-saved-token')).toBeVisible();

  await page.getByRole('button', { name: 'Nhập mã khác' }).click();
  // Leaving the overridden token box empty opens the payment dialog.
  await signButton(page).click();
  await expect(paymentDialog(page)).toBeVisible();
});
