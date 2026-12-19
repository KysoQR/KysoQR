import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { UserGuidePage } from '@/components/UserGuidePage';
import { VNEID_SIGNING_ENABLED } from '@/lib/branding/signingMethods';

export const metadata: Metadata = {
  title: 'Hướng dẫn sử dụng — KysoQR',
};

/** The user guide covers the VNeID flows, so it exists only where VNeID signing is on
 * (the header tab and the home/dialog links are gated the same way). */
export default function UserGuideRoute() {
  if (!VNEID_SIGNING_ENABLED) notFound();
  return <UserGuidePage />;
}
