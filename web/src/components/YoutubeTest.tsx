import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Pause, Play, RotateCcw, SquarePlay, Volume2, VolumeX } from 'lucide-react';
import { youtubeEmbed } from '../api';
import { parseYoutubeId } from './AdsPanel';

// YouTube player driven through the iframe API over postMessage: the same player and settings the AR panel uses
// (muted autoplay, no YouTube controls, looping), with YouTube's own state and error reports in words.

export const YT_STATES: Record<number, string> = { [-1]: 'Not started (press play)', 0: 'Ended', 1: 'Playing', 2: 'Paused', 3: 'Buffering…', 5: 'Ready (press play)' };

/** YouTube player error codes, in words. */
export function youtubeError(code: number) {
  if (code === 2) return 'Error 2: bad video ID';
  if (code === 5) return 'Error 5: this browser cannot play it';
  if (code === 100) return 'Error 100: video removed or private';
  if (code === 101 || code === 150) return `Error ${code}: the owner does not allow embedding. Use another video.`;
  return `YouTube error ${code}`;
}

/** Embed URL used in AR: muted autoplay (allowed without a tap), looping, player API on.
 *  host 'youtube' uses www.youtube.com instead of the privacy domain (some labels only block the latter). */
export function arYoutubeSrc(id: string, host: 'nocookie' | 'youtube' = 'nocookie', muted = true) {
  let base = youtubeEmbed(id, true);
  if (host === 'youtube') base = base.replace('www.youtube-nocookie.com', 'www.youtube.com');
  return `${base}${muted ? '&mute=1' : ''}&controls=0&loop=1&playlist=${id}&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`;
}

export type YtStatus = { text: string; bad?: boolean; playing: boolean; muted: boolean };

/** Player state from YouTube's messages, plus a command sender and the iframe src. Call `onLoad` from the
 *  iframe's onLoad. An "embedding not allowed" error on the privacy domain retries once on www.youtube.com. */
export function useYoutubePlayer(frame: RefObject<HTMLIFrameElement>, id: string, key: string, opts: { sound?: boolean } = {}) {
  // sound: start with sound (the user just tapped Play, so the browser usually allows it); if it refuses,
  // fall back to muted playback and say so.
  const startMuted = !opts.sound;
  const [status, setStatus] = useState<YtStatus>({ text: 'Loading player…', playing: false, muted: startMuted });
  const statusRef = useRef(status);
  statusRef.current = status;
  const [host, setHost] = useState<'nocookie' | 'youtube'>('nocookie');
  const hostRef = useRef(host);
  hostRef.current = host;
  useEffect(() => setHost('nocookie'), [key]);
  const send = (func: string, args: unknown[] = []) =>
    frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), '*');
  useEffect(() => {
    setStatus({ text: 'Loading player…', playing: false, muted: startMuted });
    const onMsg = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || typeof e.data !== 'string') return;
      let d: { event?: string; info?: unknown };
      try {
        d = JSON.parse(e.data);
      } catch {
        return;
      }
      if (d.event === 'onReady') setStatus((s) => ({ ...s, text: 'Player ready' }));
      else if (d.event === 'onError') {
        const code = Number(d.info);
        if ((code === 150 || code === 101) && hostRef.current === 'nocookie') {
          setHost('youtube');
          setStatus((s) => ({ ...s, text: 'Blocked on the privacy player, retrying on youtube.com…', bad: false }));
        } else setStatus((s) => ({ ...s, text: youtubeError(code) + (hostRef.current === 'youtube' ? ' (also on youtube.com)' : ''), bad: true, playing: false }));
      }
      else if (d.event === 'onStateChange' || d.event === 'infoDelivery') {
        const info = d.info as { playerState?: number; muted?: boolean } | null;
        const ps = d.event === 'onStateChange' ? Number(d.info) : info?.playerState;
        setStatus((s) => ({
          ...s,
          ...(ps != null && YT_STATES[ps] ? { text: YT_STATES[ps], bad: false, playing: ps === 1 || ps === 3 } : {}),
          ...(d.event === 'infoDelivery' && typeof info?.muted === 'boolean' ? { muted: info.muted } : {}),
        }));
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [frame, key]);
  const onLoad = () => {
    // YouTube only reports state to pages that say they are listening.
    frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: key, channel: 'widget' }), '*');
    send('playVideo');
    if (!startMuted) {
      setTimeout(() => {
        if (statusRef.current.playing || statusRef.current.bad) return;
        // Sound was refused (autoplay policy): play muted instead, sound one tap away.
        send('mute');
        send('playVideo');
        setStatus((s) => ({ ...s, muted: true, text: 'Playing muted: tap the speaker for sound' }));
      }, 2500);
    }
  };
  return { status, setStatus, send, onLoad, src: arYoutubeSrc(id, host, startMuted) };
}

/** Where the player can sit on the ad itself (editor 3D view): a container element and the viewer's attach call. */
export type YoutubeStage = {
  host: HTMLElement;
  attach: (el: HTMLElement | null, w: number, h: number) => void;
  aspect: number; // ad width / height
};

const STAGE_W = 640;

/** Editor: play a YouTube video exactly as AR does and show whether it works (state, errors, sound).
 *  With `stage`, the video plays on the ad panel in the 3D view; the sidebar keeps status and controls. */
export function YoutubeTest({ youtubeId, title, stage }: { youtubeId?: string | null; title?: string; stage?: YoutubeStage | null }) {
  const [link, setLink] = useState('');
  const [id, setId] = useState<string | null>(youtubeId ?? null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [run, setRun] = useState(0); // restart key
  const { status, setStatus, send, onLoad, src } = useYoutubePlayer(frame, id ?? '', `${id}-${run}`);
  useEffect(() => setId(youtubeId ?? null), [youtubeId]);
  const parsed = parseYoutubeId(link);
  const stageH = stage ? Math.round(STAGE_W / stage.aspect) : 0;
  useEffect(() => {
    if (!stage || !id) return;
    stage.attach(frame.current, STAGE_W, stageH);
    return () => stage.attach(null, STAGE_W, stageH);
  }, [stage, id, run, stageH]);
  const player = id ? (
    <iframe key={`${id}-${run}`} ref={frame} src={src} title={title ?? 'YouTube test'} allow="autoplay; encrypted-media; picture-in-picture" onLoad={onLoad}
      className={stage ? 'ad-stage-video' : undefined} style={stage ? { width: STAGE_W, height: stageH } : undefined} />
  ) : null;
  return (
    <div className="yt-test">
      <div className="panel-head">
        <h3><SquarePlay size={16} /> Test playback</h3>
        {id && <span className={`tag ${status.bad ? 'off' : status.playing ? 'on' : ''}`}>{status.bad ? 'Failed' : status.playing ? 'Working' : 'Waiting'}</span>}
      </div>
      <small className="muted">Same player and settings as on the phone: starts muted, sound from the button.</small>
      {!youtubeId && (
        <div className="yt-test-row">
          <input placeholder="YouTube link or video ID" value={link} onChange={(e) => setLink(e.target.value)} />
          <button className="primary small" disabled={!parsed} onClick={() => { setId(parsed); setRun((r) => r + 1); }}><Play size={14} /> Test</button>
        </div>
      )}
      {id && (
        <>
          {stage ? (
            <>
              {createPortal(player, stage.host)}
              <small className="muted">Playing on the ad in the 3D view. Turn the view to face the panel if you cannot see it.</small>
            </>
          ) : (
            <div className="yt-test-video">{player}</div>
          )}
          <div className={`yt-test-status ${status.bad ? 'bad' : status.playing ? 'good' : ''}`} role="status">{status.text}</div>
          <div className="yt-test-row">
            <button className="ghost small" onClick={() => send(status.playing ? 'pauseVideo' : 'playVideo')}>
              {status.playing ? <><Pause size={14} /> Pause</> : <><Play size={14} /> Play</>}
            </button>
            <button className="ghost small" onClick={() => { send(status.muted ? 'unMute' : 'mute'); setStatus((s) => ({ ...s, muted: !s.muted })); }}>
              {status.muted ? <><VolumeX size={14} /> Sound on</> : <><Volume2 size={14} /> Sound off</>}
            </button>
            <button className="ghost small" onClick={() => setRun((r) => r + 1)}><RotateCcw size={14} /> Restart</button>
          </div>
        </>
      )}
    </div>
  );
}
