import * as THREE from 'three';
import { fileUrl, type FloorPlan, type Poi } from '../api';
import type { P3 } from '../nav/navmesh';
import { disposeObject, labelSprite, poiPin } from '../three/common';

// AR route guidance in the map frame: a glowing floor ribbon with arrows flowing toward the
// destination, a light beacon at the destination, turn-by-turn instructions and a heading-up mini-map.

export type Maneuver = 'straight' | 'slight-left' | 'left' | 'sharp-left' | 'slight-right' | 'right' | 'sharp-right' | 'around' | 'arrive';

/** Where the route goes relative to where the phone points, right now. */
export type Cue = 'ahead' | 'slight-left' | 'slight-right' | 'left' | 'right' | 'behind-left' | 'behind-right';

export interface Guidance {
  maneuver: Maneuver;
  /** Metres until the maneuver (for 'arrive': until the destination). */
  inMeters: number;
  remaining: number;
  etaMin: number;
  /** Degrees to turn to face the route a little ahead (positive = to the right). Drives the HUD arrow. */
  offDeg?: number;
  cue?: Cue;
  /** Facing away from the route for a moment (set by the AR engine, with hysteresis). */
  wrongWay?: boolean;
}

const WALK_SPEED = 1.2; // m/s
const LOOK_AHEAD_M = 2.5;

/** Point `dist` metres along a path (the end if shorter). */
function pointAlong(path: P3[], dist: number): P3 {
  let left = dist;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const l = Math.hypot(b.x - a.x, b.z - a.z);
    if (l >= left && l > 1e-6) {
      const k = left / l;
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: a.z + (b.z - a.z) * k };
    }
    left -= l;
  }
  return path[path.length - 1];
}

/** Signed turn (degrees, + = right) from `heading` (radians, 0 = -z) to face the route LOOK_AHEAD_M ahead. */
export function offRoute(path: P3[], heading: number): number | null {
  if (path.length < 2) return null;
  const a = path[0];
  const b = pointAlong(path, LOOK_AHEAD_M);
  if (Math.hypot(b.x - a.x, b.z - a.z) < 0.3) return null;
  const target = Math.atan2(-(b.x - a.x), -(b.z - a.z));
  return -angleDiff(target, heading) * (180 / Math.PI); // heading decreases when turning right
}

export function cueFor(offDeg: number): Cue {
  const a = Math.abs(offDeg);
  const side = offDeg >= 0 ? 'right' : 'left';
  if (a < 20) return 'ahead';
  if (a < 50) return `slight-${side}` as Cue;
  if (a < 125) return side;
  return `behind-${side}` as Cue;
}
// The route as one continuous glowing floor ribbon (Google Live View / Multiset style), drawn by a
// shader: soft edges, a bright rim, arrows flowing toward the destination inside it, a light pulse
// running along it, and smooth fades near the user, at the destination and in the distance.
const CHEVRON_SPACING = 0.85; // metres between arrows
const CHEVRON_SPEED = 0.7; // m/s along the route
const WAVE_SPEED = 2.4; // highlight speed (m/s)
const WAVE_LENGTH = 6.0; // metres between highlights
const VISIBLE_M = 40; // beyond this the line is not drawn (it is on the minimap)
const RIBBON_WIDTH = 0.7;
const SAMPLE_M = 0.1; // smoothed line resolution
const CORNER_R = 0.42; // turns are rounded over this distance before and after the corner (a right angle cuts ~0.15 m)
const MORPH_MS = 450; // a re-planned route reshapes over this time
const EASE_S = 0.18; // time constant for the drawn start point and warning colour to follow their targets
const WARN = new THREE.Color('#f59e0b');
const NEAR = new THREE.Color('#38bdf8');
const FAR = new THREE.Color('#22c55e');

/** Turn-by-turn instruction from a route that starts at the user. Heading: radians, 0 = -z. */
export function guidance(path: P3[], heading: number): Guidance {
  const g = maneuverFor(path, heading);
  const off = offRoute(path, heading);
  return off == null ? g : { ...g, offDeg: Math.round(off), cue: cueFor(off) };
}

function maneuverFor(path: P3[], heading: number): Guidance {
  const remaining = lengthOf(path);
  const eta = remaining / WALK_SPEED / 60;
  if (path.length < 2) return { maneuver: 'arrive', inMeters: 0, remaining: 0, etaMin: 0 };
  // Facing away from the first leg: turn around first.
  const first = firstLeg(path);
  if (first) {
    const d = angleDiff(Math.atan2(-first.x, -first.z), heading);
    if (Math.abs(d) > (130 * Math.PI) / 180) return { maneuver: 'around', inMeters: 0, remaining, etaMin: eta };
  }
  let along = 0;
  for (let i = 1; i < path.length - 1; i++) {
    const a = { x: path[i].x - path[i - 1].x, z: path[i].z - path[i - 1].z };
    const b = { x: path[i + 1].x - path[i].x, z: path[i + 1].z - path[i].z };
    along += Math.hypot(a.x, a.z);
    const la = Math.hypot(a.x, a.z), lb = Math.hypot(b.x, b.z);
    if (la < 1e-3 || lb < 1e-3) continue;
    const turn = Math.acos(Math.max(-1, Math.min(1, (a.x * b.x + a.z * b.z) / (la * lb)))) * (180 / Math.PI);
    if (turn < 30) continue;
    const right = -a.z * b.x + a.x * b.z > 0; // b · right(a), where right(a) = (-a.z, a.x): right of -z is +x
    const side = right ? 'right' : 'left';
    const maneuver = (turn < 55 ? `slight-${side}` : turn > 140 ? `sharp-${side}` : side) as Maneuver;
    return { maneuver, inMeters: along, remaining, etaMin: eta };
  }
  return { maneuver: remaining < 8 ? 'arrive' : 'straight', inMeters: remaining, remaining, etaMin: eta };
}

function firstLeg(path: P3[]) {
  for (let i = 1; i < path.length; i++) {
    const v = { x: path[i].x - path[0].x, z: path[i].z - path[0].z };
    if (Math.hypot(v.x, v.z) > 0.6) return v;
  }
  return null;
}

const angleDiff = (a: number, b: number) => ((a - b + Math.PI * 3) % (Math.PI * 2)) - Math.PI;

function lengthOf(path: P3[]) {
  let d = 0;
  for (let i = 1; i < path.length; i++) d += Math.hypot(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z);
  return d;
}

/** Round every turn of a walking route into a curve, then resample it evenly. A corner is cut by at
 *  most CORNER_R * sqrt(2) / 4 for a right angle (about 0.15 m), inside the 0.25 m agent margin
 *  the navmesh keeps from walls. */
export function smoothRoute(path: THREE.Vector3[], step = SAMPLE_M): THREE.Vector3[] {
  if (path.length < 3) return resample(path, step);
  const out: THREE.Vector3[] = [path[0].clone()];
  for (let i = 1; i < path.length - 1; i++) {
    const p = path[i];
    const a = path[i - 1], b = path[i + 1];
    const r = Math.min(CORNER_R, p.distanceTo(a) / 2, p.distanceTo(b) / 2);
    if (r < 0.05) {
      out.push(p.clone());
      continue;
    }
    const p0 = p.clone().addScaledVector(a.clone().sub(p).normalize(), r); // enter the bend
    const p2 = p.clone().addScaledVector(b.clone().sub(p).normalize(), r); // leave it
    const n = 8;
    for (let k = 0; k <= n; k++) {
      const u = k / n; // quadratic Bezier with the corner as control point
      out.push(new THREE.Vector3()
        .addScaledVector(p0, (1 - u) * (1 - u))
        .addScaledVector(p, 2 * (1 - u) * u)
        .addScaledVector(p2, u * u));
    }
  }
  out.push(path[path.length - 1].clone());
  return resample(out, step);
}

/** Points every `step` metres along a polyline (keeps both ends). */
function resample(pts: THREE.Vector3[], step: number): THREE.Vector3[] {
  if (pts.length < 2) return pts.map((p) => p.clone());
  const out = [pts[0].clone()];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const len = a.distanceTo(b);
    let s = step - carry;
    while (s <= len) {
      out.push(a.clone().lerp(b, s / len));
      s += step;
    }
    carry = len - (s - step);
  }
  if (out[out.length - 1].distanceTo(pts[pts.length - 1]) > 1e-3) out.push(pts[pts.length - 1].clone());
  return out;
}

/** n points at equal fractions of a polyline's length (to morph one route into another). */
function atFractions(pts: THREE.Vector3[], n: number): THREE.Vector3[] {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + pts[i].distanceTo(pts[i - 1]));
  const total = cum[cum.length - 1] || 1;
  const out: THREE.Vector3[] = [];
  let j = 1;
  for (let k = 0; k < n; k++) {
    const s = (k / (n - 1)) * total;
    while (j < cum.length - 1 && cum[j] < s) j++;
    const seg = cum[j] - cum[j - 1] || 1;
    out.push(pts[j - 1].clone().lerp(pts[j], Math.min(1, (s - cum[j - 1]) / seg)));
  }
  return out;
}

const RIBBON_VERT = /* glsl */ `
attribute float aDist;
attribute float aSide;
varying float vDist;
varying float vSide;
void main() {
  vDist = aDist;
  vSide = aSide;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const RIBBON_FRAG = /* glsl */ `
uniform float uTime;
uniform float uStart;
uniform float uTotal;
uniform float uWarn;
uniform vec3 uNear;
uniform vec3 uFar;
uniform vec3 uWarnColor;
varying float vDist;
varying float vSide;
void main() {
  float d = vDist;
  float ax = abs(vSide);
  // Fade in just ahead of the user, out at the destination and out in the distance.
  float vis = smoothstep(uStart + 0.15, uStart + 1.4, d)
    * (1.0 - smoothstep(uTotal - 0.9, uTotal - 0.05, d))
    * (1.0 - smoothstep(uStart + VISIBLE_M * 0.6, uStart + VISIBLE_M, d));
  if (vis < 0.002) discard;
  vec3 base = mix(mix(uNear, uFar, clamp(d / max(uTotal, 0.001), 0.0, 1.0)), uWarnColor, uWarn);
  float aaX = fwidth(ax) * 1.5;
  // Soft translucent fill, strongest along the middle.
  float body = 1.0 - smoothstep(0.3, 1.0, ax);
  // Thin bright edge lines.
  float rim = smoothstep(0.70 - aaX, 0.76, ax) * (1.0 - smoothstep(0.84, 0.9 + aaX, ax));
  // Arrows: V shapes (tip toward the destination) flowing along the ribbon, anti-aliased.
  float s = (d - uTime * CHEVRON_SPEED) / CHEVRON_SPACING + ax * 0.32;
  float f = fract(s);
  float aa = fwidth(s) * 1.2;
  float chev = smoothstep(0.0, aa, f) * (1.0 - smoothstep(0.22, 0.22 + aa, f)) * (1.0 - smoothstep(0.5, 0.58, ax));
  // A pulse of light running toward the destination.
  float wave = pow(max(0.0, cos((d - uTime * WAVE_SPEED) / WAVE_LENGTH * 6.2831853)), 8.0);
  vec3 col = base * (0.9 + 0.5 * wave);
  col = mix(col, vec3(1.0), chev * (0.7 + 0.3 * wave));
  col = mix(col, mix(base, vec3(1.0), 0.5), rim);
  float a = 0.5 * body + 0.3 * wave * body + 0.95 * chev + 0.85 * rim;
  gl_FragColor = vec4(col, clamp(a, 0.0, 1.0) * vis);
  #include <colorspace_fragment>
}`;

const BEAM_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

/** Destination light beam: bright at the floor, fading upward, with bands rising through it. */
const BEAM_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
varying vec2 vUv;
void main() {
  float h = vUv.y;
  float band = pow(max(0.0, sin((h * 2.5 - uTime * 0.6) * 6.2831853)), 10.0) * (1.0 - h);
  float a = pow(1.0 - h, 1.8) * 0.45 + band * 0.35;
  gl_FragColor = vec4(mix(uColor, vec3(1.0), band * 0.6), a);
  #include <colorspace_fragment>
}`;

/** Soft round glow on the floor under the destination. */
const GLOW_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
varying vec2 vUv;
void main() {
  float r = length(vUv - 0.5) * 2.0;
  float a = (1.0 - smoothstep(0.0, 1.0, r)) * (0.45 + 0.15 * sin(uTime * 3.0));
  gl_FragColor = vec4(mix(vec3(1.0), uColor, smoothstep(0.0, 0.4, r)), a);
  #include <colorspace_fragment>
}`;

function shaderMaterial(vertexShader: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>) {
  return new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    defines: {
      VISIBLE_M: VISIBLE_M.toFixed(2),
      CHEVRON_SPACING: CHEVRON_SPACING.toFixed(2),
      CHEVRON_SPEED: CHEVRON_SPEED.toFixed(2),
      WAVE_SPEED: WAVE_SPEED.toFixed(2),
      WAVE_LENGTH: WAVE_LENGTH.toFixed(2),
    },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

export class RouteGuide {
  readonly object = new THREE.Group();
  private ribbon: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private beacon = new THREE.Group();
  private rings: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>[] = [];
  private beaconUniforms = { uTime: { value: 0 }, uColor: { value: FAR.clone() } };
  /** The line as drawn now (smoothed, possibly mid-morph) and its cumulative lengths. */
  private pts: THREE.Vector3[] = [];
  private cum: number[] = [];
  private morph: { from: THREE.Vector3[]; to: THREE.Vector3[]; start: number } | null = null;
  private warn = false;
  /** Drawn start point and warning mix, eased toward their targets so nothing snaps. */
  private shownStart = 0;
  private shownWarn = 0;
  private lastT = 0;

  /** Wrong way: the ribbon fades to amber so the floor itself says "not this way". */
  setWarning(on: boolean) {
    this.warn = on;
  }

  constructor() {
    this.ribbon = new THREE.Mesh(
      new THREE.BufferGeometry(),
      shaderMaterial(RIBBON_VERT, RIBBON_FRAG, {
        uTime: { value: 0 },
        uStart: { value: 0 },
        uTotal: { value: 0 },
        uWarn: { value: 0 },
        uNear: { value: NEAR.clone() },
        uFar: { value: FAR.clone() },
        uWarnColor: { value: WARN.clone() },
      }),
    );
    this.ribbon.renderOrder = 5;
    this.ribbon.frustumCulled = false;
    this.ribbon.visible = false;

    const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.24, 2.4, 32, 1, true), shaderMaterial(BEAM_VERT, BEAM_FRAG, this.beaconUniforms));
    beam.position.y = 1.2;
    const glow = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6).rotateX(-Math.PI / 2), shaderMaterial(BEAM_VERT, GLOW_FRAG, this.beaconUniforms));
    glow.position.y = 0.02;
    for (let i = 0; i < 2; i++) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.4, 0.46, 64).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: FAR, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }),
      );
      ring.position.y = 0.03;
      this.rings.push(ring);
    }
    this.beacon.add(glow, beam, ...this.rings);
    this.beacon.renderOrder = 6;
    this.beacon.visible = false;
    this.object.add(this.ribbon, this.beacon);
  }

  /** Metres along the current line where the user is (the ribbon is drawn from here on). */
  startAt = 0;

  /** New route (map frame, starting at the user). The line morphs from the old shape into the new one,
   *  so re-planning while walking bends it smoothly instead of jumping. Empty clears it. */
  setPath(path: P3[]) {
    const next = smoothRoute(path.map((p) => new THREE.Vector3(p.x, p.y + 0.03, p.z)));
    this.startAt = 0;
    this.shownStart = 0;
    this.beacon.visible = next.length > 1;
    if (next.length < 2) {
      this.morph = null;
      this.setLine([]);
      return;
    }
    this.beacon.position.copy(next[next.length - 1]).setY(next[next.length - 1].y - 0.03);
    if (this.pts.length > 1) {
      // Old line resampled to the new one's point count, matched by fraction of length, then blended.
      this.morph = { from: atFractions(this.pts, next.length), to: next, start: performance.now() };
    } else {
      this.morph = null;
      this.setLine(next);
    }
  }

  private setLine(pts: THREE.Vector3[]) {
    this.pts = pts;
    this.cum = [0];
    for (let i = 1; i < pts.length; i++) this.cum.push(this.cum[i - 1] + pts[i].distanceTo(pts[i - 1]));
    this.ribbon.geometry.dispose();
    this.ribbon.geometry = pts.length > 1 ? this.buildRibbon(RIBBON_WIDTH) : new THREE.BufferGeometry();
    this.ribbon.visible = pts.length > 1;
    this.ribbon.material.uniforms.uTotal.value = this.cum[this.cum.length - 1] ?? 0;
  }

  /** A flat strip along the line: two vertices per point, offset sideways along the averaged tangent so
   *  bends stay a constant width. Each vertex carries its distance along the route and its side (-1..1). */
  private buildRibbon(width: number) {
    const n = this.pts.length;
    const pos = new Float32Array(n * 6);
    const dist = new Float32Array(n * 2);
    const side = new Float32Array(n * 2);
    const idx: number[] = [];
    const up = new THREE.Vector3(0, 1, 0);
    const tan = new THREE.Vector3(), off = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      tan.subVectors(this.pts[Math.min(n - 1, i + 1)], this.pts[Math.max(0, i - 1)]).setY(0);
      if (tan.lengthSq() < 1e-10) tan.set(0, 0, 1);
      off.crossVectors(tan, up).normalize().multiplyScalar(width / 2);
      const p = this.pts[i];
      pos.set([p.x + off.x, p.y, p.z + off.z, p.x - off.x, p.y, p.z - off.z], i * 6);
      dist[i * 2] = dist[i * 2 + 1] = this.cum[i];
      side[i * 2] = 1;
      side[i * 2 + 1] = -1;
      if (i < n - 1) {
        const a = i * 2;
        idx.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aDist', new THREE.BufferAttribute(dist, 1));
    geo.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
    geo.setIndex(idx);
    return geo;
  }

  /** Animate: morph to a new route, arrows and light flowing toward the destination, the drawn start
   *  and warning colour easing to their targets, and the destination beacon pulsing (t in ms). */
  update(t: number) {
    const dt = this.lastT ? Math.min(0.1, (t - this.lastT) / 1000) : 0;
    this.lastT = t;
    if (this.morph) {
      const k = Math.min(1, (performance.now() - this.morph.start) / MORPH_MS);
      const e = k * k * (3 - 2 * k); // smoothstep
      const { from, to } = this.morph;
      this.setLine(to.map((p, i) => from[i].clone().lerp(p, e)));
      if (k >= 1) this.morph = null;
    }
    const ease = 1 - Math.exp(-dt / EASE_S);
    this.shownStart += (this.startAt - this.shownStart) * ease;
    this.shownWarn += ((this.warn ? 1 : 0) - this.shownWarn) * ease;
    const u = this.ribbon.material.uniforms;
    u.uTime.value = t / 1000;
    u.uStart.value = this.shownStart;
    u.uWarn.value = this.shownWarn;
    this.beaconUniforms.uTime.value = t / 1000;
    this.rings.forEach((ring, i) => {
      const k = (t / 1800 + i / this.rings.length) % 1;
      ring.scale.setScalar(0.6 + k * 1.4);
      ring.material.opacity = 0.8 * (1 - k) * Math.min(1, k * 6);
    });
  }

  /** For views without a frame hook of their own (the editor): animate whenever the ribbon is drawn. */
  animateOnRender() {
    this.ribbon.onBeforeRender = () => this.update(performance.now());
    return this;
  }

  dispose() {
    disposeObject(this.object);
  }
}

/** AR POI marker: beam from the floor, a pin at eye height, a label. `scalable` keeps them readable from afar. */
export function arPoiMarker(poi: Poi): THREE.Group {
  // Same pin as the editor, floating at eye height above the spot (scaled with distance by the engine).
  const g = poiPin(poi, { screenSpace: false, height: 1.45, size: 0.26 });
  const tags = (poi.tags ?? []).slice(0, 3);
  if (tags.length) {
    const sub = labelSprite(tags.join(" · "), "#334155", 0.06);
    sub.center.set(0.5, 1);
    sub.position.y = -0.26 * 0.06 - 0.1;
    g.getObjectByName("scalable")!.add(sub);
  }
  return g;
}

/** Heading-up circular mini-map: floor plan, route, destination and the user at the centre. */
export class NavMinimap {
  private img: HTMLImageElement | null = null;
  private plan: FloorPlan | null = null;

  load(mapId: string, plans: FloorPlan[], y: number) {
    const best = plans.reduce<FloorPlan | null>((b, p) => (!b || Math.abs(p.y - y) < Math.abs(b.y - y) ? p : b), null);
    if (!best || best === this.plan) return;
    this.plan = best;
    const i = new Image();
    i.onload = () => (this.img = i);
    i.src = fileUrl(mapId, best.file);
  }

  /** t (ms) animates the route: dashes flow toward the destination and the destination pulses. */
  draw(canvas: HTMLCanvasElement, user: P3 | null, heading: number, path: P3[], dest: P3 | null, viewRadius = 12, t = 0, warn = false) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    ctx.beginPath();
    ctx.arc(W / 2, H / 2, W / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = '#0b1026';
    ctx.fillRect(0, 0, W, H);
    if (user) {
      const s = W / 2 / viewRadius; // px per metre
      ctx.save();
      ctx.translate(W / 2, H / 2);
      ctx.rotate(heading); // heading up
      ctx.scale(s, s);
      ctx.translate(-user.x, -user.z);
      if (this.img && this.plan) {
        ctx.globalAlpha = 0.85;
        ctx.filter = 'invert(1) hue-rotate(180deg) brightness(0.9)';
        const r = this.plan.resolution;
        ctx.drawImage(this.img, this.plan.min_x, this.plan.min_z, this.plan.width * r, this.plan.height * r);
        ctx.filter = 'none';
        ctx.globalAlpha = 1;
      }
      if (path.length > 1) {
        const line = () => {
          ctx.beginPath();
          path.forEach((p, i) => (i ? ctx.lineTo(p.x, p.z) : ctx.moveTo(p.x, p.z)));
        };
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        // glow, then the route, then dashes flowing toward the destination (1.2 m/s, like walking)
        ctx.strokeStyle = warn ? 'rgba(245,158,11,0.35)' : 'rgba(56,189,248,0.3)';
        ctx.lineWidth = 1.1;
        line();
        ctx.stroke();
        ctx.strokeStyle = warn ? '#f59e0b' : '#38bdf8';
        ctx.lineWidth = 0.5;
        line();
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255,255,255,0.95)';
        ctx.lineWidth = 0.22;
        ctx.setLineDash([0.5, 0.9]);
        ctx.lineDashOffset = -((t / 1000) * 1.2) % 1.4;
        line();
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (dest) {
        const k = (t / 1400) % 1;
        ctx.strokeStyle = `rgba(34,197,94,${0.9 * (1 - k)})`;
        ctx.lineWidth = 0.15;
        ctx.beginPath();
        ctx.arc(dest.x, dest.z, 0.5 + k * 1.2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = '#22c55e';
        ctx.beginPath();
        ctx.arc(dest.x, dest.z, 0.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
      // user: view cone + dot
      const cx = W / 2, cy = H / 2;
      const cone = ctx.createRadialGradient(cx, cy, 0, cx, cy, W * 0.3);
      cone.addColorStop(0, 'rgba(56,189,248,0.55)');
      cone.addColorStop(1, 'rgba(56,189,248,0)');
      ctx.fillStyle = cone;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, W * 0.3, -Math.PI / 2 - 0.5, -Math.PI / 2 + 0.5);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(cx, cy, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#0ea5e9';
      ctx.beginPath();
      ctx.arc(cx, cy, 5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(W / 2, H / 2, W / 2 - 1, 0, Math.PI * 2);
    ctx.stroke();
  }
}

/** The one instruction to show (the HUD never shows two: the old "Turn around" banner and a separate
 *  "Turn right" cue were computed differently and could contradict each other).
 *  Facing away from the route wins (turn to face it); otherwise the next real turn, or straight on. */
export interface Instruction {
  kind: 'face' | 'turn' | 'straight' | 'arrive';
  text: string;
  sub?: string;
  /** Arrow rotation in degrees (0 = straight up the screen, + = clockwise/right). */
  arrowDeg: number;
  /** Metres to the turn (turn/arrive) when relevant. */
  meters?: number;
  severity: 'ok' | 'warn' | 'alert';
}

const FACE_DEG = 50; // turned further than this from the route: tell the user to face it first

export function instruction(g: Guidance): Instruction {
  const off = g.offDeg;
  if (g.wrongWay || (off != null && Math.abs(off) >= FACE_DEG)) {
    const o = off ?? 180;
    const right = o >= 0;
    const back = Math.abs(o) >= 125;
    return {
      kind: 'face',
      text: back ? 'Turn around' : right ? 'Turn right' : 'Turn left',
      sub: back ? `The route is behind you, turn to your ${right ? 'right' : 'left'}` : 'to face the route',
      arrowDeg: o,
      severity: g.wrongWay || back ? 'alert' : 'warn',
    };
  }
  if (g.maneuver === 'arrive') {
    return { kind: 'arrive', text: g.remaining < 2 ? 'You have arrived' : 'Destination ahead', meters: g.inMeters, arrowDeg: off ?? 0, severity: 'ok' };
  }
  const turns: Partial<Record<Maneuver, [string, number]>> = {
    'slight-left': ['Bear left', -40], left: ['Turn left', -90], 'sharp-left': ['Sharp left', -135],
    'slight-right': ['Bear right', 40], right: ['Turn right', 90], 'sharp-right': ['Sharp right', 135],
  };
  const t = turns[g.maneuver];
  if (t) return { kind: 'turn', text: t[0], meters: g.inMeters, arrowDeg: t[1], severity: 'ok' };
  // 'straight', or the first-leg 'around' (superseded by the facing check above).
  return { kind: 'straight', text: 'Continue straight', meters: g.maneuver === 'straight' ? g.inMeters : undefined, arrowDeg: off ?? 0, severity: 'ok' };
}
