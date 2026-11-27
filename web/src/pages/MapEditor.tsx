import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type * as THREE from 'three';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowDownToLine,
  ArrowLeftRight,
  Ban,
  Box,
  Check,
  ChevronLeft,
  Keyboard,
  PersonStanding,
  PanelLeftClose,
  PanelLeftOpen,
  Eraser,
  Download,
  Footprints,
  History,
  ImageDown,
  MapPin,
  MapPinPlus,
  Maximize,
  Megaphone,
  MousePointer2,
  Move,
  Move3d,
  PaintRoller,
  Printer,
  QrCode,
  RefreshCw,
  Route,
  Save,
  ScanEye,
  Scissors,
  Settings2,
  Sparkles,
  Smartphone,
  Spline,
  Trash2,
  TriangleAlert,
  Undo2,
  Upload,
  X,
  FlaskConical,
} from 'lucide-react';
import { SnapsTab } from '../components/SnapsPanel';
import { ViewerControls } from '../components/ViewerControls';
import { ObjectsList } from '../components/ObjectsList';
import { DrivePanel, WalkPanel } from '../components/WalkPanel';
import { DEFAULT_HEIGHT, isWalkerAvatar, MAX_HEIGHT, MIN_HEIGHT, type WalkCamera, type WalkerAvatar, type WalkState } from '../three/walker';
import type { YoutubeStage } from '../components/YoutubeTest';
import { AdForm, AdsTab, uploadAdFile } from '../components/AdsPanel';
import { api, fileUrl, POI_CATEGORIES, type DetectedObject, publicUrl, subscribe, type Ad, type Anchor, type MapDetail, type MeshEdit, type NavEdit, type Poi, type MeshCompression, type Presence, type Route as SavedRoute } from '../api';
import { planRoute } from '../nav/routing';
import { IsoRoom } from '../components/IsoRoom';
import { PositionPanel, type GizmoState } from '../components/PositionPanel';
import { MergePanel, type MergePart } from '../components/MergePanel';
import { SplatPanel, useSplat } from '../components/SplatPanel';
import { QrImage } from '../components/QrImage';
import { matchesQuery, TagChips, TagEditor } from '../components/TagEditor';
import { CategoryChip, StatusPill, initials, relTime, sourceMeta } from '../components/ui';
import { useEnter, useInsertAnimation } from '../motion';
import { Navigator, pathLength, type P3 } from '../nav/navmesh';
import { CATEGORY_COLORS, surfaceQuaternion } from '../three/common';
import { MapViewer, type BrushMode, type ChopMode, type ClipBox, type PickHit } from '../three/MapViewer';
import { placementMatrix } from '../placement';
import { uploadWithProgress } from '../upload';

type Tool = 'orbit' | 'poi' | 'qr' | 'ad' | 'move' | 'paint' | 'erase' | 'person';
type Tab = 'pois' | 'routes' | 'qr' | 'ads' | 'live' | 'splat' | 'map';

/** Inspector tabs: the active one shows its name, the rest are icons (name in the tooltip). */
const INSPECTOR_TABS: { id: Tab; label: string; icon: typeof MapPin }[] = [
  { id: 'pois', label: 'POIs', icon: MapPin },
  { id: 'routes', label: 'Routes', icon: Route },
  { id: 'qr', label: 'QR codes', icon: QrCode },
  { id: 'ads', label: 'Ads', icon: Megaphone },
  { id: 'live', label: 'Live data', icon: FlaskConical },
  { id: 'splat', label: 'Gaussian splat', icon: Sparkles },
  { id: 'map', label: 'Map', icon: Settings2 },
];
type Draft = { kind: 'poi' | 'qr' | 'ad'; hit: PickHit };
const ANCHOR_COLOR = '#F59E0B';

const readFlag = (k: string, d: boolean) => {
  try {
    const v = localStorage.getItem(k);
    return v == null ? d : v === '1';
  } catch {
    return d;
  }
};
const writeFlag = (k: string, v: boolean) => {
  try {
    localStorage.setItem(k, v ? '1' : '0');
  } catch {
    /* private mode */
  }
};

export function MapEditor() {
  const { id = '' } = useParams();
  const viewerEl = useRef<HTMLDivElement>(null);
  /** YouTube test in the Ads tab plays on the ad's panel in this 3D view. */
  const adStage = useCallback((aspect: number, adId: string): YoutubeStage | null => {
    const host = viewerEl.current;
    if (!host) return null;
    return { host, aspect, attach: (el, w, h) => viewer.current?.attachAdElement(el ? adId : null, el, w, h) };
  }, []);
  const viewer = useRef<MapViewer | null>(null);
  const navRef = useRef<Navigator | null>(null);

  const [map, setMap] = useState<MapDetail | null>(null);
  const [pois, setPois] = useState<Poi[]>([]);
  const [anchors, setAnchors] = useState<Anchor[]>([]);
  const [ads, setAds] = useState<Ad[]>([]);
  const [routes, setRoutes] = useState<SavedRoute[]>([]);
  const [editingRoute, setEditingRoute] = useState<string | null>(null);
  const [waypoint, setWaypoint] = useState<number | null>(null);
  /** Points last loaded into / saved from the 3D route editor, so our own saves don't reset it. */
  const savedPoints = useRef('');
  const [presence, setPresence] = useState<Record<string, Presence>>({});
  const [tab, setTab] = useState<Tab>('pois');
  const [tool, setTool] = useState<Tool>('orbit');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState<{ kind: 'poi' | 'anchor' | 'ad'; id: string } | null>(null);
  const [showNav, setShowNav] = useState(true);
  const [showTrail, setShowTrail] = useState(true);
  const [showObjects, setShowObjects] = useState(true);
  const [objects, setObjects] = useState<{ detector: string | null; objects: DetectedObject[] } | null>(null);
  const [selObject, setSelObject] = useState<string | null>(null);
  const [section, setSection] = useState<number | null>(null);
  const [route, setRoute] = useState<{ from: string; to: string; length: number | null }>({ from: '', to: '', length: null });
  const [meshProgress, setMeshProgress] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [gizmo, setGizmo] = useState<GizmoState>(null);
  const [mergeParts, setMergeParts] = useState<MergePart[]>([]);
  const [xray, setXray] = useState(false);
  const [chop, setChop] = useState<ClipBox | null>(null);
  const [chopOpen, setChopOpen] = useState(false);
  const [chopMode, setChopMode] = useState<ChopMode>('keep');
  /** Model edits being prepared (saved ones + new ones); applied by reprocessing the map. */
  const [meshDraft, setMeshDraft] = useState<MeshEdit[]>([]);
  const [eraserRadius, setEraserRadius] = useState(0.15);
  /** Floor brush strokes being edited (saved ones + new ones); applied with "Save and rebuild". */
  const [navDraft, setNavDraft] = useState<NavEdit[]>([]);
  const [brush, setBrush] = useState<{ mode: BrushMode; radius: number; level: number }>({ mode: 'floor', radius: 0.5, level: 0 });

  // Network blips ("Failed to fetch": Wi-Fi drop, PC waking up) are retried before giving up.
  const loadMap = (attempt = 0): Promise<void> =>
    api.map(id).then((m) => { setError(''); setMap(m); }).catch((e: Error) => {
      if (e instanceof TypeError && attempt < 3) return new Promise((r) => setTimeout(r, 1500 * (attempt + 1))).then(() => loadMap(attempt + 1));
      setError(e instanceof TypeError ? 'Cannot reach the SpatialIQ server. Check this device is on the same network, then retry.' : e.message);
    });
  const previewPosition = useCallback((delta: THREE.Matrix4 | null) => viewer.current?.setPreviewTransform(delta), []);
  const floorOffset = map?.stats?.floors?.length ? Math.min(...map.stats.floors.map((f) => f.y)) : null;

  // Initial load + live events.
  useEffect(() => {
    loadMap();
    api.pois(id).then(setPois);
    api.anchors(id).then(setAnchors);
    api.ads(id).then(setAds);
    api.routes(id).then(setRoutes);
    const sub = subscribe(id, (e) => {
      switch (e.event) {
        case 'ad.created':
        case 'ad.updated':
          setAds((as) => [...as.filter((a) => a.id !== e.data.id), e.data].sort((a, b) => a.title.localeCompare(b.title)));
          break;
        case 'ad.deleted':
          setAds((as) => as.filter((a) => a.id !== e.data.id));
          break;
        case 'poi.created':
        case 'poi.updated':
          setPois((ps) => [...ps.filter((p) => p.id !== e.data.id), e.data].sort((a, b) => a.name.localeCompare(b.name)));
          break;
        case 'poi.deleted':
          setPois((ps) => ps.filter((p) => p.id !== e.data.id));
          break;
        case 'anchor.created':
        case 'anchor.updated':
          setAnchors((as) => [...as.filter((a) => a.id !== e.data.id), e.data]);
          break;
        case 'anchor.deleted':
          setAnchors((as) => as.filter((a) => a.id !== e.data.id));
          break;
        case 'route.created':
        case 'route.updated':
          setRoutes((rs) => [...rs.filter((r) => r.id !== e.data.id), e.data]);
          break;
        case 'route.deleted':
          setRoutes((rs) => rs.filter((r) => r.id !== e.data.id));
          setEditingRoute((cur) => (cur === e.data.id ? null : cur));
          break;
        case 'presence':
          setPresence((ps) => ({ ...ps, [e.data.client]: { ...e.data, t: Date.now() } }));
          break;
        case 'job':
        case 'map':
          loadMap();
          break;
      }
    });
    const prune = setInterval(() => {
      setPresence((ps) => Object.fromEntries(Object.entries(ps).filter(([, p]) => Date.now() - p.t < 6000)));
    }, 2000);
    return () => {
      sub.close();
      clearInterval(prune);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Viewer lifecycle: the container only exists once the map has loaded.
  const loaded = map != null;
  const splat = useSplat(id!, viewer, loaded);
  useEffect(() => {
    if (!loaded || !viewerEl.current) return;
    const v = new MapViewer(viewerEl.current);
    viewer.current = v;
    return () => {
      v.dispose();
      viewer.current = null;
    };
  }, [loaded]);

  // Load the mesh when the active version changes.
  const version = map?.active_version ?? 0;
  useEffect(() => {
    if (!loaded || !version || !viewer.current) return;
    setMeshProgress(0);
    viewer.current
      .loadMesh(fileUrl(id, 'mesh.glb', version), setMeshProgress)
      .catch((e) => setError(`Mesh: ${e.message}`))
      .finally(() => setMeshProgress(null));
  }, [id, version, loaded]);

  // Navmesh: per version, and again when it is rebuilt in place after a floor edit (rev changes).
  const navRev = map?.stats?.navmesh?.rev ?? '';
  useEffect(() => {
    if (!loaded || !version) return;
    Navigator.load(id, version, navRev).then((n) => {
      navRef.current?.dispose();
      navRef.current = n;
    });
  }, [id, version, loaded, navRev]);

  useEffect(() => {
    if (!loaded || !version) return;
    let live = true;
    fetch(fileUrl(id, 'navmesh.json', version, navRev))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => live && viewer.current?.setNavmeshDebug(d, showNav || tool === 'paint'));
    return () => {
      live = false;
    };
  }, [showNav, id, version, loaded, navRev, tool]);

  // X-ray and chop box.
  useEffect(() => viewer.current?.setXray(xray), [xray, loaded]);
  useEffect(() => viewer.current?.setChop(chop, chopMode, chopOpen), [chop, chopMode, chopOpen, loaded]);
  useEffect(() => {
    const v = viewer.current;
    if (v) v.onChopChange = setChop;
  }, [loaded]);

  // Model edits: eraser strokes not applied yet are drawn as red spheres.
  const savedMeshEdits = JSON.stringify(map?.mesh_edits ?? []);
  useEffect(() => setMeshDraft(JSON.parse(savedMeshEdits)), [savedMeshEdits]);
  useEffect(() => {
    const saved = new Set((JSON.parse(savedMeshEdits) as MeshEdit[]).map((e) => JSON.stringify(e)));
    const pending = meshDraft.filter((e) => e.op === 'erase' && !saved.has(JSON.stringify(e))) as Extract<MeshEdit, { op: 'erase' }>[];
    viewer.current?.setErasePending(pending);
  }, [meshDraft, savedMeshEdits, loaded]);
  useEffect(() => {
    const v = viewer.current;
    if (!v) return;
    v.setEraser(tool === 'erase' ? { radius: eraserRadius } : null);
    v.onErase = (st) => setMeshDraft((d) => [...d, { op: 'erase', ...st }]);
  }, [tool, eraserRadius, loaded]);

  /** Save model edits: the map is reprocessed from its untouched source with the edits applied. */
  const applyMeshEdits = async (edits: MeshEdit[]) => {
    await api.setMeshEdits(id, edits);
    loadMap();
  };

  // Map-placement handles belong to the Map tab.
  useEffect(() => {
    if (tab !== 'map') setGizmo((g) => (g ? null : g));
  }, [tab]);

  const shownOverlays = useRef(new Set<string>());
  // Scans being merged: load each one into the view and keep its transform in sync.
  useEffect(() => {
    const v = viewer.current;
    if (!v) return;
    mergeParts.forEach((p) => {
      if (p.progress === 0) {
        setMergeParts((ps) => ps.map((x) => (x.mapId === p.mapId ? { ...x, progress: 0.001 } : x)));
        api.map(p.mapId)
          .then((m) => v.addOverlay(p.mapId, fileUrl(p.mapId, 'mesh.glb', m.active_version), (f) =>
            setMergeParts((ps) => ps.map((x) => (x.mapId === p.mapId && x.progress != null ? { ...x, progress: Math.max(0.001, f) } : x)))))
          .then(() => setMergeParts((ps) => ps.map((x) => (x.mapId === p.mapId ? { ...x, progress: null } : x))))
          .catch((e) => setMergeParts((ps) => ps.map((x) => (x.mapId === p.mapId ? { ...x, progress: null, error: `Could not load: ${e.message}` } : x))));
      }
      v.setOverlayMatrix(p.mapId, placementMatrix(p.placement));
    });
    const ids = new Set(mergeParts.map((p) => p.mapId));
    shownOverlays.current.forEach((oid) => !ids.has(oid) && v.removeOverlay(oid));
    shownOverlays.current = ids;
  }, [mergeParts, loaded]);

  // Floor brush: strokes drawn over the walkable area; painting only with the paint tool.
  const savedEdits = JSON.stringify(map?.nav_edits ?? []);
  useEffect(() => setNavDraft(JSON.parse(savedEdits)), [savedEdits]);
  useEffect(() => viewer.current?.setNavEdits(tool === 'paint' || showNav ? navDraft : []), [navDraft, tool, showNav, loaded]);
  const floors = map?.stats?.floors ?? [];
  useEffect(() => {
    const v = viewer.current;
    if (!v) return;
    const floorY = floors.find((f) => f.level === brush.level)?.y ?? floors[0]?.y ?? 0;
    v.setBrush(tool === 'paint' ? { mode: brush.mode, radius: brush.radius, floorY } : null);
    v.onStroke = (e) => setNavDraft((d) => [...d, e]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, brush, loaded, JSON.stringify(floors)]);

  // Scan camera path (phone captures only): drawn when "Trajectory" is on, and always used by double-click
  // "stand where the camera stood".
  const hasTrail = !!map?.stats?.files?.includes('trajectory.json');
  useEffect(() => {
    if (!loaded || !version || !hasTrail) {
      viewer.current?.setTrajectory(null);
      viewer.current?.setCameraPath(null);
      return;
    }
    let live = true;
    fetch(fileUrl(id, 'trajectory.json', version))
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { points: number[][] } | null) => {
        if (!live) return;
        viewer.current?.setCameraPath(d?.points ?? null);
        viewer.current?.setTrajectory(showTrail ? d?.points ?? null : null);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [id, version, loaded, hasTrail, showTrail]);
  useEffect(() => {
    if (viewer.current) viewer.current.standOnDoubleClick = tool === 'orbit';
  }, [tool, loaded]);

  // Objects detected in the scan's photos (objects.json, phone scans).
  const hasObjects = !!map?.stats?.files?.includes('objects.json');
  useEffect(() => {
    setObjects(null);
    if (!version || !hasObjects) return;
    let live = true;
    fetch(fileUrl(id, 'objects.json', version))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => live && d && setObjects({ detector: d.detector ?? null, objects: d.objects ?? [] }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [id, version, hasObjects]);
  useEffect(() => viewer.current?.setObjects(showObjects ? objects?.objects ?? null : null, selObject), [objects, showObjects, selObject, loaded]);
  const addObjectPoi = async (o: DetectedObject) => {
    const name = o.label.charAt(0).toUpperCase() + o.label.slice(1);
    const y = o.min[1]; // on the floor under the object, like a person standing at it
    await api.createPoi(id, { name, category: 'object', description: `Detected in the scan (${Math.round(o.confidence * 100)}%)`,
      x: o.center[0], y, z: o.center[2], floor: floorFor(y), created_by: 'portal', tags: [o.label, `object:${o.id}`] });
  };

  // Full view (side panel hidden) and the keyboard help panel; both remembered.
  const [panelOpen, setPanelOpen] = useState(() => readFlag('clovear.editorPanel', true));
  const [helpOpen, setHelpOpen] = useState(() => readFlag('clovear.viewerHelp', true));
  const [flySpeed, setFlySpeed] = useState(1);
  useEffect(() => writeFlag('clovear.editorPanel', panelOpen), [panelOpen]);
  useEffect(() => writeFlag('clovear.viewerHelp', helpOpen), [helpOpen]);
  useEffect(() => viewer.current?.setFlySpeed(flySpeed), [flySpeed, loaded]);

  useEffect(() => viewer.current?.setMarkers(pois, anchors, selected?.id), [pois, anchors, selected, loaded]);
  useEffect(() => viewer.current?.setAds(ads, selected?.kind === 'ad' ? selected.id : null), [ads, selected, loaded]);
  useEffect(() => viewer.current?.setPresence(Object.values(presence)), [presence, loaded]);
  useEffect(() => viewer.current?.setSectionHeight(section), [section, loaded]);

  // The spot picked for a new POI / QR code / ad stays marked while its form is open.
  useEffect(() => viewer.current?.setDraftMarker(draft?.hit ?? null, draft?.kind), [draft, loaded]);

  // Picking.
  useEffect(() => {
    const v = viewer.current;
    if (!v) return;
    v.picking = tool !== 'orbit' && tool !== 'paint' && tool !== 'erase';
    v.onPick = (hit) => {
      if (tool === 'person') {
        const nav = navRef.current;
        const p = nav?.snap(hit.point);
        if (!nav || !p || Math.hypot(p.x - hit.point.x, p.z - hit.point.z) > 1.5) {
          setError(nav ? 'Not walkable floor there: click the floor (turn on Walkable area to see where people can walk).' : 'This map has no walkable area yet, so a person cannot walk on it.');
          return;
        }
        setWalk(null);
        setPerson(true);
        setTool('orbit');
        v.startDrive(p, (a, b) => nav.step(a, b)).catch((e) => setError(`Could not load the person: ${(e as Error).message}`));
        return;
      }
      if (tool === 'poi') setDraft({ kind: 'poi', hit });
      else if (tool === 'qr') setDraft({ kind: 'qr', hit });
      else if (tool === 'ad') setDraft({ kind: 'ad', hit });
      else if (tool === 'move' && selected) {
        if (selected.kind === 'poi') api.updatePoi(selected.id, { x: hit.point.x, y: hit.point.y, z: hit.point.z }).catch((e) => setError(e.message));
        else if (selected.kind === 'ad') {
          const q = surfaceQuaternion(hit.normal);
          const p = hit.point.clone().addScaledVector(hit.normal, 0.01);
          api.updateAd(selected.id, { x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w }).catch((e) => setError(e.message));
        } else {
          const q = surfaceQuaternion(hit.normal);
          const p = hit.point.clone().addScaledVector(hit.normal, 0.003);
          api.updateAnchor(selected.id, { x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w }).catch((e) => setError(e.message));
        }
        setTool('orbit');
      }
    };
    v.onMarker = (m) => {
      if (m.kind === 'route') {
        setEditingRoute(m.id);
        setTab('routes');
        return;
      }
      setSelected({ kind: m.kind === 'poi' ? 'poi' : m.kind === 'ad' ? 'ad' : 'anchor', id: m.id });
      setTab(m.kind === 'poi' ? 'pois' : m.kind === 'ad' ? 'ads' : 'qr');
    };
  }, [tool, selected, loaded]);

  // Walk test: a person walking the previewed route at real scale and pace.
  const routePath = useRef<P3[]>([]);
  const [walk, setWalk] = useState<WalkState | null>(null);
  const [walkSpeed, setWalkSpeed] = useState(1);
  const [walkCam, setWalkCam] = useState<WalkCamera>('follow');
  const [walkerHeight, setWalkerHeight] = useState(() => {
    try {
      const v = Number(localStorage.getItem('clovear.walkerHeight'));
      return v >= MIN_HEIGHT && v <= MAX_HEIGHT ? v : DEFAULT_HEIGHT;
    } catch {
      return DEFAULT_HEIGHT;
    }
  });
  useEffect(() => {
    viewer.current?.setWalkerHeight(walkerHeight);
    try {
      localStorage.setItem('clovear.walkerHeight', String(walkerHeight));
    } catch {
      /* private mode */
    }
  }, [walkerHeight, loaded]);
  const [walkerAvatar, setWalkerAvatar] = useState<WalkerAvatar>(() => {
    try {
      const v = localStorage.getItem('clovear.walkerAvatar');
      return isWalkerAvatar(v) ? v : 'cesium';
    } catch {
      return 'cesium';
    }
  });
  useEffect(() => {
    viewer.current?.setWalkerAvatar(walkerAvatar);
    try {
      localStorage.setItem('clovear.walkerAvatar', walkerAvatar);
    } catch {
      /* private mode */
    }
  }, [walkerAvatar, loaded]);
  const [person, setPerson] = useState(false);
  const startWalk = () => {
    if (routePath.current.length < 2) return;
    setPerson(false);
    setTool('orbit');
    viewer.current?.setWalkSpeed(walkSpeed);
    viewer.current?.setWalkCamera(walkCam);
    viewer.current?.startWalk(routePath.current, setWalk).catch((e) => alert(`Could not load the walker: ${(e as Error).message}`));
  };
  const endWalk = () => {
    viewer.current?.stopWalk();
    setWalk(null);
    setPerson(false);
  };
  useEffect(() => viewer.current?.setWalkSpeed(walkSpeed), [walkSpeed]);
  useEffect(() => viewer.current?.setWalkCamera(walkCam), [walkCam]);

  // Route preview between two POIs.
  useEffect(() => {
    const a = pois.find((p) => p.id === route.from);
    const b = pois.find((p) => p.id === route.to);
    const nav = navRef.current;
    if (walk) endWalk(); // the route changed under the walker
    if (!a || !b || !nav) {
      routePath.current = [];
      viewer.current?.setRoute([]);
      return;
    }
    const path = planRoute(nav, a, b, routes); // follows a saved route to b when there is one
    routePath.current = path;
    viewer.current?.setRoute(path);
    setRoute((r) => ({ ...r, length: path.length ? pathLength(path) : 0 }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.from, route.to, pois, routes]);

  // Saved routes in 3D; the one being edited gets draggable waypoints.
  useEffect(() => {
    viewer.current?.setSavedRoutes(
      routes.map((r) => ({ id: r.id, points: r.points.map(([x, y, z]) => ({ x, y, z })) })),
      editingRoute,
    );
  }, [routes, editingRoute, loaded]);

  const editing = routes.find((r) => r.id === editingRoute) ?? null;
  useEffect(() => {
    const v = viewer.current;
    if (!v) return;
    const json = editing ? JSON.stringify(editing.points) : '';
    if (json !== savedPoints.current) {
      // Another route, or someone else changed this one: (re)load it into the editor.
      savedPoints.current = json;
      v.editRoute(editing ? editing.points.map(([x, y, z]) => ({ x, y, z })) : null);
      setWaypoint(null);
    }
    v.onWaypointSelect = setWaypoint;
    v.onRouteEdit = (pts) => {
      if (!editing) return;
      const points = pts.map((p) => [round3(p.x), round3(p.y), round3(p.z)] as [number, number, number]);
      savedPoints.current = JSON.stringify(points);
      api.updateRoute(editing.id, { points }).catch((e) => setError(e.message));
    };
  }, [editing, loaded]);

  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement;
      if ((e.key === 'Delete' || e.key === 'Backspace') && !typing) viewer.current?.deleteSelectedWaypoint();
      if (e.key === 'Escape') setEditingRoute(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing]);

  /** Route between two POIs over the walkable area (a straight line if there is no walkable path). */
  const autoRoute = (fromId: string, toId: string): [number, number, number][] => {
    const a = pois.find((p) => p.id === fromId)!;
    const b = pois.find((p) => p.id === toId)!;
    const path = navRef.current?.path(a, b) ?? [];
    const pts = path.length > 1 ? path : [a, b];
    return pts.map((p) => [round3(p.x), round3(p.y), round3(p.z)]);
  };

  const floorFor = (y: number) => {
    let best = 0;
    map?.stats?.floors.forEach((f) => {
      if (y >= f.y - 0.5) best = f.level;
    });
    return best;
  };

  const hint = useMemo(() => {
    if (meshProgress != null) return `Loading mesh ${Math.round(meshProgress * 100)}%`;
    if (tool === 'poi') return 'Click a floor spot or object to add a POI';
    if (tool === 'qr') return 'Click the wall where the printed QR code will be mounted';
    if (tool === 'ad') return 'Click the wall where the centre of the ad should be';
    if (tool === 'move') return 'Click the new location';
    if (tool === 'erase') return 'Drag over noise on the model to erase it · right-drag to pan';
    if (chopOpen && chop) return chopMode === 'keep'
      ? 'Drag the coloured handles to chop the model · Apply chop removes everything outside the box'
      : 'Drag the coloured handles over the area to cut out · Apply chop removes what is inside the red box';
    if (tool === 'paint') return brush.mode === 'floor'
      ? 'Drag over gaps to paint walkable floor · right-drag to pan'
      : 'Drag over areas people cannot walk · right-drag to pan';
    if (gizmo) return gizmo.mode === 'translate' ? 'Drag an arrow or plane to move' : 'Drag a ring to rotate';
    if (editingRoute) return 'Drag white points over the model · drag an orange + to add a bend · click a point, then Delete';
    return null;
  }, [tool, meshProgress, editingRoute, brush.mode, gizmo, chopOpen, chop, chopMode]);


  const scope = useRef<HTMLDivElement>(null);
  useEnter(scope, [loaded]);

  if (!map)
    return (
      <div className="editor-state">
        {error ? (
          <div className="card state-card">
            <span className="state-ico bad"><TriangleAlert size={20} /></span>
            <h2>Could not open this map</h2>
            <p className="muted">{error}</p>
            <div className="form-actions">
              <button className="primary" onClick={() => { setError(''); loadMap(); }}><RefreshCw size={16} /> Retry</button>
              <Link className="btn" to="/"><ChevronLeft size={16} /> Back to maps</Link>
            </div>
          </div>
        ) : (
          <div className="state-card plain">
            <span className="spinner" />
            <p className="muted">Loading map…</p>
          </div>
        )}
      </div>
    );

  const job = map.job;
  const busy = job && (job.status === 'queued' || job.status === 'running');
  const arUrl = `${publicUrl()}/ar?map=${id}`;
  const phones = Object.values(presence);
  const side = !draft && tool !== 'paint' && tool !== 'erase';
  const processing = !!(busy && job.kind !== 'navmesh');
  const mapGizmo = gizmo?.target.kind === 'map';
  const sb = map.stats?.bounds;
  const chopLimits: ClipBox | null = sb
    ? { min: [sb.min[0] - 0.5, sb.min[1] - 0.5, sb.min[2] - 0.5], max: [sb.max[0] + 0.5, sb.max[1] + 0.5, sb.max[2] + 0.5] }
    : null;

  return (
    <div className={`editor ${panelOpen ? '' : 'full'}`} ref={scope}>
      <aside className="inspector" data-enter aria-hidden={!panelOpen}>
        <header className="insp-head">
          <div className="insp-top">
            <Link to="/" className="back"><ChevronLeft size={16} /> Maps</Link>
            <StatusPill status={map.status} />
          </div>
          <h1>{map.name}</h1>
          <div className="insp-meta">
            <span>{sourceMeta(map.source_type).label}</span>
            <span className="mono">v{map.active_version}</span>
            <span>updated {relTime(map.updated_at)}</span>
          </div>
          {map.status === 'ready' && map.stats?.navmesh && map.stats.navmesh.ok === false && (
            <div className="alert small nav-missing" role="status">
              <TriangleAlert size={16} />
              <span>
                <b>No walkable floor found</b>, so routes and AR directions are off for this version. The model, POIs, QR
                codes and AR sync still work. Fix: mark the floor with the <b>Floor</b> tool and rebuild, or rescan with
                more of the floor in view.
              </span>
            </div>
          )}
          {busy && (
            <div className="job">
              <div className="job-line">
                <small>{job.message}</small>
                <small className="mono">{Math.round(job.progress * 100)}%</small>
              </div>
              <div className="progress live"><div style={{ width: `${Math.round(job.progress * 100)}%` }} /></div>
            </div>
          )}
          {map.error && <div className="alert"><TriangleAlert size={16} /> <span>{map.error}</span></div>}
          {error && <div className="alert"><TriangleAlert size={16} /> <span>{error}</span></div>}
          <div className="seg seg-icons" role="tablist" aria-label="Inspector">
            {INSPECTOR_TABS.map(({ id: t, label, icon: Icon }) => {
              const count = t === 'pois' ? pois.length : t === 'routes' ? routes.length : t === 'qr' ? anchors.length : t === 'ads' ? ads.length : null;
              const on = tab === t;
              return (
                <button key={t} role="tab" aria-selected={on} aria-label={label} title={on ? undefined : count != null ? `${label} (${count})` : label}
                  className={on ? 'on' : ''} onClick={() => setTab(t)}>
                  <Icon size={16} />
                  <span className="seg-label">{label}</span>
                  {count != null && <span className="count">{count}</span>}
                </button>
              );
            })}
          </div>
        </header>
        <div className="insp-body">
          {draft?.kind === 'poi' && (
            <PoiForm
              title="New POI"
              initial={{ name: '', category: 'room', description: '', tags: [] }}
              onCancel={() => setDraft(null)}
              onSave={async (f) => {
                const p = draft.hit.point;
                await api.createPoi(id, { ...f, x: p.x, y: p.y, z: p.z, floor: floorFor(p.y), created_by: 'portal' });
                setDraft(null);
              }}
            />
          )}
          {draft?.kind === 'qr' && (
            <QrForm
              onCancel={() => setDraft(null)}
              onSave={async (label, sizeCm) => {
                const q = surfaceQuaternion(draft.hit.normal);
                const p = draft.hit.point.clone().addScaledVector(draft.hit.normal, 0.003);
                const a = await api.createAnchor(id, { label, size_m: sizeCm / 100, x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w });
                setDraft(null);
                setSelected({ kind: 'anchor', id: a.id });
                setTab('qr');
              }}
            />
          )}
          {draft?.kind === 'ad' && (
            <AdForm
              onCancel={() => setDraft(null)}
              onSave={async (f, onProgress) => {
                const q = surfaceQuaternion(draft.hit.normal);
                const p = draft.hit.point.clone().addScaledVector(draft.hit.normal, 0.01);
                const ad = await api.createAd(id, {
                  title: f.title.trim(),
                  kind: f.kind,
                  youtube_url: f.youtubeUrl,
                  link_url: f.linkUrl.trim(),
                  cta: f.cta.trim() || 'Learn more',
                  width_m: f.widthM,
                  height_m: f.widthM / f.aspect,
                  x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w,
                  active: true,
                });
                if (f.file) {
                  try {
                    await uploadAdFile(ad.id, f.file, onProgress);
                  } catch (e) {
                    await api.deleteAd(ad.id).catch(() => undefined); // no half-made ad without its file
                    throw e;
                  }
                }
                setDraft(null);
                setTool('orbit');
                setSelected({ kind: 'ad', id: ad.id });
                setTab('ads');
              }}
            />
          )}

          {tool === 'erase' && !draft && (
            <CleanPanel
              edits={meshDraft}
              saved={map.mesh_edits ?? []}
              radius={eraserRadius}
              processing={processing}
              removed={map.stats?.mesh_edits ?? null}
              onRadius={setEraserRadius}
              onEdits={setMeshDraft}
              onApply={() => applyMeshEdits(meshDraft)}
              onClose={() => {
                setMeshDraft(map.mesh_edits ?? []);
                setTool('orbit');
              }}
            />
          )}
          {tool === 'paint' && !draft && (
            <FloorPaintPanel
              edits={navDraft}
              saved={map.nav_edits ?? []}
              brush={brush}
              floors={map.stats?.floors ?? []}
              rebuilding={!!(job && job.kind === 'navmesh' && (job.status === 'queued' || job.status === 'running'))}
              navOk={map.stats?.navmesh?.ok ?? false}
              onBrush={setBrush}
              onEdits={setNavDraft}
              onSave={async () => {
                await api.setNavEdits(id, navDraft);
                loadMap();
              }}
              onClose={() => {
                setNavDraft(map.nav_edits ?? []);
                setTool('orbit');
              }}
            />
          )}
          {tab === 'pois' && side && (
            <PoisTab
              pois={pois}
              selected={selected?.kind === 'poi' ? selected.id : null}
              onSelect={(p) => {
                setSelected({ kind: 'poi', id: p.id });
                viewer.current?.focus(p);
              }}
              onMove={() => setTool('move')}
              route={route}
              setRoute={setRoute}
              onWalk={startWalk}
              walking={!!walk}
            />
          )}
          {tab === 'pois' && side && objects && (
            <ObjectsList
              objects={objects.objects}
              pois={pois}
              detector={objects.detector}
              selected={selObject}
              onShow={(o) => {
                setSelObject(o.id);
                setShowObjects(true);
                viewer.current?.focus({ x: o.center[0], y: o.center[1], z: o.center[2] });
              }}
              onAddPoi={(o) => addObjectPoi(o).catch((e) => alert((e as Error).message))}
            />
          )}
          {tab === 'routes' && side && (
            <RoutesTab
              pois={pois}
              routes={routes}
              editing={editing}
              waypoint={waypoint}
              canAuto={!!navRef.current}
              onEdit={(r) => setEditingRoute(r?.id ?? null)}
              onCreate={async (from, to) => {
                const r = await api.createRoute(id, { name: '', from_poi: from, to_poi: to, two_way: true, points: autoRoute(from, to) });
                setRoutes((rs) => [...rs.filter((x) => x.id !== r.id), r]);
                setEditingRoute(r.id);
              }}
              onRegenerate={(r) => api.updateRoute(r.id, { points: autoRoute(r.from_poi, r.to_poi) })}
              onDeleteWaypoint={() => viewer.current?.deleteSelectedWaypoint()}
              onError={setError}
            />
          )}
          {tab === 'qr' && side && (
            <AnchorsTab
              anchors={anchors}
              selected={selected?.kind === 'anchor' ? selected.id : null}
              onSelect={(a) => {
                setSelected({ kind: 'anchor', id: a.id });
                viewer.current?.focus(a);
              }}
              onMove={() => setTool('move')}
            />
          )}
          {tab === 'ads' && side && (
            <AdsTab
              ads={ads}
              selected={selected?.kind === 'ad' ? selected.id : null}
              onSelect={(a) => {
                setSelected({ kind: 'ad', id: a.id });
                viewer.current?.focus(a);
              }}
              onMove={() => setTool('move')}
              stage={adStage}
            />
          )}
          {tab === 'live' && side && <SnapsTab mapId={id} />}
          {tab === 'splat' && side && <SplatPanel s={splat} />}
          {tab === 'map' && side && (
            <MapTab map={map} onChange={loadMap} onPreview={previewPosition} viewer={viewer} gizmo={gizmo} setGizmo={setGizmo}
              mergeParts={mergeParts} setMergeParts={setMergeParts} />
          )}

          <section className="panel phone-card">
            <div className="panel-head">
              <h3><Smartphone size={16} /> Open on a phone</h3>
              <span className={`tag ${phones.length ? 'live' : 'off'}`}>{phones.length ? `${phones.length} live` : 'No phones'}</span>
            </div>
            <div className="phone-row">
              <QrImage text={arUrl} size={96} />
              <small className="muted">
                Android Chrome: live AR, add POIs in place. iPhone: floor plan view. Phones show up here live.
              </small>
            </div>
            {phones.length > 0 && (
              <ul className="presence">
                {phones.map((p) => (
                  <li key={p.client}>
                    <span className="avatar">{initials(p.label)}<i className={`dot-live ${p.localized}`} /></span>
                    <span className="presence-name">
                      <b>{p.label}</b>
                      <small className="mono">({p.x.toFixed(1)}, {p.z.toFixed(1)})</small>
                    </span>
                    <span className={`tag ${p.localized === 'none' ? 'off' : 'on'}`}>{p.localized === 'none' ? 'Not localised' : p.localized.toUpperCase()}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </aside>

      <main className="viewer" data-enter>
        <div className="canvas" ref={viewerEl} />
        <div className="toolbar" role="toolbar" aria-label="Viewer tools">
          <button className="glass tbtn icon-only" onClick={() => setPanelOpen(!panelOpen)}
            aria-label={panelOpen ? 'Hide side panel (full view)' : 'Show side panel'} title={panelOpen ? 'Full view: hide the side panel' : 'Show the side panel'}>
            {panelOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          </button>
          <div className="glass group">
            <button className={tool === 'orbit' ? 'active' : ''} aria-pressed={tool === 'orbit'} onClick={() => setTool('orbit')}>
              <MousePointer2 size={16} /> Select
            </button>
            <button className={tool === 'poi' ? 'active' : ''} aria-pressed={tool === 'poi'} disabled={!version} onClick={() => setTool('poi')}>
              <MapPinPlus size={16} /> POI
            </button>
            <button className={tool === 'qr' ? 'active' : ''} aria-pressed={tool === 'qr'} disabled={!version} onClick={() => setTool('qr')}>
              <QrCode size={16} /> QR code
            </button>
            <button className={tool === 'ad' ? 'active' : ''} aria-pressed={tool === 'ad'} disabled={!version}
              title="Hang an ad on a wall: a picture, a video or a YouTube video, with a link"
              onClick={() => setTool('ad')}>
              <Megaphone size={16} /> Ad
            </button>
            <button className={tool === 'person' ? 'active' : ''} aria-pressed={tool === 'person'} disabled={!version}
              title="Put a person on the floor and walk them with the keys" onClick={() => setTool(tool === 'person' ? 'orbit' : 'person')}>
              <PersonStanding size={16} /> Person
            </button>
            <button className={tool === 'paint' ? 'active' : ''} aria-pressed={tool === 'paint'} disabled={!version}
              title="Paint walkable floor over gaps in the scan, or block areas, then rebuild the walkable area"
              onClick={() => { setTool(tool === 'paint' ? 'orbit' : 'paint'); setGizmo(null); }}>
              <PaintRoller size={16} /> Floor
            </button>
            <button className={tool === 'erase' ? 'active' : ''} aria-pressed={tool === 'erase'} disabled={!version}
              title="Clean the model: erase noise, remove floating fragments, undo chops"
              onClick={() => { setTool(tool === 'erase' ? 'orbit' : 'erase'); setGizmo(null); }}>
              <Eraser size={16} /> Clean
            </button>
          </div>
          <button className={`glass tbtn ${mapGizmo ? 'active' : ''}`} aria-pressed={mapGizmo} disabled={!version}
            title="Move and rotate the whole model (X, Y, Z, yaw, pitch, roll)"
            onClick={() => {
              if (mapGizmo) return setGizmo(null);
              setTool('orbit');
              setTab('map');
              setGizmo({ target: { kind: 'map' }, mode: 'translate' });
              requestAnimationFrame(() => document.getElementById('position-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
            }}>
            <Move3d size={16} /> Transform
          </button>
          <button className={`glass tbtn ${showNav ? 'active' : ''}`} aria-pressed={showNav} onClick={() => setShowNav(!showNav)}>
            <Footprints size={16} /> Walkable area
          </button>
          <button className={`glass tbtn ${xray ? 'active' : ''}`} aria-pressed={xray} disabled={!version} title="See through walls" onClick={() => setXray(!xray)}>
            <ScanEye size={16} /> X-ray
          </button>
          <button
            className={`glass tbtn ${showTrail && hasTrail ? 'active' : ''}`}
            aria-pressed={showTrail && hasTrail}
            disabled={!hasTrail}
            title={hasTrail
              ? 'Camera path recorded during the phone scan (green start, red end)'
              : 'No camera path for this map: only phone scans record one (reprocess older phone scans to add it)'}
            onClick={() => setShowTrail(!showTrail)}
          >
            <Spline size={16} /> Trajectory
          </button>
          <button
            className={`glass tbtn ${showObjects && objects?.objects.length ? 'active' : ''}`}
            aria-pressed={showObjects && !!objects?.objects.length}
            disabled={!objects?.objects.length}
            title={objects ? `${objects.objects.length} objects detected in the scan's photos` : 'No detected objects: phone scans processed after this update have them (reprocess to add)'}
            onClick={() => setShowObjects(!showObjects)}
          >
            <Box size={16} /> Objects
          </button>
          <label className="glass group cut">
            <Scissors size={15} />
            <span>Cut</span>
            <select value={section ?? ''} onChange={(e) => setSection(e.target.value === '' ? null : Number(e.target.value))}>
              <option value="">Off</option>
              {map.stats?.floors.map((f) => (
                <option key={f.level} value={f.y + 1.6}>Level {f.level} (cut at {(f.y + 1.6).toFixed(1)} m)</option>
              ))}
            </select>
            <button className={chop ? 'active' : ''} aria-pressed={!!chop} aria-expanded={chopOpen} disabled={!chopLimits}
              title="Chop the model along X, Y and Z"
              onClick={() => {
                if (!chopOpen && !chop && chopLimits) setChop(chopLimits);
                setChopOpen(!chopOpen);
              }}>
              <Box size={15} /> Chop
            </button>
          </label>
          <button className="glass tbtn" onClick={() => viewer.current?.frame()}>
            <Maximize size={16} /> Fit view
          </button>
          <button className={`glass tbtn icon-only ${helpOpen ? 'active' : ''}`} aria-pressed={helpOpen} onClick={() => setHelpOpen(!helpOpen)}
            aria-label={helpOpen ? 'Hide controls help' : 'Show controls help'} title="Keyboard and mouse controls">
            <Keyboard size={16} />
          </button>
        </div>
        {person && !walk && <DrivePanel camera={walkCam} onCamera={setWalkCam} height={walkerHeight} onHeight={setWalkerHeight} avatar={walkerAvatar} onAvatar={setWalkerAvatar} onClose={endWalk} />}
        {walk && (
          <WalkPanel
            state={walk}
            title={`${pois.find((p) => p.id === route.from)?.name ?? 'Start'} → ${pois.find((p) => p.id === route.to)?.name ?? 'End'}`}
            speed={walkSpeed}
            camera={walkCam}
            height={walkerHeight}
            onHeight={setWalkerHeight}
            avatar={walkerAvatar}
            onAvatar={setWalkerAvatar}
            onPlay={(on) => viewer.current?.setWalkPlaying(on)}
            onSeek={(d) => viewer.current?.seekWalk(d)}
            onSpeed={setWalkSpeed}
            onCamera={setWalkCam}
            onClose={endWalk}
          />
        )}
        {helpOpen && version && !walk && !person && <ViewerControls speed={flySpeed} onSpeed={setFlySpeed} onClose={() => setHelpOpen(false)} />}
        {chopOpen && chopLimits && (
          <ChopPanel
            value={chop ?? chopLimits}
            limits={chopLimits}
            onChange={setChop}
            mode={chopMode}
            onMode={setChopMode}
            processing={processing}
            onReset={() => setChop(chopLimits)}
            onClose={() => {
              setChopOpen(false);
              setChop(null);
            }}
            onApply={async () => {
              const b = chop ?? chopLimits;
              await applyMeshEdits([...meshDraft, { op: 'box', mode: chopMode, min: [...b.min], max: [...b.max] }]);
              setChopOpen(false);
              setChop(null);
            }}
          />
        )}
        {!version && (
          <div className="viewer-empty">
            <IsoRoom tone="light" className="empty-art" />
            <h3>{busy ? 'Processing your scan' : map.status === 'failed' ? 'Processing failed' : 'No processed version yet'}</h3>
            <p className="muted">{busy ? 'The 3D view appears here when the mesh is ready.' : 'Upload a version or reprocess from the Map tab.'}</p>
          </div>
        )}
        {hint && (
          <div className="hint" role="status">
            <span className="hint-dot" />
            {hint}
            {meshProgress != null && <span className="hint-bar"><span style={{ width: `${Math.round(meshProgress * 100)}%` }} /></span>}
          </div>
        )}
        {!hint && floorOffset != null && Math.abs(floorOffset) > 0.05 && !(tab === 'map' && !draft) && (
          <button className="glass floor-notice" onClick={() => setTab('map')}>
            <ArrowDownToLine size={15} />
            Floor is {Math.abs(floorOffset).toFixed(2)} m {floorOffset < 0 ? 'below' : 'above'} the grid
            <b>Adjust position</b>
          </button>
        )}
      </main>
    </div>
  );
}

// ---------------------------------------------------------------- POIs

function PoiForm({ title, initial, onSave, onCancel }: {
  title: string;
  initial: { name: string; category: string; description: string; tags: string[] };
  onSave: (f: { name: string; category: string; description: string; tags: string[] }) => Promise<void>;
  onCancel: () => void;
}) {
  const [f, setF] = useState(initial);
  const [err, setErr] = useState('');
  return (
    <section className="panel form-panel accent">
      <div className="panel-head">
        <h3><MapPinPlus size={16} /> {title}</h3>
      </div>
      <label className="field">
        <span className="field-label">Name</span>
        <input autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Meeting room 2" />
      </label>
      <div className="field">
        <span className="field-label">Category</span>
        <CategoryPicker value={f.category} onChange={(category) => setF({ ...f, category })} />
      </div>
      <label className="field">
        <span className="field-label">Description</span>
        <textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
      </label>
      <div className="field">
        <span className="field-label">Tags <small className="muted">room features, equipment, access</small></span>
        <TagEditor value={f.tags} onChange={(tags) => setF({ ...f, tags })} />
      </div>
      {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
      <div className="form-actions">
        <button className="primary" disabled={!f.name.trim()} onClick={() => onSave(f).catch((e) => setErr(e.message))}><Save size={15} /> Save</button>
        <button className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}

function CategoryPicker({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  return (
    <div className="cat-picker" role="radiogroup" aria-label="Category">
      {POI_CATEGORIES.map((c) => (
        <button key={c} role="radio" aria-checked={value === c} className={value === c ? 'on' : ''} onClick={() => onChange(c)} style={{ ['--c' as string]: CATEGORY_COLORS[c] }}>
          <i />
          {c}
        </button>
      ))}
    </div>
  );
}

function PoisTab({ pois, selected, onSelect, onMove, route, setRoute, onWalk, walking }: {
  pois: Poi[];
  selected: string | null;
  onSelect: (p: Poi) => void;
  onMove: () => void;
  route: { from: string; to: string; length: number | null };
  setRoute: (r: { from: string; to: string; length: number | null }) => void;
  onWalk: () => void;
  walking: boolean;
}) {
  const sel = pois.find((p) => p.id === selected);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const shown = pois.filter((p) => matchesQuery(p, query));
  useInsertAnimation(listRef, shown.map((p) => p.id));
  return (
    <>
      {sel && <PoiEditor key={sel.id} poi={sel} onMove={onMove} />}
      {pois.length > 3 && (
        <input className="poi-search" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name or tag (e.g. projector)" aria-label="Search POIs" />
      )}
      <div className="list" ref={listRef}>
        {shown.map((p) => (
          <button key={p.id} data-id={p.id} className={`listitem ${p.id === selected ? 'sel' : ''}`} onClick={() => onSelect(p)}>
            <CategoryChip category={p.category} color={CATEGORY_COLORS[p.category] ?? CATEGORY_COLORS.other} />
            <span className="li-text">
              <b>{p.name}</b>
              <small>{p.category} · level {p.floor}</small>
              <TagChips tags={p.tags ?? []} max={3} />
            </span>
            <span className={`tag ${p.created_by === 'ar' ? 'accent' : 'off'}`}>{p.created_by === 'ar' ? 'Placed in AR' : 'Portal'}</span>
          </button>
        ))}
        {!pois.length && (
          <div className="empty small">
            <span className="state-ico"><MapPinPlus size={18} /></span>
            <p>Use “+ POI” and click the mesh, or place POIs live from the AR app.</p>
          </div>
        )}
      </div>
      {pois.length > 1 && (
        <section className="panel">
          <div className="panel-head">
            <h3><Route size={16} /> Route preview</h3>
          </div>
          <div className="route-pick">
            <select value={route.from} onChange={(e) => setRoute({ ...route, from: e.target.value })} aria-label="From">
              <option value="">From…</option>
              {pois.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <select value={route.to} onChange={(e) => setRoute({ ...route, to: e.target.value })} aria-label="To">
              <option value="">To…</option>
              {pois.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          {route.length != null && route.from && route.to && (
            <div className={`route-result ${route.length > 0 ? 'ok' : 'none'}`}>
              {route.length > 0 ? (
                <>
                  <span><b className="mono">{route.length.toFixed(1)} m</b> walking route · about {route.length / 1.3 < 60 ? `${Math.max(1, Math.round(route.length / 1.3))} s` : `${Math.round(route.length / 1.3 / 60)} min`}</span>
                  <button className="primary small walk-btn" onClick={onWalk} disabled={walking} title="A person walks this route in the 3D view">
                    <Footprints size={14} /> {walking ? 'Walking…' : 'Walk it'}
                  </button>
                </>
              ) : (
                'No walkable route between these points'
              )}
            </div>
          )}
        </section>
      )}
    </>
  );
}

function PoiEditor({ poi, onMove }: { poi: Poi; onMove: () => void }) {
  const [f, setF] = useState({ name: poi.name, category: poi.category, description: poi.description, tags: poi.tags ?? [] });
  const [err, setErr] = useState('');
  return (
    <section className="panel form-panel">
      <div className="panel-head">
        <h3><CategoryChip category={f.category} color={CATEGORY_COLORS[f.category] ?? CATEGORY_COLORS.other} /> Edit POI</h3>
        <small className="mono muted">({poi.x.toFixed(2)}, {poi.y.toFixed(2)}, {poi.z.toFixed(2)}) m</small>
      </div>
      <label className="field">
        <span className="field-label">Name</span>
        <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      </label>
      <div className="field">
        <span className="field-label">Category</span>
        <CategoryPicker value={f.category} onChange={(category) => setF({ ...f, category })} />
      </div>
      <label className="field">
        <span className="field-label">Description</span>
        <textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Description" />
      </label>
      <div className="field">
        <span className="field-label">Tags <small className="muted">room features, equipment, access</small></span>
        <TagEditor value={f.tags} onChange={(tags) => setF({ ...f, tags })} />
      </div>
      {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
      <div className="form-actions">
        <button className="primary" onClick={() => api.updatePoi(poi.id, f).catch((e) => setErr(e.message))}><Save size={15} /> Save</button>
        <button onClick={onMove}><Move size={15} /> Move…</button>
        <button className="danger" onClick={() => confirm(`Delete "${poi.name}"?`) && api.deletePoi(poi.id)}><Trash2 size={15} /> Delete</button>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- QR anchors

function QrForm({ onSave, onCancel }: { onSave: (label: string, sizeCm: number) => Promise<void>; onCancel: () => void }) {
  const [label, setLabel] = useState('');
  const [size, setSize] = useState(20);
  const [err, setErr] = useState('');
  return (
    <section className="panel form-panel amber">
      <div className="panel-head">
        <h3><QrCode size={16} /> New QR anchor</h3>
      </div>
      <p className="panel-note">
        The printed code gives an exact position fix in low light or crowds. Mount it flat on this wall, upright, at the
        clicked spot (its centre).
      </p>
      <label className="field">
        <span className="field-label">Label</span>
        <input autoFocus value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Lobby entrance" />
      </label>
      <label className="field">
        <span className="field-label">Printed size (cm, code only)</span>
        <input type="number" min={8} max={60} value={size} onChange={(e) => setSize(Number(e.target.value))} className="mono" />
      </label>
      {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
      <div className="form-actions">
        <button className="primary" disabled={!label.trim()} onClick={() => onSave(label, size).catch((e) => setErr(e.message))}>Create</button>
        <button className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}

function AnchorsTab({ anchors, selected, onSelect, onMove }: {
  anchors: Anchor[];
  selected: string | null;
  onSelect: (a: Anchor) => void;
  onMove: () => void;
}) {
  const sel = anchors.find((a) => a.id === selected);
  const listRef = useRef<HTMLDivElement>(null);
  useInsertAnimation(listRef, anchors.map((a) => a.id));
  return (
    <>
      {sel && (
        <section className="panel anchor-detail">
          <div className="panel-head">
            <h3><QrCode size={16} /> {sel.label}</h3>
            <span className="tag amber mono">{Math.round(sel.size_m * 100)} cm</span>
          </div>
          <div className="anchor-qr">
            <img src={`/api/anchors/${sel.id}/qr.png`} alt={`QR code ${sel.label}`} />
          </div>
          <dl className="kv">
            <dt>Centre</dt><dd className="mono">({sel.x.toFixed(2)}, {sel.y.toFixed(2)}, {sel.z.toFixed(2)}) m</dd>
            <dt>Height</dt><dd className="mono">{(sel.y).toFixed(2)} m above map origin</dd>
          </dl>
          <div className="form-actions">
            <a className="btn primary" href={`/api/anchors/${sel.id}/qr.pdf`} target="_blank" rel="noreferrer"><Printer size={15} /> Print PDF</a>
            <a className="btn" href={`/api/anchors/${sel.id}/qr.png`} download><ImageDown size={15} /> PNG</a>
            <button onClick={onMove}><Move size={15} /> Move…</button>
            <button className="danger" aria-label="Delete QR code" title="Delete QR code" onClick={() => confirm(`Delete QR "${sel.label}"?`) && api.deleteAnchor(sel.id)}><Trash2 size={15} /></button>
          </div>
          <p className="panel-note">Print at 100% scale. Measure the printed code: it must be exactly {Math.round(sel.size_m * 100)} cm wide.</p>
        </section>
      )}
      <div className="list" ref={listRef}>
        {anchors.map((a) => (
          <button key={a.id} data-id={a.id} className={`listitem ${a.id === selected ? 'sel' : ''}`} onClick={() => onSelect(a)}>
            <span className="cat-chip" style={{ ['--c' as string]: ANCHOR_COLOR }} aria-hidden="true"><QrCode size={15} strokeWidth={2} /></span>
            <span className="li-text">
              <b>{a.label}</b>
              <small className="mono">{Math.round(a.size_m * 100)} cm · height {a.y.toFixed(2)} m</small>
            </span>
          </button>
        ))}
        {!anchors.length && (
          <div className="empty small">
            <span className="state-ico"><QrCode size={18} /></span>
            <p>Use “+ QR code” and click a wall at entrances, lifts, and dark or crowded zones.</p>
          </div>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- map settings

/** Scan deliverables written by the phone-scan pipeline (same set MultiSet exports). */
/** What the mesh compression choice means for the people opening the map. */
const COMPRESSION_HINT: Record<MeshCompression, string> = {
  auto: 'Phone scans, point clouds and E57 get Draco; uploaded GLBs stay exactly as uploaded.',
  draco: 'About 4x smaller than plain; the phone spends a little longer decoding it.',
  meshopt: 'Decodes about 5x faster than Draco; files about 1.5x larger.',
  none: 'No compression. Use when another tool cannot read compressed glTF.',
};

const SCAN_DOWNLOADS = [
  { file: 'textured_mesh.glb', label: 'Textured mesh', hint: 'glTF with photo texture: Blender, Unity, three.js' },
  { file: 'textured_mesh.usdz', label: 'Textured mesh for iPhone / iPad', hint: 'USDZ: AR Quick Look, Reality Composer' },
  { file: 'pointcloud.pcd', label: 'Point cloud', hint: 'PCD with colour: CloudCompare, PCL' },
];

function MapTab({ map, onChange, onPreview, viewer, gizmo, setGizmo, mergeParts, setMergeParts }: {
  map: MapDetail;
  onChange: () => void;
  onPreview: (delta: THREE.Matrix4 | null) => void;
  viewer: RefObject<MapViewer | null>;
  gizmo: GizmoState;
  setGizmo: (g: GizmoState) => void;
  mergeParts: MergePart[];
  setMergeParts: (f: (ps: MergePart[]) => MergePart[]) => void;
}) {
  const [upAxis, setUpAxis] = useState(map.up_axis);
  const [scale, setScale] = useState(String(map.unit_scale));
  const [code, setCode] = useState(map.multiset_map_code ?? '');
  const [compression, setCompression] = useState<MeshCompression>(map.mesh_compression ?? 'auto');
  const [progress, setProgress] = useState<number | null>(null);
  const [err, setErr] = useState('');
  const s = map.stats;

  const save = async (reprocess: boolean) => {
    setErr('');
    try {
      await api.patchMap(map.id, { up_axis: upAxis, unit_scale: Number(scale), multiset_map_code: code || null, mesh_compression: compression });
      if (reprocess) await api.reprocess(map.id);
      onChange();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const uploadVersion = async (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    setProgress(0);
    try {
      await uploadWithProgress(`/api/maps/${map.id}/versions`, fd, setProgress);
      onChange();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setProgress(null);
    }
  };

  return (
    <>
      {s && (
        <>
          <div className="stat-grid">
            <div><small>Footprint</small><b className="mono">{s.bounds.footprint_m2}<i>m²</i></b></div>
            <div><small>Height</small><b className="mono">{s.bounds.height_m}<i>m</i></b></div>
            <div><small>Floors</small><b className="mono">{s.floors.length}</b></div>
            <div><small>Processed</small><b className="mono">{s.processing_s}<i>s</i></b></div>
          </div>
          <dl className="kv">
            <dt>Floors</dt><dd>{s.floors.map((f) => `L${f.level} @ ${f.y} m`).join(', ')}</dd>
            <dt>Mesh</dt><dd>{s.triangles.toLocaleString()} triangles · up axis {s.up_axis}</dd>
            <dt>Navmesh</dt><dd>{s.navmesh.triangles} polys · {(s.navmesh.bytes / 1024).toFixed(0)} KB</dd>
            <dt>Localization</dt><dd>QR{map.providers.visual ? ' · scan sync' : ''}{map.providers.geometry ? ' · depth auto-locate' : ''}{map.providers.multiset ? ' · MultiSet VPS' : ''}</dd>
            {s.features && <><dt>Visual features</dt><dd>{s.features.points.toLocaleString()} from {s.features.keyframes} keyframes</dd></>}
          </dl>
        </>
      )}
      {s?.files?.some((f) => SCAN_DOWNLOADS.some((d) => d.file === f)) && (
        <section className="panel">
          <div className="panel-head">
            <h3><Download size={16} /> Downloads</h3>
          </div>
          <div className="downloads">
            {SCAN_DOWNLOADS.filter((d) => s.files!.includes(d.file)).map((d) => (
              <a key={d.file} className="dl-row" href={fileUrl(map.id, d.file)} download={`${map.name}_${d.file}`}>
                <span className="dl-ext mono">{d.file.split('.').pop()}</span>
                <span className="li-text"><b>{d.label}</b><small>{d.hint}</small></span>
                <Download size={16} />
              </a>
            ))}
          </div>
        </section>
      )}
      {s?.floorplans.map((f) => (
        <a key={f.level} className="plan-thumb" href={fileUrl(map.id, f.file)} target="_blank" rel="noreferrer">
          <img src={fileUrl(map.id, f.file)} alt={`Level ${f.level}`} />
          <span>Level {f.level} floor plan</span>
        </a>
      ))}
      <PositionPanel map={map} onPreview={onPreview} onApplied={onChange} viewer={viewer} gizmo={gizmo} setGizmo={setGizmo} />
      {map.active_version > 0 && (
        <MergePanel map={map} parts={mergeParts} setParts={setMergeParts} viewer={viewer} gizmo={gizmo} setGizmo={setGizmo} onMerged={onChange} />
      )}
      <section className="panel">
        <div className="panel-head">
          <h3><Settings2 size={16} /> Processing settings</h3>
        </div>
        <div className="grid2">
          <label className="field">
            <span className="field-label">Up axis</span>
            <select value={upAxis} onChange={(e) => setUpAxis(e.target.value)}>
              <option value="auto">Auto</option>
              <option value="y">Y up</option>
              <option value="z">Z up</option>
              <option value="z_swap">Z up, swap Y/Z</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">Unit scale</span>
            <input value={scale} onChange={(e) => setScale(e.target.value)} className="mono" />
          </label>
        </div>
        <label className="field">
          <span className="field-label">MultiSet map code</span>
          <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="optional" className="mono" />
        </label>
        <label className="field">
          <span className="field-label">Mesh compression</span>
          <select value={compression} onChange={(e) => setCompression(e.target.value as MeshCompression)}>
            <option value="auto">Auto: Draco for scans, uploads kept as uploaded</option>
            <option value="draco">Draco: smallest download</option>
            <option value="meshopt">Meshopt: fastest to open on phones</option>
            <option value="none">None: largest, for external tools</option>
          </select>
          <small className="muted">{COMPRESSION_HINT[compression]} Applies on the next processing run.</small>
        </label>
        {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
        <div className="form-actions">
          <button onClick={() => save(false)}><Save size={15} /> Save</button>
          <button className="primary" onClick={() => save(true)}><RefreshCw size={15} /> Save and reprocess</button>
        </div>
      </section>
      <section className="panel">
        <div className="panel-head">
          <h3><History size={16} /> Versions</h3>
        </div>
        <ul className="versions">
          {map.versions.map((v) => (
            <li key={v.version}>
              <span className="mono ver">v{v.version}</span>
              <span className="ver-file" title={v.source_file}>{v.source_file}</span>
              <StatusPill status={v.status} />
              {v.version === map.active_version ? (
                <span className="tag accent">Active</span>
              ) : v.status === 'ready' ? (
                <button className="sm" onClick={() => api.activate(map.id, v.version).then(onChange)}>Activate</button>
              ) : <span />}
              {v.version !== map.active_version && v.status !== 'processing' && v.status !== 'queued' && map.versions.length > 1 ? (
                <button className="ghost icon danger" aria-label={`Delete version ${v.version}`} title="Delete this version's files"
                  onClick={async () => {
                    if (!confirm(`Delete version ${v.version} (${v.source_file})? Its processed files and uploaded source are removed. This cannot be undone.`)) return;
                    try {
                      const r = await api.deleteVersion(map.id, v.version);
                      onChange();
                      if (r.freed_bytes > 1e6) alert(`Version ${v.version} deleted: ${(r.freed_bytes / 1e6).toFixed(0)} MB freed.`);
                    } catch (e) {
                      alert((e as Error).message);
                    }
                  }}>
                  <Trash2 size={14} />
                </button>
              ) : <span />}
            </li>
          ))}
        </ul>
        <label className="file-field">
          <Upload size={16} />
          <span>
            <b>Upload a rescan</b>
            <small>Must be in the same coordinate frame</small>
          </span>
          <input type="file" onChange={(e) => e.target.files?.[0] && uploadVersion(e.target.files[0])} />
        </label>
        {progress != null && <div className="progress"><div style={{ width: `${Math.round(progress * 100)}%` }} /></div>}
      </section>
      <button className="danger wide" onClick={async () => {
        if (confirm(`Delete map "${map.name}" with all POIs and QR codes?`)) {
          await api.deleteMap(map.id);
          location.href = '/';
        }
      }}><Trash2 size={15} /> Delete map</button>
    </>
  );
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

// ---------------------------------------------------------------- routes between POIs

function routeLength(pts: [number, number, number][]) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]);
  return d;
}

function RoutesTab({ pois, routes, editing, waypoint, canAuto, onEdit, onCreate, onRegenerate, onDeleteWaypoint, onError }: {
  pois: Poi[];
  routes: SavedRoute[];
  editing: SavedRoute | null;
  waypoint: number | null;
  canAuto: boolean;
  onEdit: (r: SavedRoute | null) => void;
  onCreate: (from: string, to: string) => Promise<void>;
  onRegenerate: (r: SavedRoute) => Promise<unknown>;
  onDeleteWaypoint: () => void;
  onError: (msg: string) => void;
}) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const name = (pid: string) => pois.find((p) => p.id === pid)?.name ?? '?';
  const run = (f: () => Promise<unknown>) => {
    setBusy(true);
    f().catch((e) => onError((e as Error).message)).finally(() => setBusy(false));
  };

  if (editing) {
    const inner = waypoint != null && waypoint > 0 && waypoint < editing.points.length - 1;
    return (
      <section className="panel form-panel accent">
        <div className="panel-head">
          <h3><Route size={16} /> {name(editing.from_poi)} → {name(editing.to_poi)}</h3>
          <span className="tag off mono">{routeLength(editing.points).toFixed(1)} m</span>
        </div>
        <p className="muted small">
          Drag the <b>white points</b> over the model to move the path, drag an <b>orange +</b> between two points to add a bend,
          or click a point and press <kbd>Delete</kbd>. Changes save as you go and reach phones live.
        </p>
        <label className="field">
          <span className="field-label">Name (optional)</span>
          <input
            key={editing.id}
            defaultValue={editing.name}
            placeholder="e.g. Step-free route via the lift"
            onBlur={(e) => e.target.value !== editing.name && api.updateRoute(editing.id, { name: e.target.value }).catch((er) => onError(er.message))}
          />
        </label>
        <label className="check">
          <input type="checkbox" checked={editing.two_way} onChange={(e) => api.updateRoute(editing.id, { two_way: e.target.checked }).catch((er) => onError(er.message))} />
          <span>Two-way (also used when navigating to {name(editing.from_poi)})</span>
        </label>
        <div className="form-actions wrap">
          <button disabled={!inner} onClick={onDeleteWaypoint} title={inner ? 'Remove the selected point' : 'Click a white point first'}>
            <Trash2 size={15} /> Delete point
          </button>
          <button disabled={!canAuto || busy} onClick={() => run(() => onRegenerate(editing))} title="Replace with the automatic path over the walkable area">
            <RefreshCw size={15} /> Re-generate
          </button>
          <button
            disabled={busy}
            onClick={() => run(() => api.updateRoute(editing.id, { from_poi: editing.to_poi, to_poi: editing.from_poi, points: [...editing.points].reverse() }))}
          >
            <ArrowLeftRight size={15} /> Reverse
          </button>
        </div>
        <div className="form-actions">
          <button className="primary" onClick={() => onEdit(null)}>Done</button>
          <button className="ghost danger" disabled={busy} onClick={() => run(async () => { await api.deleteRoute(editing.id); onEdit(null); })}>
            <Trash2 size={15} /> Delete route
          </button>
        </div>
      </section>
    );
  }

  return (
    <>
      <div className="list">
        {routes.map((r) => (
          <button key={r.id} className="listitem" onClick={() => onEdit(r)}>
            <span className="route-li-ico"><Route size={16} /></span>
            <span className="li-text">
              <b>{r.name || `${name(r.from_poi)} → ${name(r.to_poi)}`}</b>
              <small>{r.name ? `${name(r.from_poi)} → ${name(r.to_poi)} · ` : ''}{routeLength(r.points).toFixed(1)} m · {r.points.length} points</small>
            </span>
            <span className="tag off">{r.two_way ? 'Two-way' : 'One-way'}</span>
          </button>
        ))}
        {!routes.length && (
          <div className="empty small">
            <span className="state-ico"><Route size={18} /></span>
            <p>Save a route between two POIs to check and adjust the walking path. AR navigation to that POI then follows it.</p>
          </div>
        )}
      </div>
      {pois.length > 1 ? (
        <section className="panel">
          <div className="panel-head">
            <h3><Route size={16} /> New route</h3>
          </div>
          <div className="route-pick">
            <select value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From">
              <option value="">From…</option>
              {pois.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <select value={to} onChange={(e) => setTo(e.target.value)} aria-label="To">
              <option value="">To…</option>
              {pois.filter((p) => p.id !== from).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          <button className="primary" disabled={!from || !to || from === to || busy} onClick={() => run(() => onCreate(from, to))}>
            <Route size={15} /> Create from walkable area
          </button>
        </section>
      ) : (
        <p className="muted small">Add at least two POIs first.</p>
      )}
    </>
  );
}

// ---------------------------------------------------------------- walkable area: floor brush

function FloorPaintPanel({ edits, saved, brush, floors, rebuilding, navOk, onBrush, onEdits, onSave, onClose }: {
  edits: NavEdit[];
  saved: NavEdit[];
  brush: { mode: BrushMode; radius: number; level: number };
  floors: { level: number; y: number }[];
  rebuilding: boolean;
  navOk: boolean;
  onBrush: (b: { mode: BrushMode; radius: number; level: number }) => void;
  onEdits: (e: NavEdit[]) => void;
  onSave: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const dirty = JSON.stringify(edits) !== JSON.stringify(saved);
  const counts = { floor: edits.filter((e) => e.mode === 'floor').length, block: edits.filter((e) => e.mode === 'block').length };
  const save = () => {
    setBusy(true);
    setErr('');
    onSave().catch((e) => setErr((e as Error).message)).finally(() => setBusy(false));
  };
  return (
    <section className="panel form-panel accent floor-panel">
      <div className="panel-head">
        <h3><PaintRoller size={16} /> Fix the walkable area</h3>
        <button className="sm ghost" aria-label="Close" onClick={onClose}><X size={15} /></button>
      </div>
      <p className="panel-note">
        Where the scan missed parts of the floor, the walkable area breaks up and routes cannot get through. Paint the missing
        floor, block places people cannot walk, then rebuild. Right-drag pans the view.
      </p>
      <div className="seg brush-mode" role="radiogroup" aria-label="Brush">
        <button role="radio" aria-checked={brush.mode === 'floor'} className={brush.mode === 'floor' ? 'on' : ''} onClick={() => onBrush({ ...brush, mode: 'floor' })}>
          <PaintRoller size={15} /> Paint floor
        </button>
        <button role="radio" aria-checked={brush.mode === 'block'} className={brush.mode === 'block' ? 'on' : ''} onClick={() => onBrush({ ...brush, mode: 'block' })}>
          <Ban size={15} /> Block
        </button>
      </div>
      <label className="field">
        <span className="field-label">Brush size <small className="muted mono">{(brush.radius * 2).toFixed(1)} m wide</small></span>
        <input className="yaw-slider" type="range" min={0.2} max={2} step={0.05} value={brush.radius} onChange={(e) => onBrush({ ...brush, radius: Number(e.target.value) })} />
      </label>
      {floors.length > 1 && (
        <label className="field">
          <span className="field-label">Floor height over holes</span>
          <select value={brush.level} onChange={(e) => onBrush({ ...brush, level: Number(e.target.value) })}>
            {floors.map((f) => <option key={f.level} value={f.level}>Level {f.level} ({f.y.toFixed(2)} m)</option>)}
          </select>
        </label>
      )}
      <small className="muted">
        {counts.floor} floor stroke{counts.floor === 1 ? '' : 's'} · {counts.block} blocked area{counts.block === 1 ? '' : 's'}
        {dirty ? ' · not saved' : ''}
      </small>
      {!navOk && <div className="alert"><TriangleAlert size={16} /> <span>The last walkable-area build failed. Check the strokes and rebuild.</span></div>}
      {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
      <div className="form-actions wrap">
        <button disabled={!edits.length} onClick={() => onEdits(edits.slice(0, -1))}><Undo2 size={15} /> Undo</button>
        <button disabled={!edits.length} onClick={() => confirm('Remove all floor strokes and blocked areas?') && onEdits([])}><Eraser size={15} /> Clear all</button>
        <button disabled={!dirty} onClick={() => onEdits(saved)}><RefreshCw size={15} /> Revert</button>
      </div>
      <button className="primary" disabled={busy || rebuilding || !dirty} onClick={save}>
        <Footprints size={15} /> {rebuilding ? 'Rebuilding walkable area…' : busy ? 'Saving…' : 'Save and rebuild walkable area'}
      </button>
    </section>
  );
}

// ---------------------------------------------------------------- chop (clip box)

const CHOP_AXES = [
  { label: 'X', hint: 'left / right', color: '#ef4444' },
  { label: 'Y', hint: 'height', color: '#22c55e' },
  { label: 'Z', hint: 'front / back', color: '#3b82f6' },
] as const;

function ChopPanel({ value, limits, mode, processing, onChange, onMode, onReset, onClose, onApply }: {
  value: ClipBox;
  limits: ClipBox;
  mode: ChopMode;
  processing: boolean;
  onChange: (b: ClipBox) => void;
  onMode: (m: ChopMode) => void;
  onReset: () => void;
  onClose: () => void;
  onApply: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const changed = JSON.stringify(value) !== JSON.stringify(limits);
  const set = (end: 'min' | 'max', axis: number, v: number) => {
    const next: ClipBox = { min: [...value.min], max: [...value.max] };
    next[end][axis] = end === 'min' ? Math.min(v, value.max[axis] - 0.05) : Math.max(v, value.min[axis] + 0.05);
    onChange(next);
  };
  return (
    <div className="glass chop-panel" role="dialog" aria-label="Chop the model">
      <div className="chop-head">
        <b><Box size={15} /> Chop</b>
        <span>
          <button className="sm ghost" onClick={onReset}>Reset</button>
          <button className="sm ghost" aria-label="Close" onClick={onClose}><X size={15} /></button>
        </span>
      </div>
      <div className="seg chop-mode" role="radiogroup" aria-label="Chop mode">
        <button role="radio" aria-checked={mode === 'keep'} className={mode === 'keep' ? 'on' : ''} onClick={() => onMode('keep')}>Keep inside</button>
        <button role="radio" aria-checked={mode === 'remove'} className={mode === 'remove' ? 'on' : ''} onClick={() => onMode('remove')}>Remove inside</button>
      </div>
      {CHOP_AXES.map((a, i) => {
        const lo = limits.min[i];
        const hi = limits.max[i];
        const pct = (v: number) => `${((v - lo) / (hi - lo || 1)) * 100}%`;
        return (
          <div key={a.label} className="chop-row" style={{ ['--c' as string]: a.color }}>
            <span className="chop-axis">{a.label}<small>{a.hint}</small></span>
            <div className="range2">
              <span className="range2-fill" style={{ left: pct(value.min[i]), right: `calc(100% - ${pct(value.max[i])})` }} />
              <input type="range" min={lo} max={hi} step={0.05} value={value.min[i]} aria-label={`${a.label} from`} onChange={(e) => set('min', i, Number(e.target.value))} />
              <input type="range" min={lo} max={hi} step={0.05} value={value.max[i]} aria-label={`${a.label} to`} onChange={(e) => set('max', i, Number(e.target.value))} />
            </div>
            <span className="chop-vals">
              <input className="mono" type="number" step={0.05} value={value.min[i]} aria-label={`${a.label} from (m)`} onChange={(e) => e.target.value !== '' && set('min', i, Number(e.target.value))} />
              <input className="mono" type="number" step={0.05} value={value.max[i]} aria-label={`${a.label} to (m)`} onChange={(e) => e.target.value !== '' && set('max', i, Number(e.target.value))} />
            </span>
          </div>
        );
      })}
      <small className="muted">
        Drag the coloured handles on the model, the sliders, or type metres. Apply removes the area from the model for good;
        undo it any time from <b>Clean</b> (the original scan is kept).
      </small>
      {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
      <button className="primary" disabled={busy || processing || (mode === 'keep' && !changed)}
        onClick={() => {
          setBusy(true);
          setErr('');
          onApply().catch((e) => setErr((e as Error).message)).finally(() => setBusy(false));
        }}>
        <Scissors size={15} /> {processing ? 'Processing…' : busy ? 'Applying…' : mode === 'keep' ? 'Apply chop: remove outside' : 'Apply chop: remove inside'}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- model clean-up (eraser, floaters, edit list)

function describeEdit(e: MeshEdit): string {
  if (e.op === 'box') {
    const size = e.max.map((v, i) => (v - e.min[i]).toFixed(1)).join(' × ');
    return `${e.mode === 'keep' ? 'Chop: keep' : 'Chop: remove'} ${size} m box`;
  }
  if (e.op === 'erase') return `Eraser stroke · ${e.points.length} pt · ${(e.radius * 100).toFixed(0)} cm`;
  return `Floating fragments under ${e.min_area} m²`;
}

function CleanPanel({ edits, saved, radius, processing, removed, onRadius, onEdits, onApply, onClose }: {
  edits: MeshEdit[];
  saved: MeshEdit[];
  radius: number;
  processing: boolean;
  removed: { triangles_before: number; triangles_removed: number } | null;
  onRadius: (r: number) => void;
  onEdits: (e: MeshEdit[]) => void;
  onApply: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const floaters = edits.find((e) => e.op === 'floaters') as Extract<MeshEdit, { op: 'floaters' }> | undefined;
  const dirty = JSON.stringify(edits) !== JSON.stringify(saved);
  const savedKeys = new Set(saved.map((e) => JSON.stringify(e)));
  const setFloaters = (area: number | null) =>
    onEdits(area == null ? edits.filter((e) => e.op !== 'floaters') : floaters
      ? edits.map((e) => (e.op === 'floaters' ? { op: 'floaters', min_area: area } : e))
      : [{ op: 'floaters', min_area: area }, ...edits]);
  const apply = () => {
    setBusy(true);
    setErr('');
    onApply().catch((e) => setErr((e as Error).message)).finally(() => setBusy(false));
  };
  return (
    <section className="panel form-panel accent clean-panel">
      <div className="panel-head">
        <h3><Eraser size={16} /> Clean the model</h3>
        <button className="sm ghost" aria-label="Close" onClick={onClose}><X size={15} /></button>
      </div>
      <p className="panel-note">
        Remove scan noise: floating blobs, people who walked through, reflections behind glass. Edits apply when the map is
        reprocessed; the original scan is kept, so removing an edit here brings that part back. X-ray helps spot floaters.
      </p>
      <label className="field">
        <span className="field-label">Eraser size <small className="muted mono">{(radius * 200).toFixed(0)} cm wide</small></span>
        <input className="yaw-slider" type="range" min={0.03} max={1} step={0.01} value={radius} onChange={(e) => onRadius(Number(e.target.value))} />
      </label>
      <label className="check">
        <input type="checkbox" checked={!!floaters} onChange={(e) => setFloaters(e.target.checked ? 0.5 : null)} />
        <span>Remove floating fragments (loose pieces not attached to walls or floor)</span>
      </label>
      {floaters && (
        <label className="field">
          <span className="field-label">Smaller than <small className="muted mono">{floaters.min_area} m²</small></span>
          <input className="yaw-slider" type="range" min={0.05} max={5} step={0.05} value={floaters.min_area} onChange={(e) => setFloaters(Number(e.target.value))} />
        </label>
      )}
      {edits.length > 0 && (
        <ul className="edit-list">
          {edits.map((e, i) => (
            <li key={i}>
              <span className={`edit-dot ${e.op}`} />
              <span className="edit-name">{describeEdit(e)}</span>
              {!savedKeys.has(JSON.stringify(e)) && <span className="tag accent">new</span>}
              <button className="sm ghost danger" aria-label="Remove edit" title="Remove this edit (restores that part on apply)"
                onClick={() => onEdits(edits.filter((_, j) => j !== i))}>
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {removed && !dirty && <small className="muted">Applied: {removed.triangles_removed.toLocaleString()} of {removed.triangles_before.toLocaleString()} triangles removed.</small>}
      {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
      <div className="form-actions wrap">
        <button disabled={!edits.length} onClick={() => onEdits(edits.slice(0, -1))}><Undo2 size={15} /> Undo</button>
        <button disabled={!dirty} onClick={() => onEdits(saved)}><RefreshCw size={15} /> Revert</button>
      </div>
      <button className="primary" disabled={busy || processing || !dirty} onClick={apply}>
        <Check size={15} /> {processing ? 'Processing…' : busy ? 'Saving…' : 'Apply and reprocess'}
      </button>
    </section>
  );
}
