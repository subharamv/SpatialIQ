import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUp,
  Bot,
  Camera,
  Box,
  Pause,
  Play,
  Flag,
  LocateFixed,
  Settings2,
  Undo2,
  ChevronRight,
  CircleCheck,
  CircleHelp,
  Crosshair,
  ExternalLink,
  Eye,
  EyeOff,
  Info,
  LogOut,
  MapPin,
  MapPinPlus,
  Navigation,
  QrCode,
  Radar,
  ScanLine,
  Smartphone,
  SquarePlay,
  TriangleAlert,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { adReady, api, fileUrl, POI_CATEGORIES, subscribe, youtubeEmbed, youtubeThumb, youtubeWatch, type Ad, type Anchor, type MapDetail, type MapSummary, type Poi, type Route } from '../api';
import { planRoute } from '../nav/routing';
import { ArEngine, type ArStatus, type MeshOverlay } from '../ar/ArEngine';
import { instruction, type Instruction } from '../ar/navGuide';
import { AVATARS, isAvatarId, type AvatarId } from '../ar/mascot';
import { CLASS_COLORS } from '../ar/scanCoverage';
import { chooseProfile, detectDevice, type DeviceInfo, type ScanQuality } from '../ar/scanProfile';
import { FauxCamera, drawMockMinimap, mockNavStatus, mockScanStatus } from '../components/ArPreview';
import { useYoutubePlayer } from '../components/YoutubeTest';
import { FloorPlan2D } from '../components/FloorPlan2D';
import { IsoRoom } from '../components/IsoRoom';
import { ScanGuide } from '../components/ScanGuide';
import { matchesQuery } from '../components/TagEditor';
import { Logo } from '../components/ui';
import { useEnter } from '../motion';
import { Navigator, type P3 } from '../nav/navmesh';
import { uploadWithProgress } from '../upload';
import { appPathFromQr, QrScanner } from '../components/QrScanner';

const CLIENT_ID = Math.random().toString(36).slice(2, 8);
/** `&debug=1` shows scan frame diagnostics on the phone. */
const DEBUG = new URLSearchParams(location.search).has('debug');

function readPref(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

function writePref(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    /* private mode: preference lasts for this session only */
  }
}

function clientLabel() {
  try {
    return localStorage.getItem('clovear.name') || `Phone ${CLIENT_ID}`;
  } catch {
    return `Phone ${CLIENT_ID}`;
  }
}

export function ArPage() {
  const [params] = useSearchParams();
  const mapId = params.get('map');
  const anchorId = params.get('anchor');
  // Review mode: show the in-session overlay with mock data (no WebXR session).
  const preview = params.get('preview') === '1';
  const previewState = params.get('state');
  if (params.get('mode') === 'scan') return <ScanFlow preview={preview} previewState={previewState} />;
  if (!mapId) return <MapPicker />;
  return <NavigateFlow mapId={mapId} anchorId={anchorId} preview={preview} previewState={previewState} />;
}

/** Standalone scanner overlay: opens a SpatialIQ code on this server, or says what was read. */
function QrScanOverlay({ onClose }: { onClose: () => void }) {
  const [other, setOther] = useState<string | null>(null);
  if (other != null) {
    return (
      <div className="qr-scanner">
        <div className="qr-bottom glass">
          <div className="glass-alert"><TriangleAlert size={18} /> Not a SpatialIQ code: <span className="mono">{other.slice(0, 120)}</span></div>
          <div className="qr-actions">
            <button className="primary" onClick={() => setOther(null)}>Scan again</button>
            <button onClick={onClose}>Close</button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <QrScanner
      onClose={onClose}
      onResult={(text) => {
        const path = appPathFromQr(text);
        // Map codes go straight into AR (start=1); other links (portal pages) open as they are.
        if (path) location.href = path.startsWith('/ar?') && !path.includes('mode=scan') ? `${path}&start=1` : path;
        else setOther(text);
      }}
    />
  );
}

/** Dark, phone-first page frame with the orange/violet glow. */
function ImmersivePage({ children, back }: { children: ReactNode; back?: { to: string; label: string } }) {
  const scope = useRef<HTMLDivElement>(null);
  useEnter(scope);
  return (
    <div className="imm" ref={scope}>
      <div className="imm-glow" aria-hidden="true" />
      <div className="imm-inner">
        <header className="imm-top" data-enter>
          {back ? (
            <Link to={back.to} className="imm-back"><ArrowLeft size={18} /> {back.label}</Link>
          ) : (
            <span className="imm-brand"><Logo size={30} /> <b>SpatialIQ</b></span>
          )}
        </header>
        {children}
      </div>
    </div>
  );
}

function MapPicker() {
  const [maps, setMaps] = useState<MapSummary[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    api
      .maps()
      .then((m) => setMaps(m.filter((x) => x.active_version > 0)))
      .catch((e) => setError(e.message));
  }, []);
  return (
    <ImmersivePage>
      <section className="imm-hero" data-enter>
        <span className="imm-eyebrow"><Navigation size={14} /> AR navigator</span>
        <h1>Where to?</h1>
        <p>Scan a SpatialIQ QR code with your camera, or choose a map.</p>
      </section>
      {error && <div className="glass-alert" data-enter><TriangleAlert size={18} /> {error}</div>}
      <div className="imm-list">
        {!maps && !error && [0, 1].map((i) => <div key={i} className="glass skel-tile" />)}
        {maps?.map((m) => (
          <a key={m.id} className="glass map-tile" href={`/ar?map=${m.id}`} data-enter>
            <span className="tile-ico"><MapPin size={20} /></span>
            <span className="tile-text">
              <b>{m.name}</b>
              <small>{m.poi_count} destinations · {m.anchor_count ?? 0} QR anchors</small>
            </span>
            <ChevronRight size={20} className="tile-chev" />
          </a>
        ))}
        {maps && !maps.length && (
          <div className="glass imm-empty" data-enter>
            <IsoRoom tone="dark" className="empty-art" />
            <b>No maps ready yet</b>
            <small>Scan a space first; it shows up here once processed.</small>
          </div>
        )}
      </div>
      <button className="primary xl imm-cta" onClick={() => setScanning(true)} data-enter><QrCode size={19} /> Scan a QR code</button>
      <a className="btn imm-cta" href="/ar?mode=scan" data-enter><ScanLine size={19} /> Scan a new space</a>
      {scanning && <QrScanOverlay onClose={() => setScanning(false)} />}
    </ImmersivePage>
  );
}

// ---------------------------------------------------------------- navigate + place POIs

function NavigateFlow({ mapId, anchorId, preview, previewState }: { mapId: string; anchorId: string | null; preview: boolean; previewState: string | null }) {
  const overlay = useRef<HTMLDivElement>(null);
  const engine = useRef<ArEngine | null>(null);
  const ws = useRef<ReturnType<typeof subscribe> | null>(null);

  const [map, setMap] = useState<MapDetail | null>(null);
  const [pois, setPois] = useState<Poi[]>([]);
  const [anchors, setAnchors] = useState<Anchor[]>([]);
  const [routes, setRoutes] = useState<Route[]>([]);
  const [ads, setAds] = useState<Ad[]>([]);
  /** YouTube ad opened from the ad card. */
  const [watching, setWatching] = useState<Ad | null>(null);
  const [nav, setNav] = useState<Navigator | null>(null);
  const [navLoaded, setNavLoaded] = useState(false);
  /** Opened from a scanned code (&start=1 or &anchor=…): go into AR without the start card. */
  // Also when the link names a QR anchor: it was opened by scanning that code (e.g. with the phone's camera app).
  const autoStart = useRef(new URLSearchParams(location.search).has('start') || !!anchorId);
  const [tapToStart, setTapToStart] = useState(false);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [qrScanner, setQrScanner] = useState(false);
  /** ?collect=1: a Capture button records live snaps (sync tests, detector training). */
  const collect = useMemo(() => new URLSearchParams(location.search).get('collect') === '1', []);
  const [status, setStatus] = useState<ArStatus | null>(null);
  const [dest, setDest] = useState('');
  const [placing, setPlacing] = useState(preview && previewState === 'place');
  useEffect(() => engine.current?.setPrecise(!!placing), [placing]);
  const [draft, setDraft] = useState({ name: '', category: 'room' });
  const [overlayMode, setOverlayMode] = useState<MeshOverlay>('off');
  const [error, setError] = useState('');
  const [locating, setLocating] = useState(false);
  const [destQuery, setDestQuery] = useState('');
  // POI placement aims at the scanned model (see ArEngine.setPlacing).
  useEffect(() => engine.current?.setPlacing(placing), [placing]);
  const [mascot, setMascotPref] = useState(() => readPref('clovear.mascot', true));
  const [avatar, setAvatarState] = useState<AvatarId>(() => {
    try {
      const v = localStorage.getItem('clovear.avatar');
      return isAvatarId(v) ? v : 'robot';
    } catch {
      return 'robot';
    }
  });
  const setAvatar = (id: AvatarId) => {
    setAvatarState(id);
    try {
      localStorage.setItem('clovear.avatar', id);
    } catch {
      /* private mode: choice lasts for this session only */
    }
    engine.current?.setAvatar(id);
  };
  const [hud, setHudState] = useState<NavHud>(readHud);
  const [hudOpen, setHudOpen] = useState(false);
  const setHud = (h: NavHud) => {
    setHudState(h);
    try {
      localStorage.setItem('clovear.navHud', JSON.stringify(h));
    } catch {
      /* private mode */
    }
  };
  const navMap = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    api.map(mapId).then(setMap).catch((e) => setError(e.message));
    api.pois(mapId).then(setPois);
    api.anchors(mapId).then(setAnchors);
    api.routes(mapId).then(setRoutes);
    api.ads(mapId).then(setAds).catch(() => undefined);
    Navigator.load(mapId)
      .then(setNav)
      .catch(() => undefined)
      .finally(() => setNavLoaded(true));
    ArEngine.supported().then(setSupported);
    ws.current = subscribe(mapId, (e) => {
      if (e.event === 'poi.created' || e.event === 'poi.updated')
        setPois((ps) => [...ps.filter((p) => p.id !== e.data.id), e.data].sort((a, b) => a.name.localeCompare(b.name)));
      if (e.event === 'poi.deleted') setPois((ps) => ps.filter((p) => p.id !== e.data.id));
      if (e.event === 'anchor.created' || e.event === 'anchor.updated') setAnchors((as) => [...as.filter((a) => a.id !== e.data.id), e.data]);
      if (e.event === 'anchor.deleted') setAnchors((as) => as.filter((a) => a.id !== e.data.id));
      if (e.event === 'route.created' || e.event === 'route.updated') setRoutes((rs) => [...rs.filter((r) => r.id !== e.data.id), e.data]);
      if (e.event === 'route.deleted') setRoutes((rs) => rs.filter((r) => r.id !== e.data.id));
      if (e.event === 'ad.created' || e.event === 'ad.updated') setAds((as) => [...as.filter((a) => a.id !== e.data.id), e.data]);
      if (e.event === 'ad.deleted') setAds((as) => as.filter((a) => a.id !== e.data.id));
    });
    return () => {
      ws.current?.close();
      engine.current?.stop();
      engine.current?.dispose();
    };
  }, [mapId]);

  useEffect(() => engine.current?.setPois(pois), [pois]);
  useEffect(() => engine.current?.setAnchors(anchors), [anchors]);
  useEffect(() => engine.current?.setRoutes(routes), [routes]);
  useEffect(() => engine.current?.setAds(ads), [ads]);

  const start = async (auto = false) => {
    if (!map || !overlay.current) return;
    setError('');
    setTapToStart(false);
    engine.current?.dispose();
    const e = new ArEngine({
      mapId,
      mode: 'navigate',
      pois,
      anchors,
      routes,
      ads,
      stats: map.stats,
      navigator: nav,
      vpsAvailable: map.providers.multiset,
      visualAvailable: !!map.providers.visual,
      clientLabel: clientLabel(),
      onStatus: setStatus,
      onPresence: (p) => ws.current?.send('presence', { client: CLIENT_ID, label: clientLabel(), ...p, t: Date.now() }),
    });
    engine.current = e;
    e.setAvatar(avatar);
    e.setMascot(mascot);
    try {
      await e.start(overlay.current);
      // Arrived from a scanned QR anchor: the code is right in front of the user, so lock onto it now.
      if (anchorId) e.setQrFocus(true);
    } catch (err) {
      // Browsers only open an AR session from a tap; a scan does not count. Ask for one tap instead.
      if (auto) setTapToStart(true);
      else setError(`Could not start AR: ${(err as Error).message}`);
    }
  };

  useEffect(() => {
    if (!autoStart.current || !map || supported !== true || !navLoaded || view?.running) return;
    autoStart.current = false;
    // Drop start=1 so a reload or "back" shows the normal start card.
    const u = new URL(location.href);
    u.searchParams.delete('start');
    history.replaceState(null, '', u.pathname + u.search);
    start(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, supported, navLoaded]);

  const placePoi = async () => {
    const e = engine.current;
    const p = e?.reticleInMap();
    if (!e || !p) return;
    try {
      await api.createPoi(mapId, {
        name: draft.name.trim(),
        category: draft.category,
        description: '',
        x: p.x,
        y: p.y,
        z: p.z,
        floor: e.floorFor(p.y),
        created_by: 'ar',
      });
      setDraft({ name: '', category: draft.category });
      setPlacing(false);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const mock = preview ? mockNavStatus(previewState, pois.find((p) => p.id === dest)?.name ?? pois[0]?.name ?? 'Meeting room 2') : null;
  // &state=ad previews the ad card with the map's first live ad.
  const previewAd = previewState === 'ad' ? ads.find((a) => a.active && adReady(a)) : undefined;
  const view = mock ? { ...mock, ad: previewAd ? { ad: previewAd, muted: true } : null } : status;
  const shownAd = !placing && !locating && !watching ? view?.ad ?? null : null;
  const openAdLink = (a: Ad) => {
    api.adEvent(a.id, 'click');
    window.open(a.link_url, '_blank', 'noopener');
  };
  const running = view?.running;
  const localized = view && view.localized !== 'none';
  const confidence = view?.confidence ?? 0;
  const confident = confidence >= PLACE_MIN_CONFIDENCE;
  const anchor = anchors.find((a) => a.id === anchorId);
  const navigating = !!view?.route;
  const guide = view?.route?.guidance ?? null;

  useHudMotion(overlay, !!running, view?.message);

  // Heading-up mini-map with the animated route. The AR frame loop draws it (window animation frames
  // can stop during an immersive session); the preview has no AR loop, so it animates here.
  useEffect(() => {
    if (!running || !navigating) return;
    if (!preview) {
      engine.current?.setNavMinimapCanvas(navMap.current);
      return () => engine.current?.setNavMinimapCanvas(null);
    }
    let raf = 0;
    const draw = () => {
      if (navMap.current) engine.current?.drawNavMinimap(navMap.current);
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [running, navigating, preview]);

  const endRoute = () => {
    setDest('');
    engine.current?.setRoute(null);
  };

  return (
    <>
      {!running && (
        <ImmersivePage back={{ to: '/ar', label: 'All maps' }}>
          <section className="imm-hero" data-enter>
            <span className="imm-eyebrow"><Navigation size={14} /> Navigate</span>
            <h1>{map?.name ?? (error ? 'Map unavailable' : 'Loading…')}</h1>
            {map && <p>{pois.length} destinations · {anchors.length} QR anchors{map.providers.multiset ? ' · MultiSet VPS' : ''}</p>}
          </section>
          {error && <div className="glass-alert" data-enter><TriangleAlert size={18} /> {error}</div>}
          {supported === null && !error && <div className="glass skel-tile tall" />}
          {supported === true && (
            <div className="glass start-card" data-enter>
              <div className="start-visual" aria-hidden="true">
                <span className="qr-target"><QrCode size={34} strokeWidth={1.5} /></span>
              </div>
              <p className="start-lead">
                {anchor
                  ? `Start AR, then point the camera at the QR code "${anchor.label}" to lock your exact position.`
                  : map?.providers.geometry
                    ? 'Start AR, then pan slowly across walls and furniture: your position is found from the surroundings. A SpatialIQ QR code gives an instant fix.'
                    : 'Start AR, then point the camera at any SpatialIQ QR code on the walls to localize.'}
              </p>
              <button className="primary xl" disabled={!map} onClick={() => start()}><Navigation size={19} /> Start AR</button>
              <button className="xl" onClick={() => setQrScanner(true)}><QrCode size={19} /> Scan a QR code</button>
              <small>Needs camera permission. In AR you can navigate and add POIs where you stand.</small>
            </div>
          )}
          {supported === false && map && (
            <button className="btn imm-cta" onClick={() => setQrScanner(true)} data-enter><QrCode size={19} /> Scan a QR code</button>
          )}
          {supported === false && map && <FallbackPlan map={map} pois={pois} routes={routes} anchor={anchor ?? null} nav={nav} />}
          {supported === false && map && <AdStrip ads={ads} />}
          {qrScanner && <QrScanOverlay onClose={() => setQrScanner(false)} />}
          {tapToStart && (
            <button className="tap-to-start" onClick={() => start()} autoFocus>
              <span className="tap-ico"><Navigation size={34} /></span>
              <b>Tap to start AR</b>
              <small>{anchor ? `Then hold the phone at QR "${anchor.label}" to lock your position` : map?.name}</small>
            </button>
          )}
        </ImmersivePage>
      )}

      {/* DOM overlay shown inside the AR session */}
      <div ref={overlay} className={`ar-overlay ${preview ? 'preview' : ''}`} style={{ display: running ? 'block' : 'none' }}>
        {preview && <FauxCamera kind="nav" />}
        <div className="ar-top hud-top">
          {view?.route && !view.route.arrived && guide ? (
            <>
              {hud.destHeader && <div className="dest-head"><small>Destination</small><b>{view?.route?.poi}</b></div>}
              <NavInstruction ins={instruction(guide)} variant={hud.style} />
            </>
          ) : view?.route?.arrived ? (
            <div className="chip route-chip arrived">
              <span className="route-ico"><CircleCheck size={20} /></span>
              <span className="route-text"><small>Arrived</small><b>Arrived at {view.route.poi}</b></span>
            </div>
          ) : null}
          {(!navigating || !localized) && (
            <div className={`chip loc-chip ${view?.localized ?? 'none'}`}>
              <span className={`led ${view?.localized ?? ''} ${view?.geo?.state === 'matching' ? 'busy' : ''}`} />
              <span className="chip-msg hud-msg">{view?.message}</span>
              {localized && <span className="chip-tag">{LOC_LABEL[view!.localized]}{view!.localized !== 'qr' ? ` ${Math.round(confidence * 100)}%` : ''}</span>}
            </div>
          )}
        </div>
        {placing && <div className="crosshair"><Crosshair size={22} /></div>}
        {view?.qrFocus && <div className="qr-frame in-ar" aria-hidden="true"><span /></div>}
        <div className="ar-bottom hud-bottom">
          {error && <div className="chip err-chip"><TriangleAlert size={16} /> {error}</div>}
          {shownAd && (
            <AdCard
              ad={shownAd.ad}
              muted={shownAd.muted}
              onWatch={() => {
                api.adEvent(shownAd.ad.id, 'click');
                setWatching(shownAd.ad);
              }}
              onSound={() => engine.current?.toggleAdSound(shownAd.ad.id)}
              onOpen={() => openAdLink(shownAd.ad)}
            />
          )}
          {placing ? (
            <div className="ar-panel dock">
              <small className={`dock-hint ${localized && confident ? '' : 'warn'}`}>
                {!localized
                  ? 'Localize first: scan a QR code, or pan across the room to sync with the scan.'
                  : !confident
                    ? `Position confidence ${Math.round(confidence * 100)}%. Pan slowly across furniture and walls until it is above ${PLACE_MIN_CONFIDENCE * 100}%.`
                    : view?.placeTarget === 'model'
                      ? 'Aiming at the scanned model: the POI lands exactly where the editor shows it. Name it, then Place.'
                      : view?.placeTarget === 'surface'
                        ? 'Aiming at a detected surface (the scan has no surface here): name it, then Place.'
                        : 'Aim the ring at the spot, name it, then Place.'}
              </small>
              {localized && <ConfidenceBar value={confidence} by={view!.localized} />}
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="POI name" />
              <select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })}>
                {POI_CATEGORIES.map((c) => <option key={c}>{c}</option>)}
              </select>
              <div className="ar-buttons two">
                <button className="primary" disabled={!localized || !confident || !view?.hitValid || !draft.name.trim()} onClick={placePoi}>
                  <MapPinPlus size={18} /> Place here
                </button>
                <button onClick={() => setPlacing(false)}><X size={18} /> Cancel</button>
              </div>
            </div>
          ) : navigating ? (
            <>
            <div className="nav-bar">
              {hud.minimap ? <div className="nav-minimap"><canvas ref={navMap} width={240} height={240} /></div> : <span />}
              <div className="ar-panel nav-dest">
                <span className="nav-dest-ico"><MapPin size={18} /></span>
                <span className="nav-dest-text">
                  <b>{view?.route?.poi}</b>
                  <small className="mono">
                    {view?.route?.arrived
                      ? 'You have arrived'
                      : `${(guide?.remaining ?? view?.route?.distance ?? 0).toFixed(0)} m · ${Math.max(1, Math.round(guide?.etaMin ?? 0))} min`}
                  </small>
                </span>
                <button
                  className={`nav-guide ${mascot ? 'on' : ''}`}
                  aria-pressed={mascot}
                  aria-label={mascot ? 'Hide guide' : 'Show guide'}
                  onClick={() => {
                    setMascotPref(!mascot);
                    writePref('clovear.mascot', !mascot);
                    engine.current?.setMascot(!mascot);
                  }}
                >
                  <Bot size={19} />
                </button>
                <button className="nav-guide" aria-label="Navigation display settings" onClick={() => setHudOpen(true)}><Settings2 size={19} /></button>
                <button className="nav-end" aria-label="End route" onClick={endRoute}><X size={20} /></button>
              </div>
            </div>
            </>
          ) : (
            <div className="ar-panel dock">
              {!localized && view?.geo && (
                <button className="locate-btn" onClick={() => setLocating(true)}>
                  <LocateFixed size={18} /> Set my position on the plan
                </button>
              )}
              {localized && pois.length > 5 && (
                <input className="dest-search" type="search" value={destQuery} onChange={(e) => setDestQuery(e.target.value)} placeholder="Find a room or equipment (e.g. printer)" aria-label="Search destinations" />
              )}
              <label className="dest-select">
                <MapPin size={18} />
                <select
                  value={dest}
                  disabled={!localized}
                  onChange={(e) => {
                    setDest(e.target.value);
                    engine.current?.setRoute(pois.find((p) => p.id === e.target.value) ?? null);
                  }}
                >
                  <option value="">{localized ? 'Navigate to…' : 'Localize to navigate'}</option>
                  {pois.filter((p) => matchesQuery(p, destQuery)).map((p) => (
                    <option key={p.id} value={p.id}>{p.name}{p.tags?.length ? ` · ${p.tags.slice(0, 3).join(', ')}` : ` (${p.category})`}</option>
                  ))}
                </select>
              </label>
              <div className="ar-buttons">
                <button className={view?.qrFocus ? 'active' : ''} aria-pressed={!!view?.qrFocus} disabled={!anchors.length && !view?.qrFocus}
                  title={anchors.length ? undefined : 'No QR codes are set up for this map'} onClick={() => engine.current?.setQrFocus(!view?.qrFocus)}>
                  <QrCode size={19} /><span>{view?.qrFocus ? 'Scanning…' : 'Scan QR'}</span>
                </button>
                <button onClick={() => setPlacing(true)}><MapPinPlus size={19} /><span>POI</span></button>
                <button disabled={!map?.providers.multiset} onClick={() => engine.current?.requestVps()}><Radar size={19} /><span>VPS</span></button>
                <button
                  className={overlayMode !== 'off' ? 'active' : ''}
                  onClick={() => {
                    const next: MeshOverlay = overlayMode === 'off' ? 'wireframe' : overlayMode === 'wireframe' ? 'occlude' : 'off';
                    setOverlayMode(next);
                    engine.current?.setMeshOverlay(next);
                  }}
                >
                  <Box size={19} /><span>Mesh: {overlayMode}</span>
                </button>
                <button onClick={() => engine.current?.stop()}><LogOut size={19} /><span>Exit</span></button>
              </div>
            </div>
          )}
        </div>
        {hudOpen && (
          <NavHudSheet
            hud={hud}
            setHud={setHud}
            mascot={mascot}
            avatar={avatar}
            setAvatar={setAvatar}
            setMascot={(on) => {
              setMascotPref(on);
              writePref('clovear.mascot', on);
              engine.current?.setMascot(on);
            }}
            onClose={() => setHudOpen(false)}
          />
        )}
        {locating && map && (
          <PositionSheet
            map={map}
            pois={pois}
            onCancel={() => setLocating(false)}
            onDone={(hint) => {
              engine.current?.setGeoHint(hint);
              setLocating(false);
            }}
          />
        )}
        {view?.adPrompt && !placing && !locating && !watching && (
          <AdPlayButton
            p={view.adPrompt}
            onPress={() => {
              const ad = view.adPrompt!.ad;
              api.adEvent(ad.id, 'click');
              if (ad.kind === 'youtube') setWatching(ad);
              else if (ad.kind === 'video') engine.current?.toggleAdSound(ad.id);
              else openAdLink(ad);
            }}
          />
        )}
        {watching?.youtube_id && (
          <PanelYoutube ad={watching} engine={engine.current} onOpen={() => openAdLink(watching)} onClose={() => setWatching(null)} />
        )}
        {collect && view?.running && !placing && !locating && (
          <CollectBar status={view} onCapture={(note) => engine.current?.captureSnaps(note)} />
        )}
      </div>
    </>
  );
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Card for the ad being looked at: what it is, plus its actions (watch, sound, link). */
const SNAP_KINDS = [
  { note: 'sync', label: 'Sync test', tip: 'Stand still, then pan slowly across furniture 1-3 m away' },
  { note: 'objects', label: 'Objects', tip: 'Fill the view with one or two things (fan, sewing machine, router…)' },
] as const;

/** Collect mode: capture a burst of 6 camera frames with pose and depth, uploaded as live snaps. */
function CollectBar({ status, onCapture }: { status: ArStatus; onCapture: (note: string) => void }) {
  const [kind, setKind] = useState<(typeof SNAP_KINDS)[number]>(SNAP_KINDS[0]);
  const s = status.snaps ?? { taken: 0, uploaded: 0, failed: 0, burstLeft: 0, error: '' };
  const busy = s.burstLeft > 0;
  return (
    <div className="collect-bar glass" role="region" aria-label="Capture live snaps">
      <div className="collect-kinds">
        {SNAP_KINDS.map((k) => (
          <button key={k.note} className={k.note === kind.note ? 'active' : ''} onClick={() => setKind(k)}>{k.label}</button>
        ))}
      </div>
      <small className="collect-tip">{busy ? `Capturing… keep panning slowly (${s.burstLeft} left)` : kind.tip}</small>
      <div className="collect-row">
        <span className="collect-count">
          <b>{s.uploaded}</b> sent{s.taken > s.uploaded + s.failed ? ` · ${s.taken - s.uploaded - s.failed} uploading` : ''}
          {s.failed ? <em> · {s.failed} failed</em> : null}
          {s.error ? <em><br />{s.error}</em> : null}
          <br />
          <small>Sync now: {status.localized === 'none' ? 'not located' : `${status.localized} ${Math.round(status.confidence * 100)}%`}</small>
        </span>
        <button className="primary collect-shot" disabled={busy} onClick={() => onCapture(kind.note)} aria-label="Capture">
          <Camera size={24} />
        </button>
      </div>
    </div>
  );
}

/** Tap-to-play button drawn over the nearest ad you face (within 4 m), following it on screen. */
function AdPlayButton({ p, onPress }: { p: NonNullable<ArStatus['adPrompt']>; onPress: () => void }) {
  const { ad } = p;
  const label = ad.kind === 'youtube' ? 'Play' : ad.kind === 'video' ? (p.playing ? 'Mute' : 'Play with sound') : ad.link_url ? ad.cta || 'Open' : null;
  if (!label) return null;
  const Icon = ad.kind === 'image' ? ExternalLink : ad.kind === 'video' && p.playing ? VolumeX : Play;
  return (
    <button className="ad-play" style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }} onClick={onPress} aria-label={`${label}: ${ad.title}`}>
      <span className="ad-play-ico"><Icon size={26} strokeWidth={2.4} /></span>
      <span className="ad-play-text"><b>{label}</b><small>{ad.title} · {p.dist.toFixed(1)} m</small></span>
    </button>
  );
}

function AdCard({ ad, muted, onWatch, onSound, onOpen }: { ad: Ad; muted: boolean; onWatch: () => void; onSound: () => void; onOpen: () => void }) {
  return (
    <div className="ar-panel ad-card" role="status" aria-live="polite">
      <span className="ad-badge">Ad</span>
      <span className="ad-card-text">
        <b>{ad.title}</b>
        {ad.link_url && <small>{hostOf(ad.link_url)}</small>}
      </span>
      {ad.kind === 'youtube' && <button className="primary" onClick={onWatch}><Play size={17} /> Watch</button>}
      {ad.kind === 'video' && (
        <button aria-label={muted ? 'Sound on' : 'Sound off'} onClick={onSound}>{muted ? <VolumeX size={18} /> : <Volume2 size={18} />}</button>
      )}
      {ad.link_url && <button className={ad.kind === 'youtube' ? '' : 'primary'} onClick={onOpen}>{ad.cta || 'Learn more'} <ExternalLink size={15} /></button>}
    </div>
  );
}

/** YouTube player over the camera view. Some phones block video inside AR overlays, hence "Open in YouTube". */
const YT_W = 640;

/** YouTube on the ad's own panel in AR. Chrome sends no taps to other sites' frames during an AR session, so
 *  the player starts muted (allowed without a tap) and our buttons drive it through YouTube's player API. */
/** Beyond this the video pauses by itself; it resumes when you come back within YT_RESUME_M. */
const YT_PAUSE_M = 10;
const YT_RESUME_M = 6;

function PanelYoutube({ ad, engine, onOpen, onClose }: { ad: Ad; engine: ArEngine | null; onOpen: () => void; onClose: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const { status, setStatus, send, onLoad, src } = useYoutubePlayer(frame, ad.youtube_id!, ad.id, { sound: true });
  const [away, setAway] = useState(false);
  const h = Math.round((YT_W * ad.height_m) / ad.width_m);
  useEffect(() => {
    engine?.attachAdElement(ad.id, frame.current, YT_W, h, controls.current);
    return () => engine?.attachAdElement(null);
  }, [engine, ad.id, h]);
  // In range: plays; walk away and it pauses, come back and it carries on.
  const st = useRef(status);
  st.current = status;
  useEffect(() => {
    const t = setInterval(() => {
      const d = engine?.adDistance(ad.id);
      if (d == null) return;
      if (d > YT_PAUSE_M && st.current.playing) {
        send('pauseVideo');
        setAway(true);
      } else if (d < YT_RESUME_M && away) {
        send('playVideo');
        setAway(false);
      }
    }, 700);
    return () => clearInterval(t);
  }, [engine, ad.id, away]);
  const toggleSound = () => {
    if (status.muted) {
      send('unMute');
      send('setVolume', [100]);
      send('playVideo');
    } else send('mute');
    setStatus((x) => ({ ...x, muted: !x.muted }));
  };
  const togglePlay = () => {
    setAway(false);
    send(status.playing ? 'pauseVideo' : 'playVideo');
  };
  return (
    <>
      <iframe
        ref={frame}
        className="ad-panel-video"
        style={{ width: YT_W, height: h }}
        src={src}
        title={ad.title}
        allow="autoplay; encrypted-media; picture-in-picture"
        onLoad={onLoad}
      />
      {/* Controls ride under the panel (positioned by ArEngine every frame). */}
      <div ref={controls} className="ad-panel-controls" role="group" aria-label={`${ad.title} controls`}>
        <button aria-label={status.playing ? 'Pause' : 'Play'} onClick={togglePlay}>
          {status.playing ? <Pause size={22} /> : <Play size={22} />}
        </button>
        <button className={status.muted ? 'off' : 'on'} aria-label={status.muted ? 'Sound on' : 'Mute'} onClick={toggleSound}>
          {status.muted ? <VolumeX size={22} /> : <Volume2 size={22} />}
        </button>
        <button aria-label="Stop video" onClick={onClose}><X size={22} /></button>
      </div>
      <div className="ar-panel ad-card ad-playing" role="status" aria-label={`Playing ${ad.title}`}>
        <span className="ad-badge">Ad</span>
        <span className="ad-card-text">
          <b>{ad.title}</b>
          <small className={status.bad ? 'yt-bad' : ''}>{away ? 'Paused: you walked away' : status.text}{!status.bad && status.playing ? (status.muted ? ' · muted' : ' · sound on') : ''}</small>
        </span>
        {ad.link_url && <button onClick={onOpen} aria-label={ad.cta || 'Learn more'}><ExternalLink size={16} /></button>}
        <a className="btn" href={youtubeWatch(ad.youtube_id!)} target="_blank" rel="noreferrer" aria-label="Open in YouTube"><SquarePlay size={18} /></a>
      </div>
    </>
  );
}

/** Phones without live AR: the map's live ads as cards on the floor-plan page. */
function AdStrip({ ads }: { ads: Ad[] }) {
  const live = ads.filter((a) => a.active && adReady(a));
  const [playing, setPlaying] = useState<string | null>(null);
  if (!live.length) return null;
  const click = (a: Ad) => api.adEvent(a.id, 'click');
  return (
    <section className="ad-strip" data-enter>
      <h2>Featured</h2>
      {live.map((a) => (
        <article key={a.id} className="glass ad-tile">
          <div className="ad-tile-media" style={{ aspectRatio: `${a.width_m / a.height_m}` }}>
            {a.kind === 'image' && <img src={a.media_url!} alt="" />}
            {a.kind === 'video' && <video src={a.media_url!} muted loop autoPlay playsInline controls />}
            {a.kind === 'youtube' && (playing === a.id
              ? <iframe src={youtubeEmbed(a.youtube_id!, true)} title={a.title} allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen />
              : (
                <button className="ad-poster" aria-label={`Play ${a.title}`} onClick={() => { click(a); setPlaying(a.id); }}>
                  <img src={youtubeThumb(a.youtube_id!)} alt="" />
                  <span className="ad-play"><Play size={26} /></span>
                </button>
              ))}
          </div>
          <div className="ad-tile-foot">
            <b>{a.title}</b>
            {a.link_url && <a className="btn primary" href={a.link_url} target="_blank" rel="noreferrer" onClick={() => click(a)}>{a.cta || 'Learn more'} <ExternalLink size={15} /></a>}
          </div>
        </article>
      ))}
    </section>
  );
}

/** How much to trust the position: QR is exact; a scan sync is as good as its agreeing frames. */
function ConfidenceBar({ value, by }: { value: number; by: string }) {
  const pct = Math.round(value * 100);
  const accuracy = by === 'qr' ? '±2 cm' : value >= 0.8 ? '±10 cm' : value >= 0.5 ? '±20 cm' : '±50 cm or worse';
  return (
    <div className={`conf-bar ${value >= PLACE_MIN_CONFIDENCE ? 'ok' : 'low'}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Position confidence">
      <span className="conf-track"><span style={{ width: `${pct}%` }} /></span>
      <small className="mono">{pct}% · {accuracy}</small>
    </div>
  );
}

const LOC_LABEL: Record<string, string> = { qr: 'QR', vps: 'VPS', geo: 'AUTO', visual: 'SCAN', none: '' };
/** Below this the position may be off by more than ~30 cm: POIs are not placed. */
const PLACE_MIN_CONFIDENCE = 0.5;



/** Navigation display preferences (one instruction at a time; how it looks is up to the user). */
type NavHud = { style: 'card' | 'compact' | 'arrow'; destHeader: boolean; minimap: boolean };
const NAV_HUD_DEFAULT: NavHud = { style: 'card', destHeader: true, minimap: true };

function readHud(): NavHud {
  try {
    return { ...NAV_HUD_DEFAULT, ...JSON.parse(localStorage.getItem('clovear.navHud') || '{}') };
  } catch {
    return NAV_HUD_DEFAULT;
  }
}

/** The single navigation instruction, in the chosen style. */
function NavInstruction({ ins, variant }: { ins: Instruction; variant: NavHud['style'] }) {
  const meters = ins.meters != null && ins.kind !== 'face' && ins.meters > 1.5
    ? `${ins.meters < 10 ? ins.meters.toFixed(0) : Math.round(ins.meters / 5) * 5} m` : null;
  const Icon = ins.kind === 'face' && Math.abs(ins.arrowDeg) >= 125 ? Undo2 : ins.kind === 'arrive' ? Flag : ArrowUp;
  const rotate = Icon === ArrowUp ? { transform: `rotate(${ins.arrowDeg}deg)` } : undefined;
  if (variant === 'arrow') {
    return (
      <div className={`nav-arrow-only ${ins.severity}`} role="status" aria-live="polite" aria-label={ins.text}>
        <span className="cue-arrow" style={rotate}><Icon size={44} strokeWidth={2.6} /></span>
        {meters && <small className="mono">{meters}</small>}
      </div>
    );
  }
  if (variant === 'compact') {
    return (
      <div className={`chip nav-compact ${ins.severity}`} role="status" aria-live="polite">
        <span className="cue-arrow" style={rotate}><Icon size={22} strokeWidth={2.6} /></span>
        <b>{ins.text}</b>
        {meters && <span className="mono">{meters}</span>}
      </div>
    );
  }
  return (
    <div className={`chip maneuver ${ins.severity === 'alert' ? 'wrong-way' : ''}`} role="status" aria-live="polite">
      <span className="mv-ico">
        <span className="cue-arrow" style={rotate}><Icon size={30} strokeWidth={2.4} /></span>
        {meters && <small className="mono">{meters}</small>}
      </span>
      <span className="mv-text">
        <b>{ins.text}</b>
        {ins.sub && <small>{ins.sub}</small>}
      </span>
    </div>
  );
}

function NavHudSheet({ hud, setHud, mascot, setMascot, avatar, setAvatar, onClose }: {
  hud: NavHud;
  setHud: (h: NavHud) => void;
  mascot: boolean;
  setMascot: (on: boolean) => void;
  avatar: AvatarId;
  setAvatar: (id: AvatarId) => void;
  onClose: () => void;
}) {
  const guide = mascot ? avatar : 'off';
  const credit = mascot ? AVATARS[avatar].credit : undefined;
  const sample: Instruction = { kind: 'turn', text: 'Turn right', meters: 6, arrowDeg: 90, severity: 'ok' };
  return (
    <div className="pos-sheet glass nav-hud-sheet">
      <div className="pos-head"><b>Navigation display</b></div>
      <div className="seg-choice three" role="radiogroup" aria-label="Instruction style">
        {([['card', 'Card'], ['compact', 'Compact'], ['arrow', 'Arrow only']] as const).map(([v, label]) => (
          <button key={v} role="radio" aria-checked={hud.style === v} className={hud.style === v ? 'on' : ''} onClick={() => setHud({ ...hud, style: v })}>
            <b>{label}</b>
          </button>
        ))}
      </div>
      <div className="hud-preview"><NavInstruction ins={sample} variant={hud.style} /></div>
      <label className="check light"><input type="checkbox" checked={hud.destHeader} onChange={(e) => setHud({ ...hud, destHeader: e.target.checked })} /> <span>Destination name at the top</span></label>
      <label className="check light"><input type="checkbox" checked={hud.minimap} onChange={(e) => setHud({ ...hud, minimap: e.target.checked })} /> <span>Mini-map</span></label>
      <div className="pos-head"><b>Guide</b></div>
      <div className="seg-choice three" role="radiogroup" aria-label="Guide">
        {([['off', 'Off', 'Route only'], ...(Object.keys(AVATARS) as AvatarId[]).map((id) => [id, AVATARS[id].label, id === 'robot' ? 'Small, playful' : 'Life-size walker'])] as const).map(([v, label, sub]) => (
          <button
            key={v}
            role="radio"
            aria-checked={guide === v}
            className={guide === v ? 'on' : ''}
            onClick={() => {
              if (v === 'off') return setMascot(false);
              setAvatar(v as AvatarId);
              if (!mascot) setMascot(true);
            }}
          >
            <b>{label}</b>
            <small>{sub}</small>
          </button>
        ))}
      </div>
      {credit && <small style={{ fontSize: 11, opacity: 0.7 }}>Guide model: {credit}</small>}
      <button className="primary" onClick={onClose}>Done</button>
    </div>
  );
}


/** "I am here, facing this way": tap your spot on the floor plan, then tap where you are facing. */
function PositionSheet({ map, pois, onCancel, onDone }: {
  map: MapDetail;
  pois: Poi[];
  onCancel: () => void;
  onDone: (hint: { x: number; z: number; radius: number; heading: number | null }) => void;
}) {
  const plans = map.stats?.floorplans ?? [];
  const [level, setLevel] = useState(0);
  const [pos, setPos] = useState<{ x: number; z: number } | null>(null);
  const [facing, setFacing] = useState<{ x: number; z: number } | null>(null);
  const plan = plans[level];
  if (!plan) {
    return (
      <div className="pos-sheet glass">
        <b>No floor plan for this map</b>
        <button onClick={onCancel}>Close</button>
      </div>
    );
  }
  const heading = pos && facing ? Math.atan2(-(facing.x - pos.x), -(facing.z - pos.z)) : null;
  return (
    <div className="pos-sheet glass">
      <div className="pos-head">
        <b>{!pos ? 'Tap where you are standing' : !facing ? 'Now tap the direction you are facing' : 'Looks right?'}</b>
        {plans.length > 1 && (
          <select value={level} onChange={(e) => { setLevel(Number(e.target.value)); setPos(null); setFacing(null); }}>
            {plans.map((p, i) => <option key={p.level} value={i}>Level {p.level}</option>)}
          </select>
        )}
      </div>
      <div className="pos-plan">
        <FloorPlan2D
          mapId={map.id}
          plan={plan}
          pois={pois}
          you={pos ? { x: pos.x, y: plan.y, z: pos.z } : null}
          facing={facing}
          onPick={(p) => (!pos || facing ? (setPos(p), setFacing(null)) : setFacing(p))}
        />
      </div>
      <small className="pos-note">Then pan the camera slowly; the view locks on to the map within a few seconds.</small>
      <div className="ar-buttons two">
        <button className="primary" disabled={!pos} onClick={() => pos && onDone({ x: pos.x, z: pos.z, radius: 3, heading })}>
          <LocateFixed size={18} /> Use this position
        </button>
        <button onClick={onCancel}><X size={18} /> Cancel</button>
      </div>
    </div>
  );
}

/** HUD entrance. CSS animations only: during an immersive WebXR session Chrome may stop calling
 *  window.requestAnimationFrame, and a JS tween (GSAP) then freezes on its first frame. Its "from
 *  opacity 0" state left the top status bar invisible in real AR while the preview looked fine. */
function useHudMotion(overlay: React.RefObject<HTMLDivElement>, running: boolean, message: string | undefined) {
  void message;
  useEffect(() => {
    const el = overlay.current;
    if (!el || !running) return;
    el.classList.remove('hud-enter');
    void el.offsetWidth; // restart the CSS animation
    el.classList.add('hud-enter');
  }, [overlay, running]);
}

/** iPhone / no-WebXR: floor plan with "you are here" at the scanned QR code and a 2D route. */
function FallbackPlan({ map, pois, routes, anchor, nav }: { map: MapDetail; pois: Poi[]; routes: Route[]; anchor: Anchor | null; nav: Navigator | null }) {
  const [dest, setDest] = useState<string>('');
  const plans = map.stats?.floorplans ?? [];
  const you: P3 | null = useMemo(() => {
    if (!anchor) return null;
    const floor = nav?.snap({ x: anchor.x, y: anchor.y - 1.2, z: anchor.z });
    return floor ?? { x: anchor.x, y: anchor.y - 1.4, z: anchor.z };
  }, [anchor, nav]);
  const plan = useMemo(() => {
    if (!plans.length) return null;
    const y = you?.y ?? plans[0].y;
    return plans.reduce((best, p) => (Math.abs(p.y - y) < Math.abs(best.y - y) ? p : best), plans[0]);
  }, [plans, you]);
  const target = pois.find((p) => p.id === dest);
  const route = you && target && nav ? planRoute(nav, you, target, routes) : [];

  return (
    <div className="fallback" data-enter>
      <div className="glass notice">
        <span className="notice-ico"><Smartphone size={18} /></span>
        <small>
          Live AR needs Android Chrome. {anchor ? `You are at QR "${anchor.label}".` : 'Scan a SpatialIQ QR code to see where you are.'}
        </small>
      </div>
      {map.stats?.files?.includes('textured_mesh.usdz') && (
        // AR Quick Look (iPhone/iPad): needs rel="ar" and an <img> child to open in AR instead of downloading.
        <a className="btn quicklook" rel="ar" href={fileUrl(map.id, 'textured_mesh.usdz')}>
          <img src="/models/quicklook-badge.svg" alt="" width={1} height={1} />
          <Box size={18} /> View the space in AR
        </a>
      )}
      <label className="dest-select glass">
        <MapPin size={18} />
        <select value={dest} onChange={(e) => setDest(e.target.value)}>
          <option value="">Choose a destination…</option>
          {pois.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      {plan ? (
        <div className="plan-frame">
          <FloorPlan2D mapId={map.id} plan={plan} pois={pois} you={you} route={route} selected={dest} onSelect={(p) => setDest(p.id)} />
          <div className="plan-legend">
            <span><i className="lg-you" /> You</span>
            <span><i className="lg-route" /> Route</span>
            {target && route.length > 1 && <span className="mono">{route.reduce((s, p, i) => (i ? s + Math.hypot(p.x - route[i - 1].x, p.z - route[i - 1].z) : 0), 0).toFixed(0)} m</span>}
          </div>
        </div>
      ) : (
        <div className="glass imm-empty"><b>No floor plan for this map yet</b></div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- phone scan (RGB + depth + pose)

function ScanFlow({ preview, previewState }: { preview: boolean; previewState: string | null }) {
  const overlay = useRef<HTMLDivElement>(null);
  const minimap = useRef<HTMLCanvasElement>(null);
  const engine = useRef<ArEngine | null>(null);
  const [name, setName] = useState('Phone scan');
  const [status, setStatus] = useState<ArStatus | null>(null);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [upload, setUpload] = useState<number | null>(null);
  const finishing = useRef(false);
  const [finishingUi, setFinishingUi] = useState(false);
  const [done, setDone] = useState<{ id: string; coverage: ArStatus['coverage'] } | null>(null);
  const [error, setError] = useState('');
  const [help, setHelp] = useState(false);
  const [showPoints, setShowPoints] = useState(true);
  const [quality, setQuality] = useState<ScanQuality>(() => {
    try {
      return localStorage.getItem('clovear.scanQuality') === 'max' ? 'max' : 'balanced';
    } catch {
      return 'balanced';
    }
  });
  const [device, setDevice] = useState<DeviceInfo>({ memoryGb: null, cores: null, freeStorageMb: null });
  const profile = useMemo(() => chooseProfile(quality, device), [quality, device]);

  useEffect(() => {
    ArEngine.supported().then(setSupported);
    detectDevice().then(setDevice);
    return () => engine.current?.dispose();
  }, []);

  // Settings can change on the camera screen until recording starts.
  useEffect(() => {
    engine.current?.setScanProfile(profile);
    try {
      localStorage.setItem('clovear.scanQuality', quality);
    } catch {
      /* private mode */
    }
  }, [profile, quality]);

  const view = preview ? mockScanStatus(previewState) : status;

  // Redraw the mini-map whenever the engine reports (about 5 times a second).
  useEffect(() => {
    if (preview && minimap.current) drawMockMinimap(minimap.current);
    else if (status?.running && minimap.current) engine.current?.drawMinimap(minimap.current);
  }, [status, preview]);

  const start = async () => {
    if (!overlay.current) return;
    setError('');
    const e = new ArEngine({
      mapId: null,
      mode: 'scan',
      pois: [],
      anchors: [],
      stats: null,
      navigator: null,
      vpsAvailable: false,
      clientLabel: clientLabel(),
      onStatus: setStatus,
    });
    engine.current = e;
    e.setScanProfile(profile);
    try {
      await e.start(overlay.current);
    } catch (err) {
      setError(`Could not start scanning (needs ARCore Depth): ${(err as Error).message}`);
    }
  };

  const finish = async () => {
    const e = engine.current;
    // Stopping the AR session takes a moment and the button stays on screen meanwhile:
    // extra taps used to upload the same scan again (and queue it for processing again).
    if (!e || finishing.current) return;
    finishing.current = true;
    setFinishingUi(true);
    await e.stop();
    const coverage = status?.coverage ?? null;
    const zip = await e.finishScan();
    if (!zip) {
      setError('No frames were captured');
      finishing.current = false;
      setFinishingUi(false);
      return;
    }
    const fd = new FormData();
    fd.append('name', name);
    fd.append('source_type', 'capture');
    fd.append('up_axis', 'y');
    fd.append('file', zip, 'capture.zip');
    setUpload(0);
    try {
      const res = await uploadWithProgress<{ map: MapSummary }>('/api/maps', fd, setUpload);
      setDone({ id: res.map.id, coverage });
    } catch (err) {
      setError((err as Error).message);
      finishing.current = false; // allow another try after a failed upload
      setFinishingUi(false);
    } finally {
      setUpload(null);
    }
  };

  const cov = view?.coverage;
  const level = view?.hintLevel ?? 'info';
  const CoachIcon = level === 'warn' ? TriangleAlert : level === 'ok' ? CircleCheck : Info;
  const running = !!view?.running;

  useHudMotion(overlay, running, view?.message);

  return (
    <>
      {!running && (
        <ImmersivePage back={{ to: '/ar', label: 'AR navigator' }}>
          <section className="imm-hero" data-enter>
            <span className="imm-eyebrow"><ScanLine size={14} /> Phone scan</span>
            <h1>Scan a space</h1>
          </section>
          {supported === false && (
            <div className="glass-alert" data-enter><TriangleAlert size={18} /> Scanning needs Android Chrome on a phone with ARCore Depth.</div>
          )}
          {done ? (
            <div className="glass result-card" data-enter>
              <span className="result-ico"><CircleCheck size={26} /></span>
              <h2>Scan uploaded</h2>
              {done.coverage && <CoverageChips c={done.coverage} />}
              <p>The map is processing into a mesh, floor plan and walkable area.</p>
              <a className="btn primary xl" href={`/maps/${done.id}`}>Open in portal</a>
              <a className="btn xl" href={`/ar?map=${done.id}`}><Navigation size={18} /> Open in AR</a>
            </div>
          ) : upload != null ? (
            <div className="glass result-card" data-enter>
              <span className="result-ico busy"><Upload size={24} /></span>
              <h2>Uploading scan…</h2>
              <div className="progress glow"><div style={{ width: `${Math.round(upload * 100)}%` }} /></div>
              <small className="mono">{Math.round(upload * 100)}%</small>
            </div>
          ) : (
            <>
              <label className="field imm-field" data-enter>
                <span className="field-label">Map name</span>
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <div data-enter>
                <ScanGuide onDone={start} doneLabel={supported === false ? 'Not supported here' : 'Start scanning'} />
              </div>
            </>
          )}
          {error && <div className="glass-alert" data-enter><TriangleAlert size={18} /> {error}</div>}
        </ImmersivePage>
      )}

      <div ref={overlay} className={`ar-overlay ${preview ? 'preview' : ''}`} style={{ display: running ? 'block' : 'none' }}>
        {preview && <FauxCamera kind="scan" />}
        <div className="ar-top hud-top">
          <div className="scan-hud">
            <div className={`chip coach ${level}`}>
              <span className="icon coach-ico"><CoachIcon size={18} strokeWidth={2.2} /></span>
              <span className="chip-msg hud-msg">{view?.message}</span>
              <button className="help-btn" aria-label="Scanning help" onClick={() => setHelp(true)}><CircleHelp size={20} /></button>
            </div>
            <div className="minimap-frame">
              <canvas ref={minimap} className="minimap" width={256} height={256} />
              <span className="minimap-label">Coverage</span>
            </div>
          </div>
          {help && <ScanGuide compact onDone={() => setHelp(false)} doneLabel="Back to scanning" />}
        </div>
        <div className="ar-bottom hud-bottom">
          {DEBUG && status?.scanDiag && (
            <div className="glass scan-debug mono">
              ok {status.scanDiag.accepted} · same {status.scanDiag.unchanged} · fast {status.scanDiag.fast} · no cam {status.scanDiag.noCamera} · no depth {status.scanDiag.noDepth} · low {status.scanDiag.lowDepth} · close {status.scanDiag.tooClose} · pts {status.scanDiag.shown}
              {status.scanDiag.dropped > 0 && ` (+${status.scanDiag.dropped} not drawn)`}
            </div>
          )}
          {cov && view?.scanFrames ? <CoverageChips c={cov} /> : null}
          {running && !view?.scanning && !view?.scanFrames ? (
            <ScanSetup
              quality={quality}
              setQuality={setQuality}
              device={device}
              profile={profile}
              onStart={() => engine.current?.startScan()}
              onCancel={() => engine.current?.stop()}
            />
          ) : (
          <div className="ar-panel dock">
            <div className="ar-buttons scan-dock four">
              <button className="primary" disabled={!view?.scanFrames || finishingUi} onClick={finish}>
                <CircleCheck size={19} /> {finishingUi ? 'Finishing…' : 'Finish'} <span className="mono frames">{view?.scanFrames ?? 0}</span>
              </button>
              <button
                className={showPoints ? 'active' : ''}
                aria-pressed={showPoints}
                onClick={() => {
                  engine.current?.setPointsVisible(!showPoints);
                  setShowPoints(!showPoints);
                }}
              >
                {showPoints ? <Eye size={19} /> : <EyeOff size={19} />} Points {showPoints ? 'on' : 'off'}
              </button>
              {view?.scanning ? (
                <button onClick={() => engine.current?.pauseScan()}><Pause size={19} /> Pause</button>
              ) : (
                <button className="resume" onClick={() => engine.current?.startScan()}><Play size={19} /> Resume</button>
              )}
              <button onClick={() => engine.current?.stop()}><X size={19} /> Cancel</button>
            </div>
          </div>
          )}
        </div>
      </div>
    </>
  );
}

/** On the live camera, before recording: pick quality, see what the phone supports, then start. */
function ScanSetup({ quality, setQuality, device, profile, onStart, onCancel }: {
  quality: ScanQuality;
  setQuality: (q: ScanQuality) => void;
  device: DeviceInfo;
  profile: ReturnType<typeof chooseProfile>;
  onStart: () => void;
  onCancel: () => void;
}) {
  const gb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB` : `${mb} MB`);
  return (
    <div className="ar-panel dock scan-setup">
      <div className="seg-choice" role="radiogroup" aria-label="Scan quality">
        {([['max', 'Max quality', 'Sharpest texture'], ['balanced', 'Balanced', 'Tuned to this phone']] as const).map(([q, label, hint]) => (
          <button key={q} role="radio" aria-checked={quality === q} className={quality === q ? 'on' : ''} onClick={() => setQuality(q)}>
            <b>{label}</b>
            <small>{hint}</small>
          </button>
        ))}
      </div>
      <dl className="scan-spec mono">
        <div><dt>Photos</dt><dd>{profile.photoMaxSide} px · q{Math.round(profile.jpegQuality * 100)}</dd></div>
        <div><dt>Rate</dt><dd>{(1000 / profile.intervalMs).toFixed(1)} /s</dd></div>
        <div><dt>Longest scan</dt><dd>{profile.maxMinutes} min</dd></div>
        <div><dt>Size</dt><dd>~{Math.round((profile.frameKb * 60000) / profile.intervalMs / 1024)} MB/min</dd></div>
      </dl>
      <small className="scan-why">
        {profile.why}
        {' '}This phone: {device.memoryGb != null ? `${device.memoryGb} GB RAM` : 'RAM unknown'}
        {device.cores != null ? ` · ${device.cores} cores` : ''}
        {device.freeStorageMb != null ? ` · ${gb(device.freeStorageMb)} free` : ''}
      </small>
      <div className="ar-buttons two">
        <button className="primary" onClick={onStart}><Play size={18} /> Start scan</button>
        <button onClick={onCancel}><X size={18} /> Cancel</button>
      </div>
    </div>
  );
}

function CoverageChips({ c }: { c: NonNullable<ArStatus['coverage']> }) {
  const items: [string, number, string][] = [
    ['Floor', c.floorM2, CLASS_COLORS[0]],
    ['Walls', c.wallsM2, CLASS_COLORS[1]],
    ['Ceiling', c.ceilingM2, CLASS_COLORS[2]],
  ];
  return (
    <div className="stat-chips">
      {items.map(([label, v, color]) => (
        <div key={label} className="stat" style={{ ['--sw' as string]: color }}>
          <span className="stat-label"><span className="sw" />{label}</span>
          <b className="mono">{v.toFixed(1)}<i>m²</i></b>
        </div>
      ))}
      <div className="stat" style={{ ['--sw' as string]: '#F4F4F6' }}>
        <span className="stat-label"><span className="sw" />Points</span>
        <b className="mono">{c.points >= 1000 ? `${(c.points / 1000).toFixed(1)}k` : c.points}</b>
      </div>
    </div>
  );
}
