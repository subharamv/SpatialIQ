import { Box, Crosshair, MapPinPlus } from 'lucide-react';
import type { DetectedObject, Poi } from '../api';
import { objectColor } from '../three/MapViewer';

/** Objects detected in the scan's photos: show one in the 3D view, or turn it into a POI. */
export function ObjectsList({ objects, pois, detector, selected, onShow, onAddPoi }: {
  objects: DetectedObject[];
  pois: Poi[];
  detector: string | null;
  selected: string | null;
  onShow: (o: DetectedObject) => void;
  onAddPoi: (o: DetectedObject) => void;
}) {
  // An object already turned into a POI: a POI tagged with its id.
  const added = new Set(pois.flatMap((p) => p.tags.filter((t) => t.startsWith('object:')).map((t) => t.slice(7))));
  return (
    <section className="panel objects-panel">
      <div className="panel-head">
        <h3><Box size={16} /> Detected objects</h3>
        <span className="tag">{objects.length}</span>
      </div>
      <p className="muted small">Found in the scan's photos and placed on the model{detector ? ` (${detector})` : ''}. Turn the useful ones into POIs.</p>
      <ul className="object-list">
        {objects.map((o) => (
          <li key={o.id} className={o.id === selected ? 'sel' : ''}>
            <span className="cat-chip" style={{ ['--c' as string]: objectColor(o.class) }} aria-hidden="true"><Box size={14} /></span>
            <button className="object-name" onClick={() => onShow(o)} title="Show in the 3D view">
              <b>{o.label}</b>
              <small className="mono">{Math.round(o.confidence * 100)}% · {o.views} photos · {o.size.map((v) => v.toFixed(1)).join(' × ')} m</small>
            </button>
            <button className="ghost icon" aria-label={`Show ${o.label}`} title="Show" onClick={() => onShow(o)}><Crosshair size={15} /></button>
            {added.has(o.id) ? (
              <span className="tag on">POI</span>
            ) : (
              <button className="ghost small" onClick={() => onAddPoi(o)} title="Create a POI at this object"><MapPinPlus size={14} /> POI</button>
            )}
          </li>
        ))}
        {!objects.length && <li className="muted small">No objects were found in this scan.</li>}
      </ul>
    </section>
  );
}
