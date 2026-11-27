import * as THREE from 'three';
import { api, type VisualLocalizeResult } from '../api';
import { rgbaToJpeg } from './cameraReader';

// Live sync with the scan (SpatialIQ VPS): every so often one camera frame is matched on the server to the
// visual features recorded while the space was scanned (furniture, door frames, ceiling beams, signs...).
// A single frame can be fooled, so the phone compares the answers over a few seconds and only syncs when
// several frames agree. The agreement is the sync confidence shown in AR and used to gate POI placement.

const SEARCH_EVERY_MS = 650; // before the first sync: frames go one after another
const TRACK_EVERY_MS = 2500; // once synced: keep confirming (and correcting drift)
const STEADY_EVERY_MS = 6000; // synced and confident: drift is slow, so check less often (cooler phone)
const FAST_EVERY_MS = 700; // while placing a POI: keep confidence fresh
const WINDOW_MS = 4000; // frames compared with each other
const AGREE_M = 0.25;
const AGREE_DEG = 4;
const MIN_AGREEING = 3;

export type SyncState = 'off' | 'searching' | 'synced' | 'lost';

export interface SyncStatus {
  state: SyncState;
  /** 0..1: how much the recent frames agree (and how well each matched). */
  confidence: number;
  /** Frames in the window that agree with the current position. */
  agreeing: number;
  message: string;
}

type Sample = { T: THREE.Matrix4; conf: number; t: number; cam: THREE.Vector3 };

/** Where a transform puts a reference point, and its heading: what two fixes must agree on. */
function placeOf(T_ar_map: THREE.Matrix4, camAr: THREE.Vector3) {
  const inv = T_ar_map.clone().invert();
  const p = camAr.clone().applyMatrix4(inv);
  const fwd = new THREE.Vector3(0, 0, -1).transformDirection(inv);
  return { p, yaw: Math.atan2(fwd.x, fwd.z) };
}

function yawDiffDeg(a: number, b: number) {
  return Math.abs(THREE.MathUtils.radToDeg(Math.atan2(Math.sin(a - b), Math.cos(a - b))));
}

/** Frame-agreement logic (pure: unit-tested without a phone). */
export class SyncAggregator {
  samples: Sample[] = [];

  add(T_ar_map: THREE.Matrix4, conf: number, t: number, camAr: THREE.Vector3) {
    this.samples.push({ T: T_ar_map.clone(), conf, t, cam: camAr.clone() });
    this.samples = this.samples.filter((s) => t - s.t <= WINDOW_MS);
  }

  /** Samples agreeing with `ref` (judged at the latest camera position). */
  agreeingWith(ref: THREE.Matrix4): Sample[] {
    const last = this.samples[this.samples.length - 1];
    if (!last) return [];
    const r = placeOf(ref, last.cam);
    return this.samples.filter((s) => {
      const q = placeOf(s.T, last.cam);
      return q.p.distanceTo(r.p) < AGREE_M && yawDiffDeg(q.yaw, r.yaw) < AGREE_DEG;
    });
  }

  /** The biggest group of agreeing frames, averaged, with its confidence. */
  best(): { T: THREE.Matrix4; agreeing: number; confidence: number } | null {
    let group: Sample[] = [];
    for (const s of this.samples) {
      const g = this.agreeingWith(s.T);
      if (g.length > group.length || (g.length === group.length && sum(g) > sum(group))) group = g;
    }
    if (!group.length) return null;
    return { T: average(group), agreeing: group.length, confidence: confidenceOf(group) };
  }
}

const sum = (g: Sample[]) => g.reduce((a, s) => a + s.conf, 0);

/** Several agreeing frames, each matched well, give a confidence near 1. */
export function confidenceOf(group: { conf: number }[]): number {
  if (!group.length) return 0;
  const mean = group.reduce((a, s) => a + s.conf, 0) / group.length;
  const support = Math.min(1, group.length / MIN_AGREEING);
  return Math.round(Math.min(1, (0.35 + 0.65 * mean) * support) * 100) / 100;
}

/** Average transform: positions averaged, headings averaged on the circle (both are yaw-only). */
function average(group: Sample[]): THREE.Matrix4 {
  const p = new THREE.Vector3();
  let sx = 0;
  let sz = 0;
  for (const s of group) {
    p.add(new THREE.Vector3().setFromMatrixPosition(s.T));
    const q = new THREE.Quaternion().setFromRotationMatrix(s.T);
    const yaw = new THREE.Euler().setFromQuaternion(q, 'YXZ').y;
    sx += Math.sin(yaw);
    sz += Math.cos(yaw);
  }
  p.multiplyScalar(1 / group.length);
  return new THREE.Matrix4().makeRotationY(Math.atan2(sx, sz)).setPosition(p);
}

export class VisualLocalizer {
  private agg = new SyncAggregator();
  private busy = false;
  private last = 0;
  private synced: THREE.Matrix4 | null = null;
  private disagree = 0;
  fast = false;
  status: SyncStatus = { state: 'searching', confidence: 0, agreeing: 0, message: 'Matching the view with the scan…' };

  constructor(
    private mapId: string,
    /** A trusted position: T_ar_map (map -> AR), confidence 0..1, first = the first sync. */
    private onSync: (T_ar_map: THREE.Matrix4, confidence: number, first: boolean) => void,
    /** Before the first sync: a single frame's rough pose (even one too weak to trust), as a search hint. */
    private onCandidate?: (T_ar_map: THREE.Matrix4, camAr: THREE.Matrix4) => void,
  ) {}

  /** Whether a frame should be sent now (the caller then grabs the camera image and calls submit). */
  due(t: number): boolean {
    if (this.busy) return false;
    const every = this.fast
      ? FAST_EVERY_MS
      : this.synced
        ? this.status.confidence >= 0.6 ? STEADY_EVERY_MS : TRACK_EVERY_MS
        : SEARCH_EVERY_MS;
    return t - this.last >= every;
  }

  /** rgba: camera image (rows top-down) with K for it; camAr: WebXR camera-to-AR pose when it was taken. */
  submit(rgba: Uint8Array, w: number, h: number, K: { fx: number; fy: number; cx: number; cy: number }, camAr: THREE.Matrix4, t: number) {
    this.busy = true;
    this.last = t;
    const fd = new FormData();
    fd.append('intrinsics', JSON.stringify([K.fx, K.fy, K.cx, K.cy]));
    fd.append('camera', JSON.stringify(camAr.toArray()));
    rgbaToJpeg(rgba, w, h, 0.85)
      .then((jpg) => {
        fd.append('image', jpg, 'frame.jpg');
        return api.localizeVisual(this.mapId, fd);
      })
      .then((r) => this.handle(r, camAr, performance.now()))
      .catch(() => undefined)
      .finally(() => (this.busy = false));
  }

  private handle(r: VisualLocalizeResult, camAr: THREE.Matrix4, t: number) {
    const camPos = new THREE.Vector3().setFromMatrixPosition(camAr);
    if (!this.synced && r.T_map_ar && (r.ok || r.candidate)) this.onCandidate?.(new THREE.Matrix4().fromArray(r.T_map_ar).invert(), camAr);
    if (r.ok && r.T_map_ar) {
      const T_ar_map = new THREE.Matrix4().fromArray(r.T_map_ar).invert();
      this.agg.add(T_ar_map, r.confidence, t, camPos);
    } else {
      this.agg.samples = this.agg.samples.filter((s) => t - s.t <= WINDOW_MS);
    }
    const best = this.agg.best();

    if (!this.synced) {
      if (best && best.agreeing >= MIN_AGREEING) {
        this.synced = best.T;
        this.set('synced', best.confidence, best.agreeing, 'Synced with the scan');
        this.onSync(best.T, best.confidence, true);
      } else {
        const n = best?.agreeing ?? 0;
        this.set('searching', best ? best.confidence * 0.5 : 0, n,
          r.ok ? `Matching the view with the scan… ${n}/${MIN_AGREEING}` : (r.reason ?? 'Matching the view with the scan…'));
      }
      return;
    }

    // Synced: frames that agree with the current position keep confidence up; a steady group elsewhere
    // (the AR session drifted, or the first sync was wrong) moves the position after a few frames.
    const agreeing = this.agg.agreeingWith(this.synced);
    if (best && best.agreeing >= MIN_AGREEING && agreeing.length < best.agreeing) {
      if (++this.disagree >= 2) {
        this.synced = best.T;
        this.disagree = 0;
        this.set('synced', best.confidence, best.agreeing, 'Re-synced with the scan');
        this.onSync(best.T, best.confidence, false);
        return;
      }
    } else this.disagree = 0;
    if (agreeing.length) {
      const conf = confidenceOf(agreeing);
      this.synced = average(agreeing as Sample[]);
      this.set('synced', conf, agreeing.length, 'Synced with the scan');
      this.onSync(this.synced, conf, false);
    } else {
      // Nothing recent confirms the position: confidence decays instead of dropping at once.
      const conf = Math.max(0, Math.round((this.status.confidence - 0.1) * 100) / 100);
      this.set(conf > 0.2 ? 'synced' : 'lost', conf, 0, conf > 0.2 ? 'Synced with the scan (checking…)' : 'Lost the scan. Pan slowly across the room.');
      if (conf <= 0.2) this.synced = null;
    }
  }

  /** Another source (a QR code) placed the user exactly: track from there. */
  anchorTo(T_ar_map: THREE.Matrix4) {
    this.synced = T_ar_map.clone();
    this.agg.samples = [];
    this.set('synced', 1, 0, 'Synced');
  }

  private set(state: SyncState, confidence: number, agreeing: number, message: string) {
    this.status = { state, confidence, agreeing, message };
  }
}
