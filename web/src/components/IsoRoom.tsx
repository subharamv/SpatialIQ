// Isometric room being scanned: floor + two walls, point-cloud dots, a desk and a phone with a scan beam.
// Pure SVG; colours come from CSS variables so one drawing serves the light, orange and dark surfaces.

const L = [30, 105], T = [120, 60], B = [120, 150];
const floorPt = (u: number, v: number) => [L[0] + 90 * u + 90 * v, L[1] - 45 * u + 45 * v];
const wallL = (u: number, h: number) => [L[0] + 90 * u, L[1] - 45 * u - 70 * h];
const wallR = (u: number, h: number) => [T[0] + 90 * u, T[1] + 45 * u - 70 * h];

// Deterministic jitter so the drawing is stable between renders.
const rnd = (i: number) => {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};

function cloud(n: number, seed: number, place: (u: number, v: number) => number[], coverage: number) {
  const out: { x: number; y: number; d: number }[] = [];
  for (let i = 0; i < n; i++) {
    const u = rnd(seed + i * 2), v = rnd(seed + i * 2 + 1);
    if (u > coverage) continue;
    const [x, y] = place(u, v);
    out.push({ x, y, d: rnd(seed + i * 7) * 3 });
  }
  return out;
}

const FLOOR = cloud(70, 1, (u, v) => floorPt(0.06 + u * 0.88, 0.06 + v * 0.88), 0.92);
const WALL_L = cloud(46, 300, (u, h) => wallL(0.05 + u * 0.9, 0.08 + h * 0.84), 1);
const WALL_R = cloud(46, 600, (u, h) => wallR(0.05 + u * 0.9, 0.08 + h * 0.84), 0.62);

export function IsoRoom({ tone = 'light', className = '', animated = true }: { tone?: 'light' | 'accent' | 'dark'; className?: string; animated?: boolean }) {
  const pts = (p: number[][]) => p.map((q) => q.join(',')).join(' ');
  // Desk: an iso box on the floor.
  const d0 = floorPt(0.55, 0.5), d1 = floorPt(0.8, 0.5), d2 = floorPt(0.8, 0.68), d3 = floorPt(0.55, 0.68);
  const up = (p: number[], h = 16) => [p[0], p[1] - h];
  return (
    <svg className={`iso iso-${tone} ${animated ? 'iso-anim' : ''} ${className}`} viewBox="0 -18 240 180" aria-hidden="true">
      <polygon className="iso-floor" points={pts([L, T, [210, 105], B])} />
      <polygon className="iso-wall-l" points={pts([L, T, wallL(1, 1), wallL(0, 1)])} />
      <polygon className="iso-wall-r" points={pts([T, [210, 105], wallR(1, 1), wallR(0, 1)])} />
      {/* doorway on the right wall */}
      <polygon className="iso-door" points={pts([wallR(0.62, 0), wallR(0.8, 0), wallR(0.8, 0.62), wallR(0.62, 0.62)])} />
      <path className="iso-edge" d={`M${L} L${T} L210,105 M${T} L${wallL(1, 1)} M${L} L${wallL(0, 1)} L${wallL(1, 1)} L${wallR(1, 1)} L210,105`} fill="none" />
      <g className="iso-dots-b">
        {FLOOR.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={1.35} style={{ animationDelay: `${p.d}s` }} />)}
      </g>
      <g className="iso-dots-a">
        {WALL_L.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={1.35} style={{ animationDelay: `${p.d}s` }} />)}
        {WALL_R.map((p, i) => <circle key={`r${i}`} cx={p.x} cy={p.y} r={1.35} style={{ animationDelay: `${p.d}s` }} />)}
      </g>
      {/* desk */}
      <polygon className="iso-box-top" points={pts([up(d0), up(d1), up(d2), up(d3)])} />
      <polygon className="iso-box-l" points={pts([d3, d2, up(d2), up(d3)])} />
      <polygon className="iso-box-r" points={pts([d1, d2, up(d2), up(d1)])} />
      {/* scan beam from the phone to the right wall */}
      <polygon className="iso-beam" points={pts([[150, 132], wallR(0.35, 0.78), wallR(0.62, 0.3)])} />
      <g className="iso-phone" transform="translate(150 132) rotate(-18)">
        <rect x={-7} y={-12} width={14} height={24} rx={3} />
        <rect className="iso-phone-screen" x={-5} y={-9.5} width={10} height={17} rx={1.5} />
      </g>
    </svg>
  );
}
