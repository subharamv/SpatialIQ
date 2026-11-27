// jsQR off the main thread (fallback when the browser has no native BarcodeDetector).
// Tries the frame as is (normal and inverted codes), then with stretched contrast, which rescues
// washed-out codes on bright screens and low-contrast prints.
import jsQR from 'jsqr';

type Req = { id: number; rgba: Uint8ClampedArray; w: number; h: number };

function stretchContrast(src: Uint8ClampedArray): Uint8ClampedArray {
  const hist = new Uint32Array(256);
  const n = src.length / 4;
  const lum = new Uint8Array(n);
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const l = (src[o] * 77 + src[o + 1] * 150 + src[o + 2] * 29) >> 8;
    lum[i] = l;
    hist[l]++;
  }
  let lo = 0;
  let hi = 255;
  for (let acc = 0; lo < 255 && (acc += hist[lo]) < n * 0.02; lo++);
  for (let acc = 0; hi > 0 && (acc += hist[hi]) < n * 0.02; hi--);
  const span = Math.max(16, hi - lo);
  const out = new Uint8ClampedArray(src.length);
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const v = ((lum[i] - lo) * 255) / span;
    out[o] = out[o + 1] = out[o + 2] = v;
    out[o + 3] = 255;
  }
  return out;
}

self.onmessage = (e: MessageEvent<Req>) => {
  const { id, rgba, w, h } = e.data;
  let code = jsQR(rgba, w, h, { inversionAttempts: 'attemptBoth' });
  if (!code) code = jsQR(stretchContrast(rgba), w, h, { inversionAttempts: 'attemptBoth' });
  const hit = code && {
    data: code.data,
    corners: [code.location.topLeftCorner, code.location.topRightCorner, code.location.bottomRightCorner, code.location.bottomLeftCorner],
  };
  (self as unknown as Worker).postMessage({ id, hits: hit ? [hit] : [] });
};
