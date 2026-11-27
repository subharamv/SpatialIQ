import { X } from 'lucide-react';

const Key = ({ k }: { k: string }) => <kbd className="vc-key">{k}</kbd>;

/** Keyboard and mouse help for the 3D view, with the fly speed. */
export function ViewerControls({ speed, onSpeed, onClose }: { speed: number; onSpeed: (v: number) => void; onClose: () => void }) {
  return (
    <div className="viewer-controls" role="region" aria-label="Viewer controls">
      <div className="vc-head">
        <b>Controls</b>
        <button className="vc-close" onClick={onClose} aria-label="Hide controls"><X size={14} /></button>
      </div>
      <div className="vc-row">
        <span className="vc-keys"><Key k="W" /><Key k="A" /><Key k="S" /><Key k="D" /><i>·</i><Key k="↑" /><Key k="↓" /><Key k="←" /><Key k="→" /></span>
        <span>Move</span>
      </div>
      <div className="vc-row"><span className="vc-keys"><Key k="E" /><i>·</i><Key k="Q" /></span><span>Up / Down</span></div>
      <div className="vc-row"><span className="vc-keys"><Key k="Z" /></span><span>Drone view ↕ (again: back to eye level)</span></div>
      <div className="vc-row"><span className="vc-keys"><Key k="Shift" /></span><span>10× speed</span></div>
      <div className="vc-row"><span className="vc-keys"><Key k="Ctrl" /></span><span>0.1× speed</span></div>
      <div className="vc-row"><span className="vc-keys"><b className="vc-mouse">Mouse drag</b></span><span>Orbit · right-drag pan · wheel zoom</span></div>
      <hr />
      <div className="vc-label accent">360° view</div>
      <p className="vc-text"><b>Double-click</b> anywhere on the model to stand where the camera stood, then drag to look around.</p>
      <hr />
      <div className="vc-speed">
        <span className="vc-label">Fly speed</span>
        <b className="mono">{speed.toFixed(1)}</b>
      </div>
      <input type="range" min={0.1} max={5} step={0.1} value={speed} onChange={(e) => onSpeed(+e.target.value)} aria-label="Fly speed" />
    </div>
  );
}
