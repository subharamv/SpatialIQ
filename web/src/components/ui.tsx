import type { ReactNode } from 'react';
import { ArrowUpDown, Box, Camera, CircleDot, DoorOpen, Info, LogOut, Package, ScanLine, Smartphone, Sparkles, Toilet, TrendingUp, type LucideIcon } from 'lucide-react';
import { useHealth } from '../hooks/useHealth';

/** SpatialIQ mark: a scan bracket around an isometric cube. */
export function Logo({ size = 34 }: { size?: number }) {
  return (
    <svg className="logo-mark" width={size} height={size} viewBox="0 0 40 40" aria-hidden="true">
      <rect width="40" height="40" rx="11" fill="#FF5B1F" />
      <path d="M9 14V10.5A1.5 1.5 0 0 1 10.5 9H14M26 9h3.5A1.5 1.5 0 0 1 31 10.5V14M31 26v3.5a1.5 1.5 0 0 1-1.5 1.5H26M14 31h-3.5A1.5 1.5 0 0 1 9 29.5V26" stroke="#fff" strokeWidth="2.2" fill="none" strokeLinecap="round" />
      <path d="M20 13.5 26 17v6.5L20 27l-6-3.5V17z" fill="#fff" fillOpacity=".95" />
      <path d="M20 20.5 26 17M20 20.5 14 17M20 20.5V27" stroke="#FF5B1F" strokeWidth="1.4" fill="none" strokeLinejoin="round" />
    </svg>
  );
}

const STATUS_LABEL: Record<string, string> = {
  ready: 'Ready',
  processing: 'Processing',
  uploaded: 'Queued',
  failed: 'Failed',
  queued: 'Queued',
  running: 'Processing',
  done: 'Ready',
  active: 'Active',
};

export function StatusPill({ status, label }: { status: string; label?: string }) {
  return (
    <span className={`pill pill-${status}`}>
      <span className="pill-dot" />
      {label ?? STATUS_LABEL[status] ?? status}
    </span>
  );
}

/** Live server health from /api/health (shared by the shell). */
export function LiveStatus({ dark = false }: { dark?: boolean }) {
  const h = useHealth();
  const text = h.state === 'checking' ? 'Connecting…' : h.state === 'online' ? 'Live' : 'Server unreachable';
  return (
    <span className={`live-pill ${h.state} ${dark ? 'dark' : ''}`} role="status">
      <span className="led" />
      <b>{text}</b>
      {h.state === 'online' && <span className="live-sep">MultiSet VPS {h.multiset ? 'on' : 'off'}</span>}
    </span>
  );
}

export function PageHeader({ eyebrow, title, subtitle, children }: { eyebrow?: ReactNode; title: ReactNode; subtitle?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-head" data-enter>
      <div className="page-head-text">
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
        <h1>{title}</h1>
        {subtitle && <p className="subtitle">{subtitle}</p>}
      </div>
      {children && <div className="page-head-tools">{children}</div>}
    </header>
  );
}

export const SOURCE_META: Record<string, { label: string; short: string; icon: LucideIcon }> = {
  mesh: { label: 'Mesh', short: 'GLB, glTF, USDZ, OBJ+MTL zip, PLY, FBX', icon: Box },
  e57: { label: 'E57 scan', short: '.e57 or a .zip with it', icon: ScanLine },
  pointcloud: { label: 'Point cloud', short: 'PCD, PLY points, XYZ, PTS', icon: Sparkles },
  video360: { label: '360° video', short: 'Equirectangular MP4', icon: Camera },
  capture: { label: 'Phone scan', short: 'Recorded in the SpatialIQ app', icon: Smartphone },
};

export function sourceMeta(type: string) {
  return SOURCE_META[type] ?? { label: type, short: '', icon: Box };
}

/** Server timestamps are naive UTC (no zone suffix). */
export function parseTs(iso: string) {
  return new Date(/([zZ]|[+-]\d\d:?\d\d)$/.test(iso) ? iso : iso + 'Z');
}

export function relTime(iso: string) {
  const d = parseTs(iso).getTime();
  if (!Number.isFinite(d)) return '';
  const s = Math.round((Date.now() - d) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.round(h / 24);
  if (days < 30) return `${days} d ago`;
  return parseTs(iso).toLocaleDateString();
}

/** Tiny bar sparkline; the last bar is highlighted. */
export function MicroBars({ values: raw, tone = 'accent', slots = 10 }: { values: number[]; tone?: 'accent' | 'ink' | 'cyan'; slots?: number }) {
  const values = raw.length < slots ? [...Array(slots - raw.length).fill(0), ...raw] : raw;
  const max = Math.max(1, ...values);
  const n = Math.max(values.length, 1);
  const w = 100 / n;
  return (
    <svg className={`microbars ${tone}`} viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      {values.map((v, i) => {
        const h = Math.max(2.5, (v / max) * 28);
        return <rect key={i} x={i * w + w * 0.18} y={30 - h} width={w * 0.64} height={h} rx={1.6} className={i === values.length - 1 ? 'hi' : ''} />;
      })}
    </svg>
  );
}

export function initials(label: string) {
  const parts = label.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? parts[0]?.[1] ?? '')).toUpperCase();
}

const CATEGORY_ICONS: Record<string, LucideIcon> = {
  room: DoorOpen,
  object: Package,
  exit: LogOut,
  stairs: TrendingUp,
  lift: ArrowUpDown,
  toilet: Toilet,
  info: Info,
  other: CircleDot,
};

/** Category colour chip with icon (colours match the 3D markers). */
export function CategoryChip({ category, color }: { category: string; color: string }) {
  const Icon = CATEGORY_ICONS[category] ?? CircleDot;
  return (
    <span className="cat-chip" style={{ ['--c' as string]: color }} aria-hidden="true">
      <Icon size={15} strokeWidth={2} />
    </span>
  );
}
