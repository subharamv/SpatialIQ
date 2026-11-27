import * as THREE from 'three';
import { api, type GeoLocalizeResult } from '../api';

// Live geometric localization: the phone's depth points (AR session frame) are matched to the
// map mesh on the server. Before the first fix it runs a global search (optionally limited by a
// "you are about here, facing this way" hint); afterwards it tracks every couple of seconds from
// the current transform, which corrects drift while the user walks.

const SAMPLE_MS = 200;
const GRID_W = 40; // depth samples across the view per frame
const MIN_DEPTH = 0.4;
// Phone depth (depth-from-motion) is smoothed and its error grows with distance: beyond ~3 m it mostly adds
// wrong points. Nearby walls and furniture are what the map match needs.
const MAX_DEPTH = 3.2;
const GLOBAL_WINDOW_MS = 7000; // the user pans around before the first fix
const TRACK_WINDOW_MS = 4000;
const TRACK_EVERY_MS = 4000;
const GLOBAL_EVERY_MS = 2500;
const VOXEL = 0.05;
const MAX_SEND = 40_000;
/** A point is sent only if its 5 cm cell was seen in this many frames (fake points do not repeat). */
const CONFIRM_FRAMES = 2;
/** A visual-match guess is used as the search hint for this long. */
const AUTO_HINT_MS = 6000;

export interface GeoHint {
  x: number;
  z: number;
  radius: number;
  /** Direction the user faces on the floor plan (radians, 0 = -z, like FloorPlan2D's youHeading). */
  heading: number | null;
}

export type GeoState = 'off' | 'collecting' | 'matching' | 'tracking' | 'lost';

export interface GeoFix {
  T_ar_map: THREE.Matrix4;
  mode: 'global' | 'track';
  result: GeoLocalizeResult;
}

/** Heading (radians, 0 = -z) of a direction vector in a +Y-up frame. */
export const headingOf = (dir: THREE.Vector3) => Math.atan2(-dir.x, -dir.z);

export class GeoLocalizer {
  private frames: { pts: Float32Array; t: number }[] = [];
  private lastSample = 0;
  private lastRequest = 0;
  private busy = false;
  private trackFails = 0;
  private ambiguous: { T: THREE.Matrix4; t: number } | null = null;
  hint: GeoHint | null = null;
  /** Rough position from a visual match (not the user's): guides the global search for a few seconds. */
  private autoHint: { h: GeoHint; until: number } | null = null;
  state: GeoState = 'collecting';
  message = '';

  constructor(
    private mapId: string,
    private onFix: (fix: GeoFix) => void,
  ) {}

  setHint(h: GeoHint | null) {
    this.hint = h;
    this.ambiguous = null;
    this.lastRequest = 0;
    if (this.state !== 'tracking') this.state = 'collecting';
  }

  /** A rough position from another source (a weak visual match): search there first. */
  setAutoHint(h: GeoHint, now: number) {
    if (this.state === 'tracking') return;
    this.autoHint = { h, until: now + AUTO_HINT_MS };
    // Ask now rather than at the next slot: the hint is what makes a quick fix possible.
    if (!this.busy) this.lastRequest = Math.min(this.lastRequest, now - GLOBAL_EVERY_MS + 400);
  }

  /** Back-project a coarse grid of the depth image into the AR frame. */
  addDepth(depth: XRCPUDepthInformation, view: XRView, now: number) {
    // Tracking only needs the last few seconds of depth: sample less often then.
    if (now - this.lastSample < (this.state === 'tracking' ? SAMPLE_MS * 2 : SAMPLE_MS)) return;
    this.lastSample = now;
    const p = view.projectionMatrix;
    const T = new THREE.Matrix4().fromArray(view.transform.matrix);
    const e = T.elements;
    const gh = Math.round(GRID_W * 1.6);
    const out = new Float32Array(GRID_W * gh * 3);
    const grid = new Float32Array(GRID_W * gh);
    for (let j = 0; j < gh; j++) for (let i = 0; i < GRID_W; i++) grid[j * GRID_W + i] = depth.getDepthInMeters((i + 0.5) / GRID_W, (j + 0.5) / gh) || 0;
    let n = 0;
    for (let j = 1; j < gh - 1; j++) {
      for (let i = 1; i < GRID_W - 1; i++) {
        const u = (i + 0.5) / GRID_W;
        const v = (j + 0.5) / gh;
        const d = grid[j * GRID_W + i];
        if (!(d > MIN_DEPTH && d < MAX_DEPTH)) continue;
        // Depth edges (a chair against the far wall) get values in between that exist nowhere: skip them.
        const a = grid[j * GRID_W + i - 1], b = grid[j * GRID_W + i + 1], c = grid[(j - 1) * GRID_W + i], e2 = grid[(j + 1) * GRID_W + i];
        if (Math.max(a, b, c, e2) - Math.min(a, b, c, e2) > 0.06 + 0.05 * d) continue;
        // normalized view coords -> NDC -> camera ray (x right, y up, looking down -z)
        const xc = ((2 * u - 1 + p[8]) / p[0]) * d;
        const yc = ((1 - 2 * v + p[9]) / p[5]) * d;
        const zc = -d;
        out[n++] = e[0] * xc + e[4] * yc + e[8] * zc + e[12];
        out[n++] = e[1] * xc + e[5] * yc + e[9] * zc + e[13];
        out[n++] = e[2] * xc + e[6] * yc + e[10] * zc + e[14];
      }
    }
    this.frames.push({ pts: out.slice(0, n), t: now });
    this.frames = this.frames.filter((f) => now - f.t < GLOBAL_WINDOW_MS);
  }

  /** Called every frame. `T_ar_map` is the current fix (null before the first one); `camAr` is the camera pose. */
  tick(now: number, T_ar_map: THREE.Matrix4 | null, camAr: THREE.Matrix4) {
    if (this.busy) return;
    const tracking = !!T_ar_map && this.state !== 'lost';
    if (now - this.lastRequest < (tracking ? TRACK_EVERY_MS : GLOBAL_EVERY_MS)) return;
    const pts = this.collect(now, tracking ? TRACK_WINDOW_MS : GLOBAL_WINDOW_MS);
    if (pts.length / 3 < (tracking ? 800 : 2500)) {
      if (!tracking) this.message = 'Point at walls and furniture 1–3 m away and pan slowly';
      return;
    }
    this.lastRequest = now;
    const fd = new FormData();
    fd.append('points', new Blob([pts.buffer as ArrayBuffer]), 'points.bin');
    const user = new THREE.Vector3().setFromMatrixPosition(camAr);
    if (tracking) {
      fd.append('init', JSON.stringify(T_ar_map!.clone().invert().toArray()));
    } else {
      if (this.autoHint && now > this.autoHint.until) this.autoHint = null;
      const h = this.hint ?? this.lostHint(T_ar_map, camAr) ?? this.autoHint?.h ?? null;
      if (h) {
        fd.append('near', JSON.stringify([h.x, h.z, h.radius, user.x, user.z]));
        if (h.heading != null) {
          const arHeading = headingOf(new THREE.Vector3(0, 0, -1).transformDirection(camAr));
          fd.append('yaw', JSON.stringify([THREE.MathUtils.radToDeg(h.heading - arHeading), 35]));
        }
      }
      this.state = 'matching';
      this.message = 'Matching your surroundings to the map…';
    }
    this.busy = true;
    api
      .localizeGeometry(this.mapId, fd)
      .then((r) => this.handle(r, tracking, camAr))
      .catch((e) => {
        this.message = `Auto-locate error: ${(e as Error).message}`;
      })
      .finally(() => {
        this.busy = false;
      });
  }

  private handle(r: GeoLocalizeResult, tracking: boolean, camAr: THREE.Matrix4) {
    if (!r.T_map_ar || !r.ok) {
      if (tracking) {
        this.trackFails++;
        if (this.trackFails >= 3) {
          this.state = 'lost';
          this.message = 'Re-matching to the map…';
        }
      } else {
        this.state = 'collecting';
        this.message = r.reason ?? 'No match yet: keep panning slowly';
      }
      return;
    }
    const T_ar_map = new THREE.Matrix4().fromArray(r.T_map_ar).invert();
    if (tracking) {
      this.trackFails = 0;
      this.onFix({ T_ar_map, mode: 'track', result: r });
      return;
    }
    // Global: an ambiguous match (look-alike rooms) needs a second, consistent one.
    const now = performance.now();
    if (r.ambiguous) {
      const prev = this.ambiguous;
      this.ambiguous = { T: T_ar_map, t: now };
      if (!prev || now - prev.t > 15000 || !agrees(prev.T, T_ar_map, camAr)) {
        this.state = 'collecting';
        this.message = 'Almost there: keep panning to confirm your position';
        return;
      }
    }
    this.ambiguous = null;
    this.trackFails = 0;
    this.state = 'tracking';
    this.hint = null;
    this.onFix({ T_ar_map, mode: 'global', result: r });
  }

  /** After losing track, search near the last known position and heading. */
  private lostHint(T_ar_map: THREE.Matrix4 | null, camAr: THREE.Matrix4): GeoHint | null {
    if (!T_ar_map) return null;
    const camMap = T_ar_map.clone().invert().multiply(camAr);
    const p = new THREE.Vector3().setFromMatrixPosition(camMap);
    return { x: p.x, z: p.z, radius: 3, heading: headingOf(new THREE.Vector3(0, 0, -1).transformDirection(camMap)) };
  }

  /** What a global search would be sent now (AR frame): saved with live snaps for offline tests. */
  cloud(now: number): Float32Array {
    return this.collect(now, GLOBAL_WINDOW_MS);
  }

  /** Points from the last `windowMs` on a 5 cm grid, keeping cells seen in CONFIRM_FRAMES frames. */
  private collect(now: number, windowMs: number): Float32Array {
    const frames = this.frames.filter((f) => now - f.t <= windowMs);
    return confirmedPoints(frames.map((f) => f.pts), CONFIRM_FRAMES, MAX_SEND);
  }
}

const cellKey = (x: number, y: number, z: number) =>
  (Math.floor(x / VOXEL) * 73856093) ^ (Math.floor(y / VOXEL) * 19349663) ^ (Math.floor(z / VOXEL) * 83492791);

/** One point per 5 cm cell, only for cells hit in at least `confirm` different frames: a stray reading
 *  (reflection, a person walking by, a depth-edge artefact) rarely lands in the same cell twice. With too few
 *  frames for that (the first second) every cell counts. Newest frames first. */
export function confirmedPoints(frames: Float32Array[], confirm: number, max: number): Float32Array {
  const hits = new Map<number, { n: number; last: number; x: number; y: number; z: number }>();
  for (let f = frames.length - 1; f >= 0; f--) {
    const pts = frames[f];
    for (let i = 0; i < pts.length; i += 3) {
      const k = cellKey(pts[i], pts[i + 1], pts[i + 2]);
      const c = hits.get(k);
      if (!c) hits.set(k, { n: 1, last: f, x: pts[i], y: pts[i + 1], z: pts[i + 2] });
      else if (c.last !== f) {
        c.n++;
        c.last = f;
      }
    }
  }
  const need = frames.length >= confirm ? confirm : 1;
  const out: number[] = [];
  for (const c of hits.values()) {
    if (c.n < need) continue;
    out.push(c.x, c.y, c.z);
    if (out.length / 3 >= max) break;
  }
  return new Float32Array(out);
}

/** Two AR->map fixes agree where the user stands (0.5 m, 10 deg). */
function agrees(a: THREE.Matrix4, b: THREE.Matrix4, camAr: THREE.Matrix4): boolean {
  const ua = a.clone().invert().multiply(camAr);
  const ub = b.clone().invert().multiply(camAr);
  const pa = new THREE.Vector3().setFromMatrixPosition(ua);
  const pb = new THREE.Vector3().setFromMatrixPosition(ub);
  const ha = headingOf(new THREE.Vector3(0, 0, -1).transformDirection(ua));
  const hb = headingOf(new THREE.Vector3(0, 0, -1).transformDirection(ub));
  const dh = Math.abs(((ha - hb + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
  return pa.distanceTo(pb) < 0.5 && dh < THREE.MathUtils.degToRad(10);
}
