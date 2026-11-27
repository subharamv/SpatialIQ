import * as THREE from 'three';
import { createGltfLoader } from '../three/gltfLoader';
import { strToU8, zipSync } from 'fflate';
import { adReady, api, fileUrl, type Ad, type Anchor, type MapStats, type Poi, type Route } from '../api';
import { nearestOnPolyline, planRoute } from '../nav/routing';
import { Navigator, pathLength, type P3 } from '../nav/navmesh';
import { adKey, adPanel, type AdPanel } from '../three/adPanel';
import { disposeObject } from '../three/common';
import { CameraReader, rgbaToJpeg } from './cameraReader';
import { quadMatrix3d } from '../three/quadTransform';
import { VisualLocalizer, type SyncStatus } from './visualLocalizer';
import { GeoLocalizer, headingOf, type GeoFix, type GeoHint, type GeoState } from './geoLocalizer';
import { GuideMascot, type AvatarId } from './mascot';
import { arPoiMarker, guidance, NavMinimap, RouteGuide, type Guidance } from './navGuide';
import { ScanCoverage, type CoverageStats } from './scanCoverage';
import type { ScanProfile } from './scanProfile';
import { QrDetector, type QrHit } from './qrDetect';
import { cornerOrders, intrinsicsFromProjection, poseFromCorners, poseToGlCameraMatrix, reprojectionError } from './qrPose';

export type LocalizedBy = 'none' | 'qr' | 'vps' | 'geo' | 'visual';
export type MeshOverlay = 'off' | 'wireframe' | 'occlude';

export interface ArStatus {
  running: boolean;
  localized: LocalizedBy;
  message: string;
  hitValid: boolean;
  /** POI placement aims at: the scanned model (exact, matches the editor), an ARCore surface, or nothing. */
  placeTarget: 'model' | 'surface' | null;
  qrInView: string | null;
  /** "Scan QR" focus mode: scanning as fast as the phone allows. */
  qrFocus: boolean;
  route: { poi: string; distance: number; arrived: boolean; guidance: Guidance | null } | null;
  /** Live sync with the scan's visual features (SpatialIQ VPS): state and confidence. */
  sync: SyncStatus | null;
  /** 0..1 trust in the current position (1 = QR code), shown in AR and used to gate POI placement. */
  confidence: number;
  /** Live geometric localization (auto-locate from the surroundings). */
  geo: { state: GeoState; message: string } | null;
  scanFrames: number;
  /** Scan mode: recording frames (false until Start scan, and while paused). */
  scanning: boolean;
  hintLevel: 'ok' | 'info' | 'warn';
  coverage: CoverageStats | null;
  scanDiag: { accepted: number; fast: number; noCamera: number; noDepth: number; lowDepth: number; tooClose: number; unchanged: number; shown: number; dropped: number } | null;
  /** The ad the user is looking at (shown for a moment after they look away), with its wall video's sound state. */
  ad?: { ad: Ad; muted: boolean } | null;
  /** Nearest ad within reach that the user faces: where it is on screen (0..1) for a tap-to-play button. */
  adPrompt?: { ad: Ad; x: number; y: number; dist: number; playing: boolean } | null;
  /** Live snaps (collect mode): taken / uploaded in this session, and the burst in progress. */
  snaps?: { taken: number; uploaded: number; failed: number; burstLeft: number; error: string };
}

export interface ArOptions {
  mapId: string | null; // null in scan mode for a new map
  mode: 'navigate' | 'scan';
  pois: Poi[];
  anchors: Anchor[];
  /** Hand-edited routes between POIs (navigation follows them). */
  routes?: Route[];
  /** Ads on the walls (only live ones with something to show are drawn). */
  ads?: Ad[];
  stats: MapStats | null;
  navigator: Navigator | null;
  vpsAvailable: boolean;
  /** The map has visual features from its scan (server providers.visual). */
  visualAvailable?: boolean;
  clientLabel: string;
  onStatus: (s: ArStatus) => void;
  onPresence?: (p: { x: number; y: number; z: number; heading: number; localized: LocalizedBy }) => void;
}

// QR codes are only looked for while "Scan QR" is on (or the page was opened from a code): each look reads a
// camera frame back from the GPU and decodes it, which costs battery and heat for nothing on maps without codes.
const QR_FOCUS_INTERVAL_MS = 40;
/** "Scan QR" turns itself off after this long without finding a code. */
const QR_FOCUS_TIMEOUT_MS = 25_000;
/** XR render resolution (1 = native). */
const XR_SCALE = 0.75;
/** A code pose whose "up" is tilted more than this from gravity is a misread (e.g. corners in the wrong order). */
const QR_MAX_TILT_DEG = 20;
// Default scan settings (Balanced on a mid-range phone); the scan screen picks a profile per device (scanProfile.ts).
// Furniture (table tops, beds, cupboard doors) is scanned from close up: frames were dropped as
// "too close" when half the view was nearer than 50 cm. Phone depth works from ~20-30 cm.
const SCAN_TOO_CLOSE_M = 0.3;

const DEFAULT_SCAN_PROFILE: ScanProfile = {
  quality: 'balanced', photoMaxSide: 1024, jpegQuality: 0.85, intervalMs: 333, maxFrames: 1200, frameKb: 230, maxMinutes: 6.7,
  tier: 'medium', why: '',
};
/** Ads: looked at (screen centre on the panel) this long counts as a view and shows the ad card. */
const AD_DWELL_MS = 800;
/** The card stays this long after looking away, so its buttons can be tapped. */
const AD_LINGER_MS = 4000;
/** Panels further than this are not "looked at" (and rays through walls to far ads are ignored). */
const AD_RANGE_M = 12;
/** Wall videos play within this distance and pause beyond it (battery). */
const AD_PLAY_M = 10;
/** Within this distance (and facing the panel) a play / open button appears on the ad. */
const AD_PROMPT_M = 4;
/** Live snaps: frames per burst, time between them, image size. */
const SNAP_BURST = 6;
const SNAP_GAP_MS = 700;
const SNAP_MAX_SIDE = 1280;
// Camera axis fix for MultiSet right-handed poses (forward axis is not documented).
const MULTISET_CAMERA_FIX = new URLSearchParams(location.search).get('msfix') ?? 'y180';

/** Yaw-only version of a map->AR transform that keeps `pivotMap` where it lands.
 *  Both frames are gravity-aligned (+Y up), so any pitch/roll is measurement error. */
export function levelTransform(T: THREE.Matrix4, pivotMap: THREE.Vector3): THREE.Matrix4 {
  const zAxis = new THREE.Vector3(0, 0, 1).transformDirection(T);
  const yaw = Math.atan2(zAxis.x, zAxis.z);
  const R = new THREE.Matrix4().makeRotationY(yaw);
  const pivotAr = pivotMap.clone().applyMatrix4(T);
  const rotatedPivot = pivotMap.clone().applyMatrix4(R);
  return R.setPosition(pivotAr.sub(rotatedPivot));
}

/** three.js calls XRWebGLBinding.getDepthInformation() every frame once 'depth-sensing' is enabled,
 *  but Chrome throws InvalidStateError for that call on a cpu-optimized session. The throw happens
 *  inside three's XR frame callback before it requests the next frame, so the loop dies and the
 *  camera freezes as soon as tracking starts. Returning null instead lets three skip GPU depth. */
function patchGpuDepthLookup() {
  const proto = (globalThis as { XRWebGLBinding?: { prototype: { getDepthInformation?: (v: XRView) => unknown; __safeDepth?: boolean } } })
    .XRWebGLBinding?.prototype;
  if (!proto?.getDepthInformation || proto.__safeDepth) return;
  const original = proto.getDepthInformation;
  proto.getDepthInformation = function (this: unknown, view: XRView) {
    try {
      return original.call(this, view);
    } catch {
      return null;
    }
  };
  proto.__safeDepth = true;
}

function poseDelta(a: THREE.Matrix4, b: THREE.Matrix4) {
  const pa = new THREE.Vector3().setFromMatrixPosition(a);
  const pb = new THREE.Vector3().setFromMatrixPosition(b);
  const qa = new THREE.Quaternion().setFromRotationMatrix(a);
  const qb = new THREE.Quaternion().setFromRotationMatrix(b);
  return { dist: pa.distanceTo(pb), angle: (qa.angleTo(qb) * 180) / Math.PI };
}

export class ArEngine {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera();
  private session: XRSession | null = null;
  private hitSource: XRHitTestSource | null = null;
  private glBinding: XRWebGLBinding | null = null;
  private reader: CameraReader | null = null;

  private mapRoot = new THREE.Group();
  private markers = new THREE.Group();
  private adGroup = new THREE.Group();
  private adPanels = new Map<string, { key: string; ad: Ad; panel: AdPanel }>();
  private adRay = new THREE.Raycaster();
  private adLook: { id: string | null; since: number } = { id: null, since: 0 };
  private adShown: { id: string; until: number } | null = null;
  /** Ads already counted as viewed in this AR session. */
  private adViewed = new Set<string>();
  private guide = new RouteGuide();
  private mascot = new GuideMascot();
  private lastFrameT = 0;
  private minimap = new NavMinimap();
  private path: P3[] = [];
  /** The planned route to the destination (kept stable; this.path is the part still ahead). */
  private plan: P3[] = [];
  private guidanceInfo: Guidance | null = null;
  private wrongWay = false;
  private navCanvas: HTMLCanvasElement | null = null;
  private wrongSince = 0;
  private geo: GeoLocalizer | null = null;
  private visual: VisualLocalizer | null = null;
  private visualFlash = 0;
  private overlayMode: MeshOverlay = 'off';
  private meshOverlay: THREE.Object3D | null = null;
  private reticle: THREE.Mesh;

  private T_ar_map: THREE.Matrix4 | null = null;
  private target: THREE.Matrix4 | null = null;
  private blendStart = 0;
  private localizedBy: LocalizedBy = 'none';
  private qrSamples: { anchor: string; T: THREE.Matrix4; t: number }[] = [];
  private lastVps: THREE.Matrix4 | null = null;
  private vpsRequested = false;
  private vpsBusy = false;

  private camAr = new THREE.Matrix4();
  private hitAr: THREE.Vector3 | null = null;
  private routeTo: Poi | null = null;
  private routeState = { t: 0, from: new THREE.Vector3(1e9, 0, 0), distance: 0, arrived: false };
  private last = { qr: 0, capture: 0, nav: 0, presence: 0, status: 0, markers: 0, minimap: 0, ads: 0, place: 0, snap: 0 };
  private qrInView: string | null = null;
  private qr = new QrDetector();
  private qrBusy = false;
  private qrFocus = false;
  private qrMisses = 0;
  private qrFocusSince = 0;
  private message = 'Starting AR';

  private capture: { frames: object[]; files: Record<string, Uint8Array> } = { frames: [], files: {} };
  private pending: Promise<unknown>[] = [];
  private coverage: ScanCoverage | null = null;
  private lastCapturePose: { T: THREE.Matrix4; t: number } | null = null;
  private lastStoredAt = 0;
  /** Why scan frames were accepted or skipped (shown with &debug=1). */
  private scanDiag = { accepted: 0, fast: 0, noCamera: 0, noDepth: 0, lowDepth: 0, tooClose: 0, unchanged: 0 };
  private hintLevel: 'ok' | 'info' | 'warn' = 'info';

  constructor(private opts: ArOptions) {
    // No MSAA and a smaller XR framebuffer (below): the camera image is drawn by the system at full quality,
    // only our overlays render at 75 % - far less GPU work, so the phone stays cooler on long sessions.
    this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.xr.enabled = true;
    this.renderer.domElement.style.display = 'none';
    document.body.appendChild(this.renderer.domElement);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x888888, 2.5));
    const key = new THREE.DirectionalLight(0xffffff, 1.4); // shading for the mascot
    key.position.set(1, 3, 2);
    this.scene.add(key);
    this.mapRoot.matrixAutoUpdate = false;
    this.mapRoot.visible = false;
    this.mapRoot.add(this.markers, this.adGroup, this.guide.object, this.mascot.object);
    this.scene.add(this.mapRoot);
    if (opts.mode === 'navigate' && opts.mapId && opts.visualAvailable) {
      this.visual = new VisualLocalizer(opts.mapId, (T, conf, first) => this.applyVisualSync(T, conf, first),
        (T, camAr) => this.visualCandidate(T, camAr));
    }
    if (opts.mode === 'navigate' && opts.mapId) {
      this.geo = new GeoLocalizer(opts.mapId, (fix) => this.applyGeoFix(fix));
      const plans = opts.stats?.floorplans ?? [];
      if (plans.length) this.minimap.load(opts.mapId, plans, plans[0].y);
    }

    const ring = new THREE.RingGeometry(0.07, 0.1, 32).rotateX(-Math.PI / 2);
    this.reticle = new THREE.Mesh(ring, new THREE.MeshBasicMaterial({ color: '#22d3ee' }));
    this.reticle.matrixAutoUpdate = false;
    this.reticle.visible = false;
    this.scene.add(this.reticle);

    this.setPois(opts.pois);
    if (opts.mode === 'navigate') this.setAds(opts.ads ?? []);
    if (opts.mode === 'scan') {
      this.coverage = new ScanCoverage();
      this.scene.add(this.coverage.object);
    }
  }

  // ------------------------------------------------------------ session

  static async supported(): Promise<boolean> {
    return !!navigator.xr && (await navigator.xr.isSessionSupported('immersive-ar').catch(() => false));
  }

  async start(overlay: HTMLElement) {
    const scan = this.opts.mode === 'scan';
    // Navigate mode asks for depth too (optional): it drives auto-locate from the surroundings.
    const init: XRSessionInit & { depthSensing?: object } = {
      requiredFeatures: ['local-floor', ...(scan ? ['depth-sensing', 'camera-access'] : [])],
      optionalFeatures: ['hit-test', 'dom-overlay', ...(scan ? [] : ['camera-access', ...(this.geo ? ['depth-sensing'] : [])])],
      domOverlay: { root: overlay },
      depthSensing: { usagePreference: ['cpu-optimized'], dataFormatPreference: ['luminance-alpha', 'float32'] },
    };

    patchGpuDepthLookup();
    const session = await navigator.xr!.requestSession('immersive-ar', init);
    this.session = session;
    session.addEventListener('end', () => this.handleEnd());

    this.renderer.xr.setReferenceSpaceType('local-floor');
    this.renderer.xr.setFramebufferScaleFactor(XR_SCALE);
    await this.renderer.xr.setSession(session);
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    try {
      this.glBinding = new XRWebGLBinding(session, gl);
      this.reader = new CameraReader(gl);
    } catch {
      this.glBinding = null;
    }
    if (session.requestHitTestSource) {
      const viewer = await session.requestReferenceSpace('viewer');
      this.hitSource = (await session.requestHitTestSource({ space: viewer })) ?? null;
    }
    const depth = (session as XRSession & { enabledFeatures?: string[] }).enabledFeatures?.includes('depth-sensing') ?? false;
    this.hasDepth = depth;
    if (!scan && !depth) this.geo = null; // no depth on this phone: QR / VPS only
    if (this.geo && this.opts.mapId) api.warmGeometry(this.opts.mapId).catch(() => undefined);
    this.message = scan
      ? 'Camera ready. Choose a quality below, then tap Start scan.'
      : this.geo
        ? 'Pan slowly across walls and furniture to find your position, or scan a QR code'
        : 'Point the camera at a SpatialIQ QR code to localize';
    this.renderer.setAnimationLoop((t, frame) => this.onFrame(t, frame));
  }

  async stop() {
    await this.session?.end().catch(() => undefined);
  }

  private handleEnd() {
    this.renderer.setAnimationLoop(null);
    this.adPanels.forEach((e) => e.panel.video?.pause());
    this.adShown = null;
    this.session = null;
    this.hitSource = null;
    this.message = 'AR stopped';
    this.emit(true);
  }

  dispose() {
    this.qr.dispose();
    this.renderer.setAnimationLoop(null);
    this.adPanels.forEach((e) => e.panel.dispose());
    this.adPanels.clear();
    disposeObject(this.scene);
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // ------------------------------------------------------------ frame loop

  /** An exception here would stop three's XR loop for good (frozen camera), so report it and carry on. */
  private onFrame(t: number, frame?: XRFrame) {
    try {
      this.frameStep(t, frame);
    } catch (e) {
      console.error('AR frame error', e);
      this.coach(`AR error: ${(e as Error).message}`, 'warn');
      this.emit();
    }
  }

  private frameStep(t: number, frame?: XRFrame) {
    if (!frame) return;
    const ref = this.renderer.xr.getReferenceSpace();
    const pose = ref && frame.getViewerPose(ref);
    if (ref && pose) {
      const view = pose.views[0];
      this.camAr.fromArray(view.transform.matrix);
      this.camProj.fromArray(view.projectionMatrix);

      if (this.hitSource) {
        const hits = frame.getHitTestResults(this.hitSource);
        const hp = hits[0]?.getPose(ref);
        this.reticle.visible = !!hp;
        if (hp) {
          this.reticle.matrix.fromArray(hp.transform.matrix);
          this.hitAr = new THREE.Vector3().setFromMatrixPosition(this.reticle.matrix);
        } else this.hitAr = null;
      }
      if (this.placing && t - this.last.place > 140) {
        this.last.place = t;
        this.aimAtModel();
      }
      if (this.placing && this.placeHit && this.T_ar_map) {
        // The ring sits on the scanned surface the crosshair points at (wall, door, floor or object).
        const p = this.placeHit.point.clone().applyMatrix4(this.mapRoot.matrix);
        const n = this.placeHit.normal.clone().transformDirection(this.mapRoot.matrix);
        const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), n);
        this.reticle.matrix.compose(p.addScaledVector(n, 0.005), q, new THREE.Vector3(1, 1, 1));
        this.reticle.visible = true;
      }

      const cam = view.camera;
      if (cam && this.glBinding && this.reader) {
        if (this.qrFocus && t - this.qrFocusSince > QR_FOCUS_TIMEOUT_MS) {
          this.qrFocus = false;
          this.qrInView = null;
          this.coach('No QR code found. Tap Scan QR to try again, or keep panning to sync with the scan.', 'info');
          this.emit(true);
        }
        if (this.opts.mode === 'navigate' && this.qrFocus && !this.qrBusy && t - this.last.qr > QR_FOCUS_INTERVAL_MS) {
          this.last.qr = t;
          this.scanQr(view, cam);
        }
        if (this.opts.mode === 'navigate' && this.vpsRequested && !this.vpsBusy) {
          this.vpsRequested = false;
          this.queryVps(view, cam);
        }
        if (this.opts.mode === 'scan' && this.scanning && t - this.last.capture > this.scanProfile.intervalMs) {
          this.last.capture = t;
          this.captureFrame(frame, view, cam);
        }
      } else if (this.opts.mode === 'scan' && t - this.last.capture > this.scanProfile.intervalMs) {
        // Without the camera image nothing can be captured: say so instead of waiting silently.
        this.last.capture = t;
        this.scanDiag.noCamera++;
        if (this.scanDiag.noCamera > 6) {
          this.coach(
            !this.glBinding || !this.reader
              ? 'This browser cannot read the AR camera image. Use Chrome on Android with Google Play Services for AR.'
              : 'No camera image: allow Camera for this site (Chrome ⋮ › Settings › Site settings › Camera), then restart the scan',
            'warn',
          );
        }
      }

      if (this.snapBurst && t - this.last.snap > SNAP_GAP_MS) {
        if (cam && this.glBinding && this.reader) {
          this.last.snap = t;
          this.takeSnap(frame, view, cam, t);
        } else if (t - this.snapBurst.started > 2500) {
          // No camera image in this session: say so instead of waiting forever.
          this.snapBurst = null;
          this.snapState.burstLeft = 0;
          this.snapState.error = 'No camera image: allow Camera for this site in Chrome settings, then restart AR';
          this.emit(true);
        }
      }
      if (this.visual && cam && this.glBinding && this.reader && !this.qrFocus && this.visual.due(t)) {
        const { rgba, w, h, s } = this.readCamera(cam, 960);
        const K0 = intrinsicsFromProjection(view.projectionMatrix, cam.width, cam.height);
        this.visual.submit(rgba, w, h, { fx: K0.fx / s, fy: K0.fy / s, cx: K0.cx / s, cy: K0.cy / s }, this.camAr.clone(), t);
      }
      if (this.visualFlash && t > this.visualFlash) {
        this.visualFlash = 0;
        if (this.overlayMode === 'off') this.setMeshOverlay('off', false);
      }
      if (this.visual && this.localizedBy === 'none' && this.visual.status.state === 'searching' && !this.geo?.message) {
        this.message = this.visual.status.message;
      }

      if (this.geo) {
        const depth = (frame as XRFrame & { getDepthInformation?: (v: XRView) => XRCPUDepthInformation | null }).getDepthInformation?.(view);
        if (depth) this.geo.addDepth(depth, view, t);
        this.geo.tick(t, this.target ?? this.T_ar_map, this.camAr);
        if (this.localizedBy === 'none' && this.geo.message) this.message = this.geo.message;
      }

      this.blend(t);
      if (t - this.last.nav > 500) {
        this.last.nav = t;
        this.updateRoute();
      }
      this.guide.update(t);
      if (this.navCanvas && this.routeTo && t - this.last.minimap > 33) {
        this.last.minimap = t;
        this.drawNavMinimap(this.navCanvas);
      }
      const dt = this.lastFrameT ? Math.min(0.1, (t - this.lastFrameT) / 1000) : 0;
      this.lastFrameT = t;
      const u = this.userInMap();
      this.mascot.update(dt, this.routeState.arrived ? [] : this.path, u ? { x: u.x, y: u.y - 1.4, z: u.z } : null, !!this.routeTo && this.routeState.arrived);
      if (t - this.last.markers > 100) {
        this.last.markers = t;
        this.scaleMarkers();
      }
      if (t - this.last.ads > 150) {
        this.last.ads = t;
        this.updateAds(t);
      }
      this.placeAdElement();
      if (t - this.last.presence > 1000) {
        this.last.presence = t;
        this.sendPresence();
      }
    }
    this.renderer.render(this.scene, this.camera);
    if (t - this.last.status > 200) {
      this.last.status = t;
      this.emit();
    }
  }

  private emit(force = false) {
    void force;
    this.updateGuidance();
    this.opts.onStatus({
      running: !!this.session,
      localized: this.localizedBy,
      message: this.message,
      hitValid: this.placing ? !!this.placeHit || !!this.hitAr : !!this.hitAr,
      placeTarget: this.placing ? (this.placeHit ? 'model' : this.hitAr ? 'surface' : null) : null,
      qrInView: this.qrInView,
      qrFocus: this.qrFocus,
      route: this.routeTo
        ? { poi: this.routeTo.name, distance: this.routeState.distance, arrived: this.routeState.arrived, guidance: this.guidanceInfo }
        : null,
      geo: this.geo ? { state: this.geo.state, message: this.geo.message } : null,
      sync: this.visual ? { ...this.visual.status } : null,
      confidence: this.confidence(),
      ad: this.shownAd(),
      adPrompt: this.adPrompt,
      snaps: { ...this.snapState },
      scanFrames: this.capture.frames.length,
      scanning: this.scanning,
      hintLevel: this.hintLevel,
      coverage: this.coverage?.stats() ?? null,
      scanDiag: this.coverage ? { ...this.scanDiag, shown: this.coverage.stats().points, dropped: this.coverage.dropped } : null,
    });
  }

  // ------------------------------------------------------------ live snaps (collect mode)

  private snapBurst: { id: string; left: number; index: number; note: string; started: number } | null = null;
  private hasDepth = false;
  private snapState = { taken: 0, uploaded: 0, failed: 0, burstLeft: 0, error: '' };

  /** Capture a burst of camera frames (image, intrinsics, AR pose, depth, the current fix and the depth
   *  cloud auto-locate has collected) and upload them as live snaps: the test and training data for sync. */
  captureSnaps(note = '', count = SNAP_BURST) {
    if (!this.opts.mapId || this.snapBurst) return;
    this.snapBurst = { id: Math.random().toString(36).slice(2, 10), left: count, index: 0, note, started: performance.now() };
    this.snapState.burstLeft = count;
    this.snapState.error = '';
    this.emit(true);
  }

  private takeSnap(frame: XRFrame, view: XRView, cam: XRCamera, t: number) {
    const b = this.snapBurst!;
    // Count the frame first: whatever fails below, the burst moves on (and says why) instead of stalling.
    b.left--;
    this.snapState.burstLeft = b.left;
    if (b.left <= 0) this.snapBurst = null;
    try {
      this.takeSnapNow(frame, view, cam, t, b);
    } catch (e) {
      this.snapState.failed++;
      this.snapState.error = (e as Error).message || 'capture failed';
      this.emit(true);
    }
  }

  private takeSnapNow(frame: XRFrame, view: XRView, cam: XRCamera, t: number, b: NonNullable<ArEngine['snapBurst']>) {
    const K0 = intrinsicsFromProjection(view.projectionMatrix, cam.width, cam.height);
    const { rgba, w, h, s } = this.readCamera(cam, SNAP_MAX_SIDE);
    const meta: Record<string, unknown> = {
      K: [K0.fx / s, K0.fy / s, K0.cx / s, K0.cy / s],
      width: w,
      height: h,
      camera: this.camAr.toArray(),
      // The fix shown at this moment (AR -> map): the reference the offline tests compare against.
      T_map_ar: this.T_ar_map ? this.T_ar_map.clone().invert().toArray() : null,
      localized_by: this.localizedBy,
      confidence: this.confidence(),
      burst: b.id,
      index: b.index,
      note: b.note,
      t: Math.round(t),
      device: navigator.userAgent.slice(0, 160),
    };
    let depth: XRCPUDepthInformation | null | undefined = null;
    try {
      // Throws when the session has no CPU depth (not granted, or GPU-only): the snap is still useful without it.
      if (this.hasDepth) depth = (frame as XRFrame & { getDepthInformation?: (v: XRView) => XRCPUDepthInformation | null }).getDepthInformation?.(view);
    } catch {
      depth = null;
    }
    let depthBuf: Float32Array | null = null;
    if (depth) {
      const DW = 160;
      const DH = Math.round((DW * cam.height) / cam.width);
      depthBuf = new Float32Array(DW * DH);
      for (let j = 0; j < DH; j++) for (let i = 0; i < DW; i++) depthBuf[j * DW + i] = depth.getDepthInMeters((i + 0.5) / DW, (j + 0.5) / DH) || 0;
      meta.depth_size = [DW, DH];
    }
    const cloud = this.geo?.cloud(t) ?? null;
    const mapId = this.opts.mapId!;
    b.index++;
    this.snapState.taken++;
    (async () => {
      const fd = new FormData();
      fd.append('image', await rgbaToJpeg(rgba, w, h, 0.92), 'image.jpg');
      fd.append('meta', JSON.stringify(meta));
      if (depthBuf) fd.append('depth', new Blob([depthBuf.buffer as ArrayBuffer]), 'depth.bin');
      if (cloud && cloud.length) fd.append('cloud', new Blob([cloud.buffer as ArrayBuffer]), 'cloud.bin');
      await api.createSnap(mapId, fd);
      this.snapState.uploaded++;
    })()
      .catch((e) => {
        this.snapState.failed++;
        this.snapState.error = (e as Error).message;
      })
      .finally(() => this.emit(true));
    this.emit(true);
  }

  private readCamera(cam: XRCamera, maxSide: number) {
    const s = Math.max(1, Math.max(cam.width, cam.height) / maxSide);
    const w = Math.round(cam.width / s);
    const h = Math.round(cam.height / s);
    const tex = this.glBinding!.getCameraImage(cam);
    const rgba = this.reader!.read(tex, w, h);
    this.renderer.resetState();
    return { rgba, w, h, s };
  }

  // ------------------------------------------------------------ localization: map transform

  private blendMs = 300;

  private applyTransform(T: THREE.Matrix4, by: LocalizedBy, blendMs = 300) {
    if (!this.T_ar_map) {
      this.T_ar_map = T.clone();
      this.mapRoot.matrix.copy(T);
      this.mapRoot.matrixWorldNeedsUpdate = true;
      this.mapRoot.visible = true;
    } else {
      if (this.target) this.T_ar_map = this.mapRoot.matrix.clone(); // continue from where the blend is now
      this.target = T.clone();
      this.blendStart = performance.now();
      this.blendMs = blendMs;
    }
    this.localizedBy = by;
    this.routeState.from.set(1e9, 0, 0); // force re-route
    this.emit();
  }

  private blend(t: number) {
    if (!this.target || !this.T_ar_map) return;
    const k = Math.min(1, (t - this.blendStart) / this.blendMs);
    const p0 = new THREE.Vector3(), p1 = new THREE.Vector3();
    const q0 = new THREE.Quaternion(), q1 = new THREE.Quaternion();
    const sc = new THREE.Vector3();
    this.T_ar_map.decompose(p0, q0, sc);
    this.target.decompose(p1, q1, sc);
    const m = new THREE.Matrix4().compose(p0.lerp(p1, k), q0.slerp(q1, k), new THREE.Vector3(1, 1, 1));
    this.mapRoot.matrix.copy(m);
    this.mapRoot.matrixWorldNeedsUpdate = true;
    if (k >= 1) {
      this.T_ar_map = this.target;
      this.target = null;
    }
  }

  /** Fix from matching the depth cloud to the map: snap on the first one, glide on tracking updates. */
  private applyGeoFix(fix: GeoFix) {
    if (fix.mode === 'global') {
      this.applyTransform(fix.T_ar_map, 'geo');
      this.message = 'Located from your surroundings';
      this.hintLevel = 'ok';
      const plans = this.opts.stats?.floorplans ?? [];
      const u = this.userInMap();
      if (u && plans.length && this.opts.mapId) this.minimap.load(this.opts.mapId, plans, u.y - 1.4);
      return;
    }
    if (!this.T_ar_map) return;
    // Tracking: slow glide so drift corrections are not felt as jumps; QR stays the label if it was a QR fix.
    const by = this.localizedBy === 'none' ? 'geo' : this.localizedBy;
    this.applyTransform(fix.T_ar_map, by, 900);
  }

  /** The scan's visual features agree on a position over several frames. QR stays the label (it is exact);
   *  otherwise visual sync takes over from depth-only auto-locate. */
  private applyVisualSync(T_ar_map: THREE.Matrix4, confidence: number, first: boolean) {
    if (this.localizedBy === 'qr') return; // a QR fix is exact; visual tracking only follows it
    if (first || this.localizedBy !== 'visual') {
      this.applyTransform(T_ar_map, 'visual');
      this.coach(`Synced with the scan · ${Math.round(confidence * 100)}% confidence`, 'ok');
      // Show the scanned room over the camera for a moment, so the user sees it lines up.
      if (this.overlayMode === 'off') {
        this.setMeshOverlay('wireframe', false);
        this.visualFlash = performance.now() + 3000;
      }
      const plans = this.opts.stats?.floorplans ?? [];
      const u = this.userInMap();
      if (u && plans.length && this.opts.mapId) this.minimap.load(this.opts.mapId, plans, u.y - 1.4);
      return;
    }
    this.applyTransform(T_ar_map, 'visual', 900); // tracking: glide, no jumps
  }

  /** While placing a POI the scan is checked more often, so the confidence shown is fresh. */
  setPrecise(on: boolean) {
    if (this.visual) this.visual.fast = on;
  }

  private confidence(): number {
    switch (this.localizedBy) {
      case 'qr':
        return 1;
      case 'visual':
        return this.visual?.status.confidence ?? 0.5;
      case 'vps':
        return 0.8;
      case 'geo':
        return Math.max(0.5, this.visual?.status.state === 'synced' ? this.visual.status.confidence : 0.5);
      default:
        return 0;
    }
  }

  /** "I'm about here, facing this way" from the floor plan (map frame). Restarts the global search. */
  /** A visual match too weak to trust still says roughly where the user is and faces: the depth match then
   *  searches only there (1.5 m, ±35°), which is what makes it fast and unambiguous. */
  private visualCandidate(T_ar_map: THREE.Matrix4, camAr: THREE.Matrix4) {
    if (!this.geo || this.localizedBy !== 'none') return;
    const camMap = T_ar_map.clone().invert().multiply(camAr);
    const p = new THREE.Vector3().setFromMatrixPosition(camMap);
    const heading = headingOf(new THREE.Vector3(0, 0, -1).transformDirection(camMap));
    this.geo.setAutoHint({ x: p.x, z: p.z, radius: 1.5, heading }, performance.now());
  }

  setGeoHint(h: GeoHint | null) {
    this.geo?.setHint(h);
  }

  /** Map-frame position of a point given in AR space. */
  toMap(pAr: THREE.Vector3): THREE.Vector3 | null {
    if (!this.T_ar_map) return null;
    return pAr.clone().applyMatrix4(this.T_ar_map.clone().invert());
  }

  // ------------------------------------------------------------ QR anchors

  /** A SpatialIQ link to this map without an anchor (e.g. the portal's "Open on a phone" code). */
  private isMapLink(data: string) {
    try {
      const u = new URL(data);
      return u.pathname === '/ar' && u.searchParams.get('map') === this.opts.mapId;
    } catch {
      return false;
    }
  }

  private anchorFromPayload(data: string): Anchor | null | 'other-map' {
    let anchorId: string | null = null;
    let mapId: string | null = null;
    try {
      const u = new URL(data);
      anchorId = u.searchParams.get('anchor');
      mapId = u.searchParams.get('map');
    } catch {
      return null;
    }
    if (mapId && mapId !== this.opts.mapId) return 'other-map';
    return this.opts.anchors.find((a) => a.id === anchorId) ?? null;
  }

  /** "Scan QR" mode: scan every other frame at higher resolution until a code gives a fix. */
  setQrFocus(on: boolean) {
    this.qrFocus = on;
    this.qrMisses = 0;
    this.qrFocusSince = performance.now();
    if (!on) this.qrInView = null;
    if (on) this.coach('Point at the QR code so it fills about a third of the screen. Hold still for a moment.', 'info');
    this.emit();
  }

  /** Grab the camera image now and decode it in the background: the AR loop never waits for the decoder. */
  private scanQr(view: XRView, cam: XRCamera) {
    const { rgba, w, h, s } = this.readCamera(cam, 1440);
    const K0 = intrinsicsFromProjection(view.projectionMatrix, cam.width, cam.height);
    const K = { fx: K0.fx / s, fy: K0.fy / s, cx: K0.cx / s, cy: K0.cy / s };
    const camAr = this.camAr.clone(); // camera pose when the image was taken
    this.qrBusy = true;
    this.qr
      .detectRgba(rgba, w, h)
      .then((hits) => this.handleQr(hits, K, camAr))
      .catch(() => undefined)
      .finally(() => (this.qrBusy = false));
  }

  private handleQr(hits: QrHit[], K: { fx: number; fy: number; cx: number; cy: number }, camAr: THREE.Matrix4) {
    if (!this.session) return;
    const code = hits.find((x) => this.anchorFromPayload(x.data) && this.anchorFromPayload(x.data) !== 'other-map') ?? hits[0];
    if (!code) {
      this.qrInView = null;
      if (this.qrFocus && ++this.qrMisses % 40 === 0) {
        this.coach('No QR code found yet. On a bright screen, lower its brightness or tilt the phone to avoid glare; move closer.', 'warn');
      }
      return;
    }
    this.qrMisses = 0;
    const anchor = this.anchorFromPayload(code.data);
    if (anchor === 'other-map') {
      this.qrInView = 'other map';
      this.coach('This QR code belongs to a different map', 'warn');
      return;
    }
    if (!anchor) {
      // Read fine, but it carries no position: say so instead of waiting silently.
      this.qrInView = 'unknown';
      this.coach(
        this.isMapLink(code.data)
          ? 'This QR code only opens the map; it has no position. Scan a QR anchor (portal › QR codes) to localize.'
          : 'Not a SpatialIQ QR anchor. Scan a QR anchor created in the portal (QR codes tab).',
        'warn',
      );
      return;
    }
    this.qrInView = anchor.label;
    const side = Math.hypot(code.corners[1].x - code.corners[0].x, code.corners[1].y - code.corners[0].y);
    if (side < 40) {
      this.coach(`QR "${anchor.label}" seen. Move closer.`, 'info');
      return;
    }
    const anchorPos = new THREE.Vector3(anchor.x, anchor.y, anchor.z);
    const T_map_qr = new THREE.Matrix4().compose(
      anchorPos,
      new THREE.Quaternion(anchor.qx, anchor.qy, anchor.qz, anchor.qw),
      new THREE.Vector3(1, 1, 1),
    );
    const T_qr_map = T_map_qr.clone().invert();

    // Detectors differ in where they start the corner list (the native one may start at another corner,
    // or go the other way round). Try the reported order first, then the others: the right one gives a
    // level map (both frames are gravity-aligned) and reprojects the corners exactly.
    let raw: THREE.Matrix4 | null = null;
    let bestTilt = 180;
    for (const corners of cornerOrders(code.corners)) {
      const pose = poseFromCorners(corners, anchor.size_m, K);
      if (reprojectionError(pose, corners, anchor.size_m, K) > 4) continue;
      const cand = camAr.clone().multiply(new THREE.Matrix4().fromArray(poseToGlCameraMatrix(pose))).multiply(T_qr_map);
      const tilt = THREE.MathUtils.radToDeg(new THREE.Vector3(0, 1, 0).transformDirection(cand).angleTo(new THREE.Vector3(0, 1, 0)));
      bestTilt = Math.min(bestTilt, tilt);
      if (tilt <= QR_MAX_TILT_DEG) {
        raw = cand;
        break;
      }
    }
    if (!raw) {
      this.coach(
        bestTilt < 180
          ? `QR "${anchor.label}" read, but it is not hanging the way it was placed in the portal. Mount it upright and flat at its spot (a code on a tilted screen cannot place you).`
          : `QR "${anchor.label}" read. Hold the phone steady and square to the code.`,
        'warn',
      );
      return;
    }
    const T = levelTransform(raw, anchorPos);

    const now = performance.now();
    this.qrSamples = this.qrSamples.filter((x) => x.anchor === anchor.id && now - x.t < 2500);
    this.qrSamples.push({ anchor: anchor.id, T, t: now });
    if (this.qrSamples.length < 3) {
      this.message = `Reading QR "${anchor.label}"…`;
      return;
    }
    const recent = this.qrSamples.slice(-3);
    const consistent = recent.every((x) => {
      const d = poseDelta(x.T, recent[0].T);
      return d.dist < 0.03 && d.angle < 2;
    });
    if (!consistent) {
      this.coach(`Reading QR "${anchor.label}"… hold still`, 'info');
      return;
    }

    // Average the three samples.
    const p = new THREE.Vector3();
    recent.forEach((x) => p.add(new THREE.Vector3().setFromMatrixPosition(x.T)));
    p.multiplyScalar(1 / recent.length);
    const avg = new THREE.Matrix4().extractRotation(recent[1].T).setPosition(p);
    this.qrSamples = [];
    this.applyTransform(avg, 'qr');
    this.visual?.anchorTo(avg);
    this.qrFocus = false;
    this.coach(`Localized with QR "${anchor.label}"`, 'ok');
  }

  // ------------------------------------------------------------ VPS (MultiSet provider)

  requestVps() {
    this.vpsRequested = true;
    this.message = 'Localizing with VPS…';
  }

  private queryVps(view: XRView, cam: XRCamera) {
    if (!this.opts.mapId) return;
    this.vpsBusy = true;
    const { rgba, w, h, s } = this.readCamera(cam, 1280);
    const K0 = intrinsicsFromProjection(view.projectionMatrix, cam.width, cam.height);
    const camAtCapture = this.camAr.clone();
    const mapId = this.opts.mapId;
    (async () => {
      try {
        const fd = new FormData();
        fd.append('image', await rgbaToJpeg(rgba, w, h), 'frame.jpg');
        fd.append('fx', String(K0.fx / s));
        fd.append('fy', String(K0.fy / s));
        fd.append('cx', String(K0.cx / s));
        fd.append('cy', String(K0.cy / s));
        fd.append('width', String(w));
        fd.append('height', String(h));
        fd.append('provider', 'multiset');
        const r = await api.localize(mapId, fd);
        if (!r.pose_found || !r.position || !r.rotation) {
          this.message = 'VPS found no match. Point at a feature-rich area.';
          return;
        }
        const camPos = new THREE.Vector3(r.position.x, r.position.y, r.position.z);
        const T_map_cam = new THREE.Matrix4().compose(
          camPos,
          new THREE.Quaternion(r.rotation.x, r.rotation.y, r.rotation.z, r.rotation.w),
          new THREE.Vector3(1, 1, 1),
        );
        if (MULTISET_CAMERA_FIX === 'y180') T_map_cam.multiply(new THREE.Matrix4().makeRotationY(Math.PI));
        if (MULTISET_CAMERA_FIX === 'x180') T_map_cam.multiply(new THREE.Matrix4().makeRotationX(Math.PI));
        const T = levelTransform(camAtCapture.multiply(T_map_cam.invert()), camPos);

        // Consistency gate: a VPS fix far from the current one must be confirmed by a second fix.
        if (this.T_ar_map) {
          const d = poseDelta(T, this.T_ar_map);
          const confirmed = this.lastVps && poseDelta(T, this.lastVps).dist < 0.5;
          this.lastVps = T;
          if ((d.dist > 1 || d.angle > 10) && !confirmed) {
            this.message = 'VPS result disagrees with current position; checking again…';
            this.vpsRequested = true;
            return;
          }
        }
        this.applyTransform(T, 'vps');
        this.message = `Localized with VPS (confidence ${(r.confidence ?? 0).toFixed(2)})`;
      } catch (e) {
        this.message = `VPS error: ${(e as Error).message}`;
      } finally {
        this.vpsBusy = false;
      }
    })();
  }

  // ------------------------------------------------------------ POIs and routes

  setPois(pois: Poi[]) {
    this.opts.pois = pois;
    this.markers.children.slice().forEach((c) => {
      this.markers.remove(c);
      disposeObject(c);
    });
    pois.forEach((p) => this.markers.add(arPoiMarker(p)));
    if (this.routeTo && !pois.find((p) => p.id === this.routeTo!.id)) this.setRoute(null);
    this.highlightDestination();
  }

  /** Destination pin stands out; the others fade back while a route is active. */
  private highlightDestination() {
    this.markers.children.forEach((g) => {
      const dim = !!this.routeTo && g.userData.id !== this.routeTo.id;
      g.traverse((o) => {
        const mat = (o as THREE.Mesh).material as THREE.Material & { opacity: number; transparent: boolean } | undefined;
        if (!mat) return;
        mat.userData.baseOpacity ??= mat.transparent ? mat.opacity : 1;
        mat.transparent = true;
        mat.opacity = mat.userData.baseOpacity * (dim ? 0.35 : 1);
      });
    });
  }

  /** Keep pin heads and labels readable at a distance (constant-ish screen size). */
  private scaleMarkers() {
    if (!this.T_ar_map || !this.markers.children.length) return;
    const cam = this.userInMap();
    if (!cam) return;
    const p = new THREE.Vector3();
    this.markers.children.forEach((g) => {
      const head = g.getObjectByName('scalable');
      if (!head) return;
      head.getWorldPosition(p); // AR frame
      const d = p.applyMatrix4(this.mapRoot.matrix.clone().invert()).distanceTo(cam);
      const dest = this.routeTo && g.userData.id === this.routeTo.id;
      head.scale.setScalar(THREE.MathUtils.clamp(d / 3, 1, 6) * (dest ? 1.3 : 1));
    });
  }

  setAnchors(anchors: Anchor[]) {
    this.opts.anchors = anchors;
  }

  // ------------------------------------------------------------ ads

  /** Live ads with a picture, video or YouTube poster; only changed ones are rebuilt (videos keep playing). */
  setAds(ads: Ad[]) {
    this.opts.ads = ads;
    const shown = ads.filter((a) => a.active && adReady(a));
    const ids = new Set(shown.map((a) => a.id));
    this.adPanels.forEach((e, id) => {
      if (ids.has(id)) return;
      this.adGroup.remove(e.panel.object);
      e.panel.dispose();
      this.adPanels.delete(id);
    });
    shown.forEach((a) => {
      const key = adKey(a);
      const e = this.adPanels.get(a.id);
      if (e && e.key === key) {
        e.ad = a; // link, button text, counters
        return;
      }
      if (e) {
        this.adGroup.remove(e.panel.object);
        e.panel.dispose();
      }
      const panel = adPanel(a);
      this.adGroup.add(panel.object);
      this.adPanels.set(a.id, { key, ad: a, panel });
    });
    if (this.adShown && !ids.has(this.adShown.id)) this.adShown = null;
  }

  /** Turn the sound of a wall video on or off. Call from a tap (browsers only allow sound after one). */
  toggleAdSound(id: string) {
    const v = this.adPanels.get(id)?.panel.video;
    if (!v) return;
    v.muted = !v.muted;
    v.play().catch(() => undefined);
    this.emit();
  }

  private shownAd(): ArStatus['ad'] {
    const e = this.adShown && this.adPanels.get(this.adShown.id);
    return e ? { ad: e.ad, muted: e.panel.video?.muted ?? true } : null;
  }

  /** Which ad is under the screen centre; count a view after a short look; play wall videos nearby. */
  private camProj = new THREE.Matrix4();
  private adPrompt: ArStatus['adPrompt'] = null;

  /** The nearest ad within AD_PROMPT_M whose front the user faces and that is on screen. */
  private findAdPrompt(user: THREE.Vector3 | null) {
    this.adPrompt = null;
    if (!user) return;
    const camPos = new THREE.Vector3().setFromMatrixPosition(this.camAr);
    const toCam = this.camAr.clone().invert();
    let best: NonNullable<ArStatus['adPrompt']> | null = null;
    this.adPanels.forEach((e) => {
      if (!e.ad.active) return;
      const dist = user.distanceTo(new THREE.Vector3(e.ad.x, e.ad.y, e.ad.z));
      if (dist > AD_PROMPT_M) return;
      const c = e.panel.object.getWorldPosition(new THREE.Vector3()); // AR frame
      const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(e.panel.object.getWorldQuaternion(new THREE.Quaternion()));
      if (normal.dot(camPos.clone().sub(c).normalize()) < 0.15) return; // behind or edge-on
      const ndc = c.clone().applyMatrix4(toCam).applyMatrix4(this.camProj);
      if (Math.abs(ndc.x) > 0.95 || Math.abs(ndc.y) > 0.95 || ndc.z > 1) return; // off screen
      if (!best || dist < best.dist) {
        best = { ad: e.ad, x: (ndc.x + 1) / 2, y: (1 - ndc.y) / 2, dist, playing: !!e.panel.video && !e.panel.video.muted && !e.panel.video.paused };
      }
    });
    this.adPrompt = best;
  }

  private adElement: {
    id: string; el: HTMLElement; w: number; h: number; controls: HTMLElement | null;
    quad: [number, number][] | null; floating: boolean;
  } | null = null;

  /** Pin a page element (the YouTube player) onto ad `id`'s screen in AR: it is moved every frame so it
   *  covers the panel exactly, at any angle; `controls` (play / sound / stop) follow the panel's lower edge.
   *  The element keeps one size (only its transform changes), so the player never re-lays itself out.
   *  null detaches it. */
  attachAdElement(id: string | null, el?: HTMLElement | null, w = 640, h = 360, controls: HTMLElement | null = null) {
    const prev = this.adElement;
    if (prev && prev.id !== id) this.setAdPoster(prev.id, true);
    this.adElement = id && el ? { id, el, w, h, controls, quad: null, floating: false } : null;
    if (id && el) this.setAdPoster(id, false);
  }

  /** The panel's poster (thumbnail) is hidden while the real player covers it, so no second image shows at the edges. */
  private setAdPoster(id: string, on: boolean) {
    const screen = this.adPanels.get(id)?.panel.object.getObjectByName('screen');
    if (screen) screen.visible = on;
  }

  /** Distance (m) from the user to an ad, or null before the first fix. */
  adDistance(id: string): number | null {
    const e = this.adPanels.get(id);
    const user = this.T_ar_map ? this.userInMap() : null;
    return e && user ? user.distanceTo(new THREE.Vector3(e.ad.x, e.ad.y, e.ad.z)) : null;
  }

  private placeAdElement() {
    const a = this.adElement;
    if (!a) return;
    const e = this.adPanels.get(a.id);
    const host = a.el.parentElement;
    if (!host) return;
    const W = host.clientWidth;
    const H = host.clientHeight;
    let target: [number, number][] | null = null;
    if (e && this.T_ar_map) {
      this.mapRoot.updateMatrixWorld(true);
      const toCam = this.camAr.clone().invert();
      const hw = e.ad.width_m / 2;
      const hh = e.ad.height_m / 2;
      const q: [number, number][] = [];
      for (const [x, y] of [[-hw, hh], [hw, hh], [hw, -hh], [-hw, -hh]]) {
        const p = new THREE.Vector3(x, y, 0.004).applyMatrix4(e.panel.object.matrixWorld).applyMatrix4(toCam);
        if (p.z > -0.05) break; // a corner behind the camera: no sensible on-screen shape
        p.applyMatrix4(this.camProj);
        q.push([((p.x + 1) / 2) * W, ((1 - p.y) / 2) * H]);
      }
      const onScreen = q.length === 4 && q.some(([x, y]) => x > 0 && y > 0 && x < W && y < H);
      if (onScreen) target = q;
    }
    // Off its panel (not synced, behind you, off screen): a small window at the top right, same element size.
    const floating = !target;
    if (!target) {
      const fw = Math.min(W * 0.62, 360);
      const fh = (fw * a.h) / a.w;
      const x1 = W - 12;
      const y0 = 84;
      target = [[x1 - fw, y0], [x1, y0], [x1, y0 + fh], [x1 - fw, y0 + fh]];
    }
    // Smooth small frame-to-frame jitter (tracking noise, sync glides); follow big moves at once.
    const prev = a.quad;
    if (prev && floating === a.floating) {
      const jump = Math.max(...target.map(([x, y], i) => Math.hypot(x - prev[i][0], y - prev[i][1])));
      const k = jump < 2 ? 0 : jump > 60 ? 1 : 0.55;
      target = target.map(([x, y], i) => [prev[i][0] + (x - prev[i][0]) * k, prev[i][1] + (y - prev[i][1]) * k]);
    } else if (prev && floating !== a.floating) {
      a.el.classList.add('ad-video-moving'); // CSS transition between panel and window
      setTimeout(() => a.el.classList.remove('ad-video-moving'), 300);
    }
    a.quad = target;
    a.floating = floating;
    a.el.toggleAttribute('data-floating', floating);
    a.el.style.transform = quadMatrix3d(a.w, a.h, target);
    a.el.style.visibility = 'visible';
    if (a.controls) {
      // Under the panel's lower edge, centred; kept on screen.
      const cx = Math.min(W - 90, Math.max(90, (target[2][0] + target[3][0]) / 2));
      const cy = Math.min(H - 150, Math.max(70, Math.max(target[2][1], target[3][1]) + 10));
      a.controls.style.transform = `translate(${cx.toFixed(1)}px, ${cy.toFixed(1)}px) translateX(-50%)`;
      a.controls.style.visibility = 'visible';
    }
  }

  private updateAds(t: number) {
    const user = this.T_ar_map ? this.userInMap() : null;
    this.mapRoot.updateMatrixWorld(true);
    this.findAdPrompt(user);
    this.adPanels.forEach((e) => {
      const v = e.panel.video;
      if (!v) return;
      const near = !!user && user.distanceTo(new THREE.Vector3(e.ad.x, e.ad.y, e.ad.z)) < AD_PLAY_M;
      if (near && v.paused) v.play().catch(() => undefined);
      else if (!near && !v.paused) {
        v.pause();
        v.muted = true;
      }
    });
    if (!user || !this.adPanels.size) {
      this.adLook = { id: null, since: t };
      this.adShown = null;
      return;
    }

    // Rays only hit a panel's front face (the screen is single-sided), so ads seen from behind a wall don't count.
    this.mapRoot.updateMatrixWorld(true);
    this.adRay.set(new THREE.Vector3().setFromMatrixPosition(this.camAr), new THREE.Vector3(0, 0, -1).transformDirection(this.camAr));
    this.adRay.far = AD_RANGE_M;
    const screens = [...this.adPanels.values()].map((e) => e.panel.object.getObjectByName('screen')).filter((o): o is THREE.Object3D => !!o);
    const hit = this.adRay.intersectObjects(screens, false)[0];
    const id: string | null = hit?.object.parent?.userData.id ?? null;

    if (id !== this.adLook.id) this.adLook = { id, since: t };
    if (id && t - this.adLook.since >= AD_DWELL_MS) {
      this.adShown = { id, until: t + AD_LINGER_MS };
      if (!this.adViewed.has(id)) {
        this.adViewed.add(id);
        api.adEvent(id, 'view');
      }
    }
    if (this.adShown && t > this.adShown.until) this.adShown = null;
  }

  setRoutes(routes: Route[]) {
    this.opts.routes = routes;
    this.plan = []; // saved routes changed: re-plan on the next tick
  }

  floorFor(y: number): number {
    const floors = this.opts.stats?.floors ?? [];
    let best = 0;
    floors.forEach((f) => {
      if (y >= f.y - 0.5) best = f.level;
    });
    return best;
  }

  /** Map-frame point under the reticle, if localized: on the scanned model when the crosshair hits it
   *  (exactly where the editor shows the surface), else on the ARCore surface. */
  reticleInMap(): THREE.Vector3 | null {
    if (this.placing && this.placeHit) return this.placeHit.point.clone();
    return this.hitAr ? this.toMap(this.hitAr) : null;
  }

  private placing = false;
  private placeMesh: THREE.Object3D | null = null;
  private placeMeshLoading: Promise<void> | null = null;
  private placeHit: { point: THREE.Vector3; normal: THREE.Vector3 } | null = null;
  private placeRay = new THREE.Raycaster();

  /** POI placement mode: aims at the map mesh (loaded once, never drawn). */
  setPlacing(on: boolean) {
    this.placing = on;
    this.placeHit = null;
    if (on && !this.placeMesh && !this.placeMeshLoading && this.opts.mapId) {
      this.placeMeshLoading = createGltfLoader()
        .loadAsync(fileUrl(this.opts.mapId, 'mesh.glb'))
        .then((gltf) => {
          gltf.scene.updateMatrixWorld(true); // map frame: used for ray casts only, not added to the scene
          this.placeMesh = gltf.scene;
        })
        .catch(() => undefined);
    }
  }

  /** Crosshair ray (camera centre) into the map mesh, in the map frame. */
  private aimAtModel() {
    this.placeHit = null;
    if (!this.placeMesh || !this.T_ar_map) return;
    const toMap = this.mapRoot.matrix.clone().invert();
    const origin = new THREE.Vector3().setFromMatrixPosition(this.camAr).applyMatrix4(toMap);
    const dir = new THREE.Vector3(0, 0, -1).transformDirection(this.camAr).transformDirection(toMap);
    this.placeRay.set(origin, dir);
    this.placeRay.far = 8;
    const hit = this.placeRay.intersectObject(this.placeMesh, true)[0];
    if (!hit || !hit.face) return;
    const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
    if (n.dot(dir) > 0) n.negate(); // face the user
    this.placeHit = { point: hit.point.clone(), normal: n };
  }

  userInMap(): THREE.Vector3 | null {
    return this.toMap(new THREE.Vector3().setFromMatrixPosition(this.camAr));
  }

  /** Show or hide the guide (loads the model on first use). */
  setMascot(on: boolean) {
    this.mascot.enabled = on;
    if (on) this.mascot.load().catch(() => (this.mascot.enabled = false));
  }

  /** Which character guides (robot or person); swaps it in place if one is showing. */
  setAvatar(id: AvatarId) {
    this.mascot.setAvatar(id);
  }

  setRoute(poi: Poi | null) {
    this.routeTo = poi;
    if (poi && this.mascot.enabled) this.mascot.load().catch(() => (this.mascot.enabled = false));
    this.routeState = { t: 0, from: new THREE.Vector3(1e9, 0, 0), distance: 0, arrived: false };
    this.path = [];
    this.plan = []; // new destination: plan from scratch
    this.guidanceInfo = null;
    this.wrongSince = 0;
    this.setWrongWay(false);
    this.guide.setPath([]);
    this.highlightDestination();
    this.updateRoute();
  }

  /** User heading in the map frame (radians, 0 = -z). */
  private headingInMap(): number {
    const T = this.T_ar_map ? this.T_ar_map.clone().invert() : new THREE.Matrix4();
    return headingOf(new THREE.Vector3(0, 0, -1).transformDirection(this.camAr).transformDirection(T).setY(0));
  }

  private updateRoute() {
    const nav = this.opts.navigator;
    const user = this.userInMap();
    if (!this.routeTo || !nav || !user) return;
    const foot: P3 = { x: user.x, y: user.y - 1.4, z: user.z };
    const target: P3 = { x: this.routeTo.x, y: this.routeTo.y, z: this.routeTo.z };
    const horiz = Math.hypot(user.x - target.x, user.z - target.z);
    const wasArrived = this.routeState.arrived;
    this.routeState.arrived = horiz < 1.5;
    // Stable route: plan once, then follow the user along it. Re-planning every few steps (as before)
    // reshaped the whole line continuously; now it only happens when the user leaves the route, on
    // arrival changes, or (if they drifted) every 10 s in case a better way opened up.
    const join = this.plan.length > 1 ? nearestOnPolyline(this.plan, foot) : null;
    const offRoute = join ? join.dist : Infinity;
    const age = performance.now() - this.routeState.t;
    if (!join || offRoute > 1.0 || wasArrived !== this.routeState.arrived || (age > 10_000 && offRoute > 0.4)) {
      this.routeState.from.copy(user);
      this.routeState.t = performance.now();
      this.plan = planRoute(nav, foot, this.routeTo, this.opts.routes ?? []);
      this.guide.setPath(this.routeState.arrived ? [] : this.plan);
      if (!this.plan.length && !this.routeState.arrived) this.message = 'No walkable route found to this destination';
    }
    // The part of the route still ahead (from the user's projection onto it) drives the instruction,
    // remaining distance, mini-map and guide robot.
    const j = this.plan.length > 1 ? nearestOnPolyline(this.plan, foot) : null;
    this.path = j ? [{ ...j.point }, ...this.plan.slice(j.seg + 1)] : this.plan;
    if (j) this.guide.startAt = pathLength([...this.plan.slice(0, j.seg + 1), j.point]);
    this.routeState.distance = this.path.length ? pathLength(this.path) : horiz;
    this.updateGuidance();
  }

  /** Instruction, direction cue and wrong-way check from the current route and heading.
   *  Runs every status update (5x a second) so the arrow follows the phone as the user turns. */
  private updateGuidance() {
    if (!this.routeTo) return;
    if (this.routeState.arrived) {
      this.guidanceInfo = { maneuver: 'arrive', inMeters: 0, remaining: 0, etaMin: 0 };
      this.setWrongWay(false);
      return;
    }
    const user = this.userInMap();
    if (user && this.path.length > 1) {
      // The route starts where the user was at the last re-plan; start it at their feet for the cue.
      const live = [{ x: user.x, y: user.y - 1.4, z: user.z }, ...this.path.slice(1)];
      const g = guidance(live, this.headingInMap());
      const off = Math.abs(g.offDeg ?? 0);
      // Hysteresis: facing away for ~1 s turns the warning on; turning back under 70 deg turns it off.
      const now = performance.now();
      if (off > 110) this.wrongSince ||= now;
      else if (off < 70) this.wrongSince = 0;
      this.setWrongWay(!!this.wrongSince && now - this.wrongSince > 1000);
      this.guidanceInfo = { ...g, wrongWay: this.wrongWay };
    } else this.guidanceInfo = null;
  }

  private setWrongWay(on: boolean) {
    if (on === this.wrongWay) return;
    this.wrongWay = on;
    this.guide.setWarning(on);
    if (on) navigator.vibrate?.([80, 60, 80]);
  }

  /** Canvas the AR frame loop keeps drawing the navigation mini-map into (null stops it). */
  setNavMinimapCanvas(c: HTMLCanvasElement | null) {
    this.navCanvas = c;
  }

  /** Heading-up mini-map for navigation (floor plan, route, destination, you). */
  drawNavMinimap(canvas: HTMLCanvasElement) {
    const u = this.userInMap();
    const dest = this.routeTo ? { x: this.routeTo.x, y: this.routeTo.y, z: this.routeTo.z } : null;
    const path = u && this.path.length > 1 ? [{ x: u.x, y: u.y - 1.4, z: u.z }, ...this.path.slice(1)] : this.path;
    this.minimap.draw(canvas, u ? { x: u.x, y: u.y - 1.4, z: u.z } : null, this.headingInMap(), this.routeState.arrived ? [] : path, dest, 12,
      performance.now(), this.wrongWay);
  }

  // ------------------------------------------------------------ mesh overlay (alignment check / occlusion)

  /** user: the mode picked in the UI (the brief flash after a visual sync passes false). */
  async setMeshOverlay(mode: MeshOverlay, user = true) {
    if (user) this.overlayMode = mode;
    if (!this.opts.mapId) return;
    if (!this.meshOverlay && mode !== 'off') {
      const loader = createGltfLoader(); // plain, Draco or Meshopt
      const gltf = await loader.loadAsync(fileUrl(this.opts.mapId, 'mesh.glb'));
      this.meshOverlay = gltf.scene;
      this.mapRoot.add(this.meshOverlay);
    }
    if (!this.meshOverlay) return;
    this.meshOverlay.visible = mode !== 'off';
    this.meshOverlay.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.material =
        mode === 'wireframe'
          ? new THREE.MeshBasicMaterial({ color: '#22d3ee', wireframe: true, transparent: true, opacity: 0.35 })
          : new THREE.MeshBasicMaterial({ colorWrite: false }); // depth only: hides content behind walls
      m.renderOrder = mode === 'occlude' ? -1 : 0;
    });
  }

  // ------------------------------------------------------------ presence

  private sendPresence() {
    const user = this.userInMap();
    if (!user || !this.T_ar_map || !this.opts.onPresence) return;
    const fwd = new THREE.Vector3(0, 0, -1).transformDirection(this.camAr).transformDirection(this.T_ar_map.clone().invert());
    this.opts.onPresence({ x: user.x, y: user.y - 1.4, z: user.z, heading: Math.atan2(-fwd.x, -fwd.z), localized: this.localizedBy });
  }

  // ------------------------------------------------------------ scan mode (RGB + depth + pose)

  private scanning = false;
  private scanProfile: ScanProfile = DEFAULT_SCAN_PROFILE;

  /** Photo size, compression, frame rate and frame limit for this scan (change before Start scan). */
  setScanProfile(p: ScanProfile) {
    this.scanProfile = p;
  }

  /** Start (or resume) recording. Until then the camera runs so settings can be chosen on screen. */
  startScan() {
    this.scanning = true;
    this.lastCapturePose = null; // a paused phone may have moved: do not flag that as a fast motion
    this.coach(this.capture.frames.length ? 'Recording again: keep sweeping slowly' : 'Walk slowly and point at walls and floor. Keep 0.5-3 m away.', 'info');
    this.emit();
  }

  pauseScan() {
    this.scanning = false;
    this.coach('Paused. Resume to keep scanning, or Finish to upload.', 'info');
    this.emit();
  }

  private captureFrame(frame: XRFrame, view: XRView, cam: XRCamera) {
    if (this.capture.frames.length >= this.scanProfile.maxFrames) {
      this.coach('Frame limit for this phone reached. Tap Finish.', 'warn');
      return;
    }
    const camNow = new THREE.Matrix4().fromArray(view.transform.matrix);
    const now = performance.now();

    // Motion check against the previous capture.
    const prev = this.lastCapturePose;
    this.lastCapturePose = { T: camNow.clone(), t: now };
    if (prev) {
      const dt = Math.max(0.05, (now - prev.t) / 1000);
      const { dist, angle } = poseDelta(camNow, prev.T);
      // Only reject clearly too-fast motion: a normal pan across a wall is 60-120 deg/s.
      if (dist / dt > 1.5 || angle / dt > 120) {
        this.scanDiag.fast++;
        this.coach('Slow down: move at half walking pace and turn gently', 'warn');
        return;
      }
    }

    const depth = (frame as XRFrame & { getDepthInformation?: (v: XRView) => XRCPUDepthInformation | null })
      .getDepthInformation?.(view);
    if (!depth) {
      this.scanDiag.noDepth++;
      this.coach('Waiting for depth… move the phone slowly side to side', 'info');
      return;
    }
    const DW = 160;
    const DH = Math.round((DW * cam.height) / cam.width);
    const d = new Uint16Array(DW * DH);
    let valid = 0;
    let near = 0;
    let far = 0;
    for (let j = 0; j < DH; j++) {
      for (let i = 0; i < DW; i++) {
        const m = depth.getDepthInMeters((i + 0.5) / DW, (j + 0.5) / DH);
        if (m > 0.2 && m < 5) {
          d[j * DW + i] = Math.round(m * 1000);
          valid++;
          if (m < SCAN_TOO_CLOSE_M) near++;
          if (m > 3) far++;
        }
      }
    }
    if (valid < DW * DH * 0.2) {
      this.scanDiag.lowDepth++;
      this.coach('Not enough depth here: aim at surfaces with texture, or add light', 'warn');
      return;
    }
    if (near > valid * 0.7) {
      this.scanDiag.tooClose++;
      this.coach('Too close: hold the phone at least 30 cm from the surface', 'warn');
      return;
    }
    this.scanDiag.accepted++;

    const K = intrinsicsFromProjection(view.projectionMatrix, cam.width, cam.height);
    const { rgba, w, h } = this.readCamera(cam, this.scanProfile.photoMaxSide);
    let lum = 0;
    let samples = 0;
    for (let o = 0; o < rgba.length; o += 4 * 97) {
      lum += 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
      samples++;
    }
    const dark = lum / Math.max(samples, 1) < 45;

    const grid = {
      fx: (K.fx * DW) / cam.width,
      fy: (K.fy * DH) / cam.height,
      cx: (K.cx * DW) / cam.width,
      cy: (K.cy * DH) / cam.height,
    };
    const novelty = this.coverage?.addFrame({ depthMm: d, width: DW, height: DH, ...grid, cameraToWorld: camNow }) ?? 1;
    const idx = this.capture.frames.length;

    // Skip frames that add almost nothing new (standing still), but keep one a second: repeat views
    // of the same surface are what the server averages to remove depth noise.
    const sinceStored = now - this.lastStoredAt;
    if (novelty < 0.02 && sinceStored < 1000) {
      this.scanDiag.unchanged++;
      this.coachProgress(dark, far > valid * 0.5);
      return;
    }
    this.lastStoredAt = now;
    this.capture.files[`depth/${idx}.bin`] = new Uint8Array(d.buffer);
    this.capture.frames.push({
      i: idx,
      rgb: `rgb/${idx}.jpg`,
      depth: `depth/${idx}.bin`,
      depthWidth: DW,
      depthHeight: DH,
      ...grid,
      rgbWidth: w,
      rgbHeight: h,
      pose: Array.from(view.transform.matrix),
      t: Math.round(now),
    });
    this.pending.push(
      rgbaToJpeg(rgba, w, h, this.scanProfile.jpegQuality).then(async (b) => {
        this.capture.files[`rgb/${idx}.jpg`] = new Uint8Array(await b.arrayBuffer());
      }),
    );
    this.coachProgress(dark, far > valid * 0.5);
  }

  /** Guidance once a frame is accepted: what to capture next. */
  private coachProgress(dark: boolean, mostlyFar: boolean) {
    const s = this.coverage?.stats();
    const n = this.capture.frames.length;
    if (dark) return this.coach('Too dark: turn on lights or open blinds for a better texture', 'warn');
    if (mostlyFar) return this.coach('Move closer: most surfaces are over 3 m away', 'info');
    if (!s) return this.coach(`Scanning: ${n} frames`, 'ok');
    if (n > 6 && s.floorM2 < 1.5) return this.coach('Point at the floor for a moment so we can find it', 'info');
    if (n > 15 && s.wallsM2 < 3) return this.coach('Sweep the walls slowly from side to side', 'info');
    if (n > 60 && s.ceilingM2 < 1) return this.coach('Optional: tilt up briefly to capture the ceiling', 'info');
    const start = this.coverage!.trail[0];
    const cur = this.coverage!.trail[this.coverage!.trail.length - 1];
    if (n > 120 && start && cur && start.distanceTo(cur) > 3) {
      return this.coach('Good coverage. Walk back to the start (yellow ring on the map) to finish', 'ok');
    }
    this.coach('Good: keep sweeping walls and doorways at half walking pace', 'ok');
  }

  private coach(text: string, level: 'ok' | 'info' | 'warn') {
    this.message = text;
    this.hintLevel = level;
  }

  setPointsVisible(v: boolean) {
    this.coverage?.setVisible(v);
  }

  drawMinimap(canvas: HTMLCanvasElement) {
    this.coverage?.drawMinimap(canvas);
  }

  /** Zip the recorded scan for upload as a new map (source_type "capture"). */
  async finishScan(): Promise<Blob | null> {
    await Promise.all(this.pending);
    if (!this.capture.frames.length) return null;
    const coverage = this.coverage?.stats();
    const files: Record<string, Uint8Array> = {
      'capture.json': strToU8(
        JSON.stringify({
          version: 2,
          space: 'local-floor',
          frames: this.capture.frames,
          // Live classification: points.bin = float32 [x, y, z, class] (0 floor, 1 wall, 2 ceiling, 3 other)
          coverage: coverage && { ...coverage, points_file: 'points.bin' },
        }),
      ),
      ...this.capture.files,
    };
    if (this.coverage) files['points.bin'] = this.coverage.export();
    return new Blob([zipSync(files, { level: 0 })], { type: 'application/zip' });
  }
}
