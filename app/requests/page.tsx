import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ReviewRequestsPage } from '@/components/business/ReviewRequestsPage';
import { VNEID_SIGNING_ENABLED } from '@/lib/branding/signingMethods';

export const metadata: Metadata = {
  title: 'Yêu cầu đã trình ký — KysoQR',
  robots: { index: false, follow: false },
};

/** "Submitted requests": a business reviews the workflows it submitted (QR on Cas ID). */
export default function BusinessRequests() {
  if (!VNEID_SIGNING_ENABLED) notFound();
  return <ReviewRequestsPage />;
}
