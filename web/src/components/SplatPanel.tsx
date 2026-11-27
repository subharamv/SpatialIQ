import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import * as THREE from 'three';
import { Cpu, Download, Move, RotateCw, Sparkles, Trash2, Upload, X, Zap } from 'lucide-react';
import { api, splatFileUrl, type SplatPreset, type SplatStatus } from '../api';
import type { MapViewer } from '../three/MapViewer';
import { uploadWithProgress } from '../upload';

/** Splat status for a map and what the 3D view shows. Lives in the editor so the splat stays on screen
 *  when the inspector switches tabs. */
export function useSplat(mapId: string, viewer: RefObject<MapViewer | null>, loaded: boolean) {
  const [status, setStatus] = useState<SplatStatus | null>(null);
  const [show, setShow] = useState(false);
  const [meshOn, setMeshOn] = useState(true);
  const [loading, setLoading] = useState<number | null>(null);
  const [error, setError] = useState('');
  const shownKey = useRef('');

  const refresh = () => api.splat(mapId).then(setStatus).catch((e) => setError((e as Error).message));
  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapId]);

  // While training runs, check on it every few seconds (it can take hours; no need for live events).
  const running = status?.job?.status === 'queued' || status?.job?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(refresh, 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, mapId]);

  // Load the splat into the view when shown (and again when it is replaced); move it when realigned.
  const sp = status?.splat;
  useEffect(() => {
    const v = viewer.current;
    if (!v || !loaded) return;
    const key = show && sp ? `${sp.file}:${sp.updated}` : '';
    if (key === shownKey.current) {
      if (sp && show) v.setSplatMatrix(sp.display_matrix);
      return;
    }
    shownKey.current = key;
    if (!key || !sp) {
      v.setSplat(null);
      setLoading(null);
      return;
    }
    setLoading(0);
    setError('');
    v.setSplat({ url: splatFileUrl(mapId, sp.file, sp.updated), format: sp.format, matrix: sp.display_matrix }, setLoading)
      .then(() => setLoading(null))
      .catch((e) => {
        shownKey.current = '';
        setLoading(null);
        setError(`Could not show the splat: ${(e as Error).message}`);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, sp?.file, sp?.updated, sp?.display_matrix.join(','), loaded]);

  useEffect(() => {
    viewer.current?.setMeshVisible(meshOn || !show);
  }, [meshOn, show, viewer, loaded]);

  return { mapId, status, setStatus, refresh, show, setShow, meshOn, setMeshOn, loading, error, setError, viewer };
}

type Splat = ReturnType<typeof useSplat>;

const fmtMin = (m: number) => (m < 60 ? `~${m} min` : `~${(m / 60).toFixed(m < 180 ? 1 : 0)} h`);
const fmtBytes = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

/** Inspector tab: train a splat from the scan, import one, show it, align an imported one. */
export function SplatPanel({ s }: { s: Splat }) {
  const { mapId, status, setStatus, show, setShow, meshOn, setMeshOn, loading, error, setError, viewer } = s;
  const [preset, setPreset] = useState<SplatPreset>('balanced');
  const [upload, setUpload] = useState<number | null>(null);
  const [gizmo, setGizmo] = useState<'translate' | 'rotate' | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const sp = status?.splat ?? null;
  const job = status?.job ?? null;
  const running = job?.status === 'queued' || job?.status === 'running';
  const imported = sp?.source === 'imported';

  // Alignment handles for an imported splat (only while it is on screen).
  useEffect(() => {
    const v = viewer.current;
    if (!v || !gizmo || !show || loading != null || !sp) return;
    v.setGizmo({ kind: 'splat' }, gizmo, () => setDirty(true));
    return () => v.setGizmo(null);
  }, [gizmo, show, loading, sp, viewer]);

  const act = async (fn: () => Promise<SplatStatus>) => {
    setBusy(true);
    setError('');
    try {
      setStatus(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    setUpload(0);
    setError('');
    try {
      const st = await uploadWithProgress<SplatStatus>(`/api/maps/${mapId}/splat/import`, fd, setUpload);
      setStatus(st);
      setShow(true);
      setDirty(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setUpload(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  /** Turn or scale the splat about its own centre, in the map frame. */
  const transform = (op: THREE.Matrix4) => {
    const v = viewer.current;
    if (!v) return;
    const c = v.splatCenter();
    const cur = new THREE.Matrix4().set(...(v.splatMatrix() as Parameters<THREE.Matrix4['set']>));
    const m = new THREE.Matrix4().makeTranslation(c).multiply(op).multiply(new THREE.Matrix4().makeTranslation(c.clone().negate())).multiply(cur);
    const e = m.elements;
    v.setSplatMatrix([0, 1, 2, 3].flatMap((r) => [e[r], e[r + 4], e[r + 8], e[r + 12]]));
    setDirty(true);
  };
  const scaleNow = (() => {
    const m = sp?.display_matrix;
    return m ? Math.hypot(m[0], m[4], m[8]) : 1;
  })();

  if (!status) return <section className="panel"><small className="muted">Loading…</small></section>;
  const dev = status.trainer.device;

  return (
    <section className="panel">
      <div className="panel-head">
        <h3><Sparkles size={16} /> Gaussian splat</h3>
        {sp && <span className="tag live">{sp.source === 'trained' ? 'Trained' : 'Imported'}</span>}
      </div>
      <small className="muted">
        A photo-real 3D capture shown with the map. Optional: everything else works without it.
      </small>

      {sp && (
        <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
          <small className="muted">
            {sp.source === 'trained'
              ? `${(sp.count ?? 0).toLocaleString()} Gaussians · ${sp.preset} on ${sp.device === 'gpu' ? 'GPU' : 'CPU'} · ${sp.frames} frames${sp.corrected_poses ? '' : ' (raw phone poses)'} · ${Math.round((sp.seconds ?? 0) / 60)} min`
              : `${sp.original_name} · ${fmtBytes(sp.bytes ?? 0)}`}
          </small>
          <label className="check"><input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> <span>Show splat</span></label>
          {show && <label className="check"><input type="checkbox" checked={meshOn} onChange={(e) => setMeshOn(e.target.checked)} /> <span>Also show the scanned mesh</span></label>}
          {loading != null && (
            <div className="job">
              <div className="job-line"><small>Loading splat</small><small className="mono">{Math.round(loading * 100)}%</small></div>
              <div className="progress live"><div style={{ width: `${Math.round(loading * 100)}%` }} /></div>
            </div>
          )}

          {imported && show && loading == null && (
            <div style={{ display: 'grid', gap: 6 }}>
              <b style={{ fontSize: 13 }}>Line it up with the map</b>
              <div className="seg seg-sm" style={{ '--n': 2, '--i': gizmo === 'rotate' ? 1 : 0 } as CSSProperties}>
                <button className={gizmo === 'translate' ? 'on' : ''} onClick={() => setGizmo(gizmo === 'translate' ? null : 'translate')}><Move size={14} /> Move</button>
                <button className={gizmo === 'rotate' ? 'on' : ''} onClick={() => setGizmo(gizmo === 'rotate' ? null : 'rotate')}><RotateCw size={14} /> Rotate</button>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button onClick={() => transform(new THREE.Matrix4().makeRotationX(-Math.PI / 2))} title="For splats made with Z pointing up">Z-up → Y-up</button>
                <button onClick={() => transform(new THREE.Matrix4().makeRotationX(Math.PI))}>Flip over</button>
                <button onClick={() => transform(new THREE.Matrix4().makeRotationY(Math.PI / 2))}>Turn 90°</button>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <small className="muted">Size ×{scaleNow.toFixed(2)}</small>
                {[0.5, 0.95, 1.05, 2].map((f) => (
                  <button key={f} onClick={() => transform(new THREE.Matrix4().makeScale(f, f, f))}>{f < 1 ? `−${Math.round((1 - f) * 100)}%` : `+${Math.round((f - 1) * 100)}%`}</button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button className="primary" disabled={!dirty || busy} onClick={() => act(async () => {
                  const st = await api.setSplatTransform(mapId, viewer.current!.splatMatrix());
                  setDirty(false);
                  setGizmo(null);
                  return st;
                })}>Save alignment</button>
                <button disabled={!dirty || busy} onClick={() => { viewer.current?.setSplatMatrix(sp.display_matrix); setDirty(false); }}>Undo changes</button>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 6 }}>
            <a className="btn" href={splatFileUrl(mapId, sp.download)} download><Download size={14} /> Download {sp.download.split('.').pop()?.toUpperCase()}</a>
            <button disabled={busy || running} onClick={() => confirm('Delete this splat? The map itself is not affected.') && act(() => api.deleteSplat(mapId))}>
              <Trash2 size={14} /> Delete
            </button>
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gap: 8, marginTop: 14 }}>
        <b style={{ fontSize: 13 }}>{dev === 'gpu' ? <Zap size={14} /> : <Cpu size={14} />} Generate from this scan</b>
        {running ? (
          <div className="job">
            <div className="job-line"><small>{job!.message || 'Waiting to start'}</small><small className="mono">{Math.round(job!.progress * 100)}%</small></div>
            <div className="progress live"><div style={{ width: `${Math.round(job!.progress * 100)}%` }} /></div>
            <button disabled={busy} onClick={() => act(() => api.cancelSplat(mapId))}><X size={14} /> Stop</button>
          </div>
        ) : status.trainable ? (
          <>
            <div className="seg-choice three" role="radiogroup" aria-label="Quality">
              {(Object.keys(status.presets) as SplatPreset[]).map((k) => (
                <button key={k} role="radio" aria-checked={preset === k} className={preset === k ? 'on' : ''} onClick={() => setPreset(k)}>
                  <b>{status.presets[k].label}</b>
                  <small>{fmtMin(status.presets[k].est_min)}</small>
                </button>
              ))}
            </div>
            <small className="muted">
              {dev === 'gpu' ? 'Runs on the NVIDIA GPU.' : 'Runs on this computer’s CPU: slow, and the server is busier meanwhile. An NVIDIA GPU is 5–10× faster.'}{' '}
              {status.presets[preset].iters.toLocaleString()} steps, up to {status.presets[preset].frames} of the scan’s photos.
              {sp ? ' Replaces the current splat when done.' : ''}
            </small>
            <button className="primary" disabled={busy} onClick={() => act(() => api.trainSplat(mapId, preset))}><Sparkles size={14} /> Generate splat</button>
          </>
        ) : (
          <small className="muted">{status.reason}</small>
        )}
        {job?.status === 'failed' && !running && <small className="muted">Last run: {job.message}</small>}
      </div>

      <div style={{ display: 'grid', gap: 8, marginTop: 14 }}>
        <b style={{ fontSize: 13 }}><Upload size={14} /> Import a splat</b>
        <small className="muted">
          Made with Polycam, Luma, Scaniverse, KIRI or similar: .ply, .splat, .spz or .ksplat, up to 2 GB. You line it up with the map after.
        </small>
        <input ref={fileRef} type="file" accept=".ply,.splat,.spz,.ksplat" hidden onChange={(e) => onFile(e.target.files?.[0])} />
        {upload != null ? (
          <div className="job">
            <div className="job-line"><small>Uploading</small><small className="mono">{Math.round(upload * 100)}%</small></div>
            <div className="progress live"><div style={{ width: `${Math.round(upload * 100)}%` }} /></div>
          </div>
        ) : (
          <button disabled={running} onClick={() => fileRef.current?.click()}><Upload size={14} /> Choose file…</button>
        )}
      </div>
      {error && <div className="alert" style={{ marginTop: 10 }}><span>{error}</span></div>}
    </section>
  );
}
