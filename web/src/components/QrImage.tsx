import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

/** On-screen QR for opening a link on a phone (not for localization; print anchors for that). */
export function QrImage({ text, size = 160, className = '' }: { text: string; size?: number; className?: string }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    // Render at 2x for crisp edges on high-DPI screens.
    QRCode.toDataURL(text, { width: size * 2, margin: 1, color: { dark: '#0E0E11', light: '#FFFFFF' } }).then(setSrc);
  }, [text, size]);
  return src ? (
    <img className={`qr-img ${className}`} src={src} width={size} height={size} alt={text} />
  ) : (
    <span className={`qr-img qr-skel ${className}`} style={{ width: size, height: size }} aria-hidden="true" />
  );
}
