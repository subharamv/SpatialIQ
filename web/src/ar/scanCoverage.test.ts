import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { ScanCoverage } from './scanCoverage';

const W = 160, H = 120;
const K = { fx: 130, fy: 130, cx: 80, cy: 60 };

function frame(depthMm: number, cameraToWorld: THREE.Matrix4) {
  return { depthMm: new Uint16Array(W * H).fill(depthMm), width: W, height: H, ...K, cameraToWorld };
}

/** Points are shown once two frames agree, so most checks look at the same view twice. */
function twice(c: ScanCoverage, f: ReturnType<typeof frame>) {
  const n = c.addFrame(f);
  c.addFrame(f);
  return n;
}

describe('ScanCoverage', () => {
  it('classifies a floor seen from above', () => {
    const c = new ScanCoverage();
    // Camera 1.5 m above the floor, looking straight down.
    const T = new THREE.Matrix4().makeRotationX(-Math.PI / 2).setPosition(0, 1.5, 0);
    const novelty = twice(c, frame(1500, T));
    const s = c.stats();
    // Samples are ~3.5 cm apart at 1.5 m, so several share each 8 cm point cell.
    expect(novelty).toBeGreaterThan(0.15);
    expect(s.floorM2).toBeGreaterThan(1);
    expect(s.wallsM2).toBe(0);
    expect(Math.abs(s.floorY)).toBeLessThan(0.05);
    // Same view again adds nothing new.
    expect(c.addFrame(frame(1500, T))).toBe(0);
  });

  it('shows nothing seen by only one frame (one-off depth noise)', () => {
    const c = new ScanCoverage();
    const T = new THREE.Matrix4().makeRotationX(-Math.PI / 2).setPosition(0, 1.5, 0);
    expect(c.addFrame(frame(1500, T))).toBeGreaterThan(0.15); // still counts as new area for the coach
    expect(c.stats().points).toBe(0);
    expect(c.stats().floorM2).toBe(0);
  });

  it('ignores depth beyond 3 m, where phone depth is mostly noise', () => {
    const c = new ScanCoverage();
    const T = new THREE.Matrix4().makeRotationX(-Math.PI / 2).setPosition(0, 4, 0);
    twice(c, frame(4000, T));
    expect(c.stats().points).toBe(0);
  });

  it('classifies a wall seen head-on', () => {
    const c = new ScanCoverage();
    const T = new THREE.Matrix4().setPosition(0, 1.4, 0); // looking down -z at a wall 2 m away
    twice(c, frame(2000, T));
    const s = c.stats();
    expect(s.wallsM2).toBeGreaterThan(1);
    expect(s.floorM2).toBe(0);
  });

  it('keeps drawing new points past the initial 200k buffer', () => {
    const c = new ScanCoverage();
    // Walk a large floor: each view from 2.9 m up sees a fresh ~3.5 x 2.6 m patch (~300 points at 8 cm).
    for (let k = 0; k < 720; k++) {
      const T = new THREE.Matrix4().makeRotationX(-Math.PI / 2).setPosition((k % 30) * 4, 2.9, Math.floor(k / 30) * 3);
      twice(c, frame(2900, T));
    }
    const s = c.stats();
    expect(s.points).toBeGreaterThan(200_000);
    expect(c.dropped).toBe(0);
    const geo = c.object.geometry;
    expect(geo.drawRange.count).toBe(s.points);
    expect((geo.getAttribute('position') as THREE.BufferAttribute).count).toBeGreaterThanOrEqual(s.points);
  });

  it('classifies a ceiling and exports points with classes', () => {
    const c = new ScanCoverage();
    const T = new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(0, 1.5, 0); // looking up
    twice(c, frame(1100, T)); // ceiling at 2.6 m
    expect(c.stats().ceilingM2).toBeGreaterThan(0.5);
    const pts = new Float32Array(c.export().buffer);
    expect(pts.length).toBe(c.stats().points * 4);
    expect(pts[1]).toBeCloseTo(2.6, 1);
    expect(pts[3]).toBe(2); // ceiling class
  });
});
