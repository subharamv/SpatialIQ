import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Play } from 'lucide-react';
import { gsap, useGSAP } from '../motion';

// Animated scanning instructions (pure SVG + CSS, no assets).

const dots = (n: number, place: (i: number) => [number, number], color: string, step = 0.12) =>
  Array.from({ length: n }, (_, i) => {
    const [x, y] = place(i);
    return <circle key={i} className="sg-pop" cx={x} cy={y} r={2.2} fill={color} style={{ animationDelay: `${i * step}s` }} />;
  });

const Phone = ({ className, x = 0, y = 0 }: { className?: string; x?: number; y?: number }) => (
  <g className={className} transform={`translate(${x} ${y})`}>
    <rect x={-11} y={-19} width={22} height={38} rx={4} fill="#14141C" stroke="#E8E8EE" strokeWidth={1.5} />
    <rect x={-8} y={-15} width={16} height={28} rx={1.5} fill="#22d3ee" opacity={0.35} />
    <circle cx={0} cy={16} r={1.2} fill="#E8E8EE" />
  </g>
);

const STEPS = [
  {
    title: 'Start with the floor',
    text: 'Stand still, point the phone down at the floor for 2 seconds. Green dots show the floor being found.',
    art: (
      <svg viewBox="0 0 200 130">
        <polygon points="20,110 180,110 150,80 50,80" fill="#1C1C27" stroke="#2E2E3C" />
        {dots(14, (i) => [58 + (i % 7) * 14, 88 + Math.floor(i / 7) * 12], '#22c55e', 0.15)}
        <g className="sg-tilt">
          <Phone x={100} y={40} />
        </g>
        <path className="sg-pulse" d="M100 62 L100 76" stroke="#22d3ee" strokeWidth={2} strokeDasharray="3 3" />
      </svg>
    ),
  },
  {
    title: 'Sweep the walls slowly',
    text: 'Pan left and right across each wall, top to bottom. Blue dots are walls; amber are furniture.',
    art: (
      <svg viewBox="0 0 200 130">
        <rect x={20} y={15} width={160} height={80} fill="#1C1C27" stroke="#2E2E3C" />
        {dots(18, (i) => [32 + (i % 9) * 17, 32 + Math.floor(i / 9) * 30], '#3b82f6', 0.14)}
        <rect x={70} y={68} width={50} height={18} fill="#78350f" opacity={0.6} />
        {dots(4, (i) => [78 + i * 11, 70], '#f59e0b', 0.4)}
        <g className="sg-sweep">
          <Phone x={100} y={112} />
        </g>
      </svg>
    ),
  },
  {
    title: 'Walk at half pace',
    text: 'Hold the phone at chest height and walk slowly (about 0.5 m/s). Turn gently; fast moves blur the depth.',
    art: (
      <svg viewBox="0 0 200 130">
        <line x1={10} y1={112} x2={190} y2={112} stroke="#2E2E3C" />
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <ellipse key={i} className="sg-step" cx={30 + i * 28} cy={i % 2 ? 104 : 116} rx={7} ry={4} fill="#9A9AAB" style={{ animationDelay: `${i * 0.3}s` }} />
        ))}
        <g className="sg-walk">
          <Phone x={40} y={55} />
        </g>
        <text x={150} y={40} fill="#E8E8EE" fontSize={14} fontWeight={600}>0.5 m/s</text>
      </svg>
    ),
  },
  {
    title: 'Keep 0.5 to 3 m away',
    text: 'Depth is most accurate between half a metre and three metres. Too close or too far leaves holes.',
    art: (
      <svg viewBox="0 0 200 130">
        <rect x={170} y={10} width={14} height={110} fill="#1C1C27" stroke="#2E2E3C" />
        <rect x={150} y={10} width={20} height={110} fill="#dc2626" opacity={0.15} />
        <Phone x={50} y={65} />
        <g className="sg-pulse">
          <line x1={66} y1={65} x2={164} y2={65} stroke="#22c55e" strokeWidth={2} markerEnd="url(#sg-a)" markerStart="url(#sg-a)" />
        </g>
        <text x={88} y={56} fill="#E8E8EE" fontSize={12}>0.5 – 3 m</text>
        <defs>
          <marker id="sg-a" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill="#22c55e" />
          </marker>
        </defs>
      </svg>
    ),
  },
  {
    title: 'Cover doorways, end where you started',
    text: 'Walk through every doorway and finish near the start (yellow ring on the mini-map). Closing the loop removes drift.',
    art: (
      <svg viewBox="0 0 200 130">
        <path d="M20 15 H180 V115 H20 Z M100 15 V55 M100 80 V115" fill="none" stroke="#6B6B7E" strokeWidth={4} />
        <path className="sg-draw" d="M45 95 C45 40 80 35 95 67 C110 95 160 100 160 60 C160 30 120 25 108 67 C95 105 50 110 45 95" fill="none" stroke="#E8E8EE" strokeWidth={2.5} strokeDasharray="6 5" />
        <circle cx={45} cy={95} r={7} fill="none" stroke="#fbbf24" strokeWidth={2.5} />
      </svg>
    ),
  },
];

const STEP_MS = 4500;

export function ScanGuide({ onDone, doneLabel = 'Start scanning', compact = false }: { onDone: () => void; doneLabel?: string; compact?: boolean }) {
  const [i, setI] = useState(0);
  const [auto, setAuto] = useState(true);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!auto) return;
    const t = setTimeout(() => setI((x) => (x + 1) % STEPS.length), STEP_MS);
    return () => clearTimeout(t);
  }, [i, auto]);

  // Step transition: illustration settles in, then the text lines; the active dot fills while auto-advancing.
  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const tl = gsap.timeline({ defaults: { ease: 'power3.out' } });
        tl.fromTo('.sg-art', { autoAlpha: 0, scale: 0.96, y: 10 }, { autoAlpha: 1, scale: 1, y: 0, duration: 0.5 })
          .fromTo('.sg-text > *', { autoAlpha: 0, y: 12 }, { autoAlpha: 1, y: 0, duration: 0.45, stagger: 0.06 }, '-=0.3');
        if (auto) gsap.fromTo('.sg-dots .on .fill', { scaleX: 0 }, { scaleX: 1, duration: STEP_MS / 1000, ease: 'none' });
      });
      return () => mm.revert();
    },
    { scope: root, dependencies: [i, auto], revertOnUpdate: true },
  );

  const step = STEPS[i];
  const last = i === STEPS.length - 1;
  return (
    <div className={`scan-guide ${compact ? 'compact' : ''}`} ref={root}>
      <div className="sg-art" key={i}>{step.art}</div>
      <div className="sg-text">
        <small className="sg-step-no mono">Step {i + 1} of {STEPS.length}</small>
        <h2>{step.title}</h2>
        <p>{step.text}</p>
      </div>
      <div className="sg-dots">
        {STEPS.map((_, k) => (
          <button key={k} className={k === i ? 'on' : k < i ? 'past' : ''} aria-label={`Step ${k + 1}`} aria-current={k === i ? 'step' : undefined} onClick={() => { setAuto(false); setI(k); }}>
            <span className="fill" />
          </button>
        ))}
      </div>
      <div className="sg-actions">
        <button className="ghost" onClick={() => { setAuto(false); setI(Math.max(0, i - 1)); }} disabled={i === 0} aria-label="Previous step">
          <ArrowLeft size={18} /> Back
        </button>
        {last ? (
          <button className="primary lg" onClick={onDone}><Play size={17} /> {doneLabel}</button>
        ) : (
          <div className="sg-actions-right">
            <button className="ghost" onClick={onDone}>Skip</button>
            <button className="primary" onClick={() => { setAuto(false); setI(i + 1); }}>Next <ArrowRight size={17} /></button>
          </div>
        )}
      </div>
    </div>
  );
}
