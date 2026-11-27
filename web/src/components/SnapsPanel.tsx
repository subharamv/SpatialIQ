import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Copy, Download, FlaskConical, Maximize2, RefreshCw, Tag, Trash2, X } from 'lucide-react';
import { api, publicUrl, snapImageUrl, snapsExportUrl, type Snap, type SnapBox, type SnapTest } from '../api';

// Live snaps: AR camera frames captured with ?collect=1. Reviewed here (editor side panel) and on the full-page
// review screen (/maps/:id/review): sync test results per frame and object boxes for detector training.

export function collectLink(mapId: string) {
  return `${publicUrl()}/ar?map=${mapId}&collect=1`;
}

export function fmtRun(name: string, r?: { ok: boolean; seconds: number; error_m?: number; error_deg?: number; reason?: string }) {
  if (!r) return null;
  const err = r.error_m != null ? ` · ${r.error_m < 1 ? `${Math.round(r.error_m * 100)} cm` : `${r.error_m.toFixed(1)} m`}, ${r.error_deg?.toFixed(1)}°` : '';
  return (
    <span className={`snap-run ${r.ok ? (r.error_m == null || r.error_m < 0.3 ? 'good' : 'bad') : 'fail'}`} title={r.reason}>
      {name}: {r.ok ? 'match' : 'no match'}{err} · {r.seconds.toFixed(1)} s
    </span>
  );
}

/** Snaps grouped by burst (one Capture tap), newest burst first, frames in capture order. */
export function groupBursts(snaps: Snap[]): Snap[][] {
  const g = new Map<string, Snap[]>();
  for (const s of snaps) g.set(s.burst ?? s.id, [...(g.get(s.burst ?? s.id) ?? []), s]);
  return [...g.values()].map((b) => b.sort((a, c) => (a.index ?? 0) - (c.index ?? 0)));
}

export function SnapsTab({ mapId }: { mapId: string }) {
  const [snaps, setSnaps] = useState<Snap[]>([]);
  const [classes, setClasses] = useState<string[]>([]);
  const [open, setOpen] = useState<Snap | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  const load = () =>
    api.snaps(mapId).then((r) => {
      setSnaps(r.snaps);
      setClasses(r.classes);
    }).catch((e) => setError((e as Error).message));
  useEffect(() => {
    load();
    const t = setInterval(load, 8000); // snaps arrive while someone is capturing
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapId]);

  const bursts = useMemo(() => groupBursts(snaps), [snaps]);

  const test = async (s: Snap) => {
    setTesting(s.id);
    try {
      const r: SnapTest = await api.testSnap(mapId, s.id);
      setSnaps((all) => all.map((x) => (x.id === s.id ? { ...x, test: r } : x)));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTesting(null);
    }
  };

  const link = collectLink(mapId);
  const reviewed = snaps.reduce((a, s) => a + (s.labels_reviewed ?? 0), 0);
  return (
    <section className="panel snaps-panel">
      <div className="panel-head">
        <h3><FlaskConical size={16} /> Live data</h3>
        <button className="ghost icon" onClick={load} aria-label="Refresh"><RefreshCw size={15} /></button>
      </div>
      <p className="muted small">
        Open this link on the phone, start AR and tap the camera button. Each tap sends 6 frames with position and depth,
        used to test live sync and to train object detection for this site.
      </p>
      <div className="snap-link">
        <code>{link}</code>
        <button className="ghost icon" aria-label="Copy link" onClick={() => navigator.clipboard?.writeText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </button>
      </div>
      {error && <div className="error small">{error}</div>}
      <Link className="button primary snap-review-link" to={`/maps/${mapId}/review`}><Maximize2 size={15} /> Open review screen</Link>
      <div className="snap-summary">
        <span>{snaps.length} frames · {bursts.length} bursts · {reviewed} checked boxes</span>
        <a className="button ghost small" href={snapsExportUrl(mapId)} download><Download size={14} /> Dataset</a>
      </div>
      {!snaps.length && <p className="muted small">No live data yet.</p>}
      {bursts.map((b) => (
        <div key={b[0].burst ?? b[0].id} className="snap-burst">
          <div className="snap-burst-head">
            <b>{b[0].note || 'snap'}</b>
            <small>{new Date(b[0].created * 1000).toLocaleString()} · located by {b[0].localized_by ?? 'none'}</small>
          </div>
          <div className="snap-thumbs">
            {b.map((s) => (
              <button key={s.id} className="snap-thumb" onClick={() => setOpen(s)} title="Review boxes">
                <img src={snapImageUrl(mapId, s.id)} alt="" loading="lazy" />
                {!!s.labels && <span className="snap-badge"><Tag size={10} /> {s.labels_reviewed}/{s.labels}</span>}
              </button>
            ))}
          </div>
          {b.map((s) => s.test && (
            <div key={s.id} className="snap-test">#{(s.index ?? 0) + 1} {fmtRun('Visual', s.test.visual)} {fmtRun('Depth', s.test.geometric)} {fmtRun('Track', s.test.geometric_track)}</div>
          ))}
          <div className="snap-actions">
            <button className="ghost small" disabled={!!testing} onClick={async () => { for (const s of b) await test(s); }}>
              <FlaskConical size={14} /> {testing && b.some((s) => s.id === testing) ? 'Testing…' : 'Test sync'}
            </button>
            <button className="ghost small danger" onClick={async () => {
              if (!confirm(`Delete these ${b.length} frames?`)) return;
              for (const s of b) await api.deleteSnap(mapId, s.id).catch(() => undefined);
              load();
            }}><Trash2 size={14} /> Delete</button>
          </div>
        </div>
      ))}
      {open && (
        <div className="snap-modal" role="dialog" aria-label="Review object boxes">
          <SnapLabeler mapId={mapId} snap={open} classes={classes} onClose={() => { setOpen(null); load(); }} />
        </div>
      )}
    </section>
  );
}

type LabelerProps = {
  mapId: string;
  snap: Snap;
  classes: string[];
  onClose?: () => void;
  /** Review screen: move to the previous / next frame (unsaved changes are saved first). */
  onPrev?: () => void;
  onNext?: () => void;
  onSaved?: (boxes: SnapBox[]) => void;
};

/** Box editor: check auto boxes (tick / bin / rename), drag on the photo to add a box.
 *  Keys: ← → frames, A all correct, C tick selected, Delete removes selected, Tab next box, S save. */
export function SnapLabeler({ mapId, snap, classes, onClose, onPrev, onNext, onSaved }: LabelerProps) {
  const [boxes, setBoxes] = useState<SnapBox[]>([]);
  const [sel, setSel] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [cls, setCls] = useState(classes[0] ?? 'door');
  const [saved, setSaved] = useState(true);
  const [minScore, setMinScore] = useState(0);
  const img = useRef<HTMLDivElement>(null);
  const state = useRef({ boxes, saved });
  state.current = { boxes, saved };

  useEffect(() => {
    setSel(null);
    setSaved(true);
    api.snapLabels(mapId, snap.id).then((b) => setBoxes(b)).catch(() => setBoxes([]));
  }, [mapId, snap.id]);

  const toImg = (e: React.PointerEvent) => {
    const r = img.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * snap.width, y: ((e.clientY - r.top) / r.height) * snap.height };
  };
  const change = (b: SnapBox[]) => {
    setBoxes(b);
    setSaved(false);
  };
  const save = async () => {
    const { boxes: b, saved: s } = state.current;
    if (s) return;
    const out = await api.putSnapLabels(mapId, snap.id, b);
    setBoxes(out);
    setSaved(true);
    onSaved?.(out);
  };
  const go = async (to?: () => void) => {
    if (!to) return;
    await save();
    to();
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select')) return;
      const b = state.current.boxes;
      if (e.key === 'ArrowRight') go(onNext);
      else if (e.key === 'ArrowLeft') go(onPrev);
      else if (e.key === 'a' || e.key === 'A') change(b.map((x) => ({ ...x, ok: true })));
      else if ((e.key === 'c' || e.key === 'C') && sel != null) change(b.map((x, j) => (j === sel ? { ...x, ok: !x.ok } : x)));
      else if ((e.key === 'Delete' || e.key === 'Backspace') && sel != null) {
        change(b.filter((_, j) => j !== sel));
        setSel(b.length > 1 ? Math.min(sel, b.length - 2) : null);
      } else if (e.key === 'Tab' && b.length) setSel(sel == null ? 0 : (sel + (e.shiftKey ? b.length - 1 : 1)) % b.length);
      else if (e.key === 's' || e.key === 'S') save();
      else if (e.key === 'Escape') onClose?.();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, onNext, onPrev, snap.id]);

  const shown = (b: SnapBox) => b.source === 'user' || b.ok || b.score >= minScore;
  const unchecked = boxes.filter((b) => !b.ok).length;
  return (
    <div className={`snap-labeler ${onNext || onPrev ? 'inline' : ''}`}>
      <div className="snap-stage">
        <div
          ref={img}
          className="snap-img"
          style={{ aspectRatio: `${snap.width} / ${snap.height}` }}
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest('.snap-box')) return;
            const p = toImg(e);
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
          }}
          onPointerMove={(e) => drag && setDrag({ ...drag, ...((p) => ({ x1: p.x, y1: p.y }))(toImg(e)) })}
          onPointerUp={() => {
            if (drag && Math.abs(drag.x1 - drag.x0) > 8 && Math.abs(drag.y1 - drag.y0) > 8) {
              const b: SnapBox = { cls, box: [Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1), Math.abs(drag.x1 - drag.x0), Math.abs(drag.y1 - drag.y0)], score: 1, source: 'user', ok: true };
              change([...boxes, b]);
              setSel(boxes.length);
            }
            setDrag(null);
          }}
        >
          <img src={snapImageUrl(mapId, snap.id)} alt="" draggable={false} />
          {boxes.map((b, i) => shown(b) && (
            <button
              key={i}
              className={`snap-box ${b.ok ? 'ok' : ''} ${sel === i ? 'sel' : ''}`}
              style={{ left: `${(b.box[0] / snap.width) * 100}%`, top: `${(b.box[1] / snap.height) * 100}%`, width: `${(b.box[2] / snap.width) * 100}%`, height: `${(b.box[3] / snap.height) * 100}%` }}
              onClick={() => setSel(i)}
            >
              <span>{b.cls}{b.source === 'auto' ? ` ${b.score.toFixed(2)}` : ''}</span>
            </button>
          ))}
          {drag && (
            <div className="snap-box sel" style={{ left: `${(Math.min(drag.x0, drag.x1) / snap.width) * 100}%`, top: `${(Math.min(drag.y0, drag.y1) / snap.height) * 100}%`, width: `${(Math.abs(drag.x1 - drag.x0) / snap.width) * 100}%`, height: `${(Math.abs(drag.y1 - drag.y0) / snap.height) * 100}%` }} />
          )}
        </div>
      </div>
      <aside className="snap-side">
        <div className="panel-head">
          <h3><Tag size={16} /> Object boxes</h3>
          {onClose && <button className="ghost icon" onClick={() => go(onClose)} aria-label="Close"><X size={16} /></button>}
        </div>
        <label className="small">New box class (drag on the photo)
          <input list="snap-classes" value={cls} onChange={(e) => setCls(e.target.value)} />
        </label>
        <datalist id="snap-classes">{classes.map((c) => <option key={c} value={c} />)}</datalist>
        <label className="small">Hide unchecked auto boxes below {minScore.toFixed(2)}
          <input type="range" min={0} max={0.6} step={0.01} value={minScore} onChange={(e) => setMinScore(+e.target.value)} />
        </label>
        <ul className="snap-box-list">
          {boxes.map((b, i) => shown(b) && (
            <li key={i} className={sel === i ? 'sel' : ''} onClick={() => setSel(i)}>
              <input list="snap-classes" value={b.cls} onChange={(e) => change(boxes.map((x, j) => (j === i ? { ...x, cls: e.target.value } : x)))} />
              <small className="snap-score">{b.source === 'user' ? 'you' : b.score.toFixed(2)}</small>
              <button className={`ghost icon ${b.ok ? 'on' : ''}`} aria-label="Correct" title="Correct (C)"
                onClick={() => change(boxes.map((x, j) => (j === i ? { ...x, ok: !x.ok } : x)))}><Check size={15} /></button>
              <button className="ghost icon danger" aria-label="Delete box" title="Delete (Del)" onClick={() => { change(boxes.filter((_, j) => j !== i)); setSel(null); }}><Trash2 size={15} /></button>
            </li>
          ))}
          {!boxes.length && <li className="muted small">No boxes yet. Auto-labelling adds them; drag on the photo to add one.</li>}
        </ul>
        <div className="snap-actions wrap">
          <button className="ghost small" onClick={() => change(boxes.map((b) => (shown(b) ? { ...b, ok: true } : b)))} title="A"><Check size={14} /> All shown correct</button>
          <button className="ghost small danger" disabled={!unchecked} onClick={() => change(boxes.filter((b) => b.ok))}><Trash2 size={14} /> Delete unchecked ({unchecked})</button>
          <button className="primary small" disabled={saved} onClick={save}>{saved ? 'Saved' : 'Save (S)'}</button>
        </div>
        {(onPrev || onNext) && (
          <div className="snap-actions">
            <button className="ghost small" disabled={!onPrev} onClick={() => go(onPrev)}>← Previous</button>
            <button className="primary small" disabled={!onNext} onClick={() => go(onNext)}>Save &amp; next →</button>
          </div>
        )}
        <p className="muted small snap-keys">Keys: ← → frames · Tab next box · C correct · Del remove · A all correct · S save</p>
      </aside>
    </div>
  );
}
