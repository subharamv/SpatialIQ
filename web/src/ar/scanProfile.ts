// Scan quality profiles. Photos feed the texture (bigger, less compressed = sharper), but every frame
// stays in the phone's memory until upload, so the frame limit is sized from the device's RAM.

export type ScanQuality = 'max' | 'balanced';

export interface DeviceInfo {
  /** navigator.deviceMemory (Chrome reports 0.25-8 GB, rounded). */
  memoryGb: number | null;
  cores: number | null;
  /** Browser storage quota still free (MB): a proxy for how full the phone is. */
  freeStorageMb: number | null;
}

export interface ScanProfile {
  quality: ScanQuality;
  photoMaxSide: number;
  jpegQuality: number;
  intervalMs: number;
  maxFrames: number;
  /** Estimated bytes per frame (photo + depth), KB. */
  frameKb: number;
  maxMinutes: number;
  tier: 'high' | 'medium' | 'low';
  why: string;
}

const DEPTH_KB = 115; // 160 x ~360 x 16-bit depth per frame
// JPEG size of camera photos, bytes per pixel, by quality (measured on scan frames).
const bytesPerPixel = (q: number) => (q >= 0.94 ? 0.5 : q >= 0.89 ? 0.33 : q >= 0.84 ? 0.27 : 0.22);

export async function detectDevice(): Promise<DeviceInfo> {
  const nav = navigator as Navigator & { deviceMemory?: number };
  let freeStorageMb: number | null = null;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.quota != null) freeStorageMb = Math.round((est.quota - (est.usage ?? 0)) / 1e6);
  } catch {
    /* not available: treat as unknown */
  }
  return { memoryGb: nav.deviceMemory ?? null, cores: navigator.hardwareConcurrency ?? null, freeStorageMb };
}

/** Device class from RAM, cores and free storage (unknown values count as medium). */
function tierOf(d: DeviceInfo): ScanProfile['tier'] {
  const mem = d.memoryGb ?? 4;
  const cores = d.cores ?? 6;
  const lowStorage = d.freeStorageMb != null && d.freeStorageMb < 600;
  if (mem >= 8 && cores >= 8 && !lowStorage) return 'high';
  if (mem >= 4 && cores >= 6 && !lowStorage) return 'medium';
  return 'low';
}

export function chooseProfile(quality: ScanQuality, d: DeviceInfo): ScanProfile {
  const tier = tierOf(d);
  const settings =
    quality === 'max'
      ? { photoMaxSide: 1920, jpegQuality: 0.95, intervalMs: 333 }
      : tier === 'high'
        ? { photoMaxSide: 1280, jpegQuality: 0.9, intervalMs: 333 }
        : tier === 'medium'
          ? { photoMaxSide: 1024, jpegQuality: 0.85, intervalMs: 333 }
          : { photoMaxSide: 960, jpegQuality: 0.8, intervalMs: 400 };
  // Portrait camera images are ~0.45 x as wide as tall.
  const photoKb = (settings.photoMaxSide * settings.photoMaxSide * 0.45 * bytesPerPixel(settings.jpegQuality)) / 1024;
  const frameKb = Math.round(photoKb + DEPTH_KB);
  // Memory budget for the recording: ~7 % of RAM (zipping at the end needs about as much again).
  const budgetMb = Math.min(700, Math.max(150, (d.memoryGb ?? 4) * 1024 * 0.07));
  const maxFrames = Math.max(200, Math.min(1500, Math.floor((budgetMb * 1024) / frameKb)));
  const maxMinutes = Math.round(((maxFrames * settings.intervalMs) / 60000) * 10) / 10;
  const why =
    quality === 'max'
      ? 'Largest photos at minimal compression: sharpest texture, shorter maximum scan.'
      : tier === 'high'
        ? 'This phone has plenty of memory and cores: sharp photos at full frame rate.'
        : tier === 'medium'
          ? 'Mid-range memory or cores: slightly smaller photos keep the scan smooth.'
          : 'Limited memory or storage: smaller photos and a lower frame rate so the scan stays stable.';
  return { quality, ...settings, maxFrames, frameKb, maxMinutes, tier, why };
}
