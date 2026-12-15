/** Standard, documented Cloudflare Workers feature-detection idiom: Workers
 * sets `navigator.userAgent` to exactly this string. No new dependency. */
export function isCloudflareWorkers(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}
