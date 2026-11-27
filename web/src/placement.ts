import * as THREE from 'three';

/** Map placement: rotate R = Ry(yaw) Rx(pitch) Rz(roll) (degrees, three.js Euler order 'YXZ'), then translate (metres).
 *  Mirrors server geometry.placement_matrix. */
export interface Placement {
  tx: number;
  ty: number;
  tz: number;
  yaw: number;
  pitch: number;
  roll: number;
}

export const PLACEMENT_KEYS = ['tx', 'ty', 'tz', 'yaw', 'pitch', 'roll'] as const;

export const IDENTITY_PLACEMENT: Placement = { tx: 0, ty: 0, tz: 0, yaw: 0, pitch: 0, roll: 0 };

const deg = THREE.MathUtils.degToRad;

export function placementMatrix(p: Placement): THREE.Matrix4 {
  const e = new THREE.Euler(deg(p.pitch ?? 0), deg(p.yaw ?? 0), deg(p.roll ?? 0), 'YXZ');
  return new THREE.Matrix4().makeRotationFromEuler(e).setPosition(p.tx, p.ty, p.tz);
}

/** Inverse of placementMatrix for a rigid transform (angles wrapped to -180..180, rounded to 0.01). */
export function placementFromMatrix(m: THREE.Matrix4): Placement {
  const pos = new THREE.Vector3();
  const q = new THREE.Quaternion();
  m.decompose(pos, q, new THREE.Vector3());
  const e = new THREE.Euler().setFromQuaternion(q, 'YXZ');
  const r = (v: number, step: number) => Math.round(v / step) * step;
  const a = (rad: number) => r(THREE.MathUtils.radToDeg(rad), 0.01) || 0;
  return { tx: r(pos.x, 0.001), ty: r(pos.y, 0.001), tz: r(pos.z, 0.001), yaw: a(e.y), pitch: a(e.x), roll: a(e.z) };
}

/** Transform taking the map as currently processed (placement `from`) to placement `to`. */
export function placementDelta(from: Placement, to: Placement): THREE.Matrix4 {
  return placementMatrix(to).multiply(placementMatrix(from).invert());
}

export function samePlacement(a: Placement, b: Placement): boolean {
  return PLACEMENT_KEYS.every((k) => Math.abs((a[k] ?? 0) - (b[k] ?? 0)) < 1e-6);
}
