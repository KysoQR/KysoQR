/**
 * Logo for a VNeID certificate's issuing provider, matched loosely on the
 * `provider` / `issuer` codes CAS returns (e.g. "HUD-SDS" / "EASYCA_SUB",
 * "HUD-CMC-CA" / "CMC-CA RS"). Only SDS and CMC have been seen from CAS so
 * far; the other patterns are best guesses from the providers' names and
 * fall back to a generic icon when nothing matches.
 *
 * Logos carry the provider's name (an icon alone isn't recognisable);
 * temporary, see public/brand/SOURCES.md.
 */
export interface ProviderLogo {
  src: string;
  /** Brand name, used as the image's alt text. */
  name: string;
}

const LOGOS: { pattern: RegExp; logo: ProviderLogo }[] = [
  {
    pattern: /SDS|EASY\s*-?CA|SOFTDREAMS/i,
    logo: { src: '/brand/providers/vneid/easyca.png', name: 'EasyCA' },
  },
  { pattern: /CMC/i, logo: { src: '/brand/providers/vneid/cmc-ca.png', name: 'CMC CA' } },
  {
    pattern: /VIETTEL|MYSIGN/i,
    logo: { src: '/brand/providers/vneid/viettel-ca.png', name: 'Viettel-CA' },
  },
  {
    pattern: /VNPT|SMART\s*-?CA/i,
    logo: { src: '/brand/providers/vnpt-smartca.svg', name: 'VNPT SmartCA' },
  },
  { pattern: /MISA/i, logo: { src: '/brand/providers/misa-esign.png', name: 'MISA eSign' } },
  { pattern: /BKAV/i, logo: { src: '/brand/providers/bkav.svg', name: 'BKAV' } },
  { pattern: /FPT/i, logo: { src: '/brand/providers/vneid/fpt-ca.png', name: 'FPT-CA' } },
  {
    pattern: /CA2|NACENCOMM/i,
    logo: { src: '/brand/providers/vneid/nacencomm-ca2.png', name: 'Nacencomm CA2' },
  },
];

export function providerLogo(provider: string | null, issuer: string | null): ProviderLogo | null {
  const haystack = `${provider ?? ''} ${issuer ?? ''}`;
  return LOGOS.find(({ pattern }) => pattern.test(haystack))?.logo ?? null;
}
