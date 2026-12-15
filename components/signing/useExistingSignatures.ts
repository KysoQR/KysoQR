'use client';

import { useEffect, useState } from 'react';
import { parseJsonSafely } from '@/lib/http';
import type { VerificationResult } from '@/lib/verification/verifyPdfSignatures';

/**
 * The signatures a PDF already carries (POST /api/verify/upload), for the
 * "Signature history" pane -- same silent courtesy check the signing wizard runs on
 * an upload: never an error on screen, only a console warning. Re-runs when
 * `file` changes (e.g. the sign link page swapping in the signed copy).
 */
export function useExistingSignatures(file: File | null): {
  signatures: VerificationResult[];
  checking: boolean;
} {
  const [result, setResult] = useState<{ file: File | null; signatures: VerificationResult[] }>({
    file: null,
    signatures: [],
  });

  useEffect(() => {
    if (!file) return;
    let cancelled = false;
    (async () => {
      let signatures: VerificationResult[] = [];
      try {
        const form = new FormData();
        form.append('file', file);
        const res = await fetch('/api/verify/upload', { method: 'POST', body: form });
        if (res.ok) {
          const data = await parseJsonSafely(res);
          signatures = Array.isArray(data?.signatures) ? data.signatures : [];
        } else {
          console.warn('[verify] verification request failed', res.status);
        }
      } catch (error) {
        console.warn('[verify] verification request failed', error);
      }
      if (!cancelled) setResult({ file, signatures });
    })();
    return () => {
      cancelled = true;
    };
  }, [file]);

  // A result for another file (or none yet) means this one is still being checked.
  const current = file !== null && result.file === file;
  return { signatures: current ? result.signatures : [], checking: file !== null && !current };
}
