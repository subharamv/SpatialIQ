import * as THREE from 'three';
import type { Anchor, Poi } from '../api';
import type { P3 } from '../nav/navmesh';
// navGuide imports helpers from this file too; RouteGuide is only used at call time, so the cycle is safe.
import { RouteGuide } from '../ar/navGuide';

export const CATEGORY_COLORS: Record<string, string> = {
  room: '#2563eb',
  object: '#9333ea',
  exit: '#16a34a',
  stairs: '#ea580c',
  lift: '#0891b2',
  toilet: '#0d9488',
  info: '#ca8a04',
  other: '#64748b',
};

/** Text label as a camera-facing sprite. Height in metres. */
export function labelSprite(text: string, color = '#0f172a', height = 0.18): THREE.Sprite {
  const pad = 24;
  const font = 'bold 56px system-ui, sans-serif';
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d')!;
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(text).width) + pad * 2;
  c.width = w;
  c.height = 96;
  ctx.font = font;
  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  ctx.beginPath();
  ctx.roundRect(0, 0, w, 96, 28);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, pad, 50);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  sprite.scale.set((height * w) / 96, height, 1);
  sprite.renderOrder = 10;
  return sprite;
}

const CATEGORY_GLYPH: Record<string, string> = {
  room: 'R', object: 'O', exit: 'E', stairs: 'S', lift: 'L', toilet: 'WC', info: 'i', other: '•',
};
const pinTextures = new Map<string, THREE.CanvasTexture>();

/** Teardrop map pin in the category colour with a white centre and the category letter (cached). */
function pinTexture(color: string, glyph: string): THREE.CanvasTexture {
  const key = `${color}|${glyph}`;
  const hit = pinTextures.get(key);
  if (hit) return hit;
  const W = 128, H = 168;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d')!;
  const cx = W / 2, cy = 60, r = 50;
  // soft drop shadow
  ctx.shadowColor = 'rgba(0,0,0,0.35)';
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 4;
  ctx.beginPath();
  ctx.moveTo(cx, H - 6); // tip
  ctx.bezierCurveTo(cx - 14, H - 40, cx - r, cy + 32, cx - r, cy);
  ctx.arc(cx, cy, r, Math.PI, 0);
  ctx.bezierCurveTo(cx + r, cy + 32, cx + 14, H - 40, cx, H - 6);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.lineWidth = 6;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, 30, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.fillStyle = color;
  ctx.font = `700 ${glyph.length > 1 ? 26 : 34}px 'Geist Variable', system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(glyph, cx, cy + 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  pinTextures.set(key, tex);
  return tex;
}

/** POI pin: one camera-facing pin + name pill (group named "scalable"), a thin stem down to a small dot
 *  on the exact spot. screenSpace: constant size on screen (editor); otherwise sized in metres (AR).
 *  `height` is how far above the spot the pin floats (m); `size` the pin height (m, or screen fraction). */
export function poiPin(poi: Poi, opts: { screenSpace: boolean; height: number; size: number }): THREE.Group {
  const g = new THREE.Group();
  g.name = `poi:${poi.id}`;
  g.userData = { kind: 'poi', id: poi.id };
  const color = CATEGORY_COLORS[poi.category] ?? CATEGORY_COLORS.other;
  const attenuate = !opts.screenSpace;

  const head = new THREE.Group();
  head.name = 'scalable';
  head.position.y = opts.height;
  const pin = new THREE.Sprite(new THREE.SpriteMaterial({
    map: pinTexture(color, CATEGORY_GLYPH[poi.category] ?? '•'), depthTest: false, transparent: true, sizeAttenuation: attenuate,
  }));
  pin.center.set(0.5, 0); // the tip of the pin sits on the head's origin
  pin.scale.set(opts.size * (128 / 168), opts.size, 1);
  pin.renderOrder = 11;
  const label = labelSprite(poi.name, '#0f172a', opts.size * 0.34);
  (label.material as THREE.SpriteMaterial).sizeAttenuation = attenuate;
  label.center.set(0.5, 1); // the pill hangs just under the pin
  label.position.y = -opts.size * 0.06;
  label.renderOrder = 12;
  head.add(pin, label);

  // Stem and floor dot show where exactly the POI is.
  const stem = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0.01, 0), new THREE.Vector3(0, opts.height, 0)]),
    new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.8 }),
  );
  const dot = new THREE.Mesh(
    new THREE.CircleGeometry(0.06, 24).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide }),
  );
  dot.position.y = 0.012;
  const halo = new THREE.Mesh(
    new THREE.RingGeometry(0.075, 0.1, 32).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide }),
  );
  halo.position.y = 0.013;
  g.add(stem, dot, halo, head);
  g.position.set(poi.x, poi.y, poi.z);
  return g;
}

/** Editor POI marker: pin floating 0.7 m above the spot, constant size on screen. */
export function poiMarker(poi: Poi, _labelHeight = 0.18): THREE.Group {
  return poiPin(poi, { screenSpace: true, height: 0.7, size: 0.075 });
}

/** QR anchor marker: a square of the printed size with its +Z normal. */
export function anchorMarker(a: Anchor): THREE.Group {
  const g = new THREE.Group();
  g.name = `anchor:${a.id}`;
  g.userData = { kind: 'anchor', id: a.id };
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(a.size_m, a.size_m),
    new THREE.MeshBasicMaterial({ color: '#111827', side: THREE.DoubleSide }),
  );
  const inner = new THREE.Mesh(
    new THREE.PlaneGeometry(a.size_m * 0.55, a.size_m * 0.55),
    new THREE.MeshBasicMaterial({ color: '#f59e0b' }),
  );
  inner.position.z = 0.001;
  const arrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(), 0.3, 0xf59e0b);
  const label = labelSprite(`QR · ${a.label}`, '#b45309', 0.14);
  label.position.y = a.size_m / 2 + 0.15;
  g.add(plane, inner, arrow, label);
  g.position.set(a.x, a.y, a.z);
  g.quaternion.set(a.qx, a.qy, a.qz, a.qw);
  return g;
}

/** Orientation for a QR stuck on a surface with normal n: +Z = n, +Y = world up projected onto the surface. */
export function surfaceQuaternion(normal: THREE.Vector3): THREE.Quaternion {
  const z = normal.clone().normalize();
  let up = new THREE.Vector3(0, 1, 0);
  if (Math.abs(z.dot(up)) > 0.95) up = new THREE.Vector3(0, 0, -1); // code on a floor or ceiling
  const y = up.sub(z.clone().multiplyScalar(up.dot(z))).normalize();
  const x = new THREE.Vector3().crossVectors(y, z).normalize();
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
}

/** Flat ribbon along a path, slightly above the floor, with chevrons. */
/** Planned route for the 3D viewers: the same animated floor ribbon and destination beacon as in AR. */
export function pathRibbon(path: P3[]): THREE.Group {
  const guide = new RouteGuide().animateOnRender();
  guide.setPath(path);
  guide.object.name = 'route';
  return guide.object;
}

export function disposeObject(o: THREE.Object3D) {
  o.traverse((c) => {
    const m = c as THREE.Mesh;
    m.geometry?.dispose?.();
    const mat = m.material as THREE.Material | THREE.Material[] | undefined;
    (Array.isArray(mat) ? mat : mat ? [mat] : []).forEach((x) => {
      (x as THREE.MeshBasicMaterial).map?.dispose();
      x.dispose();
    });
  });
}
