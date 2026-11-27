// Review-only helpers for `?preview=1`: realistic mock ArStatus data and a faux camera backdrop,
// so the in-session AR overlays can be seen (and screenshotted) without a WebXR session.
import type { ArStatus } from '../ar/ArEngine';
import { CLASS_COLORS } from '../ar/scanCoverage';

const BASE: ArStatus = {
  running: true,
  localized: 'none',
  message: '',
  hitValid: false,
  qrInView: null,
  qrFocus: false,
  sync: null,
  confidence: 0,
  route: null,
  scanFrames: 0,
  hintLevel: 'info',
  coverage: null,
  scanDiag: null,
  scanning: false,
  placeTarget: null,
  geo: null,
};

/** `state`: lost | qr (default) | vps | geo | arrived | place */
export function mockNavStatus(state: string | null, destination: string): ArStatus {
  if (state === 'lost') {
    const message = 'Scanning surroundings: pan slowly across walls and furniture';
    return { ...BASE, message, hintLevel: 'info', geo: { state: 'collecting', message } };
  }
  const vps = state === 'vps';
  return {
    ...BASE,
    localized: vps ? 'vps' : state === 'geo' ? 'geo' : 'qr',
    message: vps ? 'Localized with VPS (confidence 0.87)' : state === 'geo' ? 'Located from your surroundings' : 'Localized with QR "Lobby entrance"',
    hitValid: true,
    route:
      state === 'place'
        ? null
        : {
            poi: destination,
            distance: state === 'arrived' ? 0.6 : 14.2,
            arrived: state === 'arrived',
            guidance: state === 'arrived' ? { maneuver: 'arrive', inMeters: 0, remaining: 0, etaMin: 0 } : { maneuver: 'right', inMeters: 6, remaining: 14.2, etaMin: 0.2 },
          },
    hintLevel: 'ok',
  };
}

/** `state`: ok (default) | info | warn | setup (camera on, not recording) | paused */
export function mockScanStatus(state: string | null): ArStatus {
  if (state === 'setup') return { ...BASE, message: 'Camera ready. Choose a quality below, then tap Start scan.', hintLevel: 'info' };
  const level = state === 'warn' || state === 'info' ? state : 'ok';
  const message =
    level === 'warn'
      ? 'Too dark: turn on lights or open blinds for a better texture'
      : level === 'info'
        ? 'Sweep the walls slowly from side to side'
        : 'Good: keep sweeping walls and doorways at half walking pace';
  return {
    ...BASE,
    message,
    hintLevel: level,
    scanFrames: 148,
    scanning: state !== 'paused',
    coverage: { floorM2: 24.6, wallsM2: 38.1, ceilingM2: 6.4, points: 48210, floorY: 0 },
  };
}

/** Draws a plausible scan mini-map in the same style as ScanCoverage.drawMinimap. */
export function drawMockMinimap(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(10,10,15,0.55)';
  ctx.fillRect(0, 0, W, H);
  const cell = 7;
  const room = (x0: number, y0: number, x1: number, y1: number, fill = 0.85) => {
    for (let x = x0; x < x1; x += cell)
      for (let y = y0; y < y1; y += cell) {
        const r = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
        if (r - Math.floor(r) < fill) {
          ctx.fillStyle = 'rgba(34,197,94,0.75)';
          ctx.fillRect(x, y, cell - 1, cell - 1);
        }
      }
    ctx.fillStyle = '#60a5fa';
    for (let x = x0; x < x1; x += cell) {
      ctx.fillRect(x, y0 - cell, cell - 1, cell - 1);
      ctx.fillRect(x, y1, cell - 1, cell - 1);
    }
    for (let y = y0; y < y1; y += cell) ctx.fillRect(x0 - cell, y, cell - 1, cell - 1);
  };
  room(40, 40, 146, 214);
  room(160, 70, 222, 180, 0.6);
  ctx.strokeStyle = 'rgba(255,255,255,0.8)';
  ctx.lineWidth = 3;
  ctx.setLineDash([6, 6]);
  ctx.beginPath();
  ctx.moveTo(70, 190);
  ctx.bezierCurveTo(60, 90, 120, 60, 128, 120);
  ctx.bezierCurveTo(136, 160, 180, 160, 190, 120);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = '#fbbf24';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(70, 190, 10, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.moveTo(190, 104);
  ctx.lineTo(200, 128);
  ctx.lineTo(180, 128);
  ctx.closePath();
  ctx.fill();
}

const rnd = (i: number) => {
  const x = Math.sin(i * 91.17 + 7.3) * 43758.5453;
  return x - Math.floor(x);
};

/** Stand-in for the camera feed: a dim corridor in perspective, with a route or a scan point cloud. */
export function FauxCamera({ kind }: { kind: 'nav' | 'scan' }) {
  return (
    <svg className="faux-cam" viewBox="0 0 390 844" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs>
        <linearGradient id="fc-floor" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#1a1a22" />
          <stop offset="1" stopColor="#2a2a33" />
        </linearGradient>
        <linearGradient id="fc-wall" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#24242c" />
          <stop offset="1" stopColor="#15151b" />
        </linearGradient>
        <radialGradient id="fc-door" cx="0.5" cy="0.5" r="0.6">
          <stop offset="0" stopColor="#3a3326" />
          <stop offset="1" stopColor="#1b1a1d" />
        </radialGradient>
      </defs>
      <rect width="390" height="844" fill="#101015" />
      <polygon points="0,0 150,330 150,470 0,844" fill="url(#fc-wall)" />
      <polygon points="390,0 240,330 240,470 390,844" fill="url(#fc-wall)" transform="matrix(-1 0 0 1 390 0)" opacity=".9" />
      <polygon points="150,470 240,470 390,844 0,844" fill="url(#fc-floor)" />
      <polygon points="150,330 240,330 240,470 150,470" fill="url(#fc-door)" />
      <polygon points="0,0 390,0 240,330 150,330" fill="#0c0c10" />
      {[0, 1, 2, 3, 4, 5].map((i) => {
        const t = i / 6;
        const y = 470 + (844 - 470) * t * t;
        const xl = 150 - 150 * ((y - 470) / 374);
        return <line key={i} x1={xl} y1={y} x2={390 - xl} y2={y} stroke="#ffffff" strokeOpacity=".04" />;
      })}
      {kind === 'nav' ? (
        <g className="fc-route">
          <path d="M195 844 C 195 700, 200 600, 196 470" stroke="#06B6D4" strokeOpacity=".35" strokeWidth="40" fill="none" />
          <path d="M195 844 C 195 700, 200 600, 196 470" stroke="#22D3EE" strokeWidth="6" fill="none" strokeDasharray="2 22" strokeLinecap="round" />
          {[0, 1, 2, 3].map((i) => {
            const y = 800 - i * 90;
            const s = 1 - i * 0.2;
            return (
              <path key={i} d={`M${195 - 28 * s} ${y + 14 * s} L195 ${y - 10 * s} L${195 + 28 * s} ${y + 14 * s}`} stroke="#22D3EE" strokeWidth={6 * s} fill="none" strokeLinecap="round" strokeLinejoin="round" className="fc-chev" style={{ animationDelay: `${i * 0.25}s` }} />
            );
          })}
          <g transform="translate(196 430)">
            <circle r="16" fill="#06B6D4" fillOpacity=".25" />
            <circle r="7" fill="#22D3EE" />
          </g>
        </g>
      ) : (
        <g className="fc-cloud">
          {Array.from({ length: 220 }, (_, i) => {
            const u = rnd(i), v = rnd(i + 999);
            let x: number, y: number, c: string;
            if (i % 3 === 0) {
              y = 480 + v * 360;
              const half = 45 + ((y - 470) / 374) * 150;
              x = 195 + (u - 0.5) * 2 * half;
              c = CLASS_COLORS[0];
            } else if (i % 3 === 1) {
              x = u * 140;
              y = 120 + v * 560 + (x / 150) * 40;
              c = CLASS_COLORS[1];
            } else {
              x = 250 + u * 140;
              y = 120 + v * 560;
              c = i % 7 === 0 ? CLASS_COLORS[3] : CLASS_COLORS[1];
            }
            return <circle key={i} cx={x} cy={y} r={2.2} fill={c} opacity={0.8} />;
          })}
        </g>
      )}
    </svg>
  );
}
