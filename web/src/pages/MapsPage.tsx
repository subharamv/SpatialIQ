import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  FileUp,
  Layers,
  Loader,
  MapPin,
  Navigation,
  PenLine,
  QrCode,
  Search,
  SlidersHorizontal,
  CircleCheck,
  UploadCloud,
  X,
  type LucideIcon,
} from 'lucide-react';
import { api, publicUrl, sourceTypeFor, type Job, type MapSummary } from '../api';
import { IsoRoom } from '../components/IsoRoom';
import { QrImage } from '../components/QrImage';
import { LiveStatus, MicroBars, PageHeader, SOURCE_META, StatusPill, parseTs, relTime, sourceMeta } from '../components/ui';
import { useCountUp, useEnter } from '../motion';
import { uploadWithProgress } from '../upload';

const SOURCE_LABELS: Record<string, string> = {
  mesh: 'Mesh (GLB, glTF, USDZ, OBJ+MTL zip, PLY, FBX) — LiDAR apps, MultiSet, Polycam, Reality Composer',
  e57: 'E57 point cloud (.e57 or a .zip with it) — NavVis, Leica, Faro, Matterport',
  pointcloud: 'Point cloud (PCD, PLY points, XYZ, PTS)',
  video360: '360° video (equirectangular MP4) — experimental',
  capture: 'Phone scan (recorded in the SpatialIQ AR app)',
};

type Filter = 'all' | 'ready' | 'processing' | 'failed';
const isBusy = (m: MapSummary) => m.status === 'processing' || m.status === 'uploaded';

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

export function MapsPage() {
  const [maps, setMaps] = useState<MapSummary[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const scope = useRef<HTMLDivElement>(null);
  const load = () =>
    api
      .maps()
      .then((m) => {
        setMaps(m);
        setError('');
      })
      .catch((e) => setError(e.message));
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);
  useEnter(scope);

  const list = maps ?? [];
  const k = useMemo(() => {
    const ready = list.filter((m) => m.status === 'ready').length;
    const busy = list.filter(isBusy).length;
    const failed = list.filter((m) => m.status === 'failed').length;
    const pois = list.reduce((s, m) => s + (m.poi_count ?? 0), 0);
    const anchors = list.reduce((s, m) => s + (m.anchor_count ?? 0), 0);
    // Maps touched per day over the last 7 days.
    const days = Array.from({ length: 7 }, (_, i) => {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      start.setDate(start.getDate() - (6 - i));
      const end = start.getTime() + 864e5;
      return list.filter((m) => {
        const t = parseTs(m.updated_at).getTime();
        return t >= start.getTime() && t < end;
      }).length;
    });
    const recent = [...list].reverse().slice(-10);
    return {
      ready,
      busy,
      failed,
      pois,
      anchors,
      days,
      poiBars: recent.map((m) => m.poi_count ?? 0),
      qrBars: recent.map((m) => m.anchor_count ?? 0),
      mapped: list.filter((m) => (m.poi_count ?? 0) > 0).length,
    };
  }, [list]);

  const shown = list.filter((m) => {
    if (filter === 'ready' && m.status !== 'ready') return false;
    if (filter === 'processing' && !isBusy(m)) return false;
    if (filter === 'failed' && m.status !== 'failed') return false;
    const q = query.trim().toLowerCase();
    return !q || m.name.toLowerCase().includes(q) || m.source_type.includes(q) || m.id.toLowerCase().includes(q);
  });

  return (
    <div className="page dash" ref={scope}>
      <PageHeader
        eyebrow={new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}
        title={greeting()}
        subtitle="Scan, tag and navigate your buildings"
      >
        <label className="search">
          <Search size={16} strokeWidth={1.8} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search maps" aria-label="Search maps" />
          {query && (
            <button className="search-clear" aria-label="Clear search" onClick={() => setQuery('')}>
              <X size={14} />
            </button>
          )}
        </label>
        <LiveStatus />
      </PageHeader>

      <section className="kpis" aria-label="Overview">
        <Kpi icon={Layers} label="Maps" value={list.length} loading={!maps} foot={`${k.days[6]} updated today`}>
          <MicroBars values={k.days} tone="ink" slots={7} />
        </Kpi>
        <Kpi icon={MapPin} label="POIs" value={k.pois} loading={!maps} foot={`across ${k.mapped} of ${list.length} maps`}>
          <MicroBars values={k.poiBars.length ? k.poiBars : [0]} tone="accent" />
        </Kpi>
        <Kpi icon={QrCode} label="QR anchors" value={k.anchors} loading={!maps} foot="printed position fixes">
          <MicroBars values={k.qrBars.length ? k.qrBars : [0]} tone="cyan" />
        </Kpi>
        <Kpi icon={Loader} label="Processing now" value={k.busy} loading={!maps} foot={k.busy ? 'mesh, floor plan, navmesh' : 'All caught up'}>
          <div className={`busy-bar ${k.busy ? 'on' : ''}`}><span /></div>
        </Kpi>
        <Kpi icon={CircleCheck} label="Ready maps" value={k.ready} loading={!maps} foot={list.length ? `${Math.round((k.ready / list.length) * 100)}% of all maps` : 'No maps yet'}>
          <div className="stack-bar" aria-hidden="true">
            <span className="s-ok" style={{ flexGrow: k.ready }} />
            <span className="s-busy" style={{ flexGrow: k.busy }} />
            <span className="s-bad" style={{ flexGrow: k.failed }} />
            {!list.length && <span className="s-none" style={{ flexGrow: 1 }} />}
          </div>
        </Kpi>
      </section>

      <section className="dash-row">
        <PhoneHero />
        <UploadCard onDone={load} />
      </section>

      <section className="card maps-card" data-enter aria-labelledby="maps-title">
        <div className="card-head">
          <div>
            <h2 id="maps-title">Maps</h2>
            <small className="muted">{list.length} total · refreshes every 5 s</small>
          </div>
          <div className="seg seg-sm" role="tablist" aria-label="Filter maps" style={{ ['--n' as string]: 4, ['--i' as string]: ['all', 'ready', 'processing', 'failed'].indexOf(filter) }}>
            <span className="seg-ind" />
            {(['all', 'ready', 'processing', 'failed'] as Filter[]).map((f) => (
              <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
                {f === 'all' ? 'All' : f === 'ready' ? 'Ready' : f === 'processing' ? 'Processing' : 'Failed'}
              </button>
            ))}
          </div>
        </div>
        {error && (
          <div className="alert">
            <AlertTriangle size={16} /> <span>Could not load maps: {error}</span>
          </div>
        )}
        {!maps && !error ? (
          <div className="skeleton-list">
            {[0, 1, 2].map((i) => <div key={i} className="skel-row" />)}
          </div>
        ) : !list.length ? (
          <div className="empty">
            <IsoRoom tone="light" className="empty-art" />
            <h3>No maps yet</h3>
            <p>Upload a scan to start, or scan a space with your phone.</p>
          </div>
        ) : !shown.length ? (
          <div className="empty small">
            <h3>No maps match</h3>
            <p>Try another search or filter.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="maps-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Status</th>
                  <th>Source</th>
                  <th className="num">POIs</th>
                  <th className="num">QR</th>
                  <th className="num">Version</th>
                  <th>Updated</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {shown.map((m) => {
                  const meta = sourceMeta(m.source_type);
                  const Icon = meta.icon;
                  return (
                    <tr key={m.id}>
                      <td className="c-name">
                        <span className={`src-tile src-${m.source_type}`}><Icon size={17} strokeWidth={1.8} /></span>
                        <div className="name-block">
                          <div className="name-line">
                            <Link to={`/maps/${m.id}`} className="map-name">{m.name}</Link>
                            {m.multiset_map_code && <span className="tag violet">MultiSet</span>}
                          </div>
                          <small className="mono muted">{m.id}</small>
                          {m.error && <div className="error">{m.error}</div>}
                        </div>
                      </td>
                      <td className="c-status" data-label="Status"><StatusPill status={m.status} /></td>
                      <td className="c-src" data-label="Source">{meta.label}</td>
                      <td className="num" data-label="POIs">{m.poi_count ?? 0}</td>
                      <td className="num" data-label="QR">{m.anchor_count ?? 0}</td>
                      <td className="num" data-label="Version">v{m.active_version}</td>
                      <td className="c-time" data-label="Updated" title={parseTs(m.updated_at).toLocaleString()}>{relTime(m.updated_at)}</td>
                      <td className="c-actions">
                        <Link className="btn sm" to={`/maps/${m.id}`}><PenLine size={15} /> Edit</Link>
                        <a className="btn sm ghost" href={`/ar?map=${m.id}`}><Navigation size={15} /> Open AR</a>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Kpi({ icon: Icon, label, value, foot, loading, children }: { icon: LucideIcon; label: string; value: number; foot: string; loading: boolean; children: React.ReactNode }) {
  const ref = useCountUp(loading ? 0 : value);
  return (
    <article className="kpi card" data-enter>
      <div className="kpi-head">
        <span className="kpi-ico"><Icon size={16} strokeWidth={1.9} /></span>
        <span>{label}</span>
      </div>
      <div className="kpi-value">
        <span ref={ref} className="mono" hidden={loading} />
        {loading && <span className="skel-num" />}
      </div>
      <div className="kpi-viz">{children}</div>
      <small className="kpi-foot">{foot}</small>
    </article>
  );
}

function PhoneHero() {
  const url = `${publicUrl()}/ar?mode=scan`;
  return (
    <article className="hero card" data-enter>
      <IsoRoom tone="accent" className="hero-art" />
      <div className="hero-body">
        <span className="hero-tag">Phone scan</span>
        <h2>Scan a space with your phone</h2>
        <ol className="hero-steps">
          <li><b>1</b>Open the code on an Android phone with Chrome (ARCore + Depth).</li>
          <li><b>2</b>Walk the space slowly; the guide shows what is covered.</li>
          <li><b>3</b>The scan uploads and processes into a new map.</li>
        </ol>
        <p className="hero-note">iPhone/iPad LiDAR: scan with Polycam, Scaniverse or the MultiSet app and upload the GLB/OBJ here.</p>
      </div>
      <div className="hero-qr">
        <QrImage text={url} size={132} />
        <small className="mono">{url.replace(/^https?:\/\//, '')}</small>
      </div>
    </article>
  );
}

function UploadCard({ onDone }: { onDone: () => void }) {
  const nav = useNavigate();
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [type, setType] = useState('mesh');
  const [upAxis, setUpAxis] = useState('auto');
  const [scale, setScale] = useState('1');
  const [msCode, setMsCode] = useState('');
  const [over, setOver] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState('');

  const pick = (f: File | null) => {
    setFile(f);
    if (f) {
      // A zip can hold anything (E57, OBJ + textures, ...): keep the chosen source type.
      if (!f.name.toLowerCase().endsWith('.zip')) setType(sourceTypeFor(f));
      if (!name) setName(f.name.replace(/\.[^.]+$/, ''));
      if (f.name.toLowerCase().endsWith('.pcd')) {
        setUpAxis('z_swap'); // MultiSet PCD convention
        setAdvanced(true);
      }
    }
  };

  const submit = async () => {
    if (!file) return;
    setError('');
    const fd = new FormData();
    fd.append('name', name || file.name);
    fd.append('source_type', type);
    fd.append('up_axis', upAxis);
    fd.append('unit_scale', scale);
    if (msCode) fd.append('multiset_map_code', msCode);
    fd.append('file', file);
    try {
      setProgress(0);
      const res = await uploadWithProgress<{ map: MapSummary; job: Job }>('/api/maps', fd, setProgress);
      onDone();
      nav(`/maps/${res.map.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setProgress(null);
    }
  };

  return (
    <article className="card upload" data-enter>
      <div className="card-head">
        <div>
          <h2>Upload a scan</h2>
          <small className="muted">Processed into a mesh, floor plan and walkable area</small>
        </div>
      </div>
      <div
        className={`drop ${over ? 'over' : ''} ${file ? 'has-file' : ''}`}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && document.getElementById('file-input')?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          pick(e.dataTransfer.files[0] ?? null);
        }}
        onClick={() => document.getElementById('file-input')?.click()}
      >
        {file ? (
          <div className="file-chip">
            <span className="file-ico"><FileUp size={18} /></span>
            <span className="file-meta">
              <b>{file.name}</b>
              <small className="mono">{(file.size / 1e6).toFixed(1)} MB</small>
            </span>
            <button
              className="icon-btn"
              aria-label="Remove file"
              onClick={(e) => {
                e.stopPropagation();
                setFile(null);
              }}
            >
              <X size={16} />
            </button>
          </div>
        ) : (
          <>
            <span className="drop-ico"><UploadCloud size={22} strokeWidth={1.7} /></span>
            <span className="drop-title">Drop a file here or <u>click to choose</u></span>
            <small>Zip archives accepted</small>
          </>
        )}
        <input id="file-input" type="file" hidden onChange={(e) => pick(e.target.files?.[0] ?? null)} />
      </div>

      <div className="field">
        <span className="field-label">Source</span>
        <div className="source-opts" role="radiogroup" aria-label="Source type">
          {Object.entries(SOURCE_META).map(([key, m]) => {
            const Icon = m.icon;
            return (
              <button key={key} role="radio" aria-checked={type === key} className={`source-opt ${type === key ? 'on' : ''}`} onClick={() => setType(key)} title={SOURCE_LABELS[key]}>
                <Icon size={17} strokeWidth={1.8} />
                <span>{m.label}</span>
              </button>
            );
          })}
        </div>
        <small className="muted">{SOURCE_LABELS[type]}</small>
      </div>

      <label className="field">
        <span className="field-label">Map name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Level 2 office" />
      </label>

      <button className={`disclosure ${advanced ? 'open' : ''}`} aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
        <SlidersHorizontal size={15} /> Advanced <span className="muted">up axis, unit scale, MultiSet</span>
        <ChevronDown size={16} className="chev" />
      </button>
      <div className={`collapse ${advanced ? 'open' : ''}`}>
        <div className="collapse-inner">
          <div className="grid2">
            <label className="field">
              <span className="field-label">Up axis</span>
              <select value={upAxis} onChange={(e) => setUpAxis(e.target.value)}>
                <option value="auto">Auto-detect</option>
                <option value="y">Y up (glTF, MultiSet mesh)</option>
                <option value="z">Z up (E57, scanners, CAD)</option>
                <option value="z_swap">Z up, swap Y/Z (MultiSet PCD)</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Unit scale (to metres)</span>
              <input value={scale} onChange={(e) => setScale(e.target.value)} inputMode="decimal" className="mono" />
            </label>
          </div>
          <label className="field">
            <span className="field-label">MultiSet map code (optional, for VPS localization)</span>
            <input value={msCode} onChange={(e) => setMsCode(e.target.value)} placeholder="MAP_XXXXXXXX" className="mono" />
          </label>
        </div>
      </div>

      {progress != null && (
        <div className="upload-progress">
          <div className="progress"><div style={{ width: `${Math.round(progress * 100)}%` }} /></div>
          <small className="mono">{Math.round(progress * 100)}%</small>
        </div>
      )}
      {error && <div className="alert"><AlertTriangle size={16} /> <span>{error}</span></div>}
      <div className="upload-foot">
        <button className="primary lg" disabled={!file || progress != null} onClick={submit}>
          {progress != null ? 'Uploading…' : 'Upload and process'} <ArrowUpRight size={17} />
        </button>
        <small className="muted">Keep a MultiSet mesh at Y up / scale 1 so POIs line up with MultiSet localization.</small>
      </div>
    </article>
  );
}
