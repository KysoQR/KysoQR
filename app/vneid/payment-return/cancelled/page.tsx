import type { Metadata } from 'next';
import { PaymentReturnPage } from '@/components/vneid/PaymentReturnPage';

export const metadata: Metadata = {
  title: 'Đã huỷ thanh toán lượt ký VNeID — KysoQR',
  robots: { index: false, follow: false },
};

/** payOS `cancelUrl` for VNeID credit orders (lib/vneid/routeSupport.ts). */
export default function VneidPaymentCancelled() {
  return <PaymentReturnPage cancelled />;
}
