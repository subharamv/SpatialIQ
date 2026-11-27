import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Flashlight, FlashlightOff, MonitorSmartphone, QrCode, Sun, TriangleAlert, X, ZoomIn } from 'lucide-react';
import { QrDetector } from '../ar/qrDetect';

type Caps = MediaTrackCapabilities & {
  exposureCompensation?: { min: number; max: number; step: number };
  zoom?: { min: number; max: number; step: number };
  torch?: boolean;
  focusMode?: string[];
};

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** Turn a scanned SpatialIQ link into a path on this server. Printed codes keep the address they were
 *  made with, so a code from before an IP change still opens the right map here. */
export function appPathFromQr(text: string): string | null {
  try {
    const u = new URL(text, location.origin);
    if (u.pathname === '/ar' && (u.searchParams.has('map') || u.searchParams.has('mode'))) return `/ar${u.search}`;
    if (u.pathname.startsWith('/maps/')) return u.pathname;
  } catch {
    /* not a URL */
  }
  return null;
}

/** Full-screen QR scanner on the phone camera (no AR session): native BarcodeDetector where available,
 *  brightness (exposure) to read codes on bright screens, zoom for small or distant codes, torch for dark spots.
 *  While nothing is found it also cycles exposure on its own, which is what usually rescues a glowing display. */
export function QrScanner({ onResult, onClose }: { onResult: (text: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const track = useRef<MediaStreamTrack | null>(null);
  const [caps, setCaps] = useState<Caps | null>(null);
  const [exposure, setExposure] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [torch, setTorch] = useState(false);
  const [manualExposure, setManualExposure] = useState(false);
  const [msg, setMsg] = useState('Starting camera…');
  const [error, setError] = useState('');
  const [found, setFound] = useState<string | null>(null);
  const detector = useRef<QrDetector | null>(null);
  const done = useRef(false);

  const apply = (c: Record<string, unknown>) =>
    track.current?.applyConstraints({ advanced: [c as MediaTrackConstraintSet] }).catch(() => undefined);

  // Camera.
  useEffect(() => {
    let stream: MediaStream | null = null;
    let live = true;
    navigator.mediaDevices
      ?.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } })
      .then(async (s) => {
        if (!live) return s.getTracks().forEach((t) => t.stop());
        stream = s;
        const t = s.getVideoTracks()[0];
        track.current = t;
        const c = (t.getCapabilities?.() ?? {}) as Caps;
        setCaps(c);
        if (c.focusMode?.includes('continuous')) await apply({ focusMode: 'continuous' });
        if (video.current) {
          video.current.srcObject = s;
          await video.current.play().catch(() => undefined);
        }
        setMsg('Point at the QR code · tap to focus');
      })
      .catch((e) => setError(`Camera not available: ${e.message}. Allow camera access for this site.`));
    if (!navigator.mediaDevices) setError('Camera not available here (the page must be opened over https).');
    return () => {
      live = false;
      stream?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Decode loop: one frame at a time, never queued.
  useEffect(() => {
    const det = new QrDetector();
    detector.current = det;
    let stop = false;
    let busy = false;
    let lastHit = performance.now();
    let cycle = 0;
    const tick = async () => {
      if (stop) return;
      const v = video.current;
      if (v && v.readyState >= 2 && !busy && !done.current) {
        busy = true;
        try {
          const hits = await det.detectVideo(v);
          if (hits.length && !done.current) {
            done.current = true;
            setFound(hits[0].data);
            navigator.vibrate?.(60);
            onResult(hits[0].data);
          } else if (performance.now() - lastHit > 1500) {
            lastHit = performance.now();
            autoExposure(++cycle);
          }
        } finally {
          busy = false;
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return () => {
      stop = true;
      det.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** No code yet: step exposure down and back (bright screens wash out at normal exposure). */
  const autoState = useRef({ manual: false, caps: null as Caps | null });
  autoState.current = { manual: manualExposure, caps };
  const autoExposure = (n: number) => {
    const { manual, caps: c } = autoState.current;
    const ec = c?.exposureCompensation;
    if (manual || !ec) return;
    const steps = [0, ec.min * 0.4, ec.min * 0.8, ec.min * 0.4];
    const v = Math.max(ec.min, steps[n % steps.length]);
    setExposure(v);
    apply({ exposureCompensation: v });
    if (n % steps.length === 2) setMsg('Trying a darker exposure for bright screens…');
  };

  /** Tap to focus: focus (and meter exposure) on the tapped spot, then go back to continuous focus. */
  const [tap, setTap] = useState<{ x: number; y: number; key: number } | null>(null);
  const refocus = useRef<number | undefined>(undefined);
  const tapFocus = (e: ReactPointerEvent<HTMLVideoElement>) => {
    const v = video.current;
    if (!v || !v.videoWidth) return;
    const r = v.getBoundingClientRect();
    // The video is shown with object-fit: cover, so map the tap into the camera image.
    const s = Math.max(r.width / v.videoWidth, r.height / v.videoHeight);
    const x = clamp01((e.clientX - r.left - (r.width - v.videoWidth * s) / 2) / (v.videoWidth * s));
    const y = clamp01((e.clientY - r.top - (r.height - v.videoHeight * s) / 2) / (v.videoHeight * s));
    setTap({ x: e.clientX - r.left, y: e.clientY - r.top, key: Date.now() });
    const modes = caps?.focusMode ?? [];
    const c: Record<string, unknown> = { pointsOfInterest: [{ x, y }] };
    if (modes.includes('single-shot')) c.focusMode = 'single-shot';
    else if (modes.includes('continuous')) c.focusMode = 'continuous';
    apply(c);
    window.clearTimeout(refocus.current);
    refocus.current = window.setTimeout(() => {
      setTap(null);
      if (modes.includes('continuous')) apply({ focusMode: 'continuous' });
    }, 3000);
  };
  useEffect(() => () => window.clearTimeout(refocus.current), []);

  const ec = caps?.exposureCompensation;
  const zc = caps?.zoom;
  return (
    <div className="qr-scanner" role="dialog" aria-label="Scan a QR code">
      <video ref={video} playsInline muted onPointerUp={tapFocus} />
      {tap && <span key={tap.key} className="focus-ring" style={{ left: tap.x, top: tap.y }} aria-hidden="true" />}
      <div className="qr-frame" aria-hidden="true"><span /></div>
      <div className="qr-top">
        <span className="chip"><QrCode size={16} /> {found ? 'QR code read' : msg}</span>
        <button className="qr-close" aria-label="Close scanner" onClick={onClose}><X size={20} /></button>
      </div>
      <div className="qr-bottom glass">
        {error ? (
          <div className="glass-alert"><TriangleAlert size={18} /> {error}</div>
        ) : (
          <>
            {ec && (
              <label className="qr-control">
                <Sun size={17} />
                <span>Brightness</span>
                <input type="range" min={ec.min} max={ec.max} step={ec.step || 0.1} value={exposure}
                  onChange={(e) => {
                    setManualExposure(true);
                    setExposure(Number(e.target.value));
                    apply({ exposureCompensation: Number(e.target.value) });
                  }} />
              </label>
            )}
            {zc && zc.max > zc.min && (
              <label className="qr-control">
                <ZoomIn size={17} />
                <span>Zoom</span>
                <input type="range" min={zc.min} max={Math.min(zc.max, zc.min * 6)} step={zc.step || 0.1} value={zoom}
                  onChange={(e) => {
                    setZoom(Number(e.target.value));
                    apply({ zoom: Number(e.target.value) });
                  }} />
              </label>
            )}
            <div className="qr-actions">
              {ec && (
                <button onClick={() => {
                  setManualExposure(true);
                  setExposure(ec.min * 0.7);
                  apply({ exposureCompensation: ec.min * 0.7 });
                }}>
                  <MonitorSmartphone size={17} /> Code on a screen
                </button>
              )}
              {caps?.torch && (
                <button className={torch ? 'active' : ''} aria-pressed={torch} onClick={() => {
                  setTorch(!torch);
                  apply({ torch: !torch });
                }}>
                  {torch ? <Flashlight size={17} /> : <FlashlightOff size={17} />} Torch
                </button>
              )}
            </div>
            <small>Tap the code to focus on it. Hold it inside the square. Codes on monitors read best with the screen brightness turned down a little and the phone slightly tilted to avoid glare.</small>
          </>
        )}
      </div>
    </div>
  );
}
