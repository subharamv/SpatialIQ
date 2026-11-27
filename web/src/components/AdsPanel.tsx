import * as THREE from 'three';
import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Eye, Film, Image as ImageIcon, Megaphone, MousePointerClick, Move, Save, SquarePlay, Trash2, TriangleAlert, Upload } from 'lucide-react';
import { api, youtubeEmbed, type Ad, type AdKind } from '../api';
import { AD_COLOR } from '../three/adPanel';
import { useInsertAnimation } from '../motion';
import { uploadWithProgress } from '../upload';
import { YoutubeTest, type YoutubeStage } from './YoutubeTest';

const KINDS: { id: AdKind; label: string; icon: typeof Film }[] = [
  { id: 'image', label: 'Image', icon: ImageIcon },
  { id: 'video', label: 'Video', icon: Film },
  { id: 'youtube', label: 'YouTube', icon: SquarePlay },
];
const KIND_ICON: Record<AdKind, typeof Film> = { image: ImageIcon, video: Film, youtube: SquarePlay };
const ACCEPT: Record<AdKind, string> = { image: 'image/png,image/jpeg,image/webp', video: 'video/mp4,video/webm', youtube: '' };

/** Client-side copy of the server's YouTube link parser, for the live preview only (the server validates). */
export function parseYoutubeId(url: string): string | null {
  const u = url.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(u)) return u;
  return u.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/))([A-Za-z0-9_-]{11})/)?.[1] ?? null;
}

/** Width / height of a picture or video file (16:9 if it cannot be read). */
function mediaAspect(file: File): Promise<number> {
  const url = URL.createObjectURL(file);
  return new Promise<number>((resolve) => {
    if (file.type.startsWith('video/')) {
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.onloadedmetadata = () => resolve(v.videoWidth && v.videoHeight ? v.videoWidth / v.videoHeight : 16 / 9);
      v.onerror = () => resolve(16 / 9);
      v.src = url;
    } else {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 16 / 9);
      img.onerror = () => resolve(16 / 9);
      img.src = url;
    }
  }).finally(() => URL.revokeObjectURL(url));
}

/** Upload an ad's picture or video with progress. */
export function uploadAdFile(adId: string, file: File, onProgress: (p: number) => void) {
  const fd = new FormData();
  fd.append('file', file);
  return uploadWithProgress<Ad>(`/api/ads/${adId}/media`, fd, onProgress);
}

function MediaPreview({ kind, src, youtubeId }: { kind: AdKind; src: string | null; youtubeId: string | null }) {
  if (kind === 'youtube') {
    return youtubeId ? (
      <iframe src={youtubeEmbed(youtubeId)} title="YouTube preview" allow="autoplay; encrypted-media; picture-in-picture" allowFullScreen />
    ) : <span className="ad-empty"><SquarePlay size={22} /> Paste a YouTube link</span>;
  }
  if (!src) return <span className="ad-empty">{kind === 'video' ? <Film size={22} /> : <ImageIcon size={22} />} Choose a file</span>;
  return kind === 'video' ? <video src={src} muted loop autoPlay playsInline controls /> : <img src={src} alt="" />;
}

export type AdDraft = {
  title: string;
  kind: AdKind;
  file: File | null;
  youtubeUrl: string;
  linkUrl: string;
  cta: string;
  widthM: number;
  aspect: number;
};

/** New ad at the clicked wall spot (the panel's centre). */
export function AdForm({ onSave, onCancel }: { onSave: (d: AdDraft, onProgress: (p: number) => void) => Promise<void>; onCancel: () => void }) {
  const [d, setD] = useState<AdDraft>({ title: '', kind: 'image', file: null, youtubeUrl: '', linkUrl: '', cta: 'Learn more', widthM: 1.2, aspect: 16 / 9 });
  const [preview, setPreview] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const ytId = d.kind === 'youtube' ? parseYoutubeId(d.youtubeUrl) : null;
  const ready = d.title.trim() && (d.kind === 'youtube' ? !!ytId : !!d.file) && d.widthM >= 0.1 && d.widthM <= 20;
  const pickFile = async (file: File | null) => {
    setPreview(file ? URL.createObjectURL(file) : null);
    setD((x) => ({ ...x, file, title: x.title || (file ? file.name.replace(/\.[^.]+$/, '') : '') }));
    if (file) {
      const aspect = await mediaAspect(file);
      setD((x) => ({ ...x, aspect }));
    }
  };

  return (
    <section className="panel form-panel ad-form">
      <div className="panel-head">
        <h3><Megaphone size={16} /> New ad</h3>
      </div>
      <p className="panel-note">The panel hangs on the clicked surface, centred on the spot. People see it in AR; looking at it shows its link or plays the video.</p>
      <div className="seg" style={{ ['--n' as string]: 3, ['--i' as string]: KINDS.findIndex((k) => k.id === d.kind) }} role="radiogroup" aria-label="Ad type">
        <span className="seg-ind" aria-hidden="true" />
        {KINDS.map(({ id, label, icon: Icon }) => (
          <button key={id} role="radio" aria-checked={d.kind === id} className={d.kind === id ? 'on' : ''}
            onClick={() => { setD({ ...d, kind: id, file: null, aspect: 16 / 9 }); setPreview(null); }}>
            <Icon size={15} /> {label}
          </button>
        ))}
      </div>
      <div className="ad-preview" style={{ aspectRatio: `${d.aspect}` }}>
        <MediaPreview kind={d.kind} src={preview} youtubeId={ytId} />
      </div>
      {d.kind === 'youtube' ? (
        <label className="field">
          <span className="field-label">YouTube link</span>
          <input autoFocus value={d.youtubeUrl} onChange={(e) => setD({ ...d, youtubeUrl: e.target.value })} placeholder="https://youtu.be/…" />
        </label>
      ) : (
        <label className="field">
          <span className="field-label">{d.kind === 'video' ? 'Video (MP4 or WebM, plays muted on the wall)' : 'Picture (PNG, JPEG or WebP)'}</span>
          <input type="file" accept={ACCEPT[d.kind]} onChange={(e) => pickFile(e.target.files?.[0] ?? null)} />
        </label>
      )}
      <label className="field">
        <span className="field-label">Title</span>
        <input value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} placeholder="Summer sale" />
      </label>
      <label className="field">
        <span className="field-label">Link (optional, opened from the ad)</span>
        <input type="url" value={d.linkUrl} onChange={(e) => setD({ ...d, linkUrl: e.target.value })} placeholder="https://example.com/offer" />
      </label>
      <div className="ad-row">
        <label className="field">
          <span className="field-label">Button text</span>
          <input value={d.cta} onChange={(e) => setD({ ...d, cta: e.target.value })} />
        </label>
        <label className="field">
          <span className="field-label">Width (m)</span>
          <input type="number" min={0.1} max={20} step={0.1} value={d.widthM} onChange={(e) => setD({ ...d, widthM: Number(e.target.value) })} className="mono" />
        </label>
      </div>
      <small className="muted mono">{d.widthM.toFixed(2)} × {(d.widthM / d.aspect).toFixed(2)} m</small>
      {progress != null && <div className="progress live"><div style={{ width: `${Math.round(progress * 100)}%` }} /></div>}
      {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
      <div className="form-actions">
        <button className="primary" disabled={!ready || progress != null}
          onClick={() => {
            setErr('');
            setProgress(0);
            onSave(d, setProgress).catch((e) => setErr(e.message)).finally(() => setProgress(null));
          }}>
          {progress != null ? `Uploading ${Math.round(progress * 100)}%` : 'Create'}
        </button>
        <button className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}

const NUDGE_M = 0.05;
const TURN_DEG = 5;

/** Position by numbers: X / Y / Z with 5 cm nudges, turn about the vertical, and move out of / into the
 *  wall along the panel's own facing direction. Each change is saved at once (and shown live). */
function AdPosition({ ad, onError }: { ad: Ad; onError: (m: string) => void }) {
  const [draft, setDraft] = useState({ x: ad.x.toFixed(2), y: ad.y.toFixed(2), z: ad.z.toFixed(2) });
  useEffect(() => setDraft({ x: ad.x.toFixed(2), y: ad.y.toFixed(2), z: ad.z.toFixed(2) }), [ad.x, ad.y, ad.z]);
  const send = (p: Partial<Ad>) => api.updateAd(ad.id, p).catch((e) => onError((e as Error).message));
  const set = (axis: 'x' | 'y' | 'z', v: number) => Number.isFinite(v) && send({ [axis]: Math.round(v * 1000) / 1000 });
  // Panel facing direction (+Z of its quaternion) for the out/in nudge.
  const q = new THREE.Quaternion(ad.qx, ad.qy, ad.qz, ad.qw);
  const facing = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
  const push = (d: number) => send({ x: ad.x + facing.x * d, y: ad.y + facing.y * d, z: ad.z + facing.z * d });
  const turn = (deg: number) => {
    const r = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(deg)).multiply(q);
    send({ qx: r.x, qy: r.y, qz: r.z, qw: r.w });
  };
  const yaw = Math.round(THREE.MathUtils.radToDeg(Math.atan2(facing.x, facing.z)));
  return (
    <div className="ad-position">
      <span className="field-label">Position (m)</span>
      {(['x', 'y', 'z'] as const).map((axis) => (
        <div key={axis} className="xyz-row">
          <span className={`xyz-axis ${axis}`}>{axis.toUpperCase()}</span>
          <button aria-label={`${axis} minus 5 cm`} onClick={() => set(axis, ad[axis] - NUDGE_M)}>−</button>
          <input className="mono" inputMode="decimal" value={draft[axis]}
            onChange={(e) => setDraft({ ...draft, [axis]: e.target.value })}
            onBlur={() => Number(draft[axis]) !== ad[axis] && set(axis, Number(draft[axis]))}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
          <button aria-label={`${axis} plus 5 cm`} onClick={() => set(axis, ad[axis] + NUDGE_M)}>+</button>
        </div>
      ))}
      <div className="xyz-row">
        <span className="xyz-axis turn">↻</span>
        <button aria-label="Turn left 5 degrees" onClick={() => turn(TURN_DEG)}>−5°</button>
        <span className="mono xyz-val">{yaw}°</span>
        <button aria-label="Turn right 5 degrees" onClick={() => turn(-TURN_DEG)}>+5°</button>
      </div>
      <div className="xyz-row">
        <span className="xyz-axis turn">⇄</span>
        <button onClick={() => push(-NUDGE_M)}>In</button>
        <span className="muted xyz-val">wall</span>
        <button onClick={() => push(NUDGE_M)}>Out</button>
      </div>
    </div>
  );
}

function AdDetail({ ad, onMove, stage }: { ad: Ad; onMove: () => void; stage?: (aspect: number, id: string) => YoutubeStage | null }) {
  const [f, setF] = useState({ title: ad.title, linkUrl: ad.link_url, cta: ad.cta, widthM: ad.width_m, youtubeUrl: ad.youtube_id ?? '' });
  const [progress, setProgress] = useState<number | null>(null);
  const [err, setErr] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const aspect = ad.width_m / ad.height_m;
  const ctr = ad.views ? `${((ad.clicks / ad.views) * 100).toFixed(1)}%` : '–';

  const save = () =>
    api.updateAd(ad.id, {
      title: f.title.trim(),
      link_url: f.linkUrl.trim(),
      cta: f.cta.trim() || 'Learn more',
      width_m: f.widthM,
      height_m: f.widthM / aspect,
      ...(ad.kind === 'youtube' && f.youtubeUrl !== (ad.youtube_id ?? '') ? { youtube_url: f.youtubeUrl } : {}),
    }).then(() => setErr('')).catch((e) => setErr(e.message));

  const replace = async (file: File) => {
    setErr('');
    setProgress(0);
    try {
      const a = await mediaAspect(file);
      await uploadAdFile(ad.id, file, setProgress);
      // Keep the width, follow the new file's shape.
      if (Math.abs(a - aspect) > 0.01) await api.updateAd(ad.id, { height_m: ad.width_m / a });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setProgress(null);
    }
  };

  return (
    <section className="panel ad-detail">
      <div className="panel-head">
        <h3><Megaphone size={16} /> {ad.title}</h3>
        <span className={`tag ${ad.active ? 'on' : 'off'}`}>{ad.active ? 'Live' : 'Paused'}</span>
      </div>
      {ad.kind === 'youtube' && ad.youtube_id ? (
        <YoutubeTest youtubeId={ad.youtube_id} title={ad.title} stage={stage?.(ad.width_m / ad.height_m, ad.id) ?? null} />
      ) : (
        <div className="ad-preview" style={{ aspectRatio: `${aspect}` }}>
          <MediaPreview kind={ad.kind} src={ad.media_url} youtubeId={ad.youtube_id} />
        </div>
      )}
      <div className="ad-stats">
        <span><Eye size={14} /> <b className="mono">{ad.views}</b> views</span>
        <span><MousePointerClick size={14} /> <b className="mono">{ad.clicks}</b> clicks</span>
        <span>CTR <b className="mono">{ctr}</b></span>
      </div>
      <label className="field">
        <span className="field-label">Title</span>
        <input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
      </label>
      {ad.kind === 'youtube' && (
        <label className="field">
          <span className="field-label">YouTube link</span>
          <input value={f.youtubeUrl} onChange={(e) => setF({ ...f, youtubeUrl: e.target.value })} />
        </label>
      )}
      <label className="field">
        <span className="field-label">Link</span>
        <input type="url" value={f.linkUrl} onChange={(e) => setF({ ...f, linkUrl: e.target.value })} placeholder="https://…" />
      </label>
      <div className="ad-row">
        <label className="field">
          <span className="field-label">Button text</span>
          <input value={f.cta} onChange={(e) => setF({ ...f, cta: e.target.value })} />
        </label>
        <label className="field">
          <span className="field-label">Width (m)</span>
          <input type="number" min={0.1} max={20} step={0.1} value={f.widthM} onChange={(e) => setF({ ...f, widthM: Number(e.target.value) })} className="mono" />
        </label>
      </div>
      <dl className="kv">
        <dt>Size</dt><dd className="mono">{ad.width_m.toFixed(2)} × {ad.height_m.toFixed(2)} m</dd>
      </dl>
      <AdPosition ad={ad} onError={setErr} />
      {progress != null && <div className="progress live"><div style={{ width: `${Math.round(progress * 100)}%` }} /></div>}
      {err && <div className="alert"><TriangleAlert size={16} /> <span>{err}</span></div>}
      <div className="form-actions">
        <button className="primary" disabled={!f.title.trim()} onClick={save}><Save size={15} /> Save</button>
        <button onClick={() => api.updateAd(ad.id, { active: !ad.active }).catch((e) => setErr(e.message))}>{ad.active ? 'Pause' : 'Go live'}</button>
        {ad.kind !== 'youtube' && (
          <>
            <button disabled={progress != null} onClick={() => fileRef.current?.click()}><Upload size={15} /> Replace</button>
            <input ref={fileRef} type="file" hidden accept={ACCEPT[ad.kind]} onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) replace(file); }} />
          </>
        )}
        <button onClick={onMove}><Move size={15} /> Move…</button>
        {ad.link_url && <a className="btn" href={ad.link_url} target="_blank" rel="noreferrer" title="Open the link"><ExternalLink size={15} /></a>}
        <button className="danger" aria-label="Delete ad" title="Delete ad" onClick={() => confirm(`Delete ad "${ad.title}"?`) && api.deleteAd(ad.id)}><Trash2 size={15} /></button>
      </div>
    </section>
  );
}

export function AdsTab({ ads, selected, onSelect, onMove, stage }: {
  ads: Ad[];
  selected: string | null;
  onSelect: (a: Ad) => void;
  onMove: () => void;
  /** The 3D view, so a YouTube ad's test plays on its panel there. */
  stage?: (aspect: number, id: string) => YoutubeStage | null;
}) {
  const sel = ads.find((a) => a.id === selected);
  const listRef = useRef<HTMLDivElement>(null);
  useInsertAnimation(listRef, ads.map((a) => a.id));
  return (
    <>
      {sel && <AdDetail key={sel.id} ad={sel} onMove={onMove} stage={stage} />}
      {!sel && (
        <section className="panel">
          <YoutubeTest />
        </section>
      )}
      <div className="list" ref={listRef}>
        {ads.map((a) => {
          const Icon = KIND_ICON[a.kind] ?? ImageIcon;
          return (
            <button key={a.id} data-id={a.id} className={`listitem ${a.id === selected ? 'sel' : ''}`} onClick={() => onSelect(a)}>
              <span className="cat-chip" style={{ ['--c' as string]: a.active ? AD_COLOR : '#71717A' }} aria-hidden="true"><Icon size={15} strokeWidth={2} /></span>
              <span className="li-text">
                <b>{a.title}</b>
                <small className="mono">{a.active ? '' : 'paused · '}{a.views} views · {a.clicks} clicks</small>
              </span>
            </button>
          );
        })}
        {!ads.length && (
          <div className="empty small">
            <span className="state-ico"><Megaphone size={18} /></span>
            <p>Use “+ Ad” and click a wall to hang a picture, a video or a YouTube video there. Phones see it in AR.</p>
          </div>
        )}
      </div>
    </>
  );
}
