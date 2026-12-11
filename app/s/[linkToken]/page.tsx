import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { SignerLinkPage } from '@/components/signing/link/SignerLinkPage';
import { VNEID_SIGNING_ENABLED } from '@/lib/branding/signingMethods';
import { isSignLinkToken } from '@/lib/signLink';

export const metadata: Metadata = {
  title: 'Tài liệu cần ký — KysoQR',
  robots: { index: false, follow: false },
  // The token is in the URL: never leak it to another site via Referer.
  referrer: 'no-referrer',
};

/** The signing link CAS emails to a business-workflow VNeID signer. */
export default async function SignLink({ params }: { params: Promise<{ linkToken: string }> }) {
  if (!VNEID_SIGNING_ENABLED) notFound();
  const { linkToken } = await params;
  if (!isSignLinkToken(linkToken)) notFound();
  return <SignerLinkPage linkToken={linkToken} />;
}
