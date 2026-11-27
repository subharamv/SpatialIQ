import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { placementFromMatrix, placementMatrix } from './placement';

describe('placement', () => {
  it('uses the server rotation order R = Ry(yaw) Rx(pitch) Rz(roll)', () => {
    const m = placementMatrix({ tx: 0, ty: 0, tz: 0, yaw: 90, pitch: 90, roll: 0 });
    const y = new THREE.Vector3(0, 1, 0).applyMatrix4(m);
    const z = new THREE.Vector3(0, 0, 1).applyMatrix4(m);
    expect(y.toArray().map((v) => Math.round(v))).toEqual([1, 0, 0]); // server test_placement_pitch_roll_order
    expect(z.toArray().map((v) => Math.round(v))).toEqual([0, -1, 0]);
  });

  it('round-trips through a matrix', () => {
    const p = { tx: 1.25, ty: -0.4, tz: 3, yaw: 120, pitch: -12.5, roll: 7 };
    expect(placementFromMatrix(placementMatrix(p))).toEqual(p);
  });
});
