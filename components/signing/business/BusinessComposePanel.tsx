'use client';

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import { cccdDigits, formatCccd } from '@/lib/vneid/client';
import {
  ROLE_COLORS,
  WORKFLOW_TEMPLATES,
  composeIssues,
  creditsNeeded,
  moveSigner,
  unassignedFields,
  type ComposeDraft,
  type ComposeSigner,
  type PlacedField,
  type SignerIssue,
} from '@/lib/business/workflows';

/**
 * "Doanh nghiệp · Trình ký qua VNeID" -- the compose pane (screens 2.1,
 * 2.2, 2.2a): pick one of the fixed templates, order the signers (drag, or
 * the arrow buttons), give each VNeID signer a CCCD + the email CAS sends
 * the signing link to, place each signer's boxes ("+ Ô ký" -- in that
 * signer's color on the PDF), then submit. The business itself (Cas ID)
 * needs no input: it confirms by QR after "Trình ký".
 */
export function BusinessComposePanel({
  draft,
  onDraftChange,
  onTemplateChange,
  fields,
  activeSignerId,
  onAddField,
  submitting,
  onSubmit,
}: {
  draft: ComposeDraft;
  onDraftChange: (draft: ComposeDraft) => void;
  /** Already confirmed with the user when anything would be lost. */
  onTemplateChange: (templateKey: string) => void;
  fields: readonly PlacedField[];
  /** The signer new boxes go to (toolbar "Chọn vị trí ký"). */
  activeSignerId: string | null;
  onAddField: (signerId: string) => void;
  submitting: boolean;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  /** Errors show once a field was left, or after pressing submit. */
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [attempted, setAttempted] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  const issues = useMemo(() => composeIssues(draft, fields), [draft, fields]);
  const ready = [...issues.values()].every((list) => list.length === 0);
  const unassigned = unassignedFields(draft, fields);
  const credits = creditsNeeded(draft);

  const roleName = (signer: Pick<ComposeSigner, 'roleKey'>) =>
    t(`business.roles.${signer.roleKey}`);
  const touch = (key: string) =>
    setTouched((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  const updateSigner = (id: string, patch: Partial<ComposeSigner>) =>
    onDraftChange({
      ...draft,
      signers: draft.signers.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    });
  const move = (from: number, to: number) =>
    onDraftChange({ ...draft, signers: moveSigner(draft.signers, from, to) });

  const issueText = (issue: SignerIssue) =>
    issue.kind === 'cccdDuplicate'
      ? t('business.issues.cccdDuplicate', { step: issue.step })
      : t(`business.issues.${issue.kind}`);

  return (
    <div className="flex flex-col gap-3" data-testid="business-compose">
      <label className="flex flex-col gap-1 text-xs font-medium text-text-main">
        {t('business.compose.templateLabel')}
        <select
          value={draft.templateKey}
          disabled={submitting}
          onChange={(e) => {
            const key = e.target.value;
            if (key === draft.templateKey) return;
            const losesWork =
              draft.signers.some((s) => s.cccd || s.email.trim()) || fields.length > 0;
            if (losesWork && !window.confirm(t('business.compose.switchConfirm'))) return;
            setTouched(new Set());
            setAttempted(false);
            onTemplateChange(key);
          }}
          className="rounded-lg border border-border-subtle bg-white px-3 py-1.5 text-sm text-text-main shadow-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/30"
        >
          {WORKFLOW_TEMPLATES.map((tpl) => (
            <option key={tpl.key} value={tpl.key}>
              {t(`business.templates.${tpl.key}`)}
            </option>
          ))}
        </select>
      </label>

      <div>
        <p className="text-xs font-semibold text-text-main">{t('business.compose.signersTitle')}</p>
        <p className="mt-0.5 text-[11px] text-text-muted">{t('business.compose.reorderHint')}</p>
      </div>

      <ol className="flex flex-col gap-2" aria-label={t('business.compose.signersTitle')}>
        {draft.signers.map((signer, index) => {
          const color = ROLE_COLORS[signer.roleKey];
          const count = fields.filter((f) => f.signer === signer.id).length;
          const list = issues.get(signer.id) ?? [];
          const cccdKey = `${signer.id}:cccd`;
          const emailKey = `${signer.id}:email`;
          const cccdIssue = list.find((i) => i.kind.startsWith('cccd'));
          const emailIssue = list.find((i) => i.kind.startsWith('email'));
          // A duplicate is worth saying as soon as the number is complete.
          const showCccd =
            cccdIssue && (attempted || touched.has(cccdKey) || cccdIssue.kind === 'cccdDuplicate');
          const showEmail = emailIssue && (attempted || touched.has(emailKey));
          const noField = list.some((i) => i.kind === 'noField');
          const active = activeSignerId === signer.id;
          const role = roleName(signer);
          return (
            <li
              key={signer.id}
              data-signer={signer.id}
              aria-label={`${t('business.compose.stepBadge', { n: index + 1 })} · ${role}`}
              draggable={!submitting}
              onDragStart={(e) => {
                setDragIndex(index);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', signer.id);
              }}
              onDragOver={(e) => {
                if (dragIndex === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragIndex !== null) move(dragIndex, index);
                setDragIndex(null);
              }}
              onDragEnd={() => setDragIndex(null)}
              className={`rounded-xl border bg-white p-2.5 shadow-sm transition ${
                dragIndex === index ? 'opacity-50' : ''
              } ${active ? 'ring-2' : ''}`}
              style={{
                borderColor: active ? color : undefined,
                ['--tw-ring-color' as string]: `${color}55`,
              }}
            >
              <div className="flex items-center gap-2">
                <span
                  className="flex h-6 cursor-grab items-center text-text-muted active:cursor-grabbing"
                  title={t('business.compose.dragHandle')}
                  aria-hidden="true"
                >
                  <Icon icon="lucide:grip-vertical" className="h-4 w-4" />
                </span>
                <span
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white"
                  style={{ backgroundColor: color }}
                >
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 break-words text-sm font-semibold leading-tight text-text-main">
                  {role}
                </span>
                <button
                  type="button"
                  onClick={() => onAddField(signer.id)}
                  disabled={submitting}
                  aria-label={t('business.compose.addFieldAria', { role })}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-full border px-2 py-1 text-[11px] font-semibold transition hover:bg-gray-50 disabled:opacity-50"
                  style={{ borderColor: color, color }}
                >
                  <Icon icon="lucide:plus" className="h-3 w-3" />
                  {t('business.compose.addField')}
                </button>
              </div>
              <div className="mt-1 flex items-center gap-1 pl-14">
                <span className="min-w-0 flex-1 text-[11px] text-text-muted">
                  {t(`business.method.${signer.method}`)} ·{' '}
                  {t('business.compose.fieldCount', { count })}
                </span>
                <button
                  type="button"
                  onClick={() => move(index, index - 1)}
                  disabled={submitting || index === 0}
                  aria-label={t('business.compose.moveUp', { role })}
                  title={t('business.compose.moveUp', { role })}
                  className="flex h-6 w-6 items-center justify-center rounded-full text-text-muted hover:bg-gray-100 disabled:opacity-30"
                >
                  <Icon icon="lucide:arrow-up" className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => move(index, index + 1)}
                  disabled={submitting || index === draft.signers.length - 1}
                  aria-label={t('business.compose.moveDown', { role })}
                  title={t('business.compose.moveDown', { role })}
                  className="flex h-6 w-6 items-center justify-center rounded-full text-text-muted hover:bg-gray-100 disabled:opacity-30"
                >
                  <Icon icon="lucide:arrow-down" className="h-4 w-4" />
                </button>
              </div>

              {signer.method === 'VNEID' ? (
                <div className="mt-2 flex flex-col gap-1.5 pl-8">
                  <input
                    id={`business-cccd-${signer.id}`}
                    value={formatCccd(signer.cccd)}
                    onChange={(e) => updateSigner(signer.id, { cccd: cccdDigits(e.target.value) })}
                    onBlur={() => touch(cccdKey)}
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="0000 0000 0000"
                    disabled={submitting}
                    aria-label={t('business.compose.cccdLabel', { role })}
                    aria-invalid={Boolean(showCccd)}
                    className={`w-full rounded-lg border bg-white px-2.5 py-1.5 font-mono text-sm tracking-wider text-text-main outline-none focus:ring-2 placeholder:tracking-normal ${
                      showCccd
                        ? 'border-error-border focus:ring-error-text/30'
                        : 'border-border-subtle focus:border-primary focus:ring-primary/30'
                    }`}
                  />
                  {showCccd && cccdIssue && (
                    <p className="text-[11px] text-error-text">{issueText(cccdIssue)}</p>
                  )}
                  <input
                    id={`business-email-${signer.id}`}
                    type="email"
                    value={signer.email}
                    onChange={(e) => updateSigner(signer.id, { email: e.target.value })}
                    onBlur={() => touch(emailKey)}
                    autoComplete="off"
                    maxLength={255}
                    placeholder={t('business.compose.emailPlaceholder')}
                    disabled={submitting}
                    aria-label={t('business.compose.emailLabel', { role })}
                    aria-invalid={Boolean(showEmail)}
                    className={`w-full rounded-lg border bg-white px-2.5 py-1.5 text-sm text-text-main outline-none focus:ring-2 ${
                      showEmail
                        ? 'border-error-border focus:ring-error-text/30'
                        : 'border-border-subtle focus:border-primary focus:ring-primary/30'
                    }`}
                  />
                  {showEmail && emailIssue && (
                    <p className="text-[11px] text-error-text">{issueText(emailIssue)}</p>
                  )}
                </div>
              ) : (
                <p className="mt-2 flex items-center gap-1.5 pl-8 text-[11px] text-text-muted">
                  {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
                  <img src="/cas-id-logo.webp" alt="" className="h-3.5 w-3.5" />
                  {t('business.compose.companyNote')}
                </p>
              )}
              {noField && (attempted || fields.length > 0) && (
                <p className="mt-1.5 pl-8 text-[11px] text-amber-700">
                  {t('business.issues.noField')}
                </p>
              )}
            </li>
          );
        })}
      </ol>

      {unassigned > 0 && (
        <p className="rounded-lg border border-warning-border bg-warning-bg px-2.5 py-2 text-[11px] text-warning-text">
          {t('business.compose.unassigned', { count: unassigned })}
        </p>
      )}

      <div className="rounded-lg bg-surface-soft px-3 py-2 text-xs">
        <p className="font-semibold text-text-main" data-testid="business-credits">
          {t('business.compose.credits', { count: credits })}
        </p>
        <p className="mt-0.5 text-text-muted">{t('business.compose.creditsNote')}</p>
        <p className="mt-1 text-text-muted">{t('business.compose.emailNote')}</p>
      </div>

      {attempted && !ready && (
        <p role="alert" className="text-xs text-error-text">
          {t('business.compose.fixFirst')}
        </p>
      )}

      <button
        type="button"
        onClick={() => {
          setAttempted(true);
          if (ready && unassigned === 0) onSubmit();
        }}
        // Not disabled while incomplete: pressing it shows what's missing (2.2a).
        disabled={submitting}
        className={`inline-flex w-full items-center justify-center gap-2 rounded-full px-6 py-2.5 text-base font-semibold text-white shadow-sm transition ${
          ready && unassigned === 0
            ? 'bg-primary hover:bg-primary/90'
            : 'cursor-not-allowed bg-primary/50'
        } disabled:cursor-not-allowed disabled:opacity-60`}
      >
        {submitting && <ButtonSpinner />}
        {submitting ? t('common.submitting') : t('business.compose.submit')}
      </button>
    </div>
  );
}
