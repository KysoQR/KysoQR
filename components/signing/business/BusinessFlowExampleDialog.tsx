'use client';

import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { Trans, useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import { CAS_ID_DOWNLOAD_URL } from '@/components/signing/QrSignDialog';
import { useDialogFocus } from '@/lib/useDialogFocus';
import {
  CHOOSABLE_METHODS,
  METHOD_CHOOSABLE_ROLES,
  ROLE_COLORS,
  type ComposeSigner,
} from '@/lib/business/workflows';

/**
 * "Xem ví dụ" in the business compose pane: the workflow as picked right now,
 * step by step -- the business confirms with Cas ID, then each signer in
 * order, said with where they are notified and where they sign. A signer who
 * may pick their method also gets the other method's line, so the choice is
 * clear before it is made.
 */
export function BusinessFlowExampleDialog({
  signers,
  onClose,
}: {
  signers: readonly ComposeSigner[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const title = t('business.flowExample.title');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const trapTab = useDialogFocus(dialogRef);

  // <app> is the Cas ID app: linked to where it is downloaded.
  const marks = (color?: string) => ({
    b: <strong className="font-semibold" style={{ color }} />,
    app: (
      // Text comes from the translation, between the <app> tags.
      <a
        href={CAS_ID_DOWNLOAD_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="font-semibold underline underline-offset-2 hover:opacity-80"
        style={{ color }}
      />
    ),
  });

  return createPortal(
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          onClose();
          return;
        }
        trapTab(e);
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl border border-border-subtle bg-white p-6 shadow-xl">
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          title={t('common.close')}
          className="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-gray-100 hover:text-text-main"
        >
          <Icon icon="lucide:x" className="h-4 w-4" />
        </button>
        <h2 className="pr-8 text-lg font-semibold text-text-main">{title}</h2>
        <p className="mt-1 text-sm text-text-muted">{t('business.flowExample.intro')}</p>

        <ol className="mt-4 flex flex-col">
          <Step
            badge={<Icon icon="lucide:building-2" aria-hidden="true" className="h-3.5 w-3.5" />}
            color="#4b5563"
            title={t('business.flowExample.businessTitle')}
          >
            <Trans i18nKey="business.flowExample.business" components={marks('#047857')} />
          </Step>

          {signers.map((signer, index) => {
            const color = ROLE_COLORS[signer.roleKey];
            const role = t(`business.roles.${signer.roleKey}`);
            const others = METHOD_CHOOSABLE_ROLES.has(signer.roleKey)
              ? CHOOSABLE_METHODS.filter((m) => m !== signer.method)
              : [];
            return (
              <Step
                key={signer.id}
                badge={index + 1}
                color={color}
                title={role}
                last={index === signers.length - 1}
              >
                <Trans
                  i18nKey={`business.flowExample.method.${signer.method}`}
                  values={{ role }}
                  components={marks(color)}
                />
                {others.map((other) => (
                  <span key={other} className="mt-1 block text-xs text-text-muted">
                    <Trans
                      i18nKey="business.flowExample.ifOther"
                      values={{
                        method: t(
                          `business.compose.method${other === 'VNEID' ? 'Vneid' : 'CasId'}`
                        ),
                      }}
                      components={{ b: <strong className="font-semibold" /> }}
                    />{' '}
                    <Trans
                      i18nKey={`business.flowExample.method.${other}`}
                      values={{ role }}
                      components={marks()}
                    />
                  </span>
                ))}
              </Step>
            );
          })}
        </ol>

        <p className="mt-3 rounded-lg bg-surface-soft px-3 py-2 text-xs text-text-muted">
          {t('business.flowExample.done')}
        </p>

        <button
          type="button"
          onClick={onClose}
          className="mt-5 inline-flex w-full items-center justify-center rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-primary-strong"
        >
          {t('business.flowExample.gotIt')}
        </button>
      </div>
    </div>,
    document.body
  );
}

function Step({
  badge,
  color,
  title,
  last = false,
  children,
}: {
  badge: React.ReactNode;
  color: string;
  title: string;
  last?: boolean;
  children: React.ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <div className="flex flex-col items-center">
        <span
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white"
          style={{ backgroundColor: color }}
        >
          {badge}
        </span>
        {!last && <span className="my-1 w-px flex-1 bg-border-subtle" aria-hidden="true" />}
      </div>
      <div className={last ? 'pb-1' : 'pb-4'}>
        <p className="text-sm font-semibold leading-6 text-text-main">{title}</p>
        <p className="mt-0.5 text-sm leading-snug text-text-main">{children}</p>
      </div>
    </li>
  );
}
