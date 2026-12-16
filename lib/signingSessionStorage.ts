/**
 * Per-tab state of the signing round on screen -- the round waiting for the
 * signer (its request id, QR, ...), a just-signed round's download key, and
 * the result on screen (`lib/activeSession.ts`).
 *
 * `sessionStorage`, not `localStorage`: it survives a reload (F5) of the
 * same tab but not a new tab, so two tabs never overwrite each other's
 * round, and opening the site fresh lands on the home page instead of
 * reopening an old session. Rounds stay reachable across tabs through the
 * home page's recent list (`lib/recentSignatures.ts`, in localStorage).
 * Every helper is best-effort and never throws.
 */

export const SESSION_KEYS = {
  signRequestId: 'kysoqr.signRequestId',
  status: 'kysoqr.status',
  identityKey: 'kysoqr.identityKey',
  identityKeyExpiresAt: 'kysoqr.identityKeyExpiresAt',
  orgIdSigned: 'kysoqr.orgIdSigned',
  documentName: 'kysoqr.documentName',
  createdAt: 'kysoqr.createdAt',
  // The QR/link CAS returned for the pending round, so a reload while
  // waiting still shows the same QR.
  qrContent: 'kysoqr.qrContent',
  // VNeID rounds: 'VNEID' (absent = Cas ID), so a reload shows the VNeID
  // waiting pane instead of the QR; the CCCD (citizen ID) masked ("001******890") for
  // that pane; the chosen certificate's issuer for the success screen, and
  // its (CAS-masked) summary for the waiting pane.
  provider: 'kysoqr.provider',
  vneidCccd: 'kysoqr.vneidCccd',
  vneidIssuer: 'kysoqr.vneidIssuer',
  vneidCert: 'kysoqr.vneidCert',
  // Business workflow rounds ('BUSINESS' in `provider`): the confirm QR's
  // deadline, and the signers' order/roles/methods (never a CCCD or email)
  // to color the locked boxes and the timeline after a reload.
  qrExpiresAt: 'kysoqr.qrExpiresAt',
  businessSigners: 'kysoqr.businessSigners',
  activeSession: 'kysoqr.activeSession',
  // A VNeID round being prepared while its signer buys credits (no request
  // yet): lib/signingDraft.ts.
  vneidPaymentDraft: 'kysoqr.vneidPaymentDraft',
} as const;

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function getSessionItem(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function setSessionItem(key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
    // full / disabled -- non-critical
  }
}

export function removeSessionItem(key: string): void {
  try {
    storage()?.removeItem(key);
  } catch {
    // non-critical
  }
}

/** Forgets everything about this tab's signing round. */
export function clearSigningSession(): void {
  for (const key of Object.values(SESSION_KEYS)) removeSessionItem(key);
}

/** Earlier versions kept these keys in localStorage (shared by every tab,
 * kept forever, identityKey included): remove them once. */
export function migrateLegacyLocalStorage(): void {
  try {
    if (typeof window === 'undefined') return;
    for (const key of Object.values(SESSION_KEYS)) window.localStorage.removeItem(key);
  } catch {
    // non-critical
  }
}
