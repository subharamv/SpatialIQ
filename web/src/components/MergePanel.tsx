import { useEffect, useState, type RefObject } from 'react';
import { ArrowRightToLine, Combine, Crosshair, Plus, Trash2, TriangleAlert } from 'lucide-react';
import { api, type MapDetail, type MapSummary } from '../api';
import { IDENTITY_PLACEMENT, placementFromMatrix, type Placement } from '../placement';
import type { MapViewer } from '../three/MapViewer';
import { TransformFields, type GizmoState } from './PositionPanel';

/** Another scan shown in the 3D view, being aligned to this map before merging. */
export type MergePart = { mapId: string; name: string; placement: Placement; progress: number | null; error?: string };

/** Combine several scans of one site into this map. Each scan is aligned in 3D (move / rotate),
 *  then the server writes one merged mesh as a new version (POST /maps/{id}/merge). */
export function MergePanel({ map, parts, setParts, viewer, gizmo, setGizmo, onMerged }: {
  map: MapDetail;
  parts: MergePart[];
  setParts: (f: (ps: MergePart[]) => MergePart[]) => void;
  viewer: RefObject<MapViewer | null>;
  gizmo: GizmoState;
  setGizmo: (g: GizmoState) => void;
  onMerged: () => void;
}) {
  const [maps, setMaps] = useState<MapSummary[]>([]);
  const [active, setActive] = useState<string | null>(parts[0]?.mapId ?? null);
  const [copy, setCopy] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    api.maps().then(setMaps).catch((e) => setErr(e.message));
  }, []);

  const candidates = maps.filter((m) => m.id !== map.id && m.active_version > 0 && !parts.some((p) => p.mapId === m.id));
  const sel = parts.find((p) => p.mapId === active) ?? null;
  const update = (id: string, p: Placement) => setParts((ps) => ps.map((x) => (x.mapId === id ? { ...x, placement: p } : x)));
  const mode = gizmo?.target.kind === 'overlay' && gizmo.target.id === sel?.mapId ? gizmo.mode : null;

  // 3D handles on the selected scan: the viewer reports its full transform.
  useEffect(() => {
    const v = viewer.current;
    if (!v || !mode || !sel) return;
    const id = sel.mapId;
    v.setGizmo({ kind: 'overlay', id }, mode, (m) => update(id, placementFromMatrix(m)));
    return () => v.setGizmo(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, sel?.mapId, sel?.progress]);

  useEffect(() => {
    viewer.current?.highlightOverlay(active);
    return () => viewer.current?.highlightOverlay(null);
  }, [active, viewer, parts.length]);

  const add = (id: string) => {
    const m = maps.find((x) => x.id === id);
    if (!m) return;
    setParts((ps) => [...ps, { mapId: m.id, name: m.name, placement: { ...IDENTITY_PLACEMENT }, progress: 0 }]);
    setActive(m.id);
  };

  /** Put the scan next to this map (east side, 0.5 m gap, same floor height) as a starting point. */
  const placeBeside = (p: MergePart) => {
    const v = viewer.current;
    const base = v?.meshBounds();
    const ob = v?.overlayBounds(p.mapId);
    if (!base || !ob) return;
    update(p.mapId, { ...IDENTITY_PLACEMENT, tx: Math.round((base.max.x - ob.min.x + 0.5) * 100) / 100, tz: Math.round((base.min.z - ob.min.z) * 100) / 100 });
  };

  const merge = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.merge(map.id, { parts: parts.map((p) => ({ map_id: p.mapId, placement: p.placement })), copy_content: copy });
      setGizmo(null);
      setParts(() => []);
      onMerged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel merge-panel">
      <div className="panel-head">
        <h3><Combine size={16} /> Merge scans</h3>
        {parts.length > 0 && <span className="tag violet">{parts.length + 1} scans</span>}
      </div>
      <p className="panel-note">
        Combine scans of the same site (other floors, wings, or a rescan of a missed area) into this map. Align each one to this
        map in 3D, then merge. The result is a new version; the other maps are not changed.
      </p>

      {parts.length > 0 && (
        <ul className="merge-list">
          {parts.map((p) => (
            <li key={p.mapId} className={p.mapId === active ? 'sel' : ''}>
              <button className="merge-name" onClick={() => setActive(p.mapId)}>
                <i className="merge-swatch" />
                <span>{p.name}</span>
                {p.progress != null && <small className="mono muted">{Math.round(p.progress * 100)}%</small>}
              </button>
              <button className="sm ghost" title="Place beside this map" aria-label="Place beside this map" disabled={p.progress != null} onClick={() => placeBeside(p)}>
                <ArrowRightToLine size={14} />
              </button>
              <button className="sm ghost" title="Reset alignment" aria-label="Reset alignment" onClick={() => update(p.mapId, { ...IDENTITY_PLACEMENT })}>
                <Crosshair size={14} />
              </button>
              <button className="sm ghost danger" title="Remove from merge" aria-label="Remove from merge" onClick={() => {
                setParts((ps) => ps.filter((x) => x.mapId !== p.mapId));
                if (active === p.mapId) setActive(null);
              }}>
                <Trash2 size={14} />
              </button>
              {p.error && <div className="alert"><TriangleAlert size={14} /> <span>{p.error}</span></div>}
            </li>
          ))}
        </ul>
      )}

      {sel && sel.progress == null && !sel.error && (
        <TransformFields
          value={sel.placement}
          onChange={(pl) => update(sel.mapId, pl)}
          gizmo={mode}
          onGizmo={(m) => setGizmo(m ? { target: { kind: 'overlay', id: sel.mapId }, mode: m } : null)}
        />
      )}

      <label className="field">
        <span className="field-label">Add a scan</span>
        <select value="" onChange={(e) => e.target.value && add(e.target.value)} disabled={!candidates.length}>
          <option value="">{candidates.length ? 'Choose a processed map…' : 'No other processed maps'}</option>
          {candidates.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </label>

      {parts.length > 0 && (
        <>
          <label className="check">
            <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} />
            <span>Also copy their POIs, routes, QR codes and floor edits (moved with the scan)</span>
          </label>
          {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
          <div className="form-actions">
            <button className="primary" disabled={busy || parts.some((p) => p.progress != null || p.error)} onClick={merge}>
              <Plus size={15} /> {busy ? 'Merging…' : `Merge ${parts.length + 1} scans into a new version`}
            </button>
          </div>
        </>
      )}
      {!parts.length && err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
    </section>
  );
}
