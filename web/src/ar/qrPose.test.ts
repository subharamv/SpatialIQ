import { describe, expect, it } from 'vitest';
import { Matrix4, Vector3 } from 'three';
import { cornerOrders, intrinsicsFromProjection, poseFromCorners, poseToGlCameraMatrix, qrModelCorners, reprojectionError } from './qrPose';

const K = { fx: 900, fy: 900, cx: 480, cy: 640 };

function project(R: number[], t: number[], size: number) {
  return qrModelCorners(size).map(([X, Y]) => {
    const x = R[0] * X + R[1] * Y + t[0];
    const y = R[3] * X + R[4] * Y + t[1];
    const z = R[6] * X + R[7] * Y + t[2];
    return { x: K.fx * (x / z) + K.cx, y: K.fy * (y / z) + K.cy };
  });
}

function rotX(a: number) {
  const c = Math.cos(a), s = Math.sin(a);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}
function mul(A: number[], B: number[]) {
  const C = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[i * 3 + j] += A[i * 3 + k] * B[k * 3 + j];
  return C;
}

describe('poseFromCorners', () => {
  it('recovers an upright code facing the camera', () => {
    // Facing the camera: QR +Y (up) -> camera -y, QR +Z (towards viewer) -> camera -z.
    const R = [1, 0, 0, 0, -1, 0, 0, 0, -1];
    const t = [0.1, -0.05, 1.5];
    const corners = project(R, t, 0.2);
    const pose = poseFromCorners(corners, 0.2, K);
    pose.t.forEach((v, i) => expect(v).toBeCloseTo(t[i], 4));
    pose.R.forEach((v, i) => expect(v).toBeCloseTo(R[i], 4));
    expect(reprojectionError(pose, corners, 0.2, K)).toBeLessThan(1e-6);
  });

  it('recovers an oblique view', () => {
    const R = mul([1, 0, 0, 0, -1, 0, 0, 0, -1], rotX(0.6));
    const t = [-0.2, 0.3, 2.2];
    const pose = poseFromCorners(project(R, t, 0.2), 0.2, K);
    pose.t.forEach((v, i) => expect(v).toBeCloseTo(t[i], 3));
    pose.R.forEach((v, i) => expect(v).toBeCloseTo(R[i], 3));
  });

  it('puts the code in front of a WebXR camera', () => {
    const R = [1, 0, 0, 0, -1, 0, 0, 0, -1];
    const pose = poseFromCorners(project(R, [0, 0, 1.5], 0.2), 0.2, K);
    const m = new Matrix4().fromArray(poseToGlCameraMatrix(pose));
    const centre = new Vector3().setFromMatrixPosition(m);
    expect(centre.z).toBeCloseTo(-1.5, 4); // WebXR cameras look down -z
    const normal = new Vector3(0, 0, 1).transformDirection(m);
    expect(normal.z).toBeCloseTo(1, 4); // code faces the camera
    const up = new Vector3(0, 1, 0).transformDirection(m);
    expect(up.y).toBeCloseTo(1, 4); // printed "up" is screen up
  });
});

describe('corner order from other detectors', () => {
  it('finds the upright reading when the corner list starts at another corner', () => {
    const R = [1, 0, 0, 0, -1, 0, 0, 0, -1];
    const c = project(R, [0.05, 0, 1.2], 0.2);
    const shifted = [c[1], c[2], c[3], c[0]]; // e.g. native detector starting at top-right
    const upright = cornerOrders(shifted).find((cs) => {
      const pose = poseFromCorners(cs, 0.2, K);
      if (reprojectionError(pose, cs, 0.2, K) > 4) return false;
      const up = new Vector3(0, 1, 0).transformDirection(new Matrix4().fromArray(poseToGlCameraMatrix(pose)));
      return up.y > 0.95;
    });
    expect(upright).toEqual(c);
  });
});

describe('intrinsicsFromProjection', () => {
  it('matches a symmetric frustum', () => {
    const w = 960, h = 1280, f = 900;
    const p = new Array(16).fill(0);
    p[0] = (2 * f) / w;
    p[5] = (2 * f) / h;
    const k = intrinsicsFromProjection(p, w, h);
    expect(k.fx).toBeCloseTo(f);
    expect(k.cx).toBeCloseTo(w / 2);
    expect(k.cy).toBeCloseTo(h / 2);
  });
});
