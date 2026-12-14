import { expect, test, type Page } from '@playwright/test';
import { FakeCas, inMinutes, reviewItem } from './support/fakeCas';

/** Mục 5 · "Yêu cầu đã trình ký" (TC-XL-*): QR on Cas ID → the business's list. */

let cas: FakeCas;
test.beforeEach(async ({ page }) => {
  cas = new FakeCas();
  await cas.install(page);
});

const ITEMS = [
  reviewItem({ signRequestId: 'WF-1', documentName: 'HĐLĐ Nguyễn A.pdf', status: 'RUNNING' }),
  reviewItem({
    signRequestId: 'WF-2',
    documentName: 'Phụ lục B.pdf',
    templateKey: 'contract_annex',
    status: 'COMPLETED',
    completedAt: inMinutes(-5),
  }),
  reviewItem({
    signRequestId: 'WF-3',
    documentName: 'Bàn giao C.pdf',
    templateKey: 'handover_minutes',
    status: 'STOPPED',
  }),
];

/** Opens /requests/, waits for the QR, then confirms on "Cas ID". */
async function openConfirmed(page: Page, total?: number) {
  await page.goto('/requests/');
  await expect(page.getByRole('heading', { name: 'Quét mã bằng Cas ID để xem lại' })).toBeVisible({
    timeout: 60_000,
  });
  cas.confirmReview(ITEMS, total);
  await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: 15_000 });
}

test('TC-XL-001 · entry points: header item and the home page link', async ({ page }) => {
  await page.goto('/');
  await expect(
    page.getByRole('link', { name: 'Doanh nghiệp đã trình ký? Xem lại yêu cầu đã trình' })
  ).toHaveAttribute('href', '/requests/');
  await expect(
    page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: /Yêu cầu đã trình ký/ })
  ).toBeVisible();
});

test('TC-XL-002/003 · QR → confirmed on Cas ID → list with business, session timer and tabs', async ({
  page,
}) => {
  await page.goto('/requests/');
  await expect(page.getByRole('heading', { name: 'Quét mã bằng Cas ID để xem lại' })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByText(/hết hạn sau \d+:\d\d/i)).toBeVisible();

  cas.confirmReview(ITEMS);
  await expect(page.getByText('CÔNG TY TNHH E2E · MST 0312345678')).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByTestId('review-session')).toHaveText(/Phiên còn (30:00|29:\d\d)/);
  const rows = page.locator('tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('HĐLĐ Nguyễn A.pdf');
  await expect(rows.first()).toContainText('Nhân viên ký - Giám đốc ký - Công ty ký');
  await expect(rows.first()).toContainText('Đang ký');

  await page.getByRole('tab', { name: 'Hoàn tất' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Phụ lục B.pdf');
  // Rounds created with a former template keep their label.
  await expect(rows.first()).toContainText('Phụ lục hợp đồng');
  await page.getByRole('tab', { name: 'Dừng' }).click();
  await expect(rows.first()).toContainText('Bàn giao C.pdf');
  await page.getByRole('tab', { name: 'Đang ký' }).click();
  await expect(rows).toHaveCount(1);
  // The token is never stored.
  const stored = await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }));
  expect(stored).not.toContain('rv-e2e-token');
});

test('TC-XL-004 · opening a row reads its live status at once, with actions', async ({
  page,
}) => {
  await openConfirmed(page);
  cas.workflow = {
    kind: 'BUSINESS',
    status: 'RUNNING',
    currentStep: 1,
    totalSteps: 3,
    creditsUsed: 1,
    business: { name: 'CÔNG TY TNHH E2E', taxCode: '0312345678' },
    confirmedAt: inMinutes(-10),
    stopReason: null,
    steps: ITEMS[0]!.steps.map((s) => ({
      ...s,
      email: s.order === 1 ? 'n***@example.com' : null,
      orgIdSigned: null,
      rejectReason: null,
      locked: s.order === 1,
      linkExpiresAt: null,
      notifyChannel: s.order === 1 ? 'EMAIL' : null,
      remoteSign: null,
      status: s.order === 1 ? 'LOCKED' : s.status,
    })),
    canRefreshQr: false,
    canCancel: true,
    canUnlockLink: true,
    canNewLink: true,
  };
  // No "Mở theo dõi": opening the row reads the status (GET /api/sign/status) by itself.
  await page.getByRole('button', { name: 'HĐLĐ Nguyễn A.pdf' }).click();
  const detail = page.getByTestId('review-detail');
  await expect(detail).toContainText('Nhân viên');
  await expect(detail.getByText('Link bị khoá', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: 'Mở khoá' }).click();
  await expect(detail.getByText('Đã mở khoá link.')).toBeVisible();
  expect(cas.calls.actions).toEqual(['UNLOCK_LINK']);

  await detail.getByRole('button', { name: 'Quay lại danh sách' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(3);
});

test('TC-XL-005 · paging asks CAS for the next page', async ({ page }) => {
  await openConfirmed(page, 120);
  await expect(page.getByText('Trang 1/3')).toBeVisible();
  await page.getByRole('button', { name: 'Trang sau' }).click();
  await expect(page.getByText('Trang 2/3')).toBeVisible();
  expect(cas.calls.reviewPages.at(-1)).toBe(2);
});

test('TC-XL-006 · expired session (REVIEW_TOKEN_INVALID) → "Quét lại mã QR" starts over', async ({
  page,
}) => {
  await openConfirmed(page, 120);
  await expect(page.getByText('Trang 1/3')).toBeVisible();
  cas.nextReviewReply = {
    status: 404,
    json: { error: 'REVIEW_TOKEN_INVALID', message: 'expired' },
  };
  await page.getByRole('button', { name: 'Trang sau' }).click();
  await expect(page.getByRole('heading', { name: 'Phiên xem lại đã hết hạn' })).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(0);

  const starts = cas.calls.reviewStarts;
  await page.getByRole('button', { name: 'Quét lại mã QR' }).click();
  await expect(page.getByRole('heading', { name: 'Quét mã bằng Cas ID để xem lại' })).toBeVisible();
  expect(cas.calls.reviewStarts).toBe(starts + 1);
});
