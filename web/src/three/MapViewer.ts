import * as THREE from 'three';
import { createGltfLoader } from './gltfLoader';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { DropInViewer, SceneFormat } from '@mkkellogg/gaussian-splats-3d';
import type { Ad, Anchor, NavEdit, Poi, Presence } from '../api';
import type { P3 } from '../nav/navmesh';
import { adKey, adPanel, type AdPanel } from './adPanel';
import { quadMatrix3d } from './quadTransform';
import type { DetectedObject } from '../api';
import { Walker, type WalkCamera, type WalkerAvatar, type WalkState } from './walker';
import { anchorMarker, disposeObject, labelSprite, pathRibbon, poiMarker } from './common';

export type PickHit = { point: THREE.Vector3; normal: THREE.Vector3 };
export type MarkerHit = { kind: 'poi' | 'anchor' | 'route' | 'ad'; id: string };
export type RouteLine = { id: string; points: P3[] };
/** Axis-aligned box that keeps only what is inside it (map frame, metres). */
export type ClipBox = { min: [number, number, number]; max: [number, number, number] };
/** What the move/rotate gizmo drives: the whole map (preview of its placement) or a scan being merged. */
export type GizmoTarget = { kind: 'map' } | { kind: 'overlay'; id: string } | { kind: 'splat' };
export type SplatFormat = 'ply' | 'splat' | 'spz' | 'ksplat';
const SPLAT_FORMATS: Record<SplatFormat, number> = { splat: SceneFormat.Splat, ksplat: SceneFormat.KSplat, ply: SceneFormat.Ply, spz: SceneFormat.Spz };
export type GizmoMode = 'translate' | 'rotate';
export type BrushMode = NavEdit['mode'];
/** keep: everything outside the box is chopped off; remove: what is inside the box is cut out. */
export type ChopMode = 'keep' | 'remove';
const AXIS_COLORS = ['#ef4444', '#22c55e', '#3b82f6'];

const OFF = 1e6;

/** X-ray: surfaces fade by how directly they face the camera, so walls read as outlines and you see through them. */
function xrayMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { color: { value: new THREE.Color('#38bdf8') }, opacity: { value: 0.9 } },
    vertexShader: /* glsl */ `
      #include <common>
      #include <clipping_planes_pars_vertex>
      varying vec3 vN;
      varying vec3 vV;
      void main() {
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vV = normalize(-mvPosition.xyz);
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }`,
    fragmentShader: /* glsl */ `
      #include <common>
      #include <clipping_planes_pars_fragment>
      uniform vec3 color;
      uniform float opacity;
      varying vec3 vN;
      varying vec3 vV;
      void main() {
        #include <clipping_planes_fragment>
        float rim = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.5);
        gl_FragColor = vec4(color, opacity * (0.06 + 0.94 * rim));
      }`,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    clipping: true,
  });
}

/** Triangles of a brush stroke on the plane at height y: a disc per point plus a band between points.
 *  Same shape the server adds to the navmesh input (pipeline/run.py _brush_shape). */
export function brushGeometry(points: [number, number][], radius: number, y: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const seg = 20;
  points.forEach(([x, z]) => {
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2;
      const a1 = ((i + 1) / seg) * Math.PI * 2;
      pos.push(x, y, z, x + radius * Math.cos(a1), y, z + radius * Math.sin(a1), x + radius * Math.cos(a0), y, z + radius * Math.sin(a0));
    }
  });
  for (let i = 1; i < points.length; i++) {
    const [ax, az] = points[i - 1];
    const [bx, bz] = points[i];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 1e-6) continue;
    const sx = (-(bz - az) / len) * radius;
    const sz = ((bx - ax) / len) * radius;
    pos.push(ax + sx, y, az + sz, bx - sx, y, bz - sz, ax - sx, y, az - sz);
    pos.push(ax + sx, y, az + sz, bx + sx, y, bz + sz, bx - sx, y, bz - sz);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  return geo;
}

const BRUSH_COLORS: Record<BrushMode, string> = { floor: '#0ea5e9', block: '#ef4444' };

type Overlay = { root: THREE.Group; model: THREE.Object3D; pivot: THREE.Vector3; outline: THREE.Box3Helper };

/** Scanner and pipeline meshes (trimesh, Open3D, Polycam) store COLOR_0 as sRGB bytes, while three.js
 *  reads it as linear (glTF spec). Decode once so colours match the camera images. */
const srgbToLinear = (c: number) => (c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4));

function srgbVertexColorsToLinear(geo: THREE.BufferGeometry) {
  const src = geo.getAttribute('color') as THREE.BufferAttribute;
  const n = src.count;
  const size = src.itemSize;
  const out = new Float32Array(n * size);
  for (let i = 0; i < n; i++) {
    out[i * size] = srgbToLinear(src.getX(i));
    out[i * size + 1] = srgbToLinear(src.getY(i));
    out[i * size + 2] = srgbToLinear(src.getZ(i));
    if (size === 4) out[i * size + 3] = src.getW(i);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(out, size));
}

/** Thin tube along a polyline (visible from any angle, unlike GL lines). */
function routeTube(pts: THREE.Vector3[], radius: number, color: string, opacity: number): THREE.Mesh {
  const curve = new THREE.CurvePath<THREE.Vector3>();
  for (let i = 1; i < pts.length; i++) if (!pts[i].equals(pts[i - 1])) curve.add(new THREE.LineCurve3(pts[i - 1], pts[i]));
  const geo = curve.curves.length ? new THREE.TubeGeometry(curve, Math.max(2, curve.curves.length * 2), radius, 8, false) : new THREE.BufferGeometry();
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthTest: false }));
  mesh.renderOrder = 12;
  return mesh;
}

/** PC portal viewer: map mesh + navmesh + POIs + QR anchors + live AR users. */
export class MapViewer {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(55, 1, 0.05, 2000);
  readonly renderer: THREE.WebGLRenderer;
  readonly controls: OrbitControls;

  private mesh: THREE.Object3D | null = null;
  private navDebug: THREE.Mesh | null = null;
  private markers = new THREE.Group();
  /** Ad panels, kept between updates so videos keep playing and pictures don't reload. */
  private ads = new THREE.Group();
  private adPanels = new Map<string, { key: string; panel: AdPanel; ad: Ad }>();
  private adElement: { id: string; el: HTMLElement; w: number; h: number } | null = null;
  private presence = new THREE.Group();
  private route = new THREE.Group();
  private trajectory = new THREE.Group();
  private objectBoxes = new THREE.Group();
  private walker = new Walker();
  private walkCam: WalkCamera = 'follow';
  private onWalk: ((s: WalkState) => void) | null = null;
  private stepper: ((from: P3, to: P3) => P3 | null) | null = null;
  private lastWalkEmit = 0;
  private savedRoutes = new THREE.Group();
  private routeEdit = new THREE.Group();
  private editPts: THREE.Vector3[] | null = null;
  private dragging: number | null = null;
  /** Waypoint picked for deletion in the route editor. */
  selectedWaypoint: number | null = null;
  /** Fired after a waypoint is dragged, inserted or deleted (map frame). */
  onRouteEdit: ((points: P3[]) => void) | null = null;
  onWaypointSelect: ((index: number | null) => void) | null = null;
  /** Everything in map coordinates; moved as one for the position preview. */
  private content = new THREE.Group();
  private cursor: THREE.Mesh;
  /** Level cut: hides everything above a height. */
  private clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), OFF);
  /** Chop box: min/max planes per axis (always present; "off" planes sit far away, so no shader recompiles). */
  private boxPlanes = [
    new THREE.Plane(new THREE.Vector3(1, 0, 0), OFF), new THREE.Plane(new THREE.Vector3(-1, 0, 0), OFF),
    new THREE.Plane(new THREE.Vector3(0, 1, 0), OFF), new THREE.Plane(new THREE.Vector3(0, -1, 0), OFF),
    new THREE.Plane(new THREE.Vector3(0, 0, 1), OFF), new THREE.Plane(new THREE.Vector3(0, 0, -1), OFF),
  ];
  private clipPlanes = [this.clip, ...this.boxPlanes];
  private raycaster = new THREE.Raycaster();
  private resizeObs: ResizeObserver;
  private disposed = false;
  private grid: THREE.GridHelper;
  private xrayGrid: THREE.GridHelper;
  private xray = false;
  private xrayMat = xrayMaterial();
  private overlays = new Map<string, Overlay>();
  /** Gaussian splat, in the map frame (splatRoot.matrix = splat -> map). */
  private splatRoot = new THREE.Group();
  private splat: DropInViewer | null = null;
  private splatPivot = new THREE.Vector3();
  private splatLoad = 0;
  private gizmo: TransformControls;
  private gizmoProxy = new THREE.Object3D();
  private gizmoTarget: GizmoTarget | null = null;
  private gizmoPivot = new THREE.Vector3();
  private gizmoChange: ((m: THREE.Matrix4) => void) | null = null;
  private gizmoDragging = false;
  private navEdits = new THREE.Group();
  private brush: { mode: BrushMode; radius: number; floorY: number } | null = null;
  private stroke: { y: number; points: [number, number][]; mesh: THREE.Mesh | null } | null = null;
  private brushRing: THREE.Mesh;
  /** A finished brush stroke (map frame). */
  onStroke: ((edit: NavEdit) => void) | null = null;
  /** Chop box drawn on the model with a draggable handle on each face. */
  private chopGroup = new THREE.Group();
  private chopBox: ClipBox | null = null;
  private chopMode: ChopMode = 'keep';
  private chopHandles = false;
  private chopDrag: { axis: number; end: 'min' | 'max' } | null = null;
  /** The chop box changed by dragging a handle. */
  onChopChange: ((box: ClipBox) => void) | null = null;
  /** Eraser: a sphere brush over the model's surface; strokes become model edits. */
  private eraser: { radius: number } | null = null;
  private eraseStroke: { points: [number, number, number][]; group: THREE.Group } | null = null;
  private erasePending = new THREE.Group();
  private eraserBall: THREE.Mesh;
  onErase: ((stroke: { radius: number; points: [number, number, number][] }) => void) | null = null;

  onPick: ((hit: PickHit) => void) | null = null;
  onMarker: ((hit: MarkerHit) => void) | null = null;
  picking = false;

  constructor(private container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.localClippingEnabled = true;
    container.appendChild(this.renderer.domElement);

    this.scene.background = new THREE.Color('#ECECE8');
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.2);
    sun.position.set(10, 20, 8);
    this.scene.add(sun);
    const grid = new THREE.GridHelper(200, 200, 0xcfcfc8, 0xdfdfda);
    grid.position.y = -0.01;
    this.grid = grid;
    // X-ray background is dark: a separate low-contrast grid (centre lines a touch brighter) so the light one doesn't glare.
    this.xrayGrid = new THREE.GridHelper(200, 200, 0x1f2a3d, 0x141c2b);
    this.xrayGrid.position.y = -0.01;
    this.xrayGrid.visible = false;
    this.scene.add(this.xrayGrid);
    this.content.add(this.markers, this.ads, this.presence, this.route, this.trajectory, this.objectBoxes, this.walker.object, this.savedRoutes, this.routeEdit, this.navEdits);
    this.scene.add(grid, this.content);

    this.brushRing = new THREE.Mesh(
      new THREE.RingGeometry(0.92, 1, 48).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: '#0ea5e9', depthTest: false, transparent: true, opacity: 0.95 }),
    );
    this.brushRing.renderOrder = 25;
    this.brushRing.visible = false;
    this.scene.add(this.brushRing);

    this.eraserBall = new THREE.Mesh(
      new THREE.SphereGeometry(1, 24, 16),
      new THREE.MeshBasicMaterial({ color: '#ef4444', transparent: true, opacity: 0.28, depthWrite: false }),
    );
    this.eraserBall.add(new THREE.Mesh(
      new THREE.SphereGeometry(1, 16, 10),
      new THREE.MeshBasicMaterial({ color: '#ef4444', wireframe: true, transparent: true, opacity: 0.5, depthTest: false }),
    ));
    this.eraserBall.renderOrder = 26;
    this.eraserBall.visible = false;
    this.content.add(this.erasePending);
    this.splatRoot.matrixAutoUpdate = false;
    this.content.add(this.splatRoot);
    this.scene.add(this.eraserBall, this.chopGroup);

    this.cursor = new THREE.Mesh(new THREE.SphereGeometry(0.06), new THREE.MeshBasicMaterial({ color: '#f43f5e', depthTest: false }));
    this.cursor.renderOrder = 20;
    this.cursor.visible = false;
    this.scene.add(this.cursor);

    this.camera.position.set(8, 10, 12);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;

    this.gizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.gizmo.size = 0.9;
    this.gizmo.addEventListener('dragging-changed', (e) => {
      this.gizmoDragging = !!e.value;
      this.controls.enabled = !e.value;
    });
    this.gizmo.addEventListener('objectChange', () => this.gizmoMoved());
    this.scene.add(this.gizmoProxy, this.gizmo.getHelper());

    const el = this.renderer.domElement;
    el.addEventListener('pointermove', this.handleMove);
    el.addEventListener('pointerdown', this.handleDown);
    el.addEventListener('pointerup', this.handleUp);
    el.addEventListener('dblclick', this.handleDblClick);
    this.trackHover();
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.clearKeys);

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
    this.resize();
    this.renderer.setAnimationLoop((t) => {
      const dt = this.lastFrame ? Math.min(0.1, (t - this.lastFrame) / 1000) : 0;
      this.lastFrame = t;
      this.fly(dt);
      this.animateStand(t);
      this.stepWalk(dt, t);
      this.controls.update();
      this.animateDraft(t);
      this.renderer.render(this.scene, this.camera);
      this.placeAdElement();
    });
  }

  // ------------------------------------------------------------ fly controls (WASD / arrows, E / Q, Shift, Ctrl)

  private keys = new Set<string>();
  private flySpeed = 1;
  private lastFrame = 0;
  private cameraPath: THREE.Vector3[] = [];
  private standAnim: { from: THREE.Vector3; fromT: THREE.Vector3; to: THREE.Vector3; toT: THREE.Vector3; t0: number } | null = null;
  /** Double-click stands you where the scan camera stood (only in Select mode: other tools use clicks). */
  standOnDoubleClick = true;

  /** Multiplier for the fly keys (1 = 2 m/s). */
  setFlySpeed(v: number) {
    this.flySpeed = v;
  }

  /** The phone's camera path (map frame): where "stand here" can put you. Kept even when the path is hidden. */
  setCameraPath(points: number[][] | null) {
    this.cameraPath = (points ?? []).map(([x, y, z]) => new THREE.Vector3(x, y, z));
  }

  private static FLY_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE', 'KeyQ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight']);

  private handleKeyDown = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    if (t?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    // Only while the pointer is over the 3D view or nothing else has focus: arrows still scroll the side panel.
    if (!this.hover && document.activeElement && document.activeElement !== document.body) return;
    if (e.code === 'KeyZ' && !e.repeat && !e.ctrlKey && !e.metaKey) {
      this.toggleDrone();
      return;
    }
    if (!MapViewer.FLY_KEYS.has(e.code)) return;
    this.keys.add(e.code);
    if (e.code.startsWith('Arrow') || (e.ctrlKey && /Key[ASDEQ]/.test(e.code))) e.preventDefault();
    this.standAnim = null;
  };

  private handleKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.code);
  };

  private clearKeys = () => this.keys.clear();

  private hover = false;
  private trackHover = () => {
    const el = this.renderer.domElement;
    el.addEventListener('pointerenter', () => (this.hover = true));
    el.addEventListener('pointerleave', () => (this.hover = false));
  };

  private fly(dt: number) {
    if (!dt || !this.keys.size || this.driving) return; // the keys steer the person instead
    const k = this.keys;
    const f = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0);
    const r = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
    const u = (k.has('KeyE') ? 1 : 0) - (k.has('KeyQ') ? 1 : 0);
    if (!f && !r && !u) return;
    // Level movement along the view direction (walking through a building), E / Q straight up and down.
    const fwd = this.camera.getWorldDirection(new THREE.Vector3());
    fwd.y = 0;
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1).applyQuaternion(this.camera.quaternion).setY(0);
    fwd.normalize();
    const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
    const mult = (k.has('ShiftLeft') || k.has('ShiftRight') ? 10 : 1) * (k.has('ControlLeft') || k.has('ControlRight') ? 0.1 : 1);
    const step = 2 * this.flySpeed * mult * dt;
    const d = fwd.multiplyScalar(f).add(right.multiplyScalar(r)).add(new THREE.Vector3(0, u, 0));
    if (d.lengthSq() > 1) d.normalize();
    d.multiplyScalar(step);
    this.camera.position.add(d);
    this.controls.target.add(d);
  }

  private handleDblClick = (ev: MouseEvent) => {
    if (!this.standOnDoubleClick) return;
    this.ray(ev as PointerEvent);
    const hit = this.meshHit();
    if (hit) this.standAt(hit);
  };

  /** Stand where the scan camera stood nearest to the clicked spot (with a clear view of it), looking at it.
   *  Without a camera path: at eye height on a clicked floor, or 1.5 m in front of a clicked wall. */
  standAt(hit: PickHit) {
    const P = hit.point;
    let eye: THREE.Vector3 | null = null;
    if (this.cameraPath.length && this.mesh) {
      const near = this.cameraPath
        .map((c) => ({ c, d: c.distanceTo(P) }))
        .filter((x) => x.d > 0.4 && x.d < 10)
        .sort((a, b) => a.d - b.d)
        .slice(0, 60);
      const rc = new THREE.Raycaster();
      for (const { c, d } of near) {
        rc.set(c, P.clone().sub(c).normalize());
        rc.far = d;
        const block = rc.intersectObject(this.mesh, true).find((h) => h.distance < d - 0.15 && !this.clipped(h.point));
        if (!block) {
          eye = c.clone();
          break;
        }
      }
    }
    let look: THREE.Vector3;
    if (eye) {
      // Face the spot, but keep the view near eye level (a standing person looks around, not at their feet).
      const d = P.clone().sub(eye);
      const flat = Math.hypot(d.x, d.z) || 1e-6;
      const pitch = THREE.MathUtils.clamp(Math.atan2(d.y, flat), -0.44, 0.44);
      look = new THREE.Vector3(d.x / flat * Math.cos(pitch), Math.sin(pitch), d.z / flat * Math.cos(pitch)).normalize();
    } else if (hit.normal.y > 0.7) {
      eye = P.clone().add(new THREE.Vector3(0, 1.6, 0));
      look = this.camera.getWorldDirection(new THREE.Vector3()).setY(0).normalize();
      if (look.lengthSq() < 1e-6) look.set(0, 0, -1);
    } else {
      const out = hit.normal.clone().setY(0).normalize();
      eye = P.clone().addScaledVector(out, 1.5);
      look = out.negate();
    }
    // Orbit target just ahead of the eye: dragging then looks around from where you stand (360° view).
    const target = eye.clone().addScaledVector(look, 0.35);
    this.standAnim = { from: this.camera.position.clone(), fromT: this.controls.target.clone(), to: eye, toT: target, t0: performance.now() };
  }

  // ------------------------------------------------------------ walk test (a person walking a route)

  /** Start a walk along `path`; `onState` reports progress about 10 times a second. */
  async startWalk(path: P3[], onState: (s: WalkState) => void) {
    await this.walker.load();
    this.walker.setPath(path);
    this.walker.object.visible = true;
    this.walker.playing = true;
    this.onWalk = onState;
    this.standAnim = null;
    onState(this.walker.state());
  }

  stopWalk() {
    this.walker.playing = false;
    this.walker.driving = false;
    this.walker.object.visible = false;
    this.onWalk = null;
    this.stepper = null;
  }

  /** Put the person on the floor at `p` to steer with the keys (W/S walk, A/D turn, Shift jog). `step` keeps
   *  every move on the walkable floor. */
  async startDrive(p: P3, step: (from: P3, to: P3) => P3 | null) {
    await this.walker.load();
    this.onWalk = null;
    this.walker.playing = false;
    this.walker.driving = true;
    // Face the same way as the camera, so "forward" is into the screen.
    const f = this.camera.getWorldDirection(new THREE.Vector3());
    this.walker.setPose(p, Math.atan2(f.x, f.z), 0);
    this.walker.object.visible = true;
    this.stepper = step;
    this.standAnim = null;
  }

  get driving() {
    return this.walker.driving && this.walker.object.visible;
  }

  /** Keys -> movement of the driven person (metres per second, radians per second). */
  private drive(dt: number) {
    if (!this.driving || !this.stepper || !dt) return;
    const k = this.keys;
    const f = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0);
    const turn = (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0) - (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0);
    const jog = k.has('ShiftLeft') || k.has('ShiftRight');
    const slow = k.has('ControlLeft') || k.has('ControlRight');
    let yaw = this.walker.heading + turn * 2.4 * dt;
    const speed = f * (jog ? 3.0 : slow ? 0.5 : 1.3) * (f < 0 ? 0.6 : 1); // backwards is slower
    const pos = this.walker.object.position.clone();
    let next = pos;
    if (speed) {
      const to = pos.clone().add(new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw)).multiplyScalar(speed * dt));
      const stepped = this.stepper(pos, to);
      if (stepped) next = new THREE.Vector3(stepped.x, stepped.y, stepped.z);
    }
    const moved = next.distanceTo(pos) / dt;
    yaw = Math.atan2(Math.sin(yaw), Math.cos(yaw));
    this.walker.setPose(next, yaw, moved > 0.05 ? Math.sign(speed) * Math.min(2.4, moved / 1.3) : 0);
  }

  setWalkPlaying(on: boolean) {
    if (on && this.walker.state().done) this.walker.seek(0); // play again from the start
    this.walker.playing = on;
    this.onWalk?.(this.walker.state());
  }

  setWalkSpeed(v: number) {
    this.walker.speed = v;
  }

  seekWalk(dist: number) {
    this.walker.seek(dist);
    this.onWalk?.(this.walker.state());
  }

  /** Height of the person (m); scales uniformly. */
  setWalkerHeight(h: number) {
    this.walker.setHeight(h);
  }

  /** Which character walks (figure, person or robot); swaps it in place if one is showing. */
  setWalkerAvatar(id: WalkerAvatar) {
    this.walker.setAvatar(id);
  }

  setWalkCamera(mode: WalkCamera) {
    this.walkCam = mode;
  }

  private stepWalk(dt: number, t: number) {
    if (!this.walker.object.visible) return;
    this.drive(dt);
    const arrived = this.walker.update(dt);
    const pos = this.content.localToWorld(this.walker.object.position.clone());
    const fwd = this.walker.forward().transformDirection(this.content.matrixWorld);
    // In "eyes" the body would fill the view; hide it (its shadow too) and look from its eyes.
    this.walker.object.visible = true;
    this.walker.object.children.forEach((c) => (c.visible = this.walkCam !== 'eyes'));
    if (this.walkCam !== 'free' && (this.driving || !this.keys.size)) {
      const k = 1 - Math.exp(-dt * (this.walkCam === 'eyes' ? 12 : 3.5));
      let camTo: THREE.Vector3;
      let tgtTo: THREE.Vector3;
      if (this.walkCam === 'eyes') {
        camTo = this.content.localToWorld(this.walker.eye()).addScaledVector(fwd, 0.1);
        tgtTo = camTo.clone().addScaledVector(fwd, 2).add(new THREE.Vector3(0, -0.15, 0));
      } else {
        const sc = Math.max(0.7, this.walker.scale); // a taller person needs the camera a bit further back
        camTo = pos.clone().addScaledVector(fwd, -3.4 * sc).add(new THREE.Vector3(0, 2.3 * sc, 0));
        // Aim a little ahead and low: the person sits in the upper half, clear of the panel at the bottom.
        tgtTo = pos.clone().add(new THREE.Vector3(0, 0.45, 0)).addScaledVector(fwd, 2.2);
      }
      this.camera.position.lerp(camTo, k);
      this.controls.target.lerp(tgtTo, k);
    }
    if (this.onWalk && (arrived || t - this.lastWalkEmit > 100)) {
      this.lastWalkEmit = t;
      this.onWalk(this.walker.state());
    }
  }

  private dronePrev: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;

  /** Floor height under a point (ray straight down into the model), or null. */
  private floorBelow(p: THREE.Vector3): number | null {
    if (!this.mesh) return null;
    const rc = new THREE.Raycaster(p.clone().add(new THREE.Vector3(0, 0.3, 0)), new THREE.Vector3(0, -1, 0), 0, 30);
    const h = rc.intersectObject(this.mesh, true).find((x) => !this.clipped(x.point) && (!x.face || x.face.normal.clone().transformDirection(x.object.matrixWorld).y > 0.6));
    return h ? h.point.y : null;
  }

  /** Z: rise to a drone view (about 6 m up and back, looking down at where you were) or drop back to eye level. */
  toggleDrone() {
    const pos = this.camera.position.clone();
    const fwd = this.camera.getWorldDirection(new THREE.Vector3()).setY(0);
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
    fwd.normalize();
    const floor = this.floorBelow(pos);
    const height = floor == null ? Infinity : pos.y - floor;
    let to: THREE.Vector3;
    let toT: THREE.Vector3;
    if (height < 4) {
      // Standing / walking -> drone.
      this.dronePrev = { pos, target: this.controls.target.clone() };
      const ground = new THREE.Vector3(pos.x, floor ?? pos.y - 1.6, pos.z).addScaledVector(fwd, 1.5);
      to = pos.clone().addScaledVector(fwd, -4).add(new THREE.Vector3(0, 6, 0));
      toT = ground;
    } else if (this.dronePrev) {
      to = this.dronePrev.pos;
      toT = this.dronePrev.target;
      this.dronePrev = null;
    } else {
      // Drone -> eye level on the floor under the view centre.
      const centre = this.controls.target.clone();
      const f = this.floorBelow(centre) ?? floor ?? centre.y;
      to = new THREE.Vector3(centre.x, f + 1.6, centre.z);
      toT = to.clone().addScaledVector(fwd, 0.35);
    }
    this.standAnim = { from: pos, fromT: this.controls.target.clone(), to, toT, t0: performance.now() };
  }

  private animateStand(t: number) {
    const a = this.standAnim;
    if (!a) return;
    const u = Math.min(1, (t - a.t0) / 450);
    const e = u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
    this.camera.position.lerpVectors(a.from, a.to, e);
    this.controls.target.lerpVectors(a.fromT, a.toT, e);
    if (u >= 1) this.standAnim = null;
  }

  private draft: THREE.Group | null = null;

  /** Marks the spot picked for a new POI / QR code / ad while its form is open (the hover cursor goes
   *  away as soon as the pointer leaves the model). Drawn on top so the model never hides it. */
  setDraftMarker(hit: PickHit | null, kind: 'poi' | 'qr' | 'ad' = 'poi') {
    if (this.draft) {
      this.content.remove(this.draft);
      disposeObject(this.draft);
      this.draft = null;
    }
    if (!hit) return;
    const color = kind === 'poi' ? '#f43f5e' : kind === 'qr' ? '#f59e0b' : '#d946ef';
    const top = (c: string, opacity = 1) => new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
    const g = new THREE.Group();
    // Flat on the clicked surface: a solid dot, a white ring and a pulsing outer ring.
    const disc = new THREE.Group();
    const dot = new THREE.Mesh(new THREE.CircleGeometry(0.05, 32), top(color));
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.07, 0.095, 40), top('#ffffff'));
    const pulse = new THREE.Mesh(new THREE.RingGeometry(0.1, 0.13, 40), top(color, 0.7));
    pulse.name = 'pulse';
    disc.add(ring, dot, pulse);
    const local = this.content.worldToLocal(hit.point.clone());
    const n = hit.normal.clone().normalize();
    disc.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
    disc.position.copy(local).addScaledVector(n, 0.004);
    g.add(disc);
    if (kind === 'poi') {
      // A pin standing up from the spot, so it reads from any angle.
      const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.45, 8), top(color, 0.9));
      stem.position.copy(local).setY(local.y + 0.225);
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.05, 20, 14), top(color));
      head.position.copy(local).setY(local.y + 0.47);
      g.add(stem, head);
    }
    g.traverse((o) => (o.renderOrder = 40));
    this.draft = g;
    this.content.add(g);
  }

  private animateDraft(t: number) {
    const p = this.draft?.getObjectByName('pulse') as THREE.Mesh | undefined;
    if (!p) return;
    const k = (t / 1200) % 1;
    p.scale.setScalar(1 + k * 1.6);
    (p.material as THREE.MeshBasicMaterial).opacity = 0.75 * (1 - k);
  }

  private resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  async loadMesh(url: string, onProgress?: (p: number) => void) {
    const loader = createGltfLoader(); // plain, Draco or Meshopt
    const gltf = await loader.loadAsync(url, (e) => e.total && onProgress?.(e.loaded / e.total));
    if (this.disposed) return;
    if (this.mesh) {
      this.content.remove(this.mesh);
      this.setObjectXray(this.mesh, false);
      disposeObject(this.mesh);
      this.mesh = null;
    }
    const model = gltf.scene;
    // A file whose vertices are all at the origin loads "fine" but shows nothing (an earlier server
    // bug re-exported Draco meshes that way): say so instead of an empty view.
    const size = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3());
    if (!(size.length() > 1e-4)) {
      disposeObject(model);
      throw new Error('the mesh file has no usable geometry (all vertices at 0,0,0). Reprocess the map: Map tab → Save and reprocess.');
    }
    this.prepareModel(model);
    this.mesh = model;
    this.content.add(this.mesh);
    if (this.gizmoTarget?.kind === 'map') this.syncGizmo();
    this.frame();
  }

  /** Shared material setup for the map mesh and scans being merged: unlit vertex colours, both sides, clipping, X-ray. */
  private prepareModel(model: THREE.Object3D) {
    model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const textured = (Array.isArray(m.material) ? m.material : [m.material]).some((mat) => (mat as THREE.MeshStandardMaterial).map);
      if (!textured && m.geometry.getAttribute('color')) {
        // Scanned vertex colours already contain the room's real lighting, so show them unlit.
        // (Without a glTF material, GLTFLoader's default is metalness 1, which renders them almost black.)
        srgbVertexColorsToLinear(m.geometry);
        m.material = new THREE.MeshBasicMaterial({ vertexColors: true });
      }
      if (!m.geometry.getAttribute('normal')) m.geometry.computeVertexNormals(); // X-ray shading needs normals
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      mats.forEach((mat) => {
        mat.side = THREE.DoubleSide;
        mat.clippingPlanes = this.clipPlanes;
      });
    });
    this.xrayMat.clippingPlanes = this.clipPlanes;
    if (this.xray) this.setObjectXray(model, true);
  }

  // ------------------------------------------------------------ X-ray

  /** See through walls: every scanned surface becomes a faint outline. Markers and routes stay solid. */
  setXray(on: boolean) {
    this.xray = on;
    if (this.mesh) this.setObjectXray(this.mesh, on);
    this.overlays.forEach((o) => this.setObjectXray(o.model, on));
    (this.scene.background as THREE.Color).set(on ? '#0B1220' : '#ECECE8');
    this.grid.visible = !on;
    this.xrayGrid.visible = on;
  }

  private setObjectXray(model: THREE.Object3D, on: boolean) {
    model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      if (on && !m.userData.solidMaterial) {
        m.userData.solidMaterial = m.material;
        m.material = this.xrayMat;
      } else if (!on && m.userData.solidMaterial) {
        m.material = m.userData.solidMaterial;
        delete m.userData.solidMaterial;
      }
    });
  }

  // ------------------------------------------------------------ chop (clip box)

  /** Keep only what lies inside the box (null = no chop). Works together with the level cut. */
  setClipBox(box: ClipBox | null) {
    for (let axis = 0; axis < 3; axis++) {
      const lo = this.boxPlanes[axis * 2];
      const hi = this.boxPlanes[axis * 2 + 1];
      lo.constant = box ? -box.min[axis] : OFF; // keeps p[axis] >= min
      hi.constant = box ? box.max[axis] : OFF; //  keeps p[axis] <= max
    }
  }

  /** Chop box on the model. "keep" previews by clipping; "remove" shows the region to cut out in red.
   *  handles: show the box with a draggable handle on each face (drag along that axis). */
  setChop(box: ClipBox | null, mode: ChopMode, handles: boolean) {
    this.chopBox = box ? { min: [...box.min], max: [...box.max] } : null;
    this.chopMode = mode;
    this.chopHandles = handles;
    this.setClipBox(box && mode === 'keep' ? box : null);
    this.buildChop();
  }

  private buildChop() {
    this.chopGroup.children.slice().forEach((c) => {
      this.chopGroup.remove(c);
      disposeObject(c);
    });
    const b = this.chopBox;
    if (!b || (!this.chopHandles && this.chopMode === 'keep')) return;
    const min = new THREE.Vector3(...b.min);
    const max = new THREE.Vector3(...b.max);
    const size = max.clone().sub(min);
    const centre = min.clone().add(max).multiplyScalar(0.5);
    const color = this.chopMode === 'keep' ? '#f97316' : '#ef4444';
    const box = new THREE.BoxGeometry(size.x, size.y, size.z);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }));
    edges.position.copy(centre);
    edges.renderOrder = 38;
    this.chopGroup.add(edges);
    if (this.chopMode === 'remove') {
      const fill = new THREE.Mesh(box, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.18, depthWrite: false, side: THREE.DoubleSide }));
      fill.position.copy(centre);
      fill.renderOrder = 37;
      this.chopGroup.add(fill);
    } else {
      box.dispose();
    }
    if (!this.chopHandles) return;
    const r = THREE.MathUtils.clamp(size.length() * 0.012, 0.07, 0.3);
    for (let axis = 0; axis < 3; axis++) {
      (['min', 'max'] as const).forEach((end) => {
        const h = new THREE.Mesh(
          new THREE.SphereGeometry(r, 20, 14),
          new THREE.MeshBasicMaterial({ color: AXIS_COLORS[axis], depthTest: false, transparent: true }),
        );
        h.position.copy(centre).setComponent(axis, end === 'min' ? b.min[axis] : b.max[axis]);
        h.renderOrder = 40;
        h.userData = { chop: { axis, end } };
        const ring = new THREE.Mesh(
          new THREE.RingGeometry(r * 1.15, r * 1.45, 28),
          new THREE.MeshBasicMaterial({ color: '#ffffff', depthTest: false, transparent: true, opacity: 0.9, side: THREE.DoubleSide }),
        );
        ring.lookAt(new THREE.Vector3().setComponent(axis, 1));
        ring.renderOrder = 39;
        h.add(ring);
        this.chopGroup.add(h);
      });
    }
  }

  /** Drag a chop handle: the closest point on its axis line to the pointer ray. */
  private dragChop() {
    const b = this.chopBox;
    const d = this.chopDrag;
    if (!b || !d) return;
    const centre = new THREE.Vector3(...b.min).add(new THREE.Vector3(...b.max)).multiplyScalar(0.5);
    const dir = new THREE.Vector3().setComponent(d.axis, 1000);
    const onAxis = new THREE.Vector3();
    this.raycaster.ray.distanceSqToSegment(centre.clone().sub(dir), centre.clone().add(dir), undefined, onAxis);
    const v = Math.round(onAxis.getComponent(d.axis) * 100) / 100;
    if (d.end === 'min') b.min[d.axis] = Math.min(v, b.max[d.axis] - 0.05);
    else b.max[d.axis] = Math.max(v, b.min[d.axis] + 0.05);
    this.setClipBox(this.chopMode === 'keep' ? b : null);
    this.buildChop();
    this.onChopChange?.({ min: [...b.min], max: [...b.max] });
  }

  // ------------------------------------------------------------ eraser (model clean-up)

  /** Sphere brush over the model surface; null ends erasing. */
  setEraser(eraser: { radius: number } | null) {
    this.eraser = eraser;
    this.eraserBall.visible = false;
    if (eraser) this.eraserBall.scale.setScalar(eraser.radius);
  }

  /** Eraser strokes not applied yet (map frame), shown as red spheres. */
  setErasePending(strokes: { radius: number; points: [number, number, number][] }[]) {
    this.erasePending.children.slice().forEach((c) => {
      this.erasePending.remove(c);
      disposeObject(c);
    });
    strokes.forEach((s) => this.erasePending.add(this.eraseDots(s.radius, s.points)));
  }

  private eraseDots(radius: number, points: [number, number, number][]) {
    const mesh = new THREE.InstancedMesh(
      new THREE.SphereGeometry(radius, 14, 10),
      new THREE.MeshBasicMaterial({ color: '#ef4444', transparent: true, opacity: 0.45, depthWrite: false }),
      Math.max(1, points.length),
    );
    const m = new THREE.Matrix4();
    points.forEach((p, i) => mesh.setMatrixAt(i, m.makeTranslation(p[0], p[1], p[2])));
    mesh.count = points.length;
    mesh.renderOrder = 7;
    const g = new THREE.Group();
    g.add(mesh);
    return g;
  }

  private eraseAt(): [number, number, number] | null {
    const hit = this.meshHit();
    if (!hit) return null;
    const p = hit.point.applyMatrix4(this.content.matrixWorld.clone().invert());
    return [round3(p.x), round3(p.y), round3(p.z)];
  }

  private clipped(p: THREE.Vector3) {
    return this.clipPlanes.some((pl) => pl.distanceToPoint(p) < 0);
  }

  /** Bounds of the map mesh in world coordinates (null before it loads). */
  meshBounds(): THREE.Box3 | null {
    return this.mesh ? new THREE.Box3().setFromObject(this.mesh) : null;
  }

  // ------------------------------------------------------------ scans being merged

  /** Show another scan (its mesh.glb) so it can be aligned before merging. Placed by setOverlayMatrix. */
  async addOverlay(id: string, url: string, onProgress?: (p: number) => void) {
    if (this.overlays.has(id)) return;
    const loader = createGltfLoader(); // plain, Draco or Meshopt
    const gltf = await loader.loadAsync(url, (e) => e.total && onProgress?.(e.loaded / e.total));
    if (this.disposed || this.overlays.has(id)) return disposeObject(gltf.scene);
    const model = gltf.scene;
    this.prepareModel(model);
    const box = new THREE.Box3().setFromObject(model);
    const root = new THREE.Group();
    root.matrixAutoUpdate = false;
    const outline = new THREE.Box3Helper(box, new THREE.Color('#7c3aed'));
    outline.visible = false;
    root.add(model, outline);
    this.scene.add(root);
    this.overlays.set(id, { root, model, pivot: box.getCenter(new THREE.Vector3()), outline });
  }

  removeOverlay(id: string) {
    const o = this.overlays.get(id);
    if (!o) return;
    if (this.gizmoTarget?.kind === 'overlay' && this.gizmoTarget.id === id) this.setGizmo(null);
    this.scene.remove(o.root);
    this.setObjectXray(o.model, false);
    disposeObject(o.root);
    this.overlays.delete(id);
  }

  setOverlayMatrix(id: string, m: THREE.Matrix4) {
    const o = this.overlays.get(id);
    if (!o) return;
    o.root.matrix.copy(m);
    o.root.matrixWorldNeedsUpdate = true;
    if (this.gizmoTarget?.kind === 'overlay' && this.gizmoTarget.id === id && !this.gizmoDragging) this.syncGizmo();
  }

  highlightOverlay(id: string | null) {
    this.overlays.forEach((o, k) => (o.outline.visible = k === id));
  }

  /** Bounds of a scan being merged, before its own transform (to place it beside the map). */
  overlayBounds(id: string): THREE.Box3 | null {
    const o = this.overlays.get(id);
    return o ? new THREE.Box3().setFromObject(o.model) : null;
  }

  // ------------------------------------------------------------ Gaussian splat

  /** Show a Gaussian splat in the map frame (null removes it). matrix: splat -> map, row-major. */
  async setSplat(s: { url: string; format: SplatFormat; matrix: number[] } | null, onProgress?: (p: number) => void) {
    const load = ++this.splatLoad;
    if (this.gizmoTarget?.kind === 'splat') this.setGizmo(null);
    if (this.splat) {
      const old = this.splat;
      this.splat = null;
      this.splatRoot.remove(old);
      await old.dispose().catch(() => {});
    }
    if (!s || this.disposed) return;
    // No shared memory: that needs cross-origin isolation headers, which the app does not send.
    const dv = new DropInViewer({ sharedMemoryForWorkers: false, gpuAcceleratedSort: false, dynamicScene: false });
    this.splat = dv;
    this.splatRoot.add(dv);
    this.setSplatMatrix(s.matrix);
    try {
      await dv.addSplatScene(s.url, {
        format: SPLAT_FORMATS[s.format], showLoadingUI: false, progressiveLoad: false,
        onProgress: (pct: number) => onProgress?.(Math.min(1, pct / 100)),
      });
    } catch (e) {
      if (load === this.splatLoad) this.setSplat(null);
      throw e;
    }
    if (load !== this.splatLoad) return;
    const box = dv.splatMesh?.computeBoundingBox(false);
    if (box && !box.isEmpty()) this.splatPivot.copy(box.getCenter(new THREE.Vector3()));
  }

  setSplatMatrix(m: number[]) {
    this.splatRoot.matrix.set(...(m as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]));
    this.splatRoot.matrixWorldNeedsUpdate = true;
    if (this.gizmoTarget?.kind === 'splat' && !this.gizmoDragging) this.syncGizmo();
  }

  /** Current splat -> map transform, row-major (after dragging the handles). */
  splatMatrix(): number[] {
    const e = this.splatRoot.matrix.elements; // column-major
    return [0, 1, 2, 3].flatMap((r) => [e[r], e[r + 4], e[r + 8], e[r + 12]]);
  }

  /** Centre of the splat in the map frame (to turn and scale it about itself). */
  splatCenter(): THREE.Vector3 {
    return this.splatPivot.clone().applyMatrix4(this.splatRoot.matrix);
  }

  setSplatVisible(on: boolean) {
    this.splatRoot.visible = on;
  }

  /** Hide the scanned mesh (to look at the splat alone); markers, routes and the rest stay. */
  setMeshVisible(on: boolean) {
    if (this.mesh) this.mesh.visible = on;
  }

  // ------------------------------------------------------------ move / rotate gizmo

  /** Attach the 3D move/rotate handles. onChange gets the target's new matrix: for the map, the preview
   *  delta (see setPreviewTransform); for a merged scan, its full transform. null removes the handles. */
  setGizmo(target: GizmoTarget | null, mode: GizmoMode = 'translate', onChange: ((m: THREE.Matrix4) => void) | null = null) {
    this.gizmoTarget = target;
    this.gizmoChange = onChange;
    if (!target) {
      this.gizmo.detach();
      return;
    }
    this.gizmo.setMode(mode);
    this.gizmo.setSpace(mode === 'rotate' ? 'local' : 'world');
    this.gizmo.attach(this.gizmoProxy);
    this.syncGizmo();
  }

  private targetMatrix(): THREE.Matrix4 | null {
    const t = this.gizmoTarget;
    if (!t) return null;
    if (t.kind === 'map') return this.content.matrix;
    if (t.kind === 'splat') return this.content.matrix.clone().multiply(this.splatRoot.matrix); // world, like overlays
    return this.overlays.get(t.id)?.root.matrix ?? null;
  }

  /** Put the handles on the target's centre: proxy = M * T(pivot). */
  private syncGizmo() {
    const t = this.gizmoTarget;
    const m = this.targetMatrix();
    if (!t || !m) return;
    if (t.kind === 'map') {
      if (!this.mesh) return;
      // Pivot = mesh centre in the processed frame (content's local frame).
      const inv = this.content.matrix.clone().invert();
      this.gizmoPivot.copy(new THREE.Box3().setFromObject(this.mesh).getCenter(new THREE.Vector3()).applyMatrix4(inv));
    } else if (t.kind === 'splat') {
      if (!this.splat) return;
      this.gizmoPivot.copy(this.splatPivot);
    } else {
      this.gizmoPivot.copy(this.overlays.get(t.id)!.pivot);
    }
    const p = m.clone().multiply(new THREE.Matrix4().makeTranslation(this.gizmoPivot));
    p.decompose(this.gizmoProxy.position, this.gizmoProxy.quaternion, this.gizmoProxy.scale);
    this.gizmoProxy.scale.setScalar(1);
  }

  private gizmoMoved() {
    const t = this.gizmoTarget;
    if (!t) return;
    this.gizmoProxy.updateMatrix();
    const m = this.gizmoProxy.matrix.clone().multiply(new THREE.Matrix4().makeTranslation(this.gizmoPivot.clone().negate()));
    if (t.kind === 'map') this.applyContentMatrix(m);
    else if (t.kind === 'splat') {
      // Handles live in world space; the splat lives in the map frame.
      this.splatRoot.matrix.copy(this.content.matrix.clone().invert().multiply(m));
      this.splatRoot.matrixWorldNeedsUpdate = true;
      this.gizmoChange?.(this.splatRoot.matrix.clone());
      return;
    } else this.setOverlayMatrix(t.id, m);
    this.gizmoChange?.(m);
  }

  // ------------------------------------------------------------ floor brush (walkable area edits)

  /** Paint walkable floor over holes ("floor") or mark an area not walkable ("block"). Left-drag paints,
   *  right-drag still pans. floorY is used where the brush is over a hole in the mesh. null ends painting. */
  setBrush(brush: { mode: BrushMode; radius: number; floorY: number } | null) {
    this.brush = brush;
    this.brushRing.visible = false;
    if (brush) {
      this.brushRing.scale.setScalar(brush.radius);
      (this.brushRing.material as THREE.MeshBasicMaterial).color.set(BRUSH_COLORS[brush.mode]);
    }
  }

  /** Saved brush strokes, drawn over the walkable area. */
  setNavEdits(edits: NavEdit[]) {
    this.navEdits.children.slice().forEach((c) => {
      this.navEdits.remove(c);
      disposeObject(c);
    });
    edits.forEach((e) => this.navEdits.add(this.strokeMesh(e.mode, e.points, e.radius, e.y)));
  }

  private strokeMesh(mode: BrushMode, points: [number, number][], radius: number, y: number) {
    const mesh = new THREE.Mesh(
      brushGeometry(points, radius, y + 0.035),
      new THREE.MeshBasicMaterial({ color: BRUSH_COLORS[mode], transparent: true, opacity: 0.4, depthWrite: false, side: THREE.DoubleSide }),
    );
    mesh.renderOrder = 6;
    return mesh;
  }

  /** Brush position in the map frame: on the floor under the cursor, or on the plane at y over a hole. */
  private brushPoint(y: number | null): THREE.Vector3 | null {
    const toLocal = this.content.matrixWorld.clone().invert();
    if (y == null) {
      const hit = this.meshHit();
      if (hit && hit.normal.y > 0.7) return hit.point.applyMatrix4(toLocal);
      y = this.brush!.floorY;
    }
    const ray = this.raycaster.ray.clone().applyMatrix4(toLocal);
    return ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -y), new THREE.Vector3());
  }

  frame() {
    if (!this.mesh) return;
    const box = new THREE.Box3().setFromObject(this.mesh);
    const size = box.getSize(new THREE.Vector3());
    const centre = box.getCenter(new THREE.Vector3());
    const dist = Math.max(size.x, size.z) * 0.9 + 3;
    this.camera.position.set(centre.x + dist * 0.6, centre.y + dist * 0.9, centre.z + dist * 0.7);
    this.controls.target.copy(centre);
    this.camera.far = dist * 20;
    this.camera.updateProjectionMatrix();
  }

  /** Preview a change of map position before it is applied (null = as processed). */
  setPreviewTransform(delta: THREE.Matrix4 | null) {
    this.applyContentMatrix(delta ?? new THREE.Matrix4());
    if (this.gizmoTarget?.kind === 'map' && !this.gizmoDragging) this.syncGizmo();
  }

  private applyContentMatrix(m: THREE.Matrix4) {
    this.content.matrixAutoUpdate = false;
    this.content.matrix.copy(m);
    this.content.matrixWorldNeedsUpdate = true;
    this.content.updateMatrixWorld(true);
  }

  /** Hide everything above `y` (cut away ceilings to work inside rooms). */
  setSectionHeight(y: number | null) {
    this.clip.constant = y ?? OFF;
  }

  setNavmeshDebug(data: { positions: number[]; indices: number[] } | null, visible: boolean) {
    if (this.navDebug) {
      this.content.remove(this.navDebug);
      disposeObject(this.navDebug);
      this.navDebug = null;
    }
    if (!data || !visible) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(data.positions, 3));
    geo.setIndex(data.indices);
    geo.translate(0, 0.02, 0);
    this.navDebug = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({ color: '#10b981', transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide }),
    );
    this.navDebug.renderOrder = 5;
    this.content.add(this.navDebug);
  }

  setMarkers(pois: Poi[], anchors: Anchor[], selected?: string | null) {
    this.markers.children.slice().forEach((c) => {
      this.markers.remove(c);
      disposeObject(c);
    });
    pois.forEach((p) => {
      const m = poiMarker(p, 0.22);
      if (p.id === selected) m.getObjectByName('scalable')?.scale.setScalar(1.35); // bigger pin, same stem
      this.markers.add(m);
    });
    anchors.forEach((a) => this.markers.add(anchorMarker(a)));
  }

  /** Show a page element (the YouTube player) on ad `id`'s screen: re-fitted every frame (CSS homography) as the
   *  view orbits. The element must be a child of the viewer's container. null detaches it. */
  attachAdElement(id: string | null, el?: HTMLElement | null, w = 640, h = 360) {
    if (this.adElement && this.adElement.el !== el) this.adElement.el.style.visibility = 'hidden';
    this.adElement = id && el ? { id, el, w, h } : null;
  }

  private placeAdElement() {
    const a = this.adElement;
    if (!a) return;
    const e = this.adPanels.get(a.id);
    const hide = () => void (a.el.style.visibility = 'hidden');
    if (!e || !e.panel.object.visible) return hide();
    const obj = e.panel.object;
    obj.updateWorldMatrix(true, false);
    // Seen from behind (through the wall): not shown, like the panel's own front face.
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(obj.matrixWorld);
    const toCam = this.camera.position.clone().sub(new THREE.Vector3().setFromMatrixPosition(obj.matrixWorld));
    if (normal.dot(toCam) <= 0) return hide();
    const W = this.container.clientWidth;
    const H = this.container.clientHeight;
    const hw = e.ad.width_m / 2;
    const hh = e.ad.height_m / 2;
    const quad: [number, number][] = [];
    for (const [x, y] of [[-hw, hh], [hw, hh], [hw, -hh], [-hw, -hh]]) {
      const p = new THREE.Vector3(x, y, 0.004).applyMatrix4(obj.matrixWorld);
      if (p.clone().applyMatrix4(this.camera.matrixWorldInverse).z > -this.camera.near) return hide();
      p.project(this.camera);
      quad.push([((p.x + 1) / 2) * W, ((1 - p.y) / 2) * H]);
    }
    a.el.style.transform = quadMatrix3d(a.w, a.h, quad);
    a.el.style.visibility = 'visible';
  }

  /** Ad panels on the walls; videos play muted in the view. Only changed ads are rebuilt. */
  setAds(ads: Ad[], selected?: string | null) {
    const ids = new Set(ads.map((a) => a.id));
    this.adPanels.forEach((e, id) => {
      if (ids.has(id)) return;
      this.ads.remove(e.panel.object);
      e.panel.dispose();
      this.adPanels.delete(id);
    });
    ads.forEach((a) => {
      const key = adKey(a);
      let e = this.adPanels.get(a.id);
      if (e && e.key !== key) {
        this.ads.remove(e.panel.object);
        e.panel.dispose();
        e = undefined;
      }
      if (!e) {
        const panel = adPanel(a, { label: true });
        panel.video?.play().catch(() => undefined);
        this.ads.add(panel.object);
        e = { key, panel, ad: a };
        this.adPanels.set(a.id, e);
      }
      e.ad = a;
      const outline = e.panel.object.getObjectByName('outline');
      if (outline) outline.visible = a.id === selected;
    });
  }

  setRoute(path: P3[]) {
    this.route.children.slice().forEach((c) => {
      this.route.remove(c);
      disposeObject(c);
    });
    if (path.length > 1) this.route.add(pathRibbon(path));
  }

  /** Detected objects: a wire box around each, with its name above; the selected one drawn thicker and brighter. */
  setObjects(objs: DetectedObject[] | null, selected?: string | null) {
    this.objectBoxes.children.slice().forEach((c) => {
      this.objectBoxes.remove(c);
      disposeObject(c);
    });
    for (const o of objs ?? []) {
      const sel = o.id === selected;
      const color = objectColor(o.class);
      const size = new THREE.Vector3(o.max[0] - o.min[0], o.max[1] - o.min[1], o.max[2] - o.min[2]).max(new THREE.Vector3(0.05, 0.05, 0.05));
      const centre = new THREE.Vector3((o.min[0] + o.max[0]) / 2, (o.min[1] + o.max[1]) / 2, (o.min[2] + o.max[2]) / 2);
      const box = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x, size.y, size.z)),
        new THREE.LineBasicMaterial({ color, transparent: true, opacity: sel ? 1 : 0.8, depthTest: !sel }),
      );
      box.position.copy(centre);
      box.renderOrder = sel ? 18 : 12;
      const label = labelSprite(`${o.label} ${Math.round(o.confidence * 100)}%`, color, sel ? 0.16 : 0.12);
      label.position.set(centre.x, o.max[1] + 0.14, centre.z);
      box.userData = label.userData = { kind: 'object', id: o.id };
      this.objectBoxes.add(box, label);
    }
  }

  /** Scan camera path: amber tube drawn through the mesh, direction arrows every metre, green start, red end. */
  setTrajectory(points: number[][] | null) {
    this.trajectory.children.slice().forEach((c) => {
      this.trajectory.remove(c);
      disposeObject(c);
    });
    if (!points || points.length < 2) return;
    const pts = points.map(([x, y, z]) => new THREE.Vector3(x, y, z));
    const overlay = (color: string) => new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 });
    const curve = new THREE.CurvePath<THREE.Vector3>();
    for (let i = 1; i < pts.length; i++) if (!pts[i].equals(pts[i - 1])) curve.add(new THREE.LineCurve3(pts[i - 1], pts[i]));
    if (!curve.curves.length) return;
    const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, Math.min(4000, curve.curves.length * 2), 0.025, 6, false), overlay('#f59e0b'));
    tube.renderOrder = 15;
    this.trajectory.add(tube);

    const cone = new THREE.ConeGeometry(0.06, 0.16, 12).rotateX(Math.PI / 2); // points along +Z
    const length = curve.getLength();
    for (let d = 0.5; d < length; d += 1) {
      const u = d / length;
      const arrow = new THREE.Mesh(cone, overlay('#d97706'));
      arrow.position.copy(curve.getPointAt(u));
      arrow.lookAt(arrow.position.clone().add(curve.getTangentAt(u)));
      arrow.renderOrder = 16;
      this.trajectory.add(arrow);
    }
    [[pts[0], '#16a34a'], [pts[pts.length - 1], '#dc2626']].forEach(([p, color]) => {
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.09, 16, 12), overlay(color as string));
      dot.position.copy(p as THREE.Vector3);
      dot.renderOrder = 16;
      this.trajectory.add(dot);
    });
  }

  setPresence(users: Presence[]) {
    this.presence.children.slice().forEach((c) => {
      this.presence.remove(c);
      disposeObject(c);
    });
    users.forEach((u) => {
      const g = new THREE.Group();
      const dot = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.05, 24), new THREE.MeshBasicMaterial({ color: '#2563eb' }));
      const arrow = new THREE.Mesh(new THREE.ConeGeometry(0.1, 0.3, 3), new THREE.MeshBasicMaterial({ color: '#1d4ed8' }));
      arrow.rotation.x = -Math.PI / 2;
      arrow.position.z = -0.3;
      const heading = new THREE.Group();
      heading.add(arrow);
      heading.rotation.y = u.heading;
      const label = labelSprite(`${u.label} (${u.localized})`, '#1d4ed8', 0.16);
      label.position.y = 0.5;
      g.add(dot, heading, label);
      g.position.set(u.x, u.y + 0.05, u.z);
      this.presence.add(g);
    });
  }

  focus(p: P3) {
    const offset = this.camera.position.clone().sub(this.controls.target);
    this.controls.target.set(p.x, p.y, p.z);
    this.camera.position.copy(this.controls.target).add(offset.setLength(Math.min(offset.length(), 8)));
  }

  // ------------------------------------------------------------ picking

  private down: { x: number; y: number } | null = null;

  private ray(ev: PointerEvent) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
  }

  private meshHit(): PickHit | null {
    if (!this.mesh) return null;
    const hits = this.raycaster.intersectObject(this.mesh, true).filter((h) => !this.clipped(h.point));
    const h = hits[0];
    if (!h || !h.face) return null;
    const normal = h.face.normal.clone().transformDirection(h.object.matrixWorld);
    if (normal.dot(this.raycaster.ray.direction) > 0) normal.negate(); // face the viewer
    return { point: h.point.clone(), normal };
  }

  private handleMove = (ev: PointerEvent) => {
    if (this.chopDrag) {
      this.ray(ev);
      this.dragChop();
      return;
    }
    if (this.eraser) {
      this.ray(ev);
      const p = this.eraseAt();
      this.eraserBall.visible = !!p;
      if (!p) return;
      this.eraserBall.position.set(...p).applyMatrix4(this.content.matrixWorld);
      const s = this.eraseStroke;
      if (!s) return;
      const last = s.points[s.points.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]) < this.eraser.radius * 0.4) return;
      s.points.push(p);
      this.redrawErase();
      return;
    }
    if (this.brush) {
      this.ray(ev);
      const p = this.brushPoint(this.stroke?.y ?? null);
      this.brushRing.visible = !!p;
      if (!p) return;
      this.brushRing.position.copy(p).applyMatrix4(this.content.matrixWorld).setY(this.brushRing.position.y + 0.04);
      const s = this.stroke;
      if (!s) return;
      const last = s.points[s.points.length - 1];
      if (Math.hypot(p.x - last[0], p.z - last[1]) < this.brush.radius * 0.4) return;
      s.points.push([round3(p.x), round3(p.z)]);
      this.redrawStroke();
      return;
    }
    if (this.dragging != null && this.editPts) {
      this.ray(ev);
      const p = this.floorUnderCursor(this.editPts[this.dragging].y);
      if (p) {
        this.editPts[this.dragging].copy(p);
        this.buildRouteEdit();
      }
      return;
    }
    if (!this.picking) {
      this.cursor.visible = false;
      return;
    }
    this.ray(ev);
    const hit = this.meshHit();
    this.cursor.visible = !!hit;
    if (hit) this.cursor.position.copy(hit.point);
  };

  private handleDown = (ev: PointerEvent) => {
    this.down = { x: ev.clientX, y: ev.clientY };
    if (ev.button === 0 && this.chopHandles && this.chopGroup.children.length) {
      this.ray(ev);
      const h = this.raycaster.intersectObjects(this.chopGroup.children.filter((c) => c.userData.chop), false)[0];
      if (h) {
        this.chopDrag = h.object.userData.chop;
        this.controls.enabled = false;
        this.renderer.domElement.setPointerCapture(ev.pointerId);
        return;
      }
    }
    if (this.eraser && ev.button === 0 && !this.gizmoDragging) {
      this.ray(ev);
      const p = this.eraseAt();
      if (!p) return;
      this.eraseStroke = { points: [p], group: new THREE.Group() };
      this.erasePending.add(this.eraseStroke.group);
      this.redrawErase();
      this.controls.enabled = false;
      this.renderer.domElement.setPointerCapture(ev.pointerId);
      return;
    }
    if (this.brush && ev.button === 0 && !this.gizmoDragging) {
      this.ray(ev);
      const p = this.brushPoint(null);
      if (!p) return;
      this.stroke = { y: round3(p.y), points: [[round3(p.x), round3(p.z)]], mesh: null };
      this.redrawStroke();
      this.controls.enabled = false;
      this.renderer.domElement.setPointerCapture(ev.pointerId);
      return;
    }
    if (!this.editPts || ev.button !== 0) return;
    // Grab a waypoint (drag it over the model) or a "+" midpoint (inserts a waypoint there).
    this.ray(ev);
    const h = this.raycaster.intersectObjects(this.routeEdit.children.filter((c) => c.userData.handle), false)[0];
    if (!h) return;
    const { handle, index } = h.object.userData as { handle: 'point' | 'mid'; index: number };
    let i = index;
    if (handle === 'mid') {
      i = index + 1;
      this.editPts.splice(i, 0, h.object.position.clone());
    }
    this.dragging = i;
    this.selectedWaypoint = i;
    this.onWaypointSelect?.(i);
    this.controls.enabled = false;
    this.renderer.domElement.setPointerCapture(ev.pointerId);
    this.buildRouteEdit();
  };

  private redrawStroke() {
    const s = this.stroke;
    if (!s || !this.brush) return;
    if (s.mesh) {
      this.navEdits.remove(s.mesh);
      disposeObject(s.mesh);
    }
    s.mesh = this.strokeMesh(this.brush.mode, s.points, this.brush.radius, s.y);
    (s.mesh.material as THREE.MeshBasicMaterial).opacity = 0.6;
    this.navEdits.add(s.mesh);
  }

  private redrawErase() {
    const s = this.eraseStroke;
    if (!s || !this.eraser) return;
    s.group.children.slice().forEach((c) => {
      s.group.remove(c);
      disposeObject(c);
    });
    s.group.add(this.eraseDots(this.eraser.radius, s.points));
  }

  private handleUp = (ev: PointerEvent) => {
    if (this.chopDrag) {
      this.chopDrag = null;
      this.controls.enabled = true;
      this.renderer.domElement.releasePointerCapture?.(ev.pointerId);
      return;
    }
    if (this.eraseStroke) {
      const s = this.eraseStroke;
      this.eraseStroke = null;
      this.controls.enabled = true;
      this.renderer.domElement.releasePointerCapture?.(ev.pointerId);
      if (this.eraser) this.onErase?.({ radius: this.eraser.radius, points: s.points });
      return;
    }
    if (this.stroke) {
      const s = this.stroke;
      this.stroke = null;
      this.controls.enabled = true;
      this.renderer.domElement.releasePointerCapture?.(ev.pointerId);
      if (this.brush) this.onStroke?.({ mode: this.brush.mode, radius: this.brush.radius, y: s.y, points: s.points });
      return;
    }
    if (this.dragging != null) {
      this.dragging = null;
      this.controls.enabled = true;
      this.renderer.domElement.releasePointerCapture?.(ev.pointerId);
      this.emitRouteEdit();
      return;
    }
    if (!this.down || Math.hypot(ev.clientX - this.down.x, ev.clientY - this.down.y) > 5) return; // was a drag
    this.ray(ev);
    if (this.picking) {
      const hit = this.meshHit();
      if (hit) this.onPick?.(hit);
      return;
    }
    const hits = this.raycaster.intersectObjects([this.markers, this.ads, this.savedRoutes], true);
    for (const h of hits) {
      let o: THREE.Object3D | null = h.object;
      while (o && !o.userData.kind) o = o.parent;
      if (o) {
        this.onMarker?.({ kind: o.userData.kind, id: o.userData.id });
        return;
      }
    }
  };

  // ------------------------------------------------------------ saved routes + route editor

  /** Saved routes between POIs as violet tubes (clickable). The one being edited is drawn by editRoute(). */
  setSavedRoutes(routes: RouteLine[], editingId: string | null) {
    this.savedRoutes.children.slice().forEach((c) => {
      this.savedRoutes.remove(c);
      disposeObject(c);
    });
    routes.forEach((r) => {
      if (r.id === editingId || r.points.length < 2) return;
      const tube = routeTube(r.points.map((p) => new THREE.Vector3(p.x, p.y + 0.05, p.z)), 0.045, '#7c3aed', 0.85);
      tube.userData = { kind: 'route', id: r.id };
      this.savedRoutes.add(tube);
    });
  }

  /** Edit one route: drag the white waypoints over the model, drag a "+" to add a bend. null ends editing. */
  editRoute(points: P3[] | null) {
    this.editPts = points ? points.map((p) => new THREE.Vector3(p.x, p.y, p.z)) : null;
    this.selectedWaypoint = null;
    this.dragging = null;
    this.buildRouteEdit();
  }

  /** Delete the selected waypoint (the two ends stay: they belong to the POIs). */
  deleteSelectedWaypoint() {
    const i = this.selectedWaypoint;
    if (!this.editPts || i == null || i === 0 || i === this.editPts.length - 1 || this.editPts.length <= 2) return;
    this.editPts.splice(i, 1);
    this.selectedWaypoint = null;
    this.onWaypointSelect?.(null);
    this.buildRouteEdit();
    this.emitRouteEdit();
  }

  /** Route points stay on the floor: move on the horizontal plane at the point's height, then drop onto
   *  the floor surface below (follows ramps and steps, never climbs walls or furniture). Map frame. */
  private floorUnderCursor(y: number): THREE.Vector3 | null {
    const toLocal = this.content.matrixWorld.clone().invert();
    const ray = this.raycaster.ray.clone().applyMatrix4(toLocal);
    const onPlane = ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -y), new THREE.Vector3());
    if (!onPlane || !this.mesh) return onPlane;
    const down = new THREE.Raycaster(
      onPlane.clone().setY(y + 0.6).applyMatrix4(this.content.matrixWorld),
      new THREE.Vector3(0, -1, 0),
      0,
      1.6,
    );
    const floor = down.intersectObject(this.mesh, true).find((h) => {
      const n = h.face?.normal.clone().transformDirection(h.object.matrixWorld);
      return n && Math.abs(n.y) > 0.7;
    });
    return floor ? onPlane.setY(this.content.worldToLocal(floor.point.clone()).y) : onPlane;
  }

  private emitRouteEdit() {
    if (this.editPts) this.onRouteEdit?.(this.editPts.map((p) => ({ x: p.x, y: p.y, z: p.z })));
  }

  private buildRouteEdit() {
    this.routeEdit.children.slice().forEach((c) => {
      this.routeEdit.remove(c);
      disposeObject(c);
    });
    const pts = this.editPts;
    if (!pts || pts.length < 2) return;
    this.routeEdit.add(routeTube(pts.map((p) => p.clone().setY(p.y + 0.05)), 0.07, '#f97316', 0.9));
    const handleMat = (color: string, opacity = 1) => new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity });
    pts.forEach((p, i) => {
      const end = i === 0 || i === pts.length - 1;
      const sel = i === this.selectedWaypoint;
      const h = new THREE.Mesh(new THREE.SphereGeometry(end ? 0.16 : 0.13, 20, 14), handleMat(sel ? '#f43f5e' : end ? '#16a34a' : '#ffffff'));
      h.position.copy(p).setY(p.y + 0.05);
      h.renderOrder = 30;
      // Ends are pinned to their POIs; every other waypoint can be dragged.
      if (!end) h.userData = { handle: 'point', index: i };
      const ring = new THREE.Mesh(new THREE.RingGeometry(end ? 0.17 : 0.14, end ? 0.21 : 0.18, 28), handleMat('#f97316'));
      ring.position.copy(h.position);
      ring.renderOrder = 29;
      ring.lookAt(this.camera.position);
      this.routeEdit.add(h, ring);
    });
    for (let i = 0; i < pts.length - 1; i++) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.075, 16, 10), handleMat('#fde68a')); // pale: stands out on the orange route
      m.position.lerpVectors(pts[i], pts[i + 1], 0.5).setY((pts[i].y + pts[i + 1].y) / 2 + 0.05);
      m.renderOrder = 30;
      m.userData = { handle: 'mid', index: i };
      this.routeEdit.add(m);
    }
  }

  dispose() {
    this.disposed = true;
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.clearKeys);
    this.resizeObs.disconnect();
    this.renderer.setAnimationLoop(null);
    this.controls.dispose();
    this.gizmo.detach();
    // Not gizmo.dispose(): in three r169 it calls this.traverse(), which TransformControls (now a
    // Controls, not an Object3D) lacks, so it throws, and an unhandled throw here blanked the whole app
    // when leaving the editor. Disconnecting removes its pointer listeners; its helper's geometry and
    // materials are freed with the scene below.
    this.gizmo.disconnect();
    this.splat?.dispose().catch(() => {});
    if (this.mesh) this.setObjectXray(this.mesh, false);
    this.overlays.forEach((o) => this.setObjectXray(o.model, false));
    this.xrayMat.dispose();
    this.adPanels.forEach((e) => e.panel.dispose()); // stops ad videos
    this.adPanels.clear();
    disposeObject(this.scene);
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

const OBJECT_COLORS = ['#0EA5E9', '#22C55E', '#F59E0B', '#A855F7', '#EF4444', '#14B8A6', '#EC4899', '#84CC16', '#6366F1', '#F97316'];
/** Same colour for the same kind of object everywhere (editor boxes, list chips). */
export function objectColor(cls: string): string {
  let h = 0;
  for (const ch of cls) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return OBJECT_COLORS[h % OBJECT_COLORS.length];
}
