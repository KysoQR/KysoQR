'use client';

import '@/lib/i18n/init';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { ButtonSpinner } from '@/components/signing/Spinners';
import { cccdDigits, formatCccd, isCompleteCccd } from '@/lib/vneid/client';
import { LinkVneidSign, type LinkSignedResult } from './LinkVneidSign';
import { LinkWorkspace, type LinkFileState, type LinkStatus } from './LinkWorkspace';
import { useInFlight } from '@/lib/useInFlight';

/** Link states that end the page: no form, only what to do next. */
type LinkDeadEnd = 'locked' | 'expired' | 'invalid';

type View =
  | { kind: 'form'; error: string | null }
  | { kind: 'verifying' }
  | { kind: 'dead'; reason: LinkDeadEnd }
  /** `signedKey`: this step was signed here -- the preview shows that signed copy. */
  | { kind: 'open'; status: LinkStatus; file: LinkFileState; signedKey: string | null };

const DEAD_ENDS: Record<string, LinkDeadEnd> = {
  SIGN_LINK_LOCKED: 'locked',
  SIGN_LINK_EXPIRED: 'expired',
  SIGN_LINK_INVALID: 'invalid',
};

const DEAD_END_ICON: Record<LinkDeadEnd, string> = {
  locked: 'lucide:lock',
  expired: 'lucide:clock-alert',
  invalid: 'lucide:link-2-off',
};

type ApiError = { error?: string; message?: string };

const postLink = (path: string, linkToken: string, identificationNumber: string) =>
  fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ linkToken, identificationNumber }),
  });

/** "Contract 2" → "Contract 2.pdf"; no name → a generic one. */
function pdfFileName(documentName: string | null | undefined): string {
  const name = (documentName ?? '').trim();
  if (!name) return 'tai-lieu.pdf';
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

/** A 200 PDF response → the ready file state (with an object URL for "Download"). */
async function readyFile(res: Response, name: string): Promise<LinkFileState> {
  const blob = new Blob([await res.arrayBuffer()], { type: 'application/pdf' });
  return { kind: 'ready', file: new File([blob], name, { type: 'application/pdf' }), url: URL.createObjectURL(blob) };
}

/**
 * `/s/{linkToken}/` -- the link CAS emails to a VNeID signer of a business
 * workflow (signers with no Cas ID account). Opening the page calls nothing
 * (mail scanners open links before people do). The signer types their CCCD (citizen ID):
 *
 * 1. POST /api/sign/link checks it is this step's signer and says what the
 *    link is for -- `SIGN` (their turn) or `DOWNLOAD` (workflow done);
 * 2. POST /api/sign/link-file then fetches the PDF: the copy awaiting their
 *    signature, or the final one;
 * 3. in `SIGN` mode, LinkVneidSign signs the step through VNeID.
 *
 * The CCCD lives only in this component's state -- never in storage or a
 * URL; a reload asks again. 3 wrong CCCDs and CAS locks the link (the
 * business can unlock it or send a new one).
 */
export function SignerLinkPage({ linkToken }: { linkToken: string }) {
  const { t } = useTranslation();
  const [cccd, setCccd] = useState('');
  const [view, setView] = useState<View>({ kind: 'form', error: null });
  const complete = isCompleteCccd(cccd);
  const verifying = view.kind === 'verifying';

  /** Download name: the document's name from CAS (the signed copy says so). */
  const fileName = pdfFileName(view.kind === 'open' ? view.status.documentName : null);
  const fileUrl = view.kind === 'open' && view.file.kind === 'ready' ? view.file.url : null;
  useEffect(() => {
    if (!fileUrl) return;
    return () => URL.revokeObjectURL(fileUrl);
  }, [fileUrl]);

  /** An error body → the view to show (dead end, or the form with a message). */
  const viewForError = useCallback(
    (status: number, body: ApiError): View => {
      const deadEnd = body.error ? DEAD_ENDS[body.error] : undefined;
      if (deadEnd) return { kind: 'dead', reason: deadEnd };
      if (body.error === 'SIGN_LINK_SIGNER_MISMATCH') {
        // CAS's message says how many tries are left.
        return { kind: 'form', error: body.message || t('signLink.error.mismatch') };
      }
      if (status === 429) return { kind: 'form', error: t('signLink.error.rateLimited') };
      if (body.error === 'SIGN_LINK_FILE_UNAVAILABLE') return { kind: 'form', error: t('signLink.error.fileUnavailable') };
      return { kind: 'form', error: t('signLink.error.generic') };
    },
    [t]
  );

  const setFile = useCallback((file: LinkFileState) => {
    setView((current) => (current.kind === 'open' ? { ...current, file } : current));
  }, []);

  const loadFile = useCallback(async () => {
    setFile({ kind: 'loading' });
    try {
      const res = await postLink('/api/sign/link-file', linkToken, cccd);
      if (res.ok) {
        setFile(await readyFile(res, fileName));
        return;
      }
      const body = (await res.json().catch(() => ({}))) as ApiError;
      const next = viewForError(res.status, body);
      // The link died in between (locked/expired/replaced): that ends the page.
      if (next.kind === 'dead') setView(next);
      else setFile({ kind: 'error', message: next.kind === 'form' && next.error ? next.error : t('signLink.error.generic') });
    } catch {
      setFile({ kind: 'error', message: t('signLink.error.network') });
    }
  }, [cccd, fileName, linkToken, setFile, t, viewForError]);

  /** "View document" (or Enter) pressed twice: open the link once. */
  const submitLock = useInFlight();

  const submit = useCallback(async () => {
    if (!complete || verifying || !submitLock.start()) return;
    try {
      setView({ kind: 'verifying' });
      try {
        const res = await postLink('/api/sign/link', linkToken, cccd);
        const body = (await res.json().catch(() => ({}))) as LinkStatus & ApiError;
        if (!res.ok) {
          setView(viewForError(res.status, body));
          return;
        }
        setView({ kind: 'open', status: body, file: { kind: 'loading' }, signedKey: null });
      } catch {
        setView({ kind: 'form', error: t('signLink.error.network') });
        return;
      }
      // The link is open: fetch its PDF (again on "Try again").
      await loadFile();
    } finally {
      submitLock.end();
    }
  }, [cccd, complete, linkToken, loadFile, t, verifying, viewForError, submitLock]);

  const onLinkDead = useCallback((error: string) => {
    const reason = DEAD_ENDS[error];
    if (reason) setView({ kind: 'dead', reason });
  }, []);

  /** The step was just signed: show the signed copy (GET /api/sign/download by identityKey). */
  const loadSignedFile = useCallback(
    async (identityKey: string) => {
      setView((current) => (current.kind === 'open' ? { ...current, signedKey: identityKey } : current));
      setFile({ kind: 'loading' });
      try {
        const res = await fetch(`/api/sign/download?identityKey=${encodeURIComponent(identityKey)}`, { cache: 'no-store' });
        if (!res.ok) {
          setFile({ kind: 'error', message: t(res.status === 429 ? 'signLink.error.rateLimited' : 'signLink.error.generic') });
          return;
        }
        setFile(await readyFile(res, fileName));
      } catch {
        setFile({ kind: 'error', message: t('signLink.error.network') });
      }
    },
    [fileName, setFile, t]
  );

  /** Refresh the link status after signing so `workflowSteps` shows all signed rounds. */
  const handleSigned = useCallback(
    async ({ identityKey, orgIdSigned, signedAt }: LinkSignedResult) => {
      setView((current) => {
        if (current.kind !== 'open') return current;
        const step = current.status.step;
        const nextStep =
          step && orgIdSigned ? { ...step, orgIdSigned, status: 'SIGNED' } : step;
        const existingSteps = current.status.workflowSteps;
        let nextSteps = existingSteps;
        if (orgIdSigned) {
          if (existingSteps && existingSteps.length > 0 && step?.order) {
            nextSteps = existingSteps.map((s) =>
              s.order === step.order
                ? { ...s, status: 'SIGNED', orgIdSigned, signedAt: signedAt ?? s.signedAt }
                : s
            );
          } else if (!existingSteps || existingSteps.length === 0) {
            nextSteps = [
              {
                order: step?.order ?? 1,
                role: step?.role ?? null,
                method: 'VNEID',
                status: 'SIGNED',
                signer: step?.signer ?? null,
                signedAt: signedAt ?? null,
                orgIdSigned,
              },
            ];
          }
        }
        return {
          ...current,
          signedKey: identityKey,
          status: { ...current.status, step: nextStep, workflowSteps: nextSteps },
        };
      });
      void loadSignedFile(identityKey);
      try {
        const res = await postLink('/api/sign/link', linkToken, cccd);
        if (!res.ok) return;
        const refreshed = (await res.json().catch(() => null)) as LinkStatus | null;
        if (!refreshed) return;
        setView((current) =>
          current.kind === 'open'
            ? {
                ...current,
                status: {
                  ...refreshed,
                  workflowSteps: refreshed.workflowSteps ?? current.status.workflowSteps,
                },
              }
            : current
        );
      } catch {
        // Best-effort refresh; optimistic step info stays visible.
      }
    },
    [cccd, linkToken, loadSignedFile]
  );

  const cccdError =
    view.kind === 'form' && view.error ? view.error : cccd && !complete ? t('vneid.cccdIncomplete') : null;

  return (
    <div className="flex min-h-screen flex-col bg-white text-text-main">
      <Header />
      <main className="flex-1 bg-[#F5FBF7]">
        {view.kind === 'open' ? (
          <LinkWorkspace
            status={view.status}
            fileState={view.file}
            signed={view.signedKey !== null}
            onRetry={() => {
              const key = view.signedKey;
              void (key ? loadSignedFile(key) : loadFile());
            }}
            signBlock={(actionsSlot) =>
              view.status.mode === 'SIGN' && view.status.signRequestId ? (
                <LinkVneidSign
                  embedded
                  actionsSlot={actionsSlot}
                  linkToken={linkToken}
                  cccd={cccd}
                  stepId={view.status.signRequestId}
                  initialRemoteSign={view.status.remoteSign}
                  onLinkDead={onLinkDead}
                  onSigned={(result) => void handleSigned(result)}
                />
              ) : null
            }
          />
        ) : (
          <div className="mx-auto max-w-lg px-4 py-12 sm:px-6">
            <div className="rounded-2xl border border-border-subtle bg-white p-6 shadow-sm">
              <div className="text-center font-mono text-[11px] font-semibold uppercase tracking-widest text-primary-strong">
                {t('signLink.kicker')}
              </div>
              {view.kind === 'dead' ? (
                <div role="status" className="mt-5 flex flex-col items-center text-center">
                  <div className="flex h-14 w-14 items-center justify-center rounded-full bg-amber-50 text-amber-600">
                    <Icon icon={DEAD_END_ICON[view.reason]} className="h-7 w-7" />
                  </div>
                  <h1 className="mt-4 text-xl font-semibold text-text-main">
                    {t(`signLink.dead.${view.reason}.title`)}
                  </h1>
                  <p className="mt-2 text-sm text-text-secondary">{t(`signLink.dead.${view.reason}.body`)}</p>
                </div>
              ) : (
                <form
                  className="mt-4 flex flex-col gap-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submit();
                  }}
                >
                  <div className="text-center">
                    <h1 className="text-xl font-semibold text-text-main">{t('signLink.title')}</h1>
                    <p className="mt-2 text-sm text-text-secondary">{t('signLink.body')}</p>
                  </div>
                  <label htmlFor="sign-link-cccd" className="mt-2 text-xs font-medium text-text-secondary">
                    {t('vneid.cccdLabel')}
                  </label>
                  <input
                    id="sign-link-cccd"
                    value={formatCccd(cccd)}
                    onChange={(e) => {
                      const next = cccdDigits(e.target.value);
                      if (next === cccd) return;
                      setCccd(next);
                      if (view.kind === 'form' && view.error) setView({ kind: 'form', error: null });
                    }}
                    inputMode="numeric"
                    autoComplete="off"
                    autoFocus
                    placeholder="0012 3456 7890"
                    disabled={verifying}
                    aria-invalid={cccdError ? true : undefined}
                    aria-describedby="sign-link-cccd-hint"
                    className={`rounded-lg border bg-white px-3 py-2 font-mono text-base tracking-wider text-text-main shadow-sm outline-none focus:ring-2 disabled:bg-gray-50 placeholder:font-sans placeholder:text-sm placeholder:tracking-normal ${
                      cccdError
                        ? 'border-error-border focus:border-error-text focus:ring-error-text/30'
                        : 'border-border-subtle focus:border-primary focus:ring-primary/30'
                    }`}
                  />
                  <p
                    id="sign-link-cccd-hint"
                    role={cccdError ? 'alert' : undefined}
                    className={`text-xs ${cccdError ? 'text-error-text' : 'text-text-muted'}`}
                  >
                    {cccdError ?? t('signLink.hint')}
                  </p>
                  <button
                    type="submit"
                    disabled={!complete || verifying}
                    className="mt-2 inline-flex w-full items-center justify-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {verifying ? <ButtonSpinner /> : <Icon icon="lucide:file-search" className="h-4 w-4" />}
                    {verifying ? t('signLink.verifying') : t('signLink.submit')}
                  </button>
                </form>
              )}
            </div>
          </div>
        )}
      </main>
      <Footer />
    </div>
  );
}
