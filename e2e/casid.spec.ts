import { expect, test } from '@playwright/test';
import { FakeCas, methodDialog, placeSignatureBox, uploadSample } from './support/fakeCas';

/** TC-CN-002: choosing Cas ID (or closing the choice) keeps today's QR flow untouched. */

let cas: FakeCas;
test.beforeEach(async ({ page }) => {
  cas = new FakeCas();
  await cas.install(page);
});

for (const how of ['link', 'close'] as const) {
  test(`TC-CN-002 · Cas ID flow (${how === 'link' ? '"ký bằng Cas ID" link' : 'popup closed'})`, async ({ page }) => {
    await uploadSample(page);
    const dialog = methodDialog(page);
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    if (how === 'link') await dialog.getByRole('button', { name: /Hoặc ký qua Cas ID/ }).click();
    else await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await page.locator('canvas').first().waitFor({ timeout: 60_000 });
    await placeSignatureBox(page);
    await expect(page.getByRole('group', { name: 'Loại ký' })).toBeVisible();
    await expect(page.getByText('Chữ ký #1').first()).toBeVisible();
    await page.getByRole('button', { name: /^Ký$/ }).click();

    await expect(page.getByRole('dialog', { name: 'Quét QR bằng Cas ID để ký' })).toBeVisible();
    expect(cas.calls.signRequests).toHaveLength(1);
    expect(cas.calls.signRequests[0]?.provider).toBeUndefined();
    expect(await page.evaluate(() => sessionStorage.getItem('kysoqr.provider'))).toBeNull();
  });
}

test('home page offers VNeID next to Cas ID', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Ký bằng chữ ký số từ xa trên app Cas ID hoặc VNeID')).toBeVisible();
  const vneidCard = page.locator('#signing-methods article').filter({ hasText: 'VNeID' });
  await expect(vneidCard.getByText('Dùng ngay trên KysoQR')).toBeVisible();
  await expect(vneidCard.getByText('10.000đ/lượt ký · ký cá nhân')).toBeVisible();
  await expect(vneidCard.getByText('Tặng 1000 chữ ký số miễn phí')).toHaveCount(0);
});
