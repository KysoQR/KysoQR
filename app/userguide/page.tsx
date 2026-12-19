import type { Metadata } from 'next';
import { UserGuidePage } from '@/components/UserGuidePage';

export const metadata: Metadata = {
  title: 'Hướng dẫn sử dụng — KysoQR',
};

export default function UserGuideRoute() {
  return <UserGuidePage />;
}
