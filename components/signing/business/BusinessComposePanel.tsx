'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { ButtonSpinner } from '@/components/signing/Spinners';
import { cccdDigits, formatCccd } from '@/lib/vneid/client';
import { BusinessFlowExampleDialog } from './BusinessFlowExampleDialog';
import { SignerMethodLogo } from './SignerMethodLogo';
import {
  CHOOSABLE_METHODS,
  METHOD_CHOOSABLE_ROLES,
  ROLE_COLORS,
  WORKFLOW_TEMPLATES,
  composeIssues,
  moveSigner,
  needsCccd,
  unassignedFields,
  type ComposeDraft,
  type ComposeSigner,
  type PlacedField,
  type SignerIssue,
} from '@/lib/business/workflows';
import type { WorkflowStepMethod } from '@/lib/cas/CasProvider';

/**
 * Business workflow via VNeID -- the compose pane: pick one of the fixed
 * templates, order the signers (drag, or the arrow buttons), give each
 * VNeID signer a CCCD (citizen ID) + the email CAS sends the signing link
 * to, place each signer's boxes ("+" -- in that signer's color on the
 * PDF), then submit. The business itself (Cas ID) needs no input: it
 * confirms by QR after the workflow is submitted.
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
  /** The signer new boxes go to (toolbar "Add signature position"). */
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
  const [showExample, setShowExample] = useState(false);

  const issues = useMemo(() => composeIssues(draft, fields), [draft, fields]);
  const ready = [...issues.values()].every((list) => list.length === 0);
  const unassigned = unassignedFields(draft, fields);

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
        {/* Own chevron: the native arrow ignores padding and sits on the edge. */}
        <span className="relative">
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
            className="w-full appearance-none rounded-lg border border-border-subtle bg-white py-1.5 pl-3 pr-9 text-sm text-text-main shadow-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/30 disabled:opacity-60"
          >
            {WORKFLOW_TEMPLATES.map((tpl) => (
              <option key={tpl.key} value={tpl.key}>
                {t(`business.templates.${tpl.key}`)}
              </option>
            ))}
          </select>
          <Icon
            icon="lucide:chevron-down"
            aria-hidden="true"
            className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
          />
        </span>
      </label>

      <div>
        <div className="flex items-baseline justify-between gap-2">
          <p className="text-xs font-semibold text-text-main">
            {t('business.compose.signersTitle')}
          </p>
          <button
            type="button"
            onClick={() => setShowExample(true)}
            className="shrink-0 text-xs font-semibold text-primary-strong underline-offset-2 hover:underline"
          >
            {t('business.flowExample.link')}
          </button>
        </div>
        <p className="mt-0.5 text-[11px] text-text-muted">{t('business.compose.reorderHint')}</p>
      </div>
      {showExample && (
        <BusinessFlowExampleDialog signers={draft.signers} onClose={() => setShowExample(false)} />
      )}

      <ol className="flex flex-col gap-2" aria-label={t('business.compose.signersTitle')}>
        {draft.signers.map((signer, index) => {
          const color = ROLE_COLORS[signer.roleKey];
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
                {METHOD_CHOOSABLE_ROLES.has(signer.roleKey) ? (
                  <MethodPicker
                    method={signer.method}
                    label={t('business.compose.methodLabel', { role })}
                    disabled={submitting}
                    onChange={(method) => updateSigner(signer.id, { method })}
                  />
                ) : (
                  <SignerMethodLogo method={signer.method} />
                )}
                <button
                  type="button"
                  onClick={() => onAddField(signer.id)}
                  disabled={submitting}
                  aria-label={t('business.compose.addFieldAria', { role })}
                  title={t('business.compose.addFieldAria', { role })}
                  // Filled while this signer has no box yet: the next thing to press.
                  className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border shadow-sm transition disabled:opacity-50 ${
                    noField ? 'text-white hover:opacity-90' : 'hover:bg-gray-50'
                  }`}
                  style={
                    noField
                      ? { borderColor: color, backgroundColor: color }
                      : { borderColor: color, color }
                  }
                >
                  {/* pointer-events-none: leaving an input re-renders the panel, which
                      replaces the icon's paths mid-click -- pressed on one of them,
                      the button would never get its click. */}
                  <Icon
                    icon="lucide:plus"
                    aria-hidden="true"
                    className="pointer-events-none h-4 w-4"
                  />
                </button>
              </div>

              {/* Where this signer hears about the request and confirms it:
                  follows the method, so it changes with the picker. */}
              <p
                className="ml-8 mt-1.5 rounded-md px-2 py-1 text-xs leading-snug text-text-main"
                style={{ backgroundColor: `${color}14` }}
              >
                <Trans
                  i18nKey={`business.compose.channelHint.${signer.method}`}
                  components={{ b: <strong className="font-semibold" style={{ color }} /> }}
                />
              </p>

              {needsCccd(signer) && (
                <div className="mt-2 flex flex-col gap-1.5 pl-8">
                  <input
                    id={`business-cccd-${signer.id}`}
                    value={formatCccd(signer.cccd)}
                    onChange={(e) => updateSigner(signer.id, { cccd: cccdDigits(e.target.value) })}
                    onBlur={() => touch(cccdKey)}
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder={t('business.compose.cccdPlaceholder')}
                    disabled={submitting}
                    aria-label={t('business.compose.cccdLabel', { role })}
                    aria-invalid={Boolean(showCccd)}
                    className={`w-full rounded-lg border bg-white px-2.5 py-1.5 font-mono text-sm tracking-wider text-text-main outline-none focus:ring-2 placeholder:font-sans placeholder:tracking-normal ${
                      showCccd
                        ? 'border-error-border focus:ring-error-text/30'
                        : 'border-border-subtle focus:border-primary focus:ring-primary/30'
                    }`}
                  />
                  {showCccd && cccdIssue && (
                    <p className="text-[11px] text-error-text">{issueText(cccdIssue)}</p>
                  )}
                  {signer.method === 'VNEID' && (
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
                  )}
                  {signer.method === 'VNEID' && showEmail && emailIssue && (
                    <p className="text-[11px] text-error-text">{issueText(emailIssue)}</p>
                  )}
                </div>
              )}
              {/* Shown from the start: users otherwise miss that each signer
                  needs a box. A hint at first, an error once submit was pressed. */}
              {noField && (
                <p
                  className={`mt-1.5 pl-8 text-[11px] leading-snug ${
                    attempted ? 'text-error-text' : 'text-amber-700'
                  }`}
                >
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

      <button
        type="button"
        onClick={() => {
          setAttempted(true);
          if (ready && unassigned === 0) onSubmit();
        }}
        // Not disabled while incomplete: pressing it shows what's missing.
        disabled={submitting}
        className={`inline-flex w-full items-center justify-center gap-2 rounded-full px-6 py-2.5 text-base font-semibold text-white shadow-sm transition ${
          // Faded but still a pointer: it is pressable, pressing lists what's missing.
          ready && unassigned === 0 ? 'bg-primary hover:bg-primary/90' : 'bg-primary/50'
        } disabled:cursor-not-allowed disabled:opacity-60`}
      >
        {submitting && <ButtonSpinner />}
        {submitting ? t('common.submitting') : t('business.compose.submit')}
      </button>
    </div>
  );
}

/** The signer's method logo with a chevron; opens a small menu to switch
 * between VNeID and Cas ID. Closes on pick, outside click or Escape. */
function MethodPicker({
  method,
  label,
  disabled,
  onChange,
}: {
  method: WorkflowStepMethod;
  label: string;
  disabled: boolean;
  onChange: (method: WorkflowStepMethod) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title={label}
        className="inline-flex items-center gap-0.5 rounded-md p-0.5 transition hover:bg-gray-100 disabled:opacity-50"
      >
        <SignerMethodLogo method={method} />
        <Icon
          icon="lucide:chevron-down"
          className={`h-3.5 w-3.5 text-text-muted transition ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          className="absolute right-0 top-full z-20 mt-1 min-w-[8.5rem] rounded-lg border border-border-subtle bg-white p-1 shadow-lg"
        >
          {CHOOSABLE_METHODS.map((choice) => {
            const selected = choice === method;
            return (
              <button
                key={choice}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                data-method-choice={choice}
                onClick={() => {
                  if (!selected) onChange(choice);
                  setOpen(false);
                }}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-semibold transition hover:bg-gray-50 ${
                  selected ? 'text-text-main' : 'text-text-muted'
                }`}
              >
                <SignerMethodLogo method={choice} className="h-4 w-4" />
                <span className="flex-1">
                  {choice === 'VNEID'
                    ? t('business.compose.methodVneid')
                    : t('business.compose.methodCasId')}
                </span>
                {selected && <Icon icon="lucide:check" className="h-3.5 w-3.5 text-primary" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
