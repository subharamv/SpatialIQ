import * as THREE from 'three';
import { createGltfLoader } from './gltfLoader';
import type { P3 } from '../nav/navmesh';
import { AVATARS, ClipAnimator, HumanoidAnimator, type Animator, type AvatarId } from '../ar/mascot';
import { disposeObject } from './common';

// A person walking a route in the editor, at real scale and pace, to judge a route the way a visitor
// experiences it. Default model: "Cesium Man" (Khronos glTF Sample Assets, CC-BY 4.0 © Cesium; see
// public/models/walker.LICENSE.md). Its texture carries the Cesium logo, a trademark outside that licence,
// so it is replaced with plain colours here. The AR guide characters (ar/mascot.ts) can stand in for it.

export type WalkerAvatar = 'cesium' | AvatarId;
export const WALKER_AVATARS: { id: WalkerAvatar; label: string }[] = [
  { id: 'cesium', label: 'Figure' },
  { id: 'person', label: AVATARS.person.label },
  { id: 'robot', label: AVATARS.robot.label },
];
export const isWalkerAvatar = (v: unknown): v is WalkerAvatar => WALKER_AVATARS.some((a) => a.id === v);

export const WALK_MPS = 1.3; // typical indoor walking pace
const HEIGHT = 1.75; // metres, the default person
const EYE = 1.62; // eye height of that person
export const DEFAULT_HEIGHT = HEIGHT;
export const MIN_HEIGHT = 0.5;
export const MAX_HEIGHT = 2.2;
const LOOK_AHEAD = 0.6; // heading follows the path this far ahead, so turns are smooth
const TURN_RATE = 6; // 1/s, heading smoothing

export type WalkCamera = 'free' | 'follow' | 'eyes';

export interface WalkState {
  playing: boolean;
  /** Metres walked along the route, and its length. */
  dist: number;
  total: number;
  done: boolean;
}

export class Walker {
  readonly object = new THREE.Group();
  private body = new THREE.Group();
  private shadow: THREE.Mesh;
  /** Current height (m): the model and its shadow scale uniformly by height / HEIGHT. */
  private height = HEIGHT;
  private mixer: THREE.AnimationMixer | null = null;
  private action: THREE.AnimationAction | null = null;
  /** Walk / idle for the guide characters (the figure uses its single walk clip via mixer/action). */
  private anim: Animator | null = null;
  private model: THREE.Object3D | null = null;
  private avatarId: WalkerAvatar = 'cesium';
  private loading: Promise<void> | null = null;
  private pts: THREE.Vector3[] = [];
  private cum: number[] = [];
  private yaw = 0;
  total = 0;
  dist = 0;
  playing = false;
  speed = 1;
  /** Driven by the keyboard instead of a route: pose set from outside, legs move at `driveAnim`. */
  driving = false;
  private driveAnim = 0;

  constructor() {
    this.object.visible = false;
    this.object.add(this.body);
    // Soft contact shadow so it reads as standing on the floor.
    const shadow = (this.shadow = new THREE.Mesh(
      new THREE.CircleGeometry(0.32, 32).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: '#000000', transparent: true, opacity: 0.22, depthWrite: false }),
    ));
    shadow.position.y = 0.01;
    this.object.add(shadow);
  }

  get avatar(): WalkerAvatar {
    return this.avatarId;
  }

  /** Swap the character in place; it loads now if the previous one was loaded (or loading). */
  setAvatar(id: WalkerAvatar) {
    if (id === this.avatarId) return;
    const wasLoaded = !!this.loading;
    this.avatarId = id;
    if (this.model) {
      this.body.remove(this.model);
      disposeObject(this.model);
    }
    this.model = null;
    this.mixer = null;
    this.action = null;
    this.anim = null;
    this.loading = null;
    if (wasLoaded) this.load().catch(() => {});
  }

  load(): Promise<void> {
    if (this.loading) return this.loading;
    const id = this.avatarId;
    const p: Promise<void> = createGltfLoader()
      .loadAsync(id === 'cesium' ? '/models/walker.glb' : AVATARS[id].url)
      .then((gltf) => {
        if (this.loading !== p) return; // switched character while this one was loading
        const model = gltf.scene;
        model.updateMatrixWorld(true);
        // Guide characters: animators read the skeleton's rest pose, so set them up before scaling.
        if (id === 'person') this.anim = new HumanoidAnimator(model, () => this.anim?.play('Idle', 0.3, 1));
        else if (id === 'robot') this.anim = new ClipAnimator(model, gltf.animations, () => {});
        model.traverse((o) => {
          const m = o as THREE.Mesh;
          if (!m.isMesh) return;
          // Plain colours instead of the figure's logo texture: orange top (app accent), dark trousers by height.
          if (id === 'cesium') m.material = new THREE.MeshStandardMaterial({ color: '#FF5B1F', roughness: 0.75, metalness: 0 });
          m.castShadow = false;
          m.frustumCulled = false; // skinned bounds do not follow the animation
        });
        // Stand on y = 0, HEIGHT tall, facing +Z (the direction we walk).
        const box = new THREE.Box3().setFromObject(model);
        const s = HEIGHT / Math.max(1e-6, box.max.y - box.min.y);
        model.scale.multiplyScalar(s);
        model.updateMatrixWorld(true);
        const b2 = new THREE.Box3().setFromObject(model);
        model.position.y -= b2.min.y;
        model.position.x -= (b2.min.x + b2.max.x) / 2;
        model.position.z -= (b2.min.z + b2.max.z) / 2;
        this.body.add(model);
        this.model = model;
        if (this.anim) {
          this.anim.play('Idle', 0.01, 1);
          return;
        }
        this.mixer = new THREE.AnimationMixer(model);
        const clip = gltf.animations[0];
        if (clip) {
          this.action = this.mixer.clipAction(clip);
          this.action.play();
        }
      });
    this.loading = p;
    return p;
  }

  /** Walk-cycle speed `rate` (1 = the clip's own pace at WALK_MPS, 0 = standing, negative = backwards). */
  private animate(dt: number, rate: number) {
    if (this.anim) {
      const a = Math.abs(rate);
      if (a > 1.6) this.anim.play('Running', 0.25, rate / 1.8);
      else if (a > 0.05) this.anim.play('Walking', 0.25, rate);
      else this.anim.play('Idle', 0.3, 1);
      this.anim.update(dt);
      return;
    }
    if (this.action) this.action.timeScale = rate;
    this.mixer?.update(dt);
  }

  /** The route to walk (map frame, on the floor). */
  setPath(path: P3[]) {
    this.pts = path.map((p) => new THREE.Vector3(p.x, p.y, p.z));
    this.cum = [0];
    for (let i = 1; i < this.pts.length; i++) this.cum.push(this.cum[i - 1] + this.pts[i].distanceTo(this.pts[i - 1]));
    this.total = this.cum[this.cum.length - 1] ?? 0;
    this.dist = 0;
    this.yaw = this.headingAt(0);
    this.place();
  }

  seek(dist: number) {
    this.dist = THREE.MathUtils.clamp(dist, 0, this.total);
    this.yaw = this.headingAt(this.dist);
    this.place();
  }

  /** Point on the route at a distance along it. */
  pointAt(d: number): THREE.Vector3 {
    const n = this.pts.length;
    if (!n) return new THREE.Vector3();
    if (d <= 0 || n === 1) return this.pts[0].clone();
    if (d >= this.total) return this.pts[n - 1].clone();
    let i = 1;
    while (i < n - 1 && this.cum[i] < d) i++;
    const seg = this.cum[i] - this.cum[i - 1] || 1;
    return this.pts[i - 1].clone().lerp(this.pts[i], (d - this.cum[i - 1]) / seg);
  }

  /** Heading (yaw about +Y, 0 = facing +Z) of the route a little ahead of distance d. */
  private headingAt(d: number): number {
    const a = this.pointAt(d);
    const b = this.pointAt(Math.min(this.total, d + LOOK_AHEAD));
    if (a.distanceToSquared(b) < 1e-6) return this.yaw;
    return Math.atan2(b.x - a.x, b.z - a.z);
  }

  private place() {
    this.object.position.copy(this.pointAt(this.dist));
    this.object.rotation.set(0, this.yaw, 0);
  }

  /** Keyboard driving: put the person here, facing `yaw`; `anim` is the walk-cycle speed (0 = standing). */
  setPose(p: P3, yaw: number, anim: number) {
    this.object.position.set(p.x, p.y, p.z);
    this.yaw = yaw;
    this.object.rotation.set(0, yaw, 0);
    this.driveAnim = anim;
  }

  get heading() {
    return this.yaw;
  }

  /** Advance the walk; returns true when it just reached the end. */
  update(dt: number): boolean {
    if (!this.object.visible) return false;
    if (this.driving) {
      this.animate(dt, this.driveAnim / this.scale);
      return false;
    }
    let arrived = false;
    if (this.playing && this.total > 0) {
      this.dist = Math.min(this.total, this.dist + WALK_MPS * this.speed * dt);
      if (this.dist >= this.total) {
        this.playing = false;
        arrived = true;
      }
      const target = this.headingAt(this.dist);
      const diff = Math.atan2(Math.sin(target - this.yaw), Math.cos(target - this.yaw));
      this.yaw += diff * Math.min(1, dt * TURN_RATE);
      this.place();
    }
    // Legs move only while walking; the clip's pace matches about WALK_MPS at 1×.
    this.animate(dt, this.playing ? this.speed / this.scale : 0);
    return arrived;
  }

  /** Forward direction on the floor. */
  forward(): THREE.Vector3 {
    return new THREE.Vector3(Math.sin(this.yaw), 0, Math.cos(this.yaw));
  }

  eye(): THREE.Vector3 {
    return this.object.position.clone().add(new THREE.Vector3(0, EYE * this.scale, 0));
  }

  /** Resize the person uniformly (same factor on every axis, so proportions stay right). */
  setHeight(h: number) {
    this.height = THREE.MathUtils.clamp(h, MIN_HEIGHT, MAX_HEIGHT);
    this.body.scale.setScalar(this.scale);
    this.shadow.scale.setScalar(this.scale);
  }

  get scale() {
    return this.height / HEIGHT;
  }

  state(): WalkState {
    return { playing: this.playing, dist: this.dist, total: this.total, done: this.total > 0 && this.dist >= this.total };
  }
}
