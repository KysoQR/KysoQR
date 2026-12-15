import type { Metadata } from 'next';
import { PaymentReturnPage } from '@/components/vneid/PaymentReturnPage';

export const metadata: Metadata = {
  title: 'Kết quả thanh toán lượt ký VNeID — KysoQR',
  robots: { index: false, follow: false },
};

/** payOS `returnUrl` for VNeID credit orders (lib/vneid/routeSupport.ts). */
export default function VneidPaymentReturn() {
  return <PaymentReturnPage />;
}
