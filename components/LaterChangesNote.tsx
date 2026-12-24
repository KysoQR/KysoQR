'use client';

import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import type {
  ChangesAfterSigning,
  VerificationResult,
} from '@/lib/verification/verifyPdfSignatures';

/** What to tell the reader about the revisions that follow a signature.
 * "Could not be checked" must never read as "was modified": it would accuse
 * a later signer of something the check did not establish. */
export const LATER_CHANGES_KEY: Record<ChangesAfterSigning, string> = {
  SIGNATURES_ONLY: 'verify.laterChanges.signaturesOnly',
  CONTENT_CHANGED: 'verify.laterChanges.contentChanged',
  UNDETERMINED: 'verify.laterChanges.undetermined',
};

/** Points the reader at the pages where later signers drew a box: whether one
 * hides part of the text is not something the verifier can judge. */
export function LaterSignatureBoxesNote({ result }: { result: VerificationResult }) {
  const { t } = useTranslation();
  const boxes = result.laterSignatureBoxes ?? [];
  if (boxes.length === 0) return null;
  const pages = [...new Set(boxes.map((box) => box.page))].sort((a, b) => a - b).join(', ');
  return (
    <p className="mt-2 flex items-start gap-1.5 text-xs text-text-secondary">
      <Icon icon="lucide:info" className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{t('verify.laterChanges.boxes', { pages })}</span>
    </p>
  );
}
