import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Download, FlaskConical, RefreshCw, Tag, Trash2 } from 'lucide-react';
import { api, snapImageUrl, snapsExportUrl, type MapDetail, type Snap } from '../api';
import { fmtRun, groupBursts, SnapLabeler } from '../components/SnapsPanel';

/** Boxes per class worth having before training a detector on this site. */
const TARGET_PER_CLASS = 30;

type Filter = 'todo' | 'all' | 'objects' | 'sync';

/** Full-page review of live snaps (admin): frames on the left, the box editor large on the right, training progress
 *  per class on top. Built for going through many frames quickly with the keyboard. */
export function ReviewPage() {
  const { id = '' } = useParams();
  const [map, setMap] = useState<MapDetail | null>(null);
  const [snaps, setSnaps] = useState<Snap[]>([]);
  const [classes, setClasses] = useState<string[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('todo');
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');

  const load = () =>
    api.snaps(id).then((r) => {
      setSnaps(r.snaps);
      setClasses(r.classes);
    }).catch((e) => setError((e as Error).message));
  useEffect(() => {
    api.map(id).then(setMap).catch(() => undefined);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const list = useMemo(() => {
    const keep = (s: Snap) =>
      filter === 'all' ? true
        : filter === 'todo' ? (s.labels ?? 0) > (s.labels_reviewed ?? 0) || !s.labels
          : (s.note || 'snap') === filter;
    // The open frame stays listed after it is reviewed, so "next" keeps its place.
    return groupBursts(snaps).flat().filter((s) => keep(s) || s.id === current);
  }, [snaps, filter, current]);
  const idx = list.findIndex((s) => s.id === current);
  const snap = idx >= 0 ? list[idx] : list[0] ?? null;
  const at = snap ? list.indexOf(snap) : -1;

  const perClass = useMemo(() => {
    const c: Record<string, number> = {};
    for (const s of snaps) for (const [k, n] of Object.entries(s.classes_ok ?? {})) c[k] = (c[k] ?? 0) + n;
    return Object.entries(c).sort((a, b) => b[1] - a[1]);
  }, [snaps]);
  const boxes = snaps.reduce((a, s) => a + (s.labels ?? 0), 0);
  const checked = snaps.reduce((a, s) => a + (s.labels_reviewed ?? 0), 0);

  const testBurst = async () => {
    if (!snap) return;
    setTesting(true);
    try {
      for (const s of snaps.filter((x) => (x.burst ?? x.id) === (snap.burst ?? snap.id))) {
        const r = await api.testSnap(id, s.id);
        setSnaps((all) => all.map((x) => (x.id === s.id ? { ...x, test: r } : x)));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="review-page">
      <header className="review-head">
        <Link className="button ghost small" to={`/maps/${id}`}><ArrowLeft size={15} /> Editor</Link>
        <div className="review-title">
          <h1>Review live data</h1>
          <small>{map?.name ?? id} · {snaps.length} frames · {checked}/{boxes} boxes checked</small>
        </div>
        <div className="review-tools">
          <div className="seg" role="tablist" aria-label="Show">
            {([['todo', 'To review'], ['all', 'All'], ['objects', 'Objects'], ['sync', 'Sync tests']] as [Filter, string][]).map(([f, label]) => (
              <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>{label}</button>
            ))}
          </div>
          <button className="ghost icon" onClick={load} aria-label="Refresh"><RefreshCw size={15} /></button>
          <a className="button small" href={snapsExportUrl(id)} download><Download size={14} /> Dataset</a>
        </div>
      </header>

      <div className="review-progress" aria-label="Checked boxes per class">
        {perClass.length ? perClass.map(([c, n]) => (
          <span key={c} className={`review-chip ${n >= TARGET_PER_CLASS ? 'done' : ''}`} title={`${n} of ${TARGET_PER_CLASS} checked boxes for training`}>
            {c} <b>{n}</b>
            <i style={{ width: `${Math.min(100, (n / TARGET_PER_CLASS) * 100)}%` }} />
          </span>
        )) : <span className="muted small">Tick boxes as correct to build the training set: about {TARGET_PER_CLASS} per object type.</span>}
      </div>
      {error && <div className="error small">{error}</div>}

      <div className="review-body">
        <nav className="review-list" aria-label="Frames">
          {!list.length && <p className="muted small">{snaps.length ? 'Nothing left to review here.' : 'No live data yet.'}</p>}
          {list.map((s) => (
            <button key={s.id} className={`review-item ${snap?.id === s.id ? 'on' : ''}`} onClick={() => setCurrent(s.id)}>
              <img src={snapImageUrl(id, s.id)} alt="" loading="lazy" />
              <span>
                <b>{s.note || 'snap'} #{(s.index ?? 0) + 1}</b>
                <small>{new Date(s.created * 1000).toLocaleTimeString()}</small>
                <small><Tag size={10} /> {s.labels_reviewed ?? 0}/{s.labels ?? 0}</small>
              </span>
            </button>
          ))}
        </nav>
        <main className="review-main">
          {snap ? (
            <>
              <div className="review-meta">
                <span>Frame {at + 1} of {list.length} · located by {snap.localized_by ?? 'none'}{snap.has_depth ? ' · depth' : ' · no depth'}</span>
                {snap.test && <span className="snap-test">{fmtRun('Visual', snap.test.visual)} {fmtRun('Depth', snap.test.geometric)} {fmtRun('Track', snap.test.geometric_track)}</span>}
                <span className="review-meta-actions">
                  <button className="ghost small" disabled={testing} onClick={testBurst}><FlaskConical size={14} /> {testing ? 'Testing…' : 'Test sync (burst)'}</button>
                  <button className="ghost small danger" onClick={async () => {
                    if (!confirm('Delete this frame?')) return;
                    await api.deleteSnap(id, snap.id);
                    setCurrent(list[at + 1]?.id ?? list[at - 1]?.id ?? null);
                    load();
                  }}><Trash2 size={14} /> Delete frame</button>
                </span>
              </div>
              <SnapLabeler
                key={snap.id}
                mapId={id}
                snap={snap}
                classes={classes}
                onPrev={at > 0 ? () => setCurrent(list[at - 1].id) : undefined}
                onNext={at < list.length - 1 ? () => setCurrent(list[at + 1].id) : undefined}
                onSaved={(b) => {
                  const ok: Record<string, number> = {};
                  for (const x of b) if (x.ok) ok[x.cls] = (ok[x.cls] ?? 0) + 1;
                  // Stay on this frame even if the "To review" filter would now hide it.
                  setCurrent(snap.id);
                  setSnaps((all) => all.map((x) => (x.id === snap.id ? { ...x, labels: b.length, labels_reviewed: b.filter((y) => y.ok).length, classes_ok: ok } : x)));
                }}
              />
            </>
          ) : (
            <p className="muted">Select a frame.</p>
          )}
        </main>
      </div>
    </div>
  );
}
