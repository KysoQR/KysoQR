/**
 * Signing links CAS emails to a business-workflow VNeID signer:
 * `https://<host>/s/{linkToken}/`. CAS documents the token as 20..100
 * characters; letters, digits, "-" and "_" only, so it can never carry a
 * "." (proxy.ts passes dotted paths through untouched) or path tricks.
 */
const SIGN_LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,100}$/;

export function isSignLinkToken(value: unknown): value is string {
  return typeof value === 'string' && SIGN_LINK_TOKEN_PATTERN.test(value);
}
