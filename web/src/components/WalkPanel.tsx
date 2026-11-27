import { Eye, Footprints, PersonStanding, Pause, Play, RotateCcw, Video, X } from 'lucide-react';
import type { WalkCamera, WalkerAvatar, WalkState } from '../three/walker';
import { MAX_HEIGHT, MIN_HEIGHT, WALK_MPS, WALKER_AVATARS } from '../three/walker';

const PRESETS = [['Child', 1.2], ['Adult', 1.75], ['Tall', 1.95]] as const;

/** Person height: uniform resize, with quick presets. */
function HeightControl({ height, onHeight }: { height: number; onHeight: (h: number) => void }) {
  return (
    <div className="walk-height">
      <span className="walk-height-label">Height <b className="mono">{height.toFixed(2)} m</b></span>
      <input type="range" min={MIN_HEIGHT} max={MAX_HEIGHT} step={0.05} value={height} onChange={(e) => onHeight(+e.target.value)} aria-label="Person height in metres" />
      <div className="walk-seg" role="radiogroup" aria-label="Height presets">
        {PRESETS.map(([label, h]) => (
          <button key={label} role="radio" aria-checked={Math.abs(height - h) < 0.01} className={Math.abs(height - h) < 0.01 ? 'on' : ''} onClick={() => onHeight(h)}>{label}</button>
        ))}
      </div>
    </div>
  );
}

/** Which character walks. */
function AvatarControl({ avatar, onAvatar }: { avatar: WalkerAvatar; onAvatar: (a: WalkerAvatar) => void }) {
  return (
    <div className="walk-row">
      <span className="walk-height-label">Avatar</span>
      <div className="walk-seg" role="radiogroup" aria-label="Avatar">
        {WALKER_AVATARS.map(({ id, label }) => (
          <button key={id} role="radio" aria-checked={avatar === id} className={avatar === id ? 'on' : ''} onClick={() => onAvatar(id)}>{label}</button>
        ))}
      </div>
    </div>
  );
}

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

/** Controls for the walk test: play / pause, scrub, speed, camera. */
export function WalkPanel({ state, title, speed, camera, height, onHeight, avatar, onAvatar, onPlay, onSeek, onSpeed, onCamera, onClose }: {
  state: WalkState;
  height: number;
  onHeight: (h: number) => void;
  avatar: WalkerAvatar;
  onAvatar: (a: WalkerAvatar) => void;
  title: string;
  speed: number;
  camera: WalkCamera;
  onPlay: (on: boolean) => void;
  onSeek: (dist: number) => void;
  onSpeed: (v: number) => void;
  onCamera: (c: WalkCamera) => void;
  onClose: () => void;
}) {
  const walked = state.dist / WALK_MPS;
  const total = state.total / WALK_MPS;
  return (
    <div className="walk-panel" role="region" aria-label="Walk test">
      <div className="walk-head">
        <Footprints size={16} />
        <b>{title}</b>
        <span className="muted mono">{state.dist.toFixed(1)} / {state.total.toFixed(1)} m · {fmt(walked)} / {fmt(total)} at 1×</span>
        <button className="walk-close" onClick={onClose} aria-label="End walk test"><X size={15} /></button>
      </div>
      <div className="walk-row">
        <button className="walk-play" onClick={() => onPlay(!state.playing)} aria-label={state.playing ? 'Pause' : state.done ? 'Walk again' : 'Play'}>
          {state.playing ? <Pause size={18} /> : state.done ? <RotateCcw size={18} /> : <Play size={18} />}
        </button>
        <input className="walk-seek" type="range" min={0} max={state.total || 1} step={0.05} value={state.dist}
          onChange={(e) => onSeek(+e.target.value)} aria-label="Position along the route" />
      </div>
      <div className="walk-row">
        <div className="walk-seg" role="radiogroup" aria-label="Speed">
          {[0.5, 1, 2].map((v) => (
            <button key={v} role="radio" aria-checked={speed === v} className={speed === v ? 'on' : ''} onClick={() => onSpeed(v)}>{v}×</button>
          ))}
        </div>
        <div className="walk-seg" role="radiogroup" aria-label="Camera">
          {([['free', 'Free', null], ['follow', 'Follow', Video], ['eyes', 'Eyes', Eye]] as const).map(([v, label, Icon]) => (
            <button key={v} role="radio" aria-checked={camera === v} className={camera === v ? 'on' : ''} onClick={() => onCamera(v)}>
              {Icon && <Icon size={14} />} {label}
            </button>
          ))}
        </div>
      </div>
      <AvatarControl avatar={avatar} onAvatar={onAvatar} />
      <HeightControl height={height} onHeight={onHeight} />
      {state.done && <div className="walk-done">Arrived. Press <b>↺</b> to walk it again.</div>}
    </div>
  );
}

const CAMS = [['free', 'Free', null], ['follow', 'Follow', Video], ['eyes', 'Eyes', Eye]] as const;

/** The person you steer with the keys: key help, camera and remove. */
export function DrivePanel({ camera, onCamera, height, onHeight, avatar, onAvatar, onClose }: {
  camera: WalkCamera;
  onCamera: (c: WalkCamera) => void;
  height: number;
  onHeight: (h: number) => void;
  avatar: WalkerAvatar;
  onAvatar: (a: WalkerAvatar) => void;
  onClose: () => void;
}) {
  return (
    <div className="walk-panel" role="region" aria-label="Walk as a person">
      <div className="walk-head">
        <PersonStanding size={16} />
        <b>Walk as a person</b>
        <span className="muted">Mouse over the model, then use the keys</span>
        <button className="walk-close" onClick={onClose} aria-label="Remove the person"><X size={15} /></button>
      </div>
      <div className="walk-keys">
        <span><kbd className="vc-key">W</kbd><kbd className="vc-key">S</kbd> / <kbd className="vc-key">↑</kbd><kbd className="vc-key">↓</kbd> walk</span>
        <span><kbd className="vc-key">A</kbd><kbd className="vc-key">D</kbd> / <kbd className="vc-key">←</kbd><kbd className="vc-key">→</kbd> turn</span>
        <span><kbd className="vc-key">Shift</kbd> jog</span>
        <span><kbd className="vc-key">Ctrl</kbd> slow</span>
      </div>
      <div className="walk-row">
        <div className="walk-seg" role="radiogroup" aria-label="Camera">
          {CAMS.map(([v, label, Icon]) => (
            <button key={v} role="radio" aria-checked={camera === v} className={camera === v ? 'on' : ''} onClick={() => onCamera(v)}>
              {Icon && <Icon size={14} />} {label}
            </button>
          ))}
        </div>
        <small className="muted">Stays on the walkable floor and slides along walls. Click the floor with <b>Person</b> to move them.</small>
      </div>
      <AvatarControl avatar={avatar} onAvatar={onAvatar} />
      <HeightControl height={height} onHeight={onHeight} />
    </div>
  );
}
