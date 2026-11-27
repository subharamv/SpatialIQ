import type { Placement } from './placement';
export type MeshCompression = 'auto' | 'draco' | 'meshopt' | 'none';
export type MapStatus = 'uploaded' | 'processing' | 'ready' | 'failed';

export interface FloorPlan {
  level: number;
  y: number;
  min_x: number;
  min_z: number;
  resolution: number;
  width: number;
  height: number;
  file: string;
}

export interface MapStats {
  up_axis: string;
  triangles: number;
  bounds: { min: number[]; max: number[]; footprint_m2: number; height_m: number };
  floors: { level: number; y: number; area_m2: number }[];
  floorplans: FloorPlan[];
  files?: string[];
  navmesh: { ok: boolean; triangles: number; bytes: number; edits?: number; rev?: number };
  merged?: string[];
  /** Visual features recorded from the scan photos (phone scans), for live scan sync in AR. */
  features?: { keyframes: number; points: number };
  features_error?: string;
  mesh_edits?: { count: number; triangles_before: number; triangles_removed: number };
  processing_s: number;
}

export interface Job {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  kind?: string;
  progress: number;
  message: string;
  version: number;
}

export interface MapSummary {
  id: string;
  name: string;
  venue: string | null;
  source_type: string;
  status: MapStatus;
  active_version: number;
  up_axis: string;
  unit_scale: number;
  multiset_map_code: string | null;
  /** Geometry compression of the display meshes. */
  mesh_compression?: MeshCompression;
  error: string | null;
  updated_at: string;
  poi_count?: number;
  anchor_count?: number;
  ad_count?: number;
}

export interface MapDetail extends MapSummary {
  stats: MapStats | null;
  versions: { version: number; status: string; source_file: string; created_at: string }[];
  job: Job | null;
  providers: { qr: boolean; multiset: boolean; vps: boolean; geometry?: boolean; visual?: boolean };
  placement: Placement;
  /** Floor brush strokes added to the navmesh input (map frame). */
  nav_edits?: NavEdit[];
  /** Model edits applied while processing (chop boxes, eraser strokes, floater cleanup); the source is never changed. */
  mesh_edits?: MeshEdit[];
}

export type MeshEdit =
  | { op: 'box'; mode: 'keep' | 'remove'; min: [number, number, number]; max: [number, number, number]; matrix?: number[] }
  | { op: 'erase'; radius: number; points: [number, number, number][] }
  | { op: 'floaters'; min_area: number };

/** "floor" paints walkable floor over holes in the scan; "block" marks an area as not walkable. */
export interface NavEdit {
  mode: 'floor' | 'block';
  y: number;
  radius: number;
  points: [number, number][]; // [x, z]
}

/** An object found in the scan's photos and placed in 3D (server pipeline/objects.py -> objects.json). */
export interface DetectedObject {
  id: string;
  class: string;
  label: string;
  confidence: number;
  /** Photos it was seen in. */
  views: number;
  boxy: boolean;
  center: [number, number, number];
  size: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
}

export interface Poi {
  id: string;
  map_id: string;
  name: string;
  category: string;
  description: string;
  x: number;
  y: number;
  z: number;
  floor: number;
  /** Room features and equipment, e.g. "projector", "capacity: 8". */
  tags: string[];
  created_by: string;
}

export interface Anchor {
  id: string;
  map_id: string;
  label: string;
  size_m: number;
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  url: string;
}

export type AdKind = 'image' | 'video' | 'youtube';

/** Marketing panel on a wall. Pose like a QR anchor: +Z out of the wall, origin at the panel centre. */
export interface Ad {
  id: string;
  map_id: string;
  title: string;
  kind: AdKind;
  media_file: string | null;
  /** Uploaded picture or video (image and video ads), null until uploaded. */
  media_url: string | null;
  youtube_id: string | null;
  link_url: string;
  cta: string;
  width_m: number;
  height_m: number;
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  active: boolean;
  views: number;
  clicks: number;
}

export type AdIn = Omit<Ad, 'id' | 'map_id' | 'media_file' | 'media_url' | 'youtube_id' | 'views' | 'clicks'> & { youtube_url?: string };

export const youtubeThumb = (id: string) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
export const youtubeEmbed = (id: string, autoplay = false) =>
  `https://www.youtube-nocookie.com/embed/${id}?rel=0&playsinline=1${autoplay ? '&autoplay=1' : ''}`;
export const youtubeWatch = (id: string) => `https://www.youtube.com/watch?v=${id}`;

/** An ad has something to show: a YouTube video, or its uploaded file. */
export const adReady = (a: Ad) => (a.kind === 'youtube' ? !!a.youtube_id : !!a.media_url);

export const POI_CATEGORIES =['room', 'object', 'exit', 'stairs', 'lift', 'toilet', 'info', 'other'] as const;

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json' };
  }
  const r = await fetch(url, init);
  if (!r.ok) {
    let detail = r.statusText;
    try {
      detail = (await r.json()).detail ?? detail;
    } catch {
      /* not JSON */
    }
    throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
  return r.json() as Promise<T>;
}

export const api = {
  maps: () => req<MapSummary[]>('GET', '/api/maps'),
  map: (id: string) => req<MapDetail>('GET', `/api/maps/${id}`),
  createMap: (fd: FormData) => req<{ map: MapSummary; job: Job }>('POST', '/api/maps', fd),
  patchMap: (id: string, body: Partial<MapSummary>) => req<MapDetail>('PATCH', `/api/maps/${id}`, body),
  uploadVersion: (id: string, fd: FormData) => req<Job>('POST', `/api/maps/${id}/versions`, fd),
  reprocess: (id: string) => req<Job>('POST', `/api/maps/${id}/reprocess`),
  setPlacement: (id: string, p: Placement) => req<{ map: MapDetail; job: Job | null }>('POST', `/api/maps/${id}/placement`, p),
  merge: (id: string, body: { parts: { map_id: string; placement: Placement }[]; copy_content: boolean }) =>
    req<{ map: MapDetail; job: Job }>('POST', `/api/maps/${id}/merge`, body),
  setMeshEdits: (id: string, edits: MeshEdit[]) => req<{ map: MapDetail; job: Job | null }>('PUT', `/api/maps/${id}/mesh-edits`, { edits }),
  setNavEdits: (id: string, edits: NavEdit[], rebuild = true) =>
    req<{ map: MapDetail; job: Job | null }>('PUT', `/api/maps/${id}/nav-edits`, { edits, rebuild }),
  activate: (id: string, v: number) => req<MapDetail>('POST', `/api/maps/${id}/versions/${v}/activate`),
  deleteVersion: (id: string, v: number) => req<{ map: MapDetail; freed_bytes: number }>('DELETE', `/api/maps/${id}/versions/${v}`),
  deleteMap: (id: string) => req('DELETE', `/api/maps/${id}`),
  pois: (id: string) => req<Poi[]>('GET', `/api/maps/${id}/pois`),
  createPoi: (id: string, p: Omit<Poi, 'id' | 'map_id' | 'tags'> & { tags?: string[] }) => req<Poi>('POST', `/api/maps/${id}/pois`, p),
  updatePoi: (poiId: string, p: Partial<Poi>) => req<Poi>('PATCH', `/api/pois/${poiId}`, p),
  deletePoi: (poiId: string) => req('DELETE', `/api/pois/${poiId}`),
  routes: (id: string) => req<Route[]>('GET', `/api/maps/${id}/routes`),
  createRoute: (id: string, r: Omit<Route, 'id' | 'map_id'>) => req<Route>('POST', `/api/maps/${id}/routes`, r),
  updateRoute: (routeId: string, r: Partial<Omit<Route, 'id' | 'map_id'>>) => req<Route>('PATCH', `/api/routes/${routeId}`, r),
  deleteRoute: (routeId: string) => req('DELETE', `/api/routes/${routeId}`),
  anchors: (id: string) => req<Anchor[]>('GET', `/api/maps/${id}/anchors`),
  createAnchor: (id: string, a: Omit<Anchor, 'id' | 'map_id' | 'url'>) => req<Anchor>('POST', `/api/maps/${id}/anchors`, a),
  updateAnchor: (anchorId: string, a: Partial<Anchor>) => req<Anchor>('PATCH', `/api/anchors/${anchorId}`, a),
  deleteAnchor: (anchorId: string) => req('DELETE', `/api/anchors/${anchorId}`),
  ads: (id: string) => req<Ad[]>('GET', `/api/maps/${id}/ads`),
  createAd: (id: string, a: AdIn) => req<Ad>('POST', `/api/maps/${id}/ads`, a),
  updateAd: (adId: string, a: Partial<AdIn>) => req<Ad>('PATCH', `/api/ads/${adId}`, a),
  deleteAd: (adId: string) => req('DELETE', `/api/ads/${adId}`),
  uploadAdMedia: (adId: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return req<Ad>('POST', `/api/ads/${adId}/media`, fd);
  },
  /** Count a view (looked at in AR) or a click (link or video opened). Failures are not worth reporting. */
  adEvent: (adId: string, type: 'view' | 'click') => req('POST', `/api/ads/${adId}/events`, { type }).catch(() => undefined),
  localize: (id: string, fd: FormData) => req<LocalizeResult>('POST', `/api/maps/${id}/localize`, fd),
  localizeVisual: (id: string, fd: FormData) => req<VisualLocalizeResult>('POST', `/api/maps/${id}/localize-visual`, fd),
  localizeGeometry: (id: string, fd: FormData) => req<GeoLocalizeResult>('POST', `/api/maps/${id}/localize-geometry`, fd),
  warmGeometry: (id: string) => req('POST', `/api/maps/${id}/localize-geometry/warm`),
  snaps: (id: string) => req<{ snaps: Snap[]; classes: string[] }>('GET', `/api/maps/${id}/snaps`),
  createSnap: (id: string, fd: FormData) => req<Snap>('POST', `/api/maps/${id}/snaps`, fd),
  deleteSnap: (id: string, snapId: string) => req('DELETE', `/api/maps/${id}/snaps/${snapId}`),
  snapLabels: (id: string, snapId: string) => req<SnapBox[]>('GET', `/api/maps/${id}/snaps/${snapId}/labels`),
  putSnapLabels: (id: string, snapId: string, boxes: SnapBox[]) => req<SnapBox[]>('PUT', `/api/maps/${id}/snaps/${snapId}/labels`, boxes),
  testSnap: (id: string, snapId: string) => req<SnapTest>('POST', `/api/maps/${id}/snaps/${snapId}/test`),
  splat: (id: string) => req<SplatStatus>('GET', `/api/maps/${id}/splat`),
  trainSplat: (id: string, preset: SplatPreset) => req<SplatStatus>('POST', `/api/maps/${id}/splat/train`, { preset }),
  cancelSplat: (id: string) => req<SplatStatus>('POST', `/api/maps/${id}/splat/cancel`),
  setSplatTransform: (id: string, matrix: number[]) => req<SplatStatus>('PUT', `/api/maps/${id}/splat/transform`, { matrix }),
  deleteSplat: (id: string) => req<SplatStatus>('DELETE', `/api/maps/${id}/splat`),
};

export type SplatPreset = 'fast' | 'balanced' | 'best';
export type SplatFormat = 'ply' | 'splat' | 'spz' | 'ksplat';

export interface SplatInfo {
  source: 'trained' | 'imported';
  file: string;
  format: SplatFormat;
  download: string;
  /** Splat -> map frame now (row-major 4x4). */
  display_matrix: number[];
  updated: number;
  count?: number;
  preset?: SplatPreset;
  device?: 'cpu' | 'gpu';
  iterations?: number;
  frames?: number;
  corrected_poses?: boolean;
  seconds?: number;
  original_name?: string;
  bytes?: number;
}

export interface SplatStatus {
  trainer: { installed: boolean; build: 'cpu' | 'cuda'; device: 'cpu' | 'gpu' };
  trainable: boolean;
  reason: string;
  presets: Record<SplatPreset, { label: string; iters: number; frames: number; est_min: number }>;
  job: Job | null;
  splat: SplatInfo | null;
}

export const splatFileUrl = (mapId: string, name: string, rev?: number) =>
  `/api/maps/${mapId}/splat/file/${name}${rev ? `?r=${Math.round(rev)}` : ''}`;

export const snapImageUrl = (mapId: string, snapId: string) => `/api/maps/${mapId}/snaps/${snapId}/image.jpg`;
export const snapsExportUrl = (mapId: string) => `/api/maps/${mapId}/snaps/export.zip`;

/** A live AR camera frame captured for sync tests and detector training (server app/snaps.py). */
export interface Snap {
  id: string;
  created: number;
  burst?: string;
  index?: number;
  note?: string;
  width: number;
  height: number;
  localized_by?: string;
  confidence?: number;
  T_map_ar?: number[] | null;
  version?: number;
  has_depth?: boolean;
  cloud_points?: number;
  labels?: number;
  labels_reviewed?: number;
  /** Checked boxes per class. */
  classes_ok?: Record<string, number>;
  test?: SnapTest;
}

/** An object box on a snap: auto-labelled (OWLv2) or drawn by a person; ok = checked by a person. */
export interface SnapBox {
  cls: string;
  box: [number, number, number, number]; // x, y, w, h in image pixels
  score: number;
  source: 'auto' | 'user';
  ok: boolean;
}

type SnapRun = { ok: boolean; seconds: number; error_m?: number; error_deg?: number; reason?: string; inliers?: number; fitness?: number };
export interface SnapTest {
  reference: string | null;
  visual?: SnapRun;
  geometric?: SnapRun;
  geometric_track?: SnapRun;
}

/** One frame matched to the scan's visual features (server localization/visual.py). */
export interface VisualLocalizeResult {
  ok: boolean;
  T_map_ar?: number[]; // column-major, AR session frame -> map frame
  confidence: number;
  matches?: number;
  inliers?: number;
  inlier_ratio?: number;
  reproj_px?: number;
  tilt_deg?: number;
  /** Not trusted alone, but a usable rough pose: a search hint for the depth match. */
  candidate?: boolean;
  reason?: string;
}

export interface GeoLocalizeResult {
  ok: boolean;
  mode?: 'global' | 'track';
  T_map_ar?: number[]; // column-major, AR session frame -> map frame
  fitness?: number;
  rmse?: number;
  ambiguous?: boolean;
  correction_m?: number;
  reason?: string;
}

/** Hand-edited walking route between two POIs (map frame, points on the floor). */
export interface Route {
  id: string;
  map_id: string;
  name: string;
  from_poi: string;
  to_poi: string;
  two_way: boolean;
  points: [number, number, number][];
}

export interface LocalizeResult {
  pose_found: boolean;
  provider: string;
  position?: { x: number; y: number; z: number };
  rotation?: { x: number; y: number; z: number; w: number };
  confidence?: number;
}

let PUBLIC_URL = '';

/** Load server settings once at startup (the LAN URL phones can reach). */
export async function loadConfig() {
  try {
    const h = await (await fetch('/api/health')).json();
    PUBLIC_URL = h.public_url ?? '';
  } catch {
    /* fall back to the current origin */
  }
}

/** Base URL for links opened on phones. On localhost, use the server's LAN address instead. */
export function publicUrl(): string {
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  return local && PUBLIC_URL && !PUBLIC_URL.includes('localhost') ? PUBLIC_URL : location.origin;
}

/** rev: cache buster for files rebuilt in place (navmesh after a floor edit). */
export const fileUrl = (mapId: string, name: string, version?: number, rev?: string | number) =>
  `/api/maps/${mapId}/files/${name}${version ? `?v=${version}` : ''}${rev ? `${version ? '&' : '?'}r=${rev}` : ''}`;

export type MapEvent =
  | { event: 'poi.created' | 'poi.updated'; data: Poi }
  | { event: 'poi.deleted' | 'anchor.deleted' | 'route.deleted' | 'ad.deleted'; data: { id: string } }
  | { event: 'ad.created' | 'ad.updated'; data: Ad }
  | { event: 'route.created' | 'route.updated'; data: Route }
  | { event: 'anchor.created' | 'anchor.updated'; data: Anchor }
  | { event: 'map'; data: MapSummary }
  | { event: 'job'; data: Job & { map_id: string } }
  | { event: 'presence'; data: Presence };

export interface Presence {
  client: string;
  label: string;
  x: number;
  y: number;
  z: number;
  heading: number;
  localized: string; // qr | vps | none
  t: number;
}

/** Subscribe to live map events. Reconnects automatically; returns a close function and a sender. */
export function subscribe(mapId: string, onEvent: (e: MapEvent) => void) {
  let ws: WebSocket | null = null;
  let closed = false;
  const connect = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/api/maps/${mapId}/ws`);
    ws.onmessage = (m) => {
      try {
        onEvent(JSON.parse(m.data));
      } catch {
        /* ignore */
      }
    };
    ws.onclose = () => {
      if (!closed) setTimeout(connect, 1500);
    };
  };
  connect();
  return {
    close: () => {
      closed = true;
      ws?.close();
    },
    send: (event: string, data: unknown) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event, data }));
    },
  };
}

export function sourceTypeFor(file: File): string {
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  if (ext === 'e57') return 'e57';
  if (['pcd', 'xyz', 'pts', 'xyzrgb', 'xyzn'].includes(ext)) return 'pointcloud';
  if (['mp4', 'mov', 'insv'].includes(ext)) return 'video360';
  return 'mesh';
}
