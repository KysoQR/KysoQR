'use client';

import { useTranslation } from 'react-i18next';
import type { WorkflowStepMethod } from '@/lib/cas/CasProvider';

const LOGOS: Record<WorkflowStepMethod, string> = {
  VNEID: '/brand/vneid.svg',
  CAS_ID: '/cas-id-app-icon.svg',
  CASID_ORG: '/cas-id-app-icon.svg',
};

/** How a business-workflow signer signs, as a small logo: VNeID or Cas ID
 * for the people, Cas ID for the company. Its name is the tooltip / alt text. */
export function SignerMethodLogo({
  method,
  className = 'h-5 w-5',
}: {
  method: WorkflowStepMethod;
  className?: string;
}) {
  const { t } = useTranslation();
  const label = t(`business.method.${method}`);
  return (
    // eslint-disable-next-line @next/next/no-img-element -- small static logo
    <img
      src={LOGOS[method]}
      alt={label}
      title={label}
      data-method={method}
      className={`shrink-0 rounded object-contain ${className}`}
    />
  );
}
