import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { confidenceOf, SyncAggregator } from './visualLocalizer';

const fix = (x: number, z: number, yawDeg: number) =>
  new THREE.Matrix4().makeRotationY(THREE.MathUtils.degToRad(yawDeg)).setPosition(x, 0, z);
const cam = new THREE.Vector3(0, 1.4, 0);

describe('SyncAggregator', () => {
  it('trusts the position several frames agree on, not a lone outlier', () => {
    const a = new SyncAggregator();
    a.add(fix(1, 2, 30), 0.6, 0, cam);
    a.add(fix(4, -3, 120), 0.9, 300, cam); // a look-alike elsewhere, matched well once
    a.add(fix(1.05, 2.02, 31), 0.5, 600, cam);
    a.add(fix(0.98, 1.97, 29.5), 0.7, 900, cam);
    const best = a.best()!;
    expect(best.agreeing).toBe(3);
    const p = new THREE.Vector3().setFromMatrixPosition(best.T);
    expect(p.distanceTo(new THREE.Vector3(1.01, 0, 2))).toBeLessThan(0.05);
  });

  it('forgets frames older than the window', () => {
    const a = new SyncAggregator();
    a.add(fix(1, 2, 30), 0.8, 0, cam);
    a.add(fix(1, 2, 30), 0.8, 5000, cam);
    expect(a.samples.length).toBe(1);
  });
});

describe('confidenceOf', () => {
  it('needs several good frames for high confidence', () => {
    expect(confidenceOf([{ conf: 0.9 }])).toBeLessThan(0.5);
    expect(confidenceOf([{ conf: 0.9 }, { conf: 0.8 }, { conf: 0.85 }])).toBeGreaterThan(0.85);
    expect(confidenceOf([])).toBe(0);
  });
});
