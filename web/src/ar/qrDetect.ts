/** QR detection that never blocks the camera loop.
 *  Uses the browser's native BarcodeDetector when it exists (Chrome on Android: fast, reads glare,
 *  inverted and low-contrast codes, e.g. on screens); otherwise jsQR in a Web Worker. */

export type QrPoint = { x: number; y: number };
/** corners: top-left, top-right, bottom-right, bottom-left of the code itself (pixels). */
export type QrHit = { data: string; corners: QrPoint[] };

type NativeDetector = { detect: (src: ImageBitmapSource) => Promise<{ rawValue: string; cornerPoints: QrPoint[] }[]> };
type NativeCtor = { new (o: { formats: string[] }): NativeDetector; getSupportedFormats?: () => Promise<string[]> };

let nativeReady: Promise<NativeDetector | null> | null = null;

function native(): Promise<NativeDetector | null> {
  nativeReady ??= (async () => {
    const Ctor = (globalThis as { BarcodeDetector?: NativeCtor }).BarcodeDetector;
    if (!Ctor) return null;
    try {
      const formats = (await Ctor.getSupportedFormats?.()) ?? ['qr_code'];
      return formats.includes('qr_code') ? new Ctor({ formats: ['qr_code'] }) : null;
    } catch {
      return null;
    }
  })();
  return nativeReady;
}

export class QrDetector {
  private worker: Worker | null = null;
  private seq = 0;
  private waiting = new Map<number, (hits: QrHit[]) => void>();
  private canvas: HTMLCanvasElement | null = null;
  /** True once the native detector is known to be available. */
  nativeAvailable: boolean | null = null;

  constructor() {
    native().then((d) => (this.nativeAvailable = !!d));
  }

  /** Decode an RGBA frame (rows top-down). The buffer is copied, so the caller may reuse it. */
  async detectRgba(rgba: Uint8Array, w: number, h: number): Promise<QrHit[]> {
    const pixels = new Uint8ClampedArray(rgba); // copy: camera read-back buffers are reused
    const det = await native();
    if (det) {
      try {
        return toHits(await det.detect(new ImageData(pixels, w, h)));
      } catch {
        /* fall through to jsQR */
      }
    }
    return this.viaWorker(pixels, w, h);
  }

  /** Decode straight from a <video> (standalone scanner). */
  async detectVideo(video: HTMLVideoElement, maxSide = 960): Promise<QrHit[]> {
    const det = await native();
    if (det) {
      try {
        return toHits(await det.detect(video));
      } catch {
        /* fall through */
      }
    }
    const s = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
    const w = Math.round(video.videoWidth * s);
    const h = Math.round(video.videoHeight * s);
    if (!w || !h) return [];
    this.canvas ??= document.createElement('canvas');
    this.canvas.width = w;
    this.canvas.height = h;
    const ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(video, 0, 0, w, h);
    const hits = await this.viaWorker(ctx.getImageData(0, 0, w, h).data, w, h);
    return hits.map((x) => ({ ...x, corners: x.corners.map((c) => ({ x: c.x / s, y: c.y / s })) }));
  }

  private viaWorker(rgba: Uint8ClampedArray, w: number, h: number): Promise<QrHit[]> {
    if (!this.worker) {
      this.worker = new Worker(new URL('./qrWorker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<{ id: number; hits: QrHit[] }>) => {
        this.waiting.get(e.data.id)?.(e.data.hits);
        this.waiting.delete(e.data.id);
      };
    }
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.worker!.postMessage({ id, rgba, w, h }, [rgba.buffer]);
    });
  }

  dispose() {
    this.worker?.terminate();
    this.worker = null;
    this.waiting.forEach((r) => r([]));
    this.waiting.clear();
  }
}

function toHits(found: { rawValue: string; cornerPoints: QrPoint[] }[]): QrHit[] {
  return found.filter((b) => b.cornerPoints?.length === 4).map((b) => ({ data: b.rawValue, corners: b.cornerPoints.map((p) => ({ x: p.x, y: p.y })) }));
}
