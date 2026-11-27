// Pose of a printed square QR code from its four image corners (planar PnP via homography).
//
// QR local frame: origin at the code centre, +X right, +Y up the printed code,
// +Z out of the surface towards the viewer. Units: metres.
// Camera frame (input/output of poseFromCorners): OpenCV, x right, y down, z forward.

export type Vec2 = { x: number; y: number };
export type Intrinsics = { fx: number; fy: number; cx: number; cy: number };
export type Pose = { R: number[]; t: [number, number, number] }; // R row-major 3x3

/** Corners in code order: top-left, top-right, bottom-right, bottom-left (pixels, top-left origin). */
export function qrModelCorners(size: number): [number, number][] {
  const h = size / 2;
  return [
    [-h, h],
    [h, h],
    [h, -h],
    [-h, -h],
  ];
}

/** Solve the 8x8 linear system for a homography mapping src -> dst (4 point pairs). Row-major 3x3, h33 = 1. */
export function homography(src: [number, number][], dst: [number, number][]): number[] {
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solve(A, b);
  return [...h, 1];
}

function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) throw new Error('Degenerate QR corners');
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: number[]) => Math.hypot(a[0], a[1], a[2]);
const scale = (a: number[], s: number) => a.map((v) => v * s);
const sub = (a: number[], b: number[]) => a.map((v, i) => v - b[i]);

export function poseFromCorners(corners: Vec2[], size: number, K: Intrinsics): Pose {
  const H = homography(
    qrModelCorners(size),
    corners.map((c) => [c.x, c.y] as [number, number]),
  );
  // M = K^-1 H, columns m1 m2 m3 = lambda * [r1 r2 t]
  const col = (j: number) => {
    const u = H[j];
    const v = H[3 + j];
    const w = H[6 + j];
    return [(u - K.cx * w) / K.fx, (v - K.cy * w) / K.fy, w];
  };
  let m1 = col(0);
  let m2 = col(1);
  let m3 = col(2);
  const lambda = 2 / (norm(m1) + norm(m2));
  m1 = scale(m1, lambda);
  m2 = scale(m2, lambda);
  m3 = scale(m3, lambda);
  if (m3[2] < 0) {
    m1 = scale(m1, -1);
    m2 = scale(m2, -1);
    m3 = scale(m3, -1);
  }
  // Orthonormalise (Gram-Schmidt, splitting the error between r1 and r2).
  const r1n = scale(m1, 1 / norm(m1));
  const r2p = sub(m2, scale(r1n, dot(r1n, m2)));
  const r2n = scale(r2p, 1 / norm(r2p));
  const r3 = cross(r1n, r2n);
  const R = [r1n[0], r2n[0], r3[0], r1n[1], r2n[1], r3[1], r1n[2], r2n[2], r3[2]];
  return { R, t: [m3[0], m3[1], m3[2]] };
}

/** Mean reprojection error in pixels of the four corners. */
export function reprojectionError(pose: Pose, corners: Vec2[], size: number, K: Intrinsics): number {
  const model = qrModelCorners(size);
  let sum = 0;
  model.forEach(([X, Y], i) => {
    const R = pose.R;
    const x = R[0] * X + R[1] * Y + pose.t[0];
    const y = R[3] * X + R[4] * Y + pose.t[1];
    const z = R[6] * X + R[7] * Y + pose.t[2];
    const u = K.fx * (x / z) + K.cx;
    const v = K.fy * (y / z) + K.cy;
    sum += Math.hypot(u - corners[i].x, v - corners[i].y);
  });
  return sum / 4;
}

/** Column-major 4x4 (three.js / WebXR order) of the QR pose in the WebXR camera frame (x right, y up, -z forward). */
export function poseToGlCameraMatrix(pose: Pose): number[] {
  const R = pose.R;
  // F = diag(1, -1, -1) converts OpenCV camera axes to WebXR camera axes.
  const r = [R[0], R[1], R[2], -R[3], -R[4], -R[5], -R[6], -R[7], -R[8]];
  const t = [pose.t[0], -pose.t[1], -pose.t[2]];
  return [r[0], r[3], r[6], 0, r[1], r[4], r[7], 0, r[2], r[5], r[8], 0, t[0], t[1], t[2], 1];
}

/** Intrinsics of the WebXR camera image from the view's projection matrix (column-major). */
export function intrinsicsFromProjection(p: Float32Array | number[], width: number, height: number): Intrinsics {
  return {
    fx: (p[0] * width) / 2,
    fy: (p[5] * height) / 2,
    cx: ((1 - p[8]) * width) / 2,
    cy: ((1 + p[9]) * height) / 2,
  };
}

/** The reported corner order first, then the other three starting corners, then the mirrored winding. */
export function cornerOrders<T>(c: T[]): T[][] {
  const out: T[][] = [];
  const rev = [c[0], c[3], c[2], c[1]];
  for (const base of [c, rev]) for (let k = 0; k < 4; k++) out.push([0, 1, 2, 3].map((i) => base[(i + k) % 4]));
  return out;
}
