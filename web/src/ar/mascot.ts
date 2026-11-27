import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { P3 } from '../nav/navmesh';
import { disposeObject } from '../three/common';

// Guide for AR navigation: a character that walks the route a little ahead of the user, waits and
// waves when they fall behind, and celebrates on arrival. Two characters to choose from:
//  - robot:  "RobotExpressive" by Tomás Laulhé, CC0 1.0 (public/models/guide-robot.LICENSE.md), with its own clips.
//  - person: "3D Character Young Boy" by Sunny, CC-BY 4.0 (public/models/guide-person.LICENSE.md). It has no
//            clips, so HumanoidAnimator moves its (Ready Player Me) skeleton in code.

export type AvatarId = 'robot' | 'person';

export interface AvatarInfo {
  label: string;
  url: string;
  /** Height in metres. */
  height: number;
  /** How far ahead of the user it walks (m). */
  lead: number;
  /** Attribution the licence asks for, shown where the guide is chosen. */
  credit?: string;
}

export const AVATARS: Record<AvatarId, AvatarInfo> = {
  robot: { label: 'Robot', url: '/models/guide-robot.glb', height: 0.55, lead: 2.0 },
  person: {
    label: 'Person',
    url: '/models/guide-person.glb',
    height: 1.5,
    lead: 2.8,
    credit: '"3D Character Young Boy" by Sunny (Sketchfab), CC BY 4.0',
  },
};

export const isAvatarId = (v: unknown): v is AvatarId => typeof v === 'string' && v in AVATARS;

const TOO_FAR_EXTRA = 2.5; // wait for the user when they are this much further back than the lead (m)
const WALK_SPEED = 1.1; // the walk cycle's natural pace, used to scale playback

export type Clip = 'Idle' | 'Walking' | 'Running' | 'Wave' | 'ThumbsUp' | 'Dance' | 'Yes';
const ONE_SHOT: Clip[] = ['Wave', 'ThumbsUp', 'Yes'];

export interface Animator {
  current: Clip | null;
  play(name: Clip, fade: number, timeScale: number): void;
  update(dt: number): void;
}

/** The model's own animation clips (the robot). */
export class ClipAnimator implements Animator {
  current: Clip | null = null;
  private mixer: THREE.AnimationMixer;
  private actions = new Map<string, THREE.AnimationAction>();

  constructor(model: THREE.Object3D, clips: THREE.AnimationClip[], onFinished: () => void) {
    this.mixer = new THREE.AnimationMixer(model);
    clips.forEach((clip) => this.actions.set(clip.name, this.mixer.clipAction(clip)));
    ONE_SHOT.forEach((n) => {
      const a = this.actions.get(n);
      if (a) {
        a.setLoop(THREE.LoopOnce, 1);
        a.clampWhenFinished = true;
      }
    });
    this.mixer.addEventListener('finished', onFinished);
  }

  play(name: Clip, fade: number, timeScale: number) {
    const next = this.actions.get(name);
    if (!next) return;
    next.timeScale = timeScale;
    if (name === this.current) return;
    next.reset().fadeIn(fade).play();
    if (this.current) this.actions.get(this.current)?.fadeOut(fade);
    this.current = name;
  }

  update(dt: number) {
    this.mixer.update(dt);
  }
}

/** Extra rotation per bone as model-frame angles [x, y, z] (radians), plus a hip lift (m). The model faces +Z,
 *  +X is its left. For a limb hanging down, -x swings it forward; for the spine, +x leans forward. */
type Pose = { bones: Record<string, [number, number, number]>; hipY: number };

const BONES = ['Hips', 'Spine', 'Spine1', 'Neck', 'Head', 'LeftArm', 'LeftForeArm', 'RightArm', 'RightForeArm', 'LeftUpLeg', 'LeftLeg', 'LeftFoot', 'RightUpLeg', 'RightLeg', 'RightFoot'];
const ONE_SHOT_S: Partial<Record<Clip, number>> = { Wave: 2.4, ThumbsUp: 1.6, Yes: 1.2 };

/** Walk, run, idle, wave and cheer for a humanoid skeleton without clips (Ready Player Me / Mixamo bone
 *  names). Each pose is computed every frame and the poses are cross-faded, like animation clips. */
export class HumanoidAnimator implements Animator {
  current: Clip | null = null;
  private rig = new Map<string, { bone: THREE.Bone; rest: THREE.Quaternion; w: THREE.Quaternion; wInv: THREE.Quaternion; restPos: THREE.Vector3 }>();
  private weights = new Map<Clip, number>();
  private fade = 0.25;
  private timeScale = 1;
  private t = 0;
  private phase = 0;
  private started = 0;
  /** Bring the arms down from the model's A-pose to the sides (rotation about z, per arm). */
  private armDown = { LeftArm: 0, RightArm: 0 };

  constructor(model: THREE.Object3D, private onFinished: () => void) {
    model.updateMatrixWorld(true);
    const rootInv = model.getWorldQuaternion(new THREE.Quaternion()).invert();
    model.traverse((o) => {
      const name = o.name.replace(/_\d+$/, ''); // Sketchfab conversions append _<n>
      if (!(o as THREE.Bone).isBone || !BONES.includes(name) || this.rig.has(name)) return;
      const w = rootInv.clone().multiply(o.getWorldQuaternion(new THREE.Quaternion()));
      this.rig.set(name, { bone: o as THREE.Bone, rest: o.quaternion.clone(), w, wInv: w.clone().invert(), restPos: o.position.clone() });
    });
    for (const side of ['Left', 'Right'] as const) {
      const arm = this.rig.get(`${side}Arm`), fore = this.rig.get(`${side}ForeArm`);
      if (!arm || !fore) continue;
      const a = arm.bone.getWorldPosition(new THREE.Vector3()), b = fore.bone.getWorldPosition(new THREE.Vector3());
      const dir = b.sub(a).applyQuaternion(rootInv);
      const angle = Math.atan2(dir.x, -dir.y); // 0 = hanging straight down, + = out to the model's left
      const target = side === 'Left' ? 0.12 : -0.12;
      this.armDown[`${side}Arm`] = target - angle;
    }
  }

  play(name: Clip, fade: number, timeScale: number) {
    this.timeScale = timeScale;
    if (name === this.current) return;
    this.fade = fade;
    this.current = name;
    this.started = this.t;
  }

  update(dt: number) {
    this.t += dt;
    const cur = this.current;
    if (cur && ONE_SHOT_S[cur] && this.t - this.started > ONE_SHOT_S[cur]!) this.onFinished();
    // Cross-fade: the current pose fades in, the others out.
    const k = Math.min(1, dt / Math.max(0.01, this.fade));
    for (const c of new Set<Clip>([...this.weights.keys(), ...(cur ? [cur] : [])])) {
      const w = (this.weights.get(c) ?? 0) + ((c === cur ? 1 : 0) - (this.weights.get(c) ?? 0)) * k;
      if (w < 0.001 && c !== cur) this.weights.delete(c);
      else this.weights.set(c, w);
    }
    // Step cycle (one full cycle = two steps), faster when running.
    const hz = (this.weights.get('Running') ?? 0) > 0.5 ? 1.45 : 0.95;
    this.phase += dt * Math.PI * 2 * hz * this.timeScale;

    const sum: Record<string, [number, number, number]> = {};
    let hipY = 0, total = 0;
    for (const w of this.weights.values()) total += w;
    for (const [c, w] of this.weights) {
      const p = this.pose(c);
      const f = w / (total || 1);
      for (const [b, r] of Object.entries(p.bones)) {
        const s = (sum[b] ??= [0, 0, 0]);
        s[0] += r[0] * f;
        s[1] += r[1] * f;
        s[2] += r[2] * f;
      }
      hipY += p.hipY * f;
    }
    sum.LeftArm = sum.LeftArm ?? [0, 0, 0];
    sum.RightArm = sum.RightArm ?? [0, 0, 0];
    sum.LeftArm[2] += this.armDown.LeftArm;
    sum.RightArm[2] += this.armDown.RightArm;

    const e = new THREE.Euler(), q = new THREE.Quaternion();
    for (const [name, r] of this.rig) {
      const a = sum[name] ?? [0, 0, 0];
      // A model-frame rotation R applied to the bone in its rest frame: local = rest * (W^-1 R W).
      q.setFromEuler(e.set(a[0], a[1], a[2], 'XYZ'));
      r.bone.quaternion.copy(r.rest).multiply(r.wInv.clone().multiply(q).multiply(r.w));
    }
    const hips = this.rig.get('Hips');
    if (hips) hips.bone.position.copy(hips.restPos).add(new THREE.Vector3(0, hipY, 0).applyQuaternion(hips.wInv).applyQuaternion(hips.rest));
  }

  private pose(c: Clip): Pose {
    const t = this.t, ph = this.phase;
    const s = Math.sin(ph), co = Math.cos(ph);
    switch (c) {
      case 'Walking':
      case 'Running': {
        const run = c === 'Running';
        const leg = run ? 0.7 : 0.42, arm = run ? 0.55 : 0.32;
        // A knee bends while its leg swings forward (thigh moving forward = -cos for the left leg).
        const kneeL = (run ? 0.3 : 0.08) + (run ? 1.2 : 0.55) * Math.max(0, -co);
        const kneeR = (run ? 0.3 : 0.08) + (run ? 1.2 : 0.55) * Math.max(0, co);
        return {
          bones: {
            LeftUpLeg: [-leg * s, 0, 0],
            RightUpLeg: [leg * s, 0, 0],
            LeftLeg: [kneeL, 0, 0],
            RightLeg: [kneeR, 0, 0],
            LeftFoot: [-0.25 * kneeL + 0.15 * s, 0, 0],
            RightFoot: [-0.25 * kneeR - 0.15 * s, 0, 0],
            LeftArm: [arm * s, 0, 0],
            RightArm: [-arm * s, 0, 0],
            LeftForeArm: [run ? -1.2 : -0.25 - 0.15 * Math.max(0, -s), 0, 0],
            RightForeArm: [run ? -1.2 : -0.25 - 0.15 * Math.max(0, s), 0, 0],
            Spine: [run ? 0.16 : 0.04, 0.07 * s, 0],
            Hips: [0, -0.06 * s, 0],
            Neck: [run ? -0.1 : -0.02, 0, 0],
          },
          hipY: (run ? 0.05 : 0.025) * (Math.abs(co) - 0.6),
        };
      }
      case 'Wave':
        return {
          bones: {
            RightArm: [-0.35, 0, -2.35],
            RightForeArm: [0, 0, -0.45 + 0.4 * Math.sin(t * 9)],
            LeftForeArm: [-0.15, 0, 0],
            Head: [0.05, 0, -0.08],
            Spine: [0.02 * Math.sin(t * 2), 0, 0],
          },
          hipY: 0,
        };
      case 'ThumbsUp':
      case 'Yes':
      case 'Dance': {
        const bounce = Math.abs(Math.sin(t * 5.5));
        return {
          bones: {
            LeftArm: [-0.2, 0, 2.3 + 0.15 * Math.sin(t * 5.5)],
            RightArm: [-0.2, 0, -2.3 - 0.15 * Math.sin(t * 5.5)],
            LeftForeArm: [0, 0, 0.35],
            RightForeArm: [0, 0, -0.35],
            Spine: [0, 0, 0.06 * Math.sin(t * 2.75)],
            LeftLeg: [0.25 * bounce, 0, 0],
            RightLeg: [0.25 * bounce, 0, 0],
            LeftUpLeg: [-0.12 * bounce, 0, 0],
            RightUpLeg: [-0.12 * bounce, 0, 0],
            Head: [-0.1, 0, 0],
          },
          hipY: -0.04 * bounce,
        };
      }
      default: // Idle: breathing, a slow look around, arms relaxed
        return {
          bones: {
            Spine: [0.015 * Math.sin(t * 1.8), 0, 0],
            Spine1: [0.01 * Math.sin(t * 1.8), 0, 0],
            Head: [0.03 * Math.sin(t * 0.7), 0.18 * Math.sin(t * 0.45), 0],
            LeftForeArm: [-0.12, 0, 0],
            RightForeArm: [-0.12, 0, 0],
            LeftArm: [0, 0, 0.02 * Math.sin(t * 1.8)],
            RightArm: [0, 0, -0.02 * Math.sin(t * 1.8)],
          },
          hipY: 0,
        };
    }
  }
}

export class GuideMascot {
  readonly object = new THREE.Group();
  private model: THREE.Object3D | null = null;
  private anim: Animator | null = null;
  private shadow: THREE.Mesh;
  private loading: Promise<void> | null = null;
  private avatarId: AvatarId = 'robot';
  private placed = false;
  private arrivedAt = 0;
  private yaw = 0;
  enabled = true;

  constructor() {
    this.object.visible = false;
    // Soft contact shadow so it reads as standing on the floor.
    this.shadow = new THREE.Mesh(
      new THREE.CircleGeometry(1, 32).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: '#000000', transparent: true, opacity: 0.28, depthWrite: false }),
    );
    this.shadow.position.y = 0.005;
    this.shadow.renderOrder = 4;
    this.object.add(this.shadow);
  }

  get avatar(): AvatarId {
    return this.avatarId;
  }

  private get info() {
    return AVATARS[this.avatarId];
  }

  /** Switch character. The new one loads now if the old one was loaded (or loading). */
  setAvatar(id: AvatarId) {
    if (id === this.avatarId) return;
    const wasLoaded = !!this.loading;
    this.avatarId = id;
    if (this.model) {
      this.object.remove(this.model);
      disposeObject(this.model);
    }
    this.model = null;
    this.anim = null;
    this.loading = null;
    if (wasLoaded) this.load().catch(() => (this.enabled = false));
  }

  load() {
    if (this.loading) return this.loading;
    const id = this.avatarId;
    const info = this.info;
    const p = new GLTFLoader().loadAsync(info.url).then((gltf) => {
      if (this.loading !== p) return; // switched character while this one was loading
      const model = gltf.scene;
      const finished = () => this.play(this.arrivedAt ? 'Dance' : 'Idle');
      // Animators read the skeleton's rest pose, so set them up before scaling.
      this.anim = id === 'person' ? new HumanoidAnimator(model, finished) : new ClipAnimator(model, gltf.animations, finished);
      const box = new THREE.Box3().setFromObject(model);
      const h = box.max.y - box.min.y || 1;
      model.scale.setScalar(info.height / h);
      model.position.y = (-box.min.y * info.height) / h;
      model.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) m.frustumCulled = false;
      });
      this.shadow.scale.setScalar(info.height * 0.3);
      this.object.add(model);
      this.model = model;
      this.play('Idle');
    });
    this.loading = p;
    return p;
  }

  private play(name: Clip, fade = 0.25, timeScale = 1) {
    this.anim?.play(name, fade, timeScale);
  }

  /** Per frame. `path` starts at the user (map frame); empty = no route. dt in seconds. */
  update(dt: number, path: P3[], user: P3 | null, arrived: boolean) {
    this.anim?.update(dt);
    const active = this.enabled && !!this.anim && !!user && (path.length > 1 || arrived);
    this.object.visible = active;
    if (!active || !user) {
      this.placed = false;
      this.arrivedAt = 0;
      return;
    }

    if (arrived) {
      if (!this.arrivedAt) {
        this.arrivedAt = performance.now();
        this.play('ThumbsUp');
      }
      this.faceTowards(user, dt, 4);
      return;
    }
    this.arrivedAt = 0;

    const target = pointAlong(path, this.info.lead);
    const pos = this.object.position;
    if (!this.placed) {
      pos.set(target.x, target.y, target.z);
      this.placed = true;
    }
    const distUser = Math.hypot(pos.x - user.x, pos.z - user.z);
    const toTarget = new THREE.Vector3(target.x - pos.x, 0, target.z - pos.z);
    const gap = toTarget.length();

    if (distUser > this.info.lead + TOO_FAR_EXTRA && gap < 0.5) {
      // The user fell behind: turn round, wave them on.
      this.faceTowards(user, dt, 5);
      if (this.anim?.current !== 'Wave') this.play('Wave');
      return;
    }
    // Walk toward the lead point at up to a brisk walk; faster if it has to catch up.
    const speed = Math.min(gap / 0.6, gap > 2 ? 2.2 : 1.3);
    if (gap > 0.05) {
      const step = Math.min(gap, speed * dt);
      pos.addScaledVector(toTarget.normalize(), step);
      pos.y += (target.y - pos.y) * Math.min(1, dt * 6);
      this.turnTo(Math.atan2(toTarget.x, toTarget.z), dt, 8);
    }
    if (speed > 1.6) this.play('Running', 0.25, speed / 2.2);
    else if (speed > 0.15) this.play('Walking', 0.25, THREE.MathUtils.clamp(speed / WALK_SPEED, 0.6, 1.4));
    else {
      this.play('Idle');
      this.faceTowards(user, dt, 3);
    }
  }

  private faceTowards(p: P3, dt: number, rate: number) {
    const pos = this.object.position;
    this.turnTo(Math.atan2(p.x - pos.x, p.z - pos.z), dt, rate);
  }

  /** The model faces +Z; smooth yaw toward `goal`. */
  private turnTo(goal: number, dt: number, rate: number) {
    const d = ((goal - this.yaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    this.yaw += d * Math.min(1, dt * rate);
    this.object.rotation.y = this.yaw;
  }
}

/** Point `s` metres along a polyline (clamped to its end). */
export function pointAlong(path: P3[], s: number): P3 {
  let left = s;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    if (left <= len && len > 0) {
      const k = left / len;
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: a.z + (b.z - a.z) * k };
    }
    left -= len;
  }
  return path[path.length - 1] ?? { x: 0, y: 0, z: 0 };
}
