import * as THREE from 'three';

// Live scan coverage: depth frames -> classified points (floor / wall / ceiling / other),
// a coverage grid for area totals, and a top-down mini-map.
//
// World frame: the AR session's local-floor space (metres, +Y up, ARCore's floor near y = 0).

export const enum SurfaceClass {
  Floor = 0,
  Wall = 1,
  Ceiling = 2,
  Other = 3,
}

export const CLASS_COLORS = ['#22c55e', '#3b82f6', '#a855f7', '#f59e0b'];
export const CLASS_NAMES = ['Floor', 'Walls', 'Ceiling', 'Furniture'];

const POINT_VOXEL = 0.08; // one displayed point per 8 cm cube (fewer, steadier points on the camera view)
const AREA_CELL = 0.1; // coverage cells for area totals
const INITIAL_POINTS = 200_000;
const MAX_POINTS = 1_600_000; // ~40 MB of buffers; a 5 cm grid over a large floor
const CLASS_RGB = CLASS_COLORS.map((h) => new THREE.Color(h).toArray() as [number, number, number]);
const STEP = 3; // sample every 3rd depth pixel
const MIN_RANGE = 0.3; // metres: phone depth is unreliable closer than this...
const MAX_RANGE = 3.0; // ...and its error grows with the square of distance beyond this (the server drops it too)
const EDGE = 0.06; // skip depth edges: neighbours differing by more than 6 % of the distance
const CONFIRM = 2; // a point is shown once this many frames have seen it (drops one-off depth noise)
const PENDING_MAX = 300_000;
const SPAN = 2; // neighbour distance for normals

export interface DepthFrame {
  depthMm: Uint16Array; // row-major, top-left origin
  width: number;
  height: number;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  /** Camera-to-world, WebXR convention (x right, y up, looking down -z). */
  cameraToWorld: THREE.Matrix4;
}

export interface CoverageStats {
  floorM2: number;
  wallsM2: number;
  ceilingM2: number;
  points: number;
  floorY: number;
}

const key3 = (x: number, y: number, z: number) => (x + 100000) * 4e10 + (y + 100000) * 2e5 + (z + 100000);
const key2 = (x: number, z: number) => (x + 100000) * 2e5 + (z + 100000);

export class ScanCoverage {
  readonly object: THREE.Points;
  private capacity = INITIAL_POINTS;
  private positions = new Float32Array(INITIAL_POINTS * 3);
  private colors = new Float32Array(INITIAL_POINTS * 3);
  private classes = new Uint8Array(INITIAL_POINTS);
  private count = 0;
  /** Points seen after the display buffer reached MAX_POINTS (still counted in the areas). */
  dropped = 0;
  private voxels = new Set<number>();
  /** Voxels seen fewer than CONFIRM times: frame id of the last sighting and the count so far. */
  private pending = new Map<number, { frame: number; n: number }>();
  private frameNo = 0;
  private floorCells = new Set<number>();
  private ceilingCells = new Set<number>();
  private wallCells = new Set<number>();
  private wallCells2d = new Set<number>();
  private floorSamples: number[] = [];
  floorY = 0;
  readonly trail: THREE.Vector3[] = [];
  heading = 0;

  constructor() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.colors, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4); // never frustum-culled
    const mat = new THREE.PointsMaterial({ size: 0.03, vertexColors: true, sizeAttenuation: true, transparent: true, opacity: 0.85, depthWrite: false });
    this.object = new THREE.Points(geo, mat);
    this.object.frustumCulled = false;
    this.object.renderOrder = 2;
  }

  /** Add one depth frame. Returns the share of the frame that was new (0..1), a "novelty" signal. */
  addFrame(f: DepthFrame): number {
    const { width: W, height: H, depthMm, cameraToWorld: T } = f;
    const camPos = new THREE.Vector3().setFromMatrixPosition(T);
    this.trail.push(camPos.clone());
    const fwd = new THREE.Vector3(0, 0, -1).transformDirection(T);
    this.heading = Math.atan2(-fwd.x, -fwd.z);
    const frameNo = ++this.frameNo;
    if (this.pending.size > PENDING_MAX) this.pending.clear(); // bounded memory on long scans

    // Back-project the grid to world points (NaN where depth is missing).
    const world = new Float32Array(W * H * 3).fill(NaN);
    const e = T.elements;
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const mm = depthMm[j * W + i];
        if (!mm) continue;
        const d = mm / 1000;
        const xc = ((i + 0.5 - f.cx) / f.fx) * d;
        const yc = -((j + 0.5 - f.cy) / f.fy) * d;
        const zc = -d;
        const o = (j * W + i) * 3;
        world[o] = e[0] * xc + e[4] * yc + e[8] * zc + e[12];
        world[o + 1] = e[1] * xc + e[5] * yc + e[9] * zc + e[13];
        world[o + 2] = e[2] * xc + e[6] * yc + e[10] * zc + e[14];
      }
    }

    let added = 0;
    let seen = 0;
    const firstNew = this.count;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), n = new THREE.Vector3(), p = new THREE.Vector3(), toCam = new THREE.Vector3();
    const at = (i: number, j: number, out: THREE.Vector3) => {
      const o = (j * W + i) * 3;
      return Number.isNaN(world[o]) ? null : out.set(world[o], world[o + 1], world[o + 2]);
    };
    const l = new THREE.Vector3(), r = new THREE.Vector3(), u = new THREE.Vector3(), dn = new THREE.Vector3();

    for (let j = SPAN; j < H - SPAN; j += STEP) {
      for (let i = SPAN; i < W - SPAN; i += STEP) {
        if (!at(i, j, p) || !at(i - SPAN, j, l) || !at(i + SPAN, j, r) || !at(i, j - SPAN, u) || !at(i, j + SPAN, dn)) continue;
        // Skip depth edges (object borders) where normals are meaningless.
        const dist = p.distanceTo(camPos);
        if (dist < MIN_RANGE || dist > MAX_RANGE) continue;
        if (Math.abs(l.distanceTo(camPos) - r.distanceTo(camPos)) > EDGE * dist) continue;
        if (Math.abs(u.distanceTo(camPos) - dn.distanceTo(camPos)) > EDGE * dist) continue;
        a.subVectors(r, l);
        b.subVectors(u, dn);
        n.crossVectors(a, b).normalize();
        if (n.dot(toCam.subVectors(camPos, p)) < 0) n.negate();
        seen++;

        const cls = this.classify(n.y, p.y);
        const k = key3(Math.floor(p.x / POINT_VOXEL), Math.floor(p.y / POINT_VOXEL), Math.floor(p.z / POINT_VOXEL));
        if (this.voxels.has(k)) continue;
        // Confirmation: count sightings in different frames before showing the point.
        const pend = this.pending.get(k);
        if (!pend) {
          added++; // new area for the novelty signal, even before it is confirmed
          if (CONFIRM > 1) {
            this.pending.set(k, { frame: frameNo, n: 1 });
            continue;
          }
        } else {
          if (pend.frame === frameNo) continue; // same frame: not an independent sighting
          pend.frame = frameNo;
          pend.n++;
          if (pend.n < CONFIRM) continue;
          this.pending.delete(k);
        }
        this.voxels.add(k);
        this.track(cls, p);
        if (this.count >= this.capacity && !this.grow()) {
          this.dropped++;
          continue;
        }
        const c = CLASS_RGB[cls];
        const o = this.count * 3;
        this.positions[o] = p.x;
        this.positions[o + 1] = p.y;
        this.positions[o + 2] = p.z;
        this.colors[o] = c[0];
        this.colors[o + 1] = c[1];
        this.colors[o + 2] = c[2];
        this.classes[this.count] = cls;
        this.count++;
      }
    }

    // Upload only the points added by this frame.
    const geo = this.object.geometry;
    geo.setDrawRange(0, this.count);
    const newCount = this.count - firstNew;
    if (newCount > 0) {
      for (const name of ['position', 'color']) {
        const attr = geo.getAttribute(name) as THREE.BufferAttribute;
        attr.clearUpdateRanges();
        attr.addUpdateRange(firstNew * 3, newCount * 3);
        attr.needsUpdate = true;
      }
    }
    return seen ? added / seen : 0;
  }

  /** Double the display buffers (up to MAX_POINTS). Returns false when full. */
  private grow(): boolean {
    if (this.capacity >= MAX_POINTS) return false;
    const cap = Math.min(MAX_POINTS, this.capacity * 2);
    const pos = new Float32Array(cap * 3);
    const col = new Float32Array(cap * 3);
    const cls = new Uint8Array(cap);
    pos.set(this.positions);
    col.set(this.colors);
    cls.set(this.classes);
    this.positions = pos;
    this.colors = col;
    this.classes = cls;
    this.capacity = cap;
    const geo = this.object.geometry;
    // New attribute objects: three.js creates fresh GPU buffers of the new size.
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage));
    return true;
  }

  private classify(ny: number, y: number): SurfaceClass {
    if (ny > 0.8) {
      if (y < this.floorY + 0.25) {
        // Refine the floor height from upward surfaces near the ARCore floor.
        if (Math.abs(y - this.floorY) < 0.4) {
          this.floorSamples.push(y);
          if (this.floorSamples.length > 2000) this.floorSamples.splice(0, 1000);
          if (this.floorSamples.length % 50 === 0) {
            const s = [...this.floorSamples].sort((x, z) => x - z);
            this.floorY = s[Math.floor(s.length * 0.3)];
          }
        }
        return SurfaceClass.Floor;
      }
      return SurfaceClass.Other; // tables, desks, shelves
    }
    if (ny < -0.8) return y > this.floorY + 1.8 ? SurfaceClass.Ceiling : SurfaceClass.Other;
    if (Math.abs(ny) < 0.35) return SurfaceClass.Wall;
    return SurfaceClass.Other;
  }

  private track(cls: SurfaceClass, p: THREE.Vector3) {
    const cx = Math.floor(p.x / AREA_CELL);
    const cz = Math.floor(p.z / AREA_CELL);
    if (cls === SurfaceClass.Floor) this.floorCells.add(key2(cx, cz));
    else if (cls === SurfaceClass.Ceiling) this.ceilingCells.add(key2(cx, cz));
    else if (cls === SurfaceClass.Wall) {
      this.wallCells.add(key3(cx, Math.floor(p.y / AREA_CELL), cz));
      this.wallCells2d.add(key2(cx, cz));
    }
  }

  stats(): CoverageStats {
    const cell = AREA_CELL * AREA_CELL;
    return {
      floorM2: this.floorCells.size * cell,
      wallsM2: this.wallCells.size * cell,
      ceilingM2: this.ceilingCells.size * cell,
      points: this.count,
      floorY: this.floorY,
    };
  }

  setVisible(v: boolean) {
    this.object.visible = v;
  }

  /** Classified points for upload: float32 [x, y, z, class] per point. */
  export(): Uint8Array {
    const out = new Float32Array(this.count * 4);
    for (let i = 0; i < this.count; i++) {
      out[i * 4] = this.positions[i * 3];
      out[i * 4 + 1] = this.positions[i * 3 + 1];
      out[i * 4 + 2] = this.positions[i * 3 + 2];
      out[i * 4 + 3] = this.classes[i];
    }
    return new Uint8Array(out.buffer);
  }

  /** Top-down mini-map: floor covered (green), walls (blue), path walked, current position. */
  drawMinimap(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(15,23,42,0.75)';
    ctx.fillRect(0, 0, W, H);

    const cells: [number, number][] = [];
    const decode = (k: number): [number, number] => [Math.floor(k / 2e5) - 100000, (k % 2e5) - 100000];
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const grow = (x: number, z: number) => {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    };
    this.floorCells.forEach((k) => {
      const c = decode(k);
      cells.push(c);
      grow(c[0] * AREA_CELL, c[1] * AREA_CELL);
    });
    this.wallCells2d.forEach((k) => {
      const c = decode(k);
      grow(c[0] * AREA_CELL, c[1] * AREA_CELL);
    });
    this.trail.forEach((t) => grow(t.x, t.z));
    if (!Number.isFinite(minX)) return;

    // Fit the map, keeping at least a 4 m window.
    const span = Math.max(maxX - minX, maxZ - minZ, 4) + 1;
    const s = (Math.min(W, H) - 12) / span;
    const ox = W / 2 - ((minX + maxX) / 2) * s;
    const oz = H / 2 - ((minZ + maxZ) / 2) * s;
    const px = (x: number) => ox + x * s;
    const pz = (z: number) => oz + z * s;
    const cellPx = Math.max(1.5, AREA_CELL * s);

    ctx.fillStyle = 'rgba(34,197,94,0.75)';
    cells.forEach(([cx, cz]) => ctx.fillRect(px(cx * AREA_CELL), pz(cz * AREA_CELL), cellPx, cellPx));
    ctx.fillStyle = '#60a5fa';
    this.wallCells2d.forEach((k) => {
      const [cx, cz] = decode(k);
      ctx.fillRect(px(cx * AREA_CELL), pz(cz * AREA_CELL), cellPx, cellPx);
    });

    if (this.trail.length > 1) {
      ctx.strokeStyle = 'rgba(255,255,255,0.8)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      this.trail.forEach((t, i) => (i ? ctx.lineTo(px(t.x), pz(t.z)) : ctx.moveTo(px(t.x), pz(t.z))));
      ctx.stroke();
      ctx.setLineDash([]);
      // Start marker: finishing near it helps the reconstruction close the loop.
      const s0 = this.trail[0];
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px(s0.x), pz(s0.z), 5, 0, Math.PI * 2);
      ctx.stroke();
    }
    const cur = this.trail[this.trail.length - 1];
    if (cur) {
      const x = px(cur.x), z = pz(cur.z);
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.moveTo(x - Math.sin(this.heading) * 9, z - Math.cos(this.heading) * 9);
      ctx.lineTo(x + Math.cos(this.heading) * 5, z - Math.sin(this.heading) * 5);
      ctx.lineTo(x - Math.cos(this.heading) * 5, z + Math.sin(this.heading) * 5);
      ctx.closePath();
      ctx.fill();
    }
  }

  dispose() {
    this.object.geometry.dispose();
    (this.object.material as THREE.Material).dispose();
  }
}
