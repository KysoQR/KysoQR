'use client';

import '@/lib/i18n/init';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import QR from '@/components/QR';
import { QRErrorBoundary } from '@/components/signing/QRErrorBoundary';
import { ButtonSpinner, InlineSpinner } from '@/components/signing/Spinners';
import { useCountdown } from '@/components/signing/vneid/useCountdown';
import {
  WorkflowProgress,
  WorkflowTimeline,
  formatDateTime,
  type WorkflowAction,
} from '@/components/signing/business/WorkflowTimeline';
import type { ReviewItem, ReviewList, ReviewStart, WorkflowView } from '@/lib/cas/CasProvider';
import { reviewTabOf, workflowStatusKey, type ReviewTab } from '@/lib/business/workflowStatus';
import {
  downloadSignedPdfBlob,
  signedFileName,
  triggerBlobDownload,
} from '@/lib/downloadSignedPdf';
import { formatCountdown, postJson, vneidErrorKey, vneidFetch } from '@/lib/vneid/client';
import { useInFlight } from '@/lib/useInFlight';
import { usePollBudget } from '@/lib/polling';
import { PollStatusNotice } from '@/components/signing/PollStatusNotice';

const POLL_MS = 3000;
const PAGE_SIZE = 50;
const TABS: ReviewTab[] = ['all', 'running', 'completed', 'stopped'];

type View =
  | { kind: 'starting' }
  | { kind: 'qr'; start: ReviewStart }
  | { kind: 'list'; list: ReviewList }
  | { kind: 'expired' }
  | { kind: 'error'; message: string };

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const value = new Date(iso).getTime();
  return Number.isNaN(value) ? null : value;
};

/**
 * Mục 5 · "Yêu cầu đã trình ký" (`/yeu-cau/`): a business reviews the
 * workflows it submitted. Someone authorized scans a QR with Cas ID
 * (3 minutes), then the list opens for a limited session ("Phiên còn
 * mm:ss"); when that ends the page asks to scan again. The review token
 * lives only in this page's memory -- never in storage.
 */
export function ReviewRequestsPage() {
  const { t, i18n } = useTranslation();
  const [view, setView] = useState<View>({ kind: 'starting' });
  const [tab, setTab] = useState<ReviewTab>('all');
  const [loadingPage, setLoadingPage] = useState(false);
  const [selected, setSelected] = useState<ReviewItem | null>(null);
  /** One review QR requested at a time ("Thử lại" / "Tạo mã mới" clicked twice). */
  const startLock = useInFlight();

  const start = useCallback(async () => {
    if (!startLock.start()) return;
    setView({ kind: 'starting' });
    setSelected(null);
    try {
      const res = await postJson<{ review?: ReviewStart }>('/api/sign/review', {});
      if (!res.ok || !res.data.review) {
        console.warn('[review] start failed', res.status, res.data);
        setView({
          kind: 'error',
          message: t(vneidErrorKey(res.data.error), { time: res.retryAfterSeconds ?? 60 }),
        });
        return;
      }
      setView({ kind: 'qr', start: res.data.review });
    } catch (err) {
      console.warn('[review] start request failed', err);
      setView({ kind: 'error', message: t('business.review.error') });
    } finally {
      startLock.end();
    }
  }, [t, startLock]);

  useEffect(() => {
    // Mount-time kick-off of an external request (the QR).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void start();
  }, [start]);

  /** One page of the list; `null` on an expired session (view switches). */
  const fetchPage = useCallback(
    async (reviewToken: string, page: number): Promise<ReviewList | null> => {
      const res = await vneidFetch<{ review?: ReviewList }>(
        `/api/sign/review/${encodeURIComponent(reviewToken)}?page=${page}`
      );
      if (res.status === 404 || res.data.error === 'REVIEW_TOKEN_INVALID') {
        setView({ kind: 'expired' });
        return null;
      }
      if (!res.ok || !res.data.review) throw new Error(res.data.message ?? `review ${res.status}`);
      return res.data.review;
    },
    []
  );

  // Waiting for the business to confirm the QR on Cas ID.
  // ~5 minutes of polling per QR; then "Cập nhật trạng thái" reads once per click.
  const qrToken = view.kind === 'qr' ? view.start.reviewToken : null;
  const pollBudget = usePollBudget(qrToken, POLL_MS);
  const takePoll = pollBudget.take;
  const [pollNonce, setPollNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (!qrToken) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const list = await fetchPage(qrToken, 1);
        if (cancelled || !list) return;
        if (list.status === 'CONFIRMED') {
          setTab('all');
          setView({ kind: 'list', list });
          return;
        }
      } catch (err) {
        console.warn('[review] poll failed', err);
      } finally {
        if (!cancelled) setRefreshing(false);
      }
      if (!cancelled && takePoll()) timer = setTimeout(poll, POLL_MS);
    };
    timer = setTimeout(poll, pollNonce > 0 ? 0 : POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [qrToken, fetchPage, pollNonce, takePoll]);

  const qrDeadline = view.kind === 'qr' ? ms(view.start.qrExpiresAt) : null;
  const qrLeft = useCountdown(qrDeadline);
  const sessionDeadline = view.kind === 'list' ? ms(view.list.sessionExpiresAt) : null;
  const onSessionEnd = useCallback(() => setView({ kind: 'expired' }), []);
  const sessionLeft = useCountdown(sessionDeadline, onSessionEnd);

  const goToPage = async (page: number) => {
    if (view.kind !== 'list') return;
    setLoadingPage(true);
    try {
      const list = await fetchPage(view.list.reviewToken, page);
      if (list) setView({ kind: 'list', list });
    } catch (err) {
      console.warn('[review] page failed', err);
    } finally {
      setLoadingPage(false);
    }
  };

  const items = useMemo(() => {
    if (view.kind !== 'list') return [];
    return tab === 'all'
      ? view.list.items
      : view.list.items.filter((item) => reviewTabOf(item.status) === tab);
  }, [view, tab]);

  return (
    <div className="flex min-h-screen flex-col bg-[#F5FBF7] text-text-main">
      <Header />
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 sm:px-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-text-strong">
              {t('business.review.title')}
            </h1>
            {view.kind === 'list' && view.list.business?.name && (
              <p className="mt-1 text-sm text-text-secondary">
                {view.list.business.name}
                {view.list.business.taxCode
                  ? ` · ${t('business.review.taxCode', { taxCode: view.list.business.taxCode })}`
                  : ''}
              </p>
            )}
          </div>
          {view.kind === 'list' && sessionLeft !== null && (
            <span
              className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-text-secondary shadow-sm"
              data-testid="review-session"
            >
              {t('business.review.session', { time: formatCountdown(sessionLeft) })}
            </span>
          )}
        </div>

        <div className="mt-6 rounded-2xl border border-border-subtle bg-white p-5 shadow-sm">
          {view.kind === 'starting' && (
            <div className="flex flex-col items-center py-12 text-sm text-text-muted">
              <InlineSpinner />
            </div>
          )}

          {view.kind === 'error' && (
            <div className="flex flex-col items-center gap-3 py-10 text-center text-sm">
              <p className="text-error-text">{view.message}</p>
              <button
                type="button"
                onClick={() => void start()}
                className="rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary/90"
              >
                {t('business.review.retry')}
              </button>
            </div>
          )}

          {view.kind === 'qr' && (
            <div className="mx-auto flex max-w-sm flex-col items-center text-center">
              <h2 className="text-base font-semibold text-text-main">
                {t('business.review.qrTitle')}
              </h2>
              <p className="mt-1 text-sm text-text-secondary">{t('business.review.intro')}</p>
              <div className="relative mt-4 rounded-xl border border-border-subtle bg-white p-3 shadow-sm">
                {view.start.qrContent ? (
                  <QRErrorBoundary
                    fallback={
                      <div className="text-sm text-red-600">{t('scan.qrRenderFailed')}</div>
                    }
                  >
                    <div className={qrLeft === 0 ? 'opacity-20 blur-[2px]' : ''}>
                      <QR
                        value={view.start.qrContent}
                        size={220}
                        level="H"
                        logoSrc="/cas-id-app-icon.svg"
                      />
                    </div>
                  </QRErrorBoundary>
                ) : (
                  <div className="flex h-[220px] w-[220px] items-center justify-center text-xs text-text-muted">
                    {t('scan.qrUnavailable')}
                  </div>
                )}
                {qrLeft === 0 && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2">
                    <p className="text-sm font-semibold">{t('business.review.qrExpired')}</p>
                    <button
                      type="button"
                      onClick={() => void start()}
                      className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-primary/90"
                    >
                      <Icon icon="lucide:refresh-cw" className="h-3.5 w-3.5" />
                      {t('business.review.newQr')}
                    </button>
                  </div>
                )}
              </div>
              {qrLeft !== null && qrLeft > 0 && (
                <p className="mt-2 text-xs text-text-muted">
                  {t('business.qr.expiresIn', { time: formatCountdown(qrLeft) })}
                </p>
              )}
              <p className="mt-1 inline-flex items-center gap-1.5 text-xs text-text-muted">
                <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-500" />
                {t('business.review.waiting')}
              </p>
              <p className="mt-3 rounded-lg bg-surface-soft px-3 py-2 text-xs text-text-secondary">
                {t('business.review.qrSteps')}
              </p>
              {pollBudget.exhausted && qrLeft !== 0 && (
                <PollStatusNotice
                  className="mt-3 w-full text-left"
                  refreshing={refreshing}
                  onRefresh={() => {
                    setRefreshing(true);
                    setPollNonce((n) => n + 1);
                  }}
                />
              )}
            </div>
          )}

          {view.kind === 'expired' && (
            <div className="flex flex-col items-center gap-2 py-10 text-center">
              <Icon icon="lucide:clock-alert" className="h-10 w-10 text-amber-600" />
              <h2 className="text-base font-semibold text-text-main">
                {t('business.review.expiredTitle')}
              </h2>
              <p className="max-w-sm text-sm text-text-secondary">
                {t('business.review.expiredBody')}
              </p>
              <button
                type="button"
                onClick={() => void start()}
                className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary/90"
              >
                <Icon icon="lucide:qr-code" className="h-4 w-4" />
                {t('business.review.rescan')}
              </button>
            </div>
          )}

          {view.kind === 'list' &&
            (selected ? (
              <RequestDetail item={selected} onBack={() => setSelected(null)} />
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div role="tablist" className="flex flex-wrap gap-1">
                    {TABS.map((key) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={tab === key}
                        onClick={() => setTab(key)}
                        className={`rounded-full px-3 py-1 text-xs font-semibold transition ${
                          tab === key
                            ? 'bg-primary text-white'
                            : 'bg-surface-soft text-text-secondary hover:bg-surface-soft-strong'
                        }`}
                      >
                        {t(`business.review.tabs.${key}`)}
                      </button>
                    ))}
                  </div>
                  <span className="text-xs text-text-muted">
                    {t('business.review.total', { count: view.list.total })}
                  </span>
                </div>

                {view.list.items.length === 0 ? (
                  <p className="py-10 text-center text-sm text-text-muted">
                    {t('business.review.empty')}
                  </p>
                ) : items.length === 0 ? (
                  <p className="py-10 text-center text-sm text-text-muted">
                    {t('business.review.emptyTab')}
                  </p>
                ) : (
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full min-w-[560px] text-left text-sm">
                      <thead>
                        <tr className="border-b border-border-subtle text-xs text-text-muted">
                          <th className="py-2 pr-3 font-medium">
                            {t('business.review.columns.document')}
                          </th>
                          <th className="py-2 pr-3 font-medium">
                            {t('business.review.columns.step')}
                          </th>
                          <th className="py-2 pr-3 font-medium">
                            {t('business.review.columns.status')}
                          </th>
                          <th className="py-2 font-medium">{t('business.review.columns.date')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {items.map((item) => (
                          <tr
                            key={item.signRequestId}
                            className="cursor-pointer border-b border-border-subtle last:border-0 hover:bg-surface-soft"
                            onClick={() => setSelected(item)}
                          >
                            <td className="max-w-[260px] py-2.5 pr-3">
                              <button
                                type="button"
                                className="block max-w-full truncate text-left font-semibold text-primary-strong hover:underline"
                                title={item.documentName}
                              >
                                {item.documentName || item.signRequestId}
                              </button>
                              {item.templateKey && (
                                <span className="text-[11px] text-text-muted">
                                  {t(`business.templates.${item.templateKey}`, {
                                    defaultValue: item.templateKey,
                                  })}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 pr-3 tabular-nums text-text-secondary">
                              {item.steps.filter((s) => s.status === 'SIGNED').length}/
                              {item.totalSteps || item.steps.length}
                            </td>
                            <td className="py-2.5 pr-3">
                              <span className="rounded-full bg-surface-soft px-2 py-0.5 text-[11px] font-semibold text-text-secondary">
                                {t(workflowStatusKey(item.status))}
                              </span>
                            </td>
                            <td className="py-2.5 text-xs text-text-muted">
                              {formatDateTime(item.createdAt, i18n.language)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {view.list.total > PAGE_SIZE && (
                  <div className="mt-3 flex items-center justify-end gap-2 text-xs">
                    <button
                      type="button"
                      disabled={loadingPage || view.list.page <= 1}
                      onClick={() => void goToPage(view.list.page - 1)}
                      className="rounded-full border border-border-subtle px-3 py-1 font-semibold disabled:opacity-40"
                    >
                      {t('business.review.prev')}
                    </button>
                    <span className="text-text-muted">
                      {t('business.review.pageOf', {
                        page: view.list.page,
                        pages: Math.ceil(view.list.total / PAGE_SIZE),
                      })}
                    </span>
                    <button
                      type="button"
                      disabled={loadingPage || view.list.page * PAGE_SIZE >= view.list.total}
                      onClick={() => void goToPage(view.list.page + 1)}
                      className="rounded-full border border-border-subtle px-3 py-1 font-semibold disabled:opacity-40"
                    >
                      {t('business.review.next')}
                    </button>
                  </div>
                )}
              </>
            ))}
        </div>

        <p className="mt-6 text-center text-sm">
          <Link href="/" className="font-semibold text-primary-strong hover:underline">
            {t('business.review.backHome')}
          </Link>
        </p>
      </main>
      <Footer />
    </div>
  );
}

/**
 * One request: its steps from the list, and "Mở theo dõi" -- the live
 * status (`/api/sign/status`) with the same actions as in the wizard
 * (unlock / new link / cancel) and, once completed, the signed file.
 */
function RequestDetail({ item, onBack }: { item: ReviewItem; onBack: () => void }) {
  const { t, i18n } = useTranslation();
  const [live, setLive] = useState<{
    workflow: WorkflowView | null;
    identityKey: string | null;
  } | null>(null);
  const [tracking, setTracking] = useState(false);
  const [busy, setBusy] = useState<WorkflowAction | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  /** One action (unlock / new link / cancel) and one download at a time. */
  const actLock = useInFlight();
  const downloadLock = useInFlight();

  const track = useCallback(async () => {
    setTracking(true);
    setError(null);
    try {
      const res = await vneidFetch<{ workflow?: WorkflowView; identityKey?: string }>(
        `/api/sign/status?signRequestId=${encodeURIComponent(item.signRequestId)}`
      );
      if (!res.ok) {
        setError(vneidErrorKey(res.data.error));
        return;
      }
      setLive({ workflow: res.data.workflow ?? null, identityKey: res.data.identityKey ?? null });
    } catch (err) {
      console.warn('[review] status failed', err);
      setError('vneid.errors.generic');
    } finally {
      setTracking(false);
    }
  }, [item.signRequestId]);

  // Opening a request reads its live status (steps, actions, signed file) at once.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mount-time read of the request's status
    void track();
  }, [track]);

  const act = async (action: WorkflowAction) => {
    if (!actLock.start()) return;
    setBusy(action);
    setNotice(null);
    setError(null);
    try {
      const res = await postJson('/api/sign/action', { signRequestId: item.signRequestId, action });
      if (!res.ok) {
        setError(
          res.status === 409 ? 'business.errors.ACTION_NOT_ALLOWED' : vneidErrorKey(res.data.error)
        );
      } else if (action === 'UNLOCK_LINK') setNotice('business.status.unlocked');
      else if (action === 'NEW_LINK') setNotice('business.status.linkSent');
      await track();
    } catch (err) {
      console.warn('[review] action failed', err);
      setError('vneid.errors.generic');
    } finally {
      setBusy(null);
      actLock.end();
    }
  };

  const download = async () => {
    if (!live?.identityKey || !downloadLock.start()) return;
    setDownloading(true);
    try {
      const blob = await downloadSignedPdfBlob(live.identityKey);
      triggerBlobDownload(blob, signedFileName(item.documentName || 'document.pdf'));
    } catch (err) {
      console.warn('[review] download failed', err);
      setError('vneid.errors.generic');
    } finally {
      setDownloading(false);
      downloadLock.end();
    }
  };

  const workflow = live?.workflow ?? null;
  const status = workflow?.status ?? item.status;
  const steps = workflow && workflow.steps.length > 0 ? workflow.steps : item.steps;

  return (
    <div className="flex flex-col gap-4" data-testid="review-detail">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex items-center gap-1 self-start text-xs font-semibold text-primary-strong hover:underline"
      >
        <Icon icon="lucide:arrow-left" className="h-3.5 w-3.5" />
        {t('business.review.back')}
      </button>
      <div>
        <h2 className="break-all text-base font-semibold text-text-main">
          {item.documentName || item.signRequestId}
        </h2>
        <p className="mt-0.5 text-xs text-text-muted">
          {t('business.review.createdAt', { time: formatDateTime(item.createdAt, i18n.language) })}
          {item.completedAt
            ? ` · ${t('business.review.completedAt', { time: formatDateTime(item.completedAt, i18n.language) })}`
            : ''}
        </p>
      </div>
      <div className="max-w-md rounded-xl border border-border-subtle p-3">
        <WorkflowProgress
          status={status}
          steps={steps}
          totalSteps={workflow?.totalSteps ?? item.totalSteps}
        />
        <div className="mt-3">
          <WorkflowTimeline
            workflow={workflow}
            hideStepStatus={status === 'CANCELLED'}
            steps={steps}
            busy={busy}
            notice={notice}
            error={error}
            onAction={workflow ? (action) => void act(action) : undefined}
          />
        </div>
      </div>
      {tracking && !live && (
        <p role="status" className="flex items-center gap-2 text-xs text-text-muted">
          <InlineSpinner />
          {t('business.review.loadingStatus')}
        </p>
      )}
      <div className="flex flex-wrap gap-2 empty:hidden">
        {!tracking && !live && error && (
          <button
            type="button"
            onClick={() => void track()}
            className="inline-flex items-center gap-1.5 rounded-full border border-primary bg-white px-4 py-2 text-sm font-semibold text-primary hover:bg-surface-soft"
          >
            <Icon icon="lucide:refresh-cw" className="h-4 w-4" />
            {t('business.review.retry')}
          </button>
        )}
        {live?.identityKey && (
          <button
            type="button"
            disabled={downloading}
            onClick={() => void download()}
            className="inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary/90 disabled:opacity-60"
          >
            {downloading ? <ButtonSpinner /> : <Icon icon="lucide:download" className="h-4 w-4" />}
            {t('common.downloadSignedPdf')}
          </button>
        )}
      </div>
    </div>
  );
}
