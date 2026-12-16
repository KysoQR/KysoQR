/**
 * Signing methods and signature providers shown in the landing page's Casso
 * branding section (components/home/SigningMethodsSection.tsx).
 *
 * `casid` is usable on KysoQR; `vneid` too where VNEID_SIGNING_ENABLED is on
 * (personal signing); the rest are shown as "in development". Adding or removing a provider only means editing this
 * file. Logo files live in public/brand/ (sources: public/brand/SOURCES.md);
 * replacing a logo keeps the same file name so nothing here changes.
 */

export type SigningMethodKey = 'casid' | 'vneid' | 'usbtoken';

export interface SignatureProvider {
  /** Brand name, used as the logo's alt text. */
  name: string;
  logo: string;
  /** Small label under the logo when the logo alone doesn't name the service. */
  caption?: string;
}

export interface SigningMethod {
  key: SigningMethodKey;
  logo: string;
  available: boolean;
  providers: SignatureProvider[];
}

export const CASSO_HOMEPAGE_URL = 'https://casso.vn/';

/** Free CAS ID digital-signature registration guide, linked from the CAS ID card. */
export const CAS_ID_REGISTER_URL = 'https://cas.so/cas-id/chu-ky-so/';

/**
 * "Hướng dẫn đăng ký chứng thư số Cas Cert trên App Cas ID" on YouTube
 * (https://youtu.be/OLVWXfumxoM), embedded in step 2 of the signing wizard.
 * Uses the privacy-enhanced youtube-nocookie.com host; `rel=0` keeps the
 * end-screen suggestions to the same channel.
 */
export const CAS_ID_GUIDE_VIDEO_EMBED_URL =
  'https://www.youtube-nocookie.com/embed/OLVWXfumxoM?rel=0';

/** The guide video shown on the landing page, below the signing methods
 * (https://www.youtube.com/watch?v=rXRDglNGrGo). Same embed rules as above. */
export const LANDING_GUIDE_VIDEO_EMBED_URL =
  'https://www.youtube-nocookie.com/embed/rXRDglNGrGo?rel=0';

/** Personal VNeID signing (CAS eSign `provider=VNEID`) is switched on per
 * deployment with NEXT_PUBLIC_VNEID_ENABLED=1 -- off until CAS has granted
 * this KysoQR client the `esign:vneid` scope. Inlined at build time. */
export const VNEID_SIGNING_ENABLED = process.env.NEXT_PUBLIC_VNEID_ENABLED === '1';

export const SIGNING_METHODS: SigningMethod[] = [
  {
    key: 'casid',
    logo: '/cas-id-app-icon.svg',
    available: true,
    providers: [
      { name: 'IntrustCA', logo: '/brand/providers/intrustca.png' },
      { name: 'CAS CERT by CMC CA', logo: '/brand/providers/cascert-cmc.png' },
      { name: 'Hilo-CA', logo: '/brand/providers/hilo.png' },
    ],
  },
  {
    key: 'vneid',
    logo: '/brand/vneid.svg',
    // Personal signing only for now (business routing comes later).
    available: VNEID_SIGNING_ENABLED,
    // Every issuer the VNeID app offers ("Chọn nhà phát hành chứng thư chữ
    // ký số"), in the app's order.
    providers: [
      { name: 'EasyCA (SDS)', logo: '/brand/providers/vneid/easyca.png' },
      { name: 'Nacencomm CA2', logo: '/brand/providers/vneid/nacencomm-ca2.png' },
      { name: 'Viettel MySign', logo: '/brand/providers/viettel.svg', caption: 'MySign' },
      { name: 'VNPT SmartCA', logo: '/brand/providers/vnpt-smartca.svg' },
      { name: 'MISA eSign', logo: '/brand/providers/misa-esign.png' },
      { name: 'BKAV-CA', logo: '/brand/providers/bkav.svg', caption: 'BKAV-CA' },
      { name: 'FPT-CA', logo: '/brand/providers/vneid/fpt-ca.png' },
      { name: 'CMC CA', logo: '/brand/providers/vneid/cmc-ca.png' },
    ],
  },
  {
    key: 'usbtoken',
    logo: '/brand/usb-token.png',
    available: false,
    providers: [
      { name: 'Viettel-CA', logo: '/brand/providers/viettel.svg', caption: 'Viettel-CA' },
      { name: 'VNPT-CA', logo: '/brand/providers/vnpt-ca.png' },
      { name: 'BKAV-CA', logo: '/brand/providers/bkav.svg', caption: 'BKAV-CA' },
    ],
  },
];
