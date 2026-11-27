import { useEffect, useState, type RefObject } from 'react';
import type * as THREE from 'three';
import { ArrowDownToLine, Check, Minus, Move3d, Plus, Rotate3d, RotateCcw, TriangleAlert } from 'lucide-react';
import { api, type MapDetail } from '../api';
import { IDENTITY_PLACEMENT, placementDelta, placementFromMatrix, placementMatrix, samePlacement, type Placement } from '../placement';
import type { GizmoMode, GizmoTarget, MapViewer } from '../three/MapViewer';

type Axis = keyof Placement;

/** The move/rotate handles in the 3D view: one target at a time (the map, or a scan being merged). */
export type GizmoState = { target: GizmoTarget; mode: GizmoMode } | null;

const AXES: { key: Axis; label: string; unit: string; step: number; hint: string }[] = [
  { key: 'tx', label: 'X', unit: 'm', step: 0.05, hint: 'left / right' },
  { key: 'ty', label: 'Y', unit: 'm', step: 0.01, hint: 'up / down' },
  { key: 'tz', label: 'Z', unit: 'm', step: 0.05, hint: 'forward / back' },
  { key: 'yaw', label: 'Yaw', unit: '°', step: 1, hint: 'turn (about Y)' },
  { key: 'pitch', label: 'Pitch', unit: '°', step: 0.5, hint: 'tilt (about X)' },
  { key: 'roll', label: 'Roll', unit: '°', step: 0.5, hint: 'tilt (about Z)' },
];

const wrapDeg = (v: number) => ((((v + 180) % 360) + 360) % 360) - 180;

/** X / Y / Z / yaw / pitch / roll steppers, plus "Move" and "Rotate" toggles for the 3D handles. */
export function TransformFields({ value, onChange, gizmo, onGizmo }: {
  value: Placement;
  onChange: (p: Placement) => void;
  gizmo: GizmoMode | null;
  onGizmo: (mode: GizmoMode | null) => void;
}) {
  const set = (k: Axis, v: number) => {
    if (!Number.isFinite(v)) return;
    if (k === 'yaw' || k === 'pitch' || k === 'roll') v = wrapDeg(v);
    onChange({ ...value, [k]: Math.round(v * 1000) / 1000 });
  };
  return (
    <>
      <div className="gizmo-toggle seg" role="group" aria-label="Drag in 3D">
        <button className={gizmo === 'translate' ? 'on' : ''} aria-pressed={gizmo === 'translate'} onClick={() => onGizmo(gizmo === 'translate' ? null : 'translate')}>
          <Move3d size={15} /> Move in 3D
        </button>
        <button className={gizmo === 'rotate' ? 'on' : ''} aria-pressed={gizmo === 'rotate'} onClick={() => onGizmo(gizmo === 'rotate' ? null : 'rotate')}>
          <Rotate3d size={15} /> Rotate in 3D
        </button>
      </div>
      <div className="position-grid">
        {AXES.map((a) => (
          <label key={a.key} className="field">
            <span className="field-label">{a.label} <small>{a.hint}</small></span>
            <span className="stepper">
              <button type="button" aria-label={`Decrease ${a.label}`} onClick={() => set(a.key, (value[a.key] ?? 0) - a.step)}><Minus size={14} /></button>
              <input className="mono" type="number" step={a.step} value={value[a.key] ?? 0} onChange={(e) => set(a.key, Number(e.target.value))} />
              <span className="unit">{a.unit}</span>
              <button type="button" aria-label={`Increase ${a.label}`} onClick={() => set(a.key, (value[a.key] ?? 0) + a.step)}><Plus size={14} /></button>
            </span>
          </label>
        ))}
      </div>
      <input className="yaw-slider" type="range" min={-180} max={180} step={1} value={value.yaw ?? 0} aria-label="Yaw" onChange={(e) => set('yaw', Number(e.target.value))} />
    </>
  );
}

/** Move / rotate the whole map. Previews live in the 3D view; Apply reprocesses the map
 *  and moves every POI and QR anchor with it (server: POST /maps/{id}/placement). */
export function PositionPanel({ map, onPreview, onApplied, viewer, gizmo, setGizmo }: {
  map: MapDetail;
  onPreview: (delta: THREE.Matrix4 | null) => void;
  onApplied: () => void;
  viewer: RefObject<MapViewer | null>;
  gizmo: GizmoState;
  setGizmo: (g: GizmoState) => void;
}) {
  const saved = { ...IDENTITY_PLACEMENT, ...(map.placement ?? {}) };
  const [draft, setDraft] = useState<Placement>(saved);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const dirty = !samePlacement(draft, saved);
  const mode = gizmo?.target.kind === 'map' ? gizmo.mode : null;

  // A new processed version arrived (or the map changed): drop the preview.
  const savedKey = JSON.stringify(saved);
  useEffect(() => {
    setDraft(saved);
    onPreview(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey, map.active_version]);

  useEffect(() => {
    onPreview(dirty ? placementDelta(saved, draft) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, savedKey]);

  useEffect(() => () => onPreview(null), [onPreview]);

  // 3D handles: the viewer reports the preview delta; the draft is that delta applied to the saved placement.
  useEffect(() => {
    const v = viewer.current;
    if (!v || !mode) return;
    v.setGizmo({ kind: 'map' }, mode, (delta) => setDraft(placementFromMatrix(delta.clone().multiply(placementMatrix(saved)))));
    return () => v.setGizmo(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, savedKey]);

  // Lowest detected floor, in the map as currently processed.
  const floorY = map.stats?.floors?.length ? Math.min(...map.stats.floors.map((f) => f.y)) : null;
  // Where that floor would sit with the draft placement (exact for Y moves and yaw; tilts change it slightly).
  const draftFloorY = floorY == null ? null : floorY + (draft.ty - saved.ty);
  const offGrid = draftFloorY != null && Math.abs(draftFloorY) > 0.02;

  const apply = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.setPlacement(map.id, draft);
      setGizmo(null);
      onApplied();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel position-panel" id="position-panel">
      <div className="panel-head">
        <h3><Move3d size={16} /> Position</h3>
        {dirty && <span className="tag accent">Preview</span>}
      </div>

      {draftFloorY != null && (
        <div className={`floor-check ${offGrid ? 'warn' : 'ok'}`}>
          <span>
            {offGrid
              ? `Floor is ${Math.abs(draftFloorY).toFixed(2)} m ${draftFloorY < 0 ? 'below' : 'above'} the grid`
              : 'Floor sits on the grid'}
          </span>
          {offGrid && (
            <button className="sm" onClick={() => setDraft({ ...draft, ty: Math.round((draft.ty - draftFloorY!) * 1000) / 1000 })}>
              <ArrowDownToLine size={14} /> Put floor on grid
            </button>
          )}
        </div>
      )}

      <TransformFields
        value={draft}
        onChange={setDraft}
        gizmo={mode}
        onGizmo={(m) => setGizmo(m ? { target: { kind: 'map' }, mode: m } : null)}
      />

      <small className="muted">
        Apply reprocesses the map. POIs and QR anchors move with it, so printed QR codes stay valid. Keep pitch and roll at zero
        unless the scan is tilted: the floor must be level for navigation. If this map uses MultiSet VPS, keep the position at zero
        so poses still line up.
      </small>
      {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
      <div className="form-actions">
        <button disabled={!dirty || busy} onClick={() => setDraft(saved)}><RotateCcw size={15} /> Reset</button>
        <button className="primary" disabled={!dirty || busy} onClick={apply}>
          <Check size={15} /> {busy ? 'Applying…' : 'Apply position'}
        </button>
      </div>
    </section>
  );
}
