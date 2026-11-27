import { useEffect, useRef } from 'react';
import { fileUrl, type FloorPlan, type Poi } from '../api';
import type { P3 } from '../nav/navmesh';
import { CATEGORY_COLORS } from '../three/common';

interface Props {
  mapId: string;
  plan: FloorPlan;
  pois: Poi[];
  you?: P3 | null;
  youHeading?: number | null;
  route?: P3[];
  selected?: string | null;
  onSelect?: (poi: Poi) => void;
  /** Tap anywhere: map-frame position of the tap (used to set "I am here"). */
  onPick?: (p: { x: number; z: number }) => void;
  /** Optional second marker: where the user says they are facing. */
  facing?: { x: number; z: number } | null;
}

/** Top-down floor plan with POIs, "you are here" and a route. Used where WebXR AR is unavailable (iPhone). */
export function FloorPlan2D({ mapId, plan, pois, you, youHeading, route, selected, onSelect, onPick, facing }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const img = useRef<HTMLImageElement | null>(null);

  const toPx = (p: { x: number; z: number }) => ({ x: (p.x - plan.min_x) / plan.resolution, y: (p.z - plan.min_z) / plan.resolution });

  const draw = () => {
    const c = canvas.current;
    if (!c || !img.current) return;
    c.width = plan.width;
    c.height = plan.height;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(img.current, 0, 0);
    const r = Math.max(6, plan.width / 120);
    if (route && route.length > 1) {
      ctx.strokeStyle = '#06b6d4';
      ctx.lineWidth = r * 0.8;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      route.forEach((p, i) => {
        const q = toPx(p);
        if (i === 0) ctx.moveTo(q.x, q.y);
        else ctx.lineTo(q.x, q.y);
      });
      ctx.stroke();
    }
    ctx.font = `600 ${r * 2.2}px 'Geist Variable', system-ui, sans-serif`;
    pois
      .filter((p) => Math.abs(p.y - plan.y) < 2.2)
      .forEach((p) => {
        const q = toPx(p);
        ctx.fillStyle = CATEGORY_COLORS[p.category] ?? '#64748b';
        ctx.beginPath();
        ctx.arc(q.x, q.y, p.id === selected ? r * 1.5 : r, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#0E0E11';
        ctx.fillText(p.name, q.x + r * 1.6, q.y + r * 0.7);
      });
    if (you) {
      const q = toPx(you);
      ctx.fillStyle = 'rgba(255,91,31,0.22)';
      ctx.beginPath();
      ctx.arc(q.x, q.y, r * 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#FF5B1F';
      ctx.beginPath();
      ctx.arc(q.x, q.y, r * 1.3, 0, Math.PI * 2);
      ctx.fill();
      if (facing) {
        const f = toPx(facing);
        ctx.strokeStyle = "#FF5B1F";
        ctx.lineWidth = r * 0.6;
        ctx.setLineDash([r, r * 0.8]);
        ctx.beginPath();
        ctx.moveTo(q.x, q.y);
        ctx.lineTo(f.x, f.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (youHeading != null) {
        ctx.strokeStyle = '#FF5B1F';
        ctx.lineWidth = r * 0.6;
        ctx.beginPath();
        ctx.moveTo(q.x, q.y);
        ctx.lineTo(q.x - Math.sin(youHeading) * r * 4, q.y - Math.cos(youHeading) * r * 4);
        ctx.stroke();
      }
    }
  };

  useEffect(() => {
    const i = new Image();
    i.onload = () => {
      img.current = i;
      draw();
    };
    i.src = fileUrl(mapId, plan.file);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapId, plan.file]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(draw, [pois, you, youHeading, route, selected, facing]);

  const click = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if ((!onSelect && !onPick) || !canvas.current) return;
    const rect = canvas.current.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * plan.width;
    const py = ((e.clientY - rect.top) / rect.height) * plan.height;
    if (onPick) {
      onPick({ x: plan.min_x + px * plan.resolution, z: plan.min_z + py * plan.resolution });
      return;
    }
    if (!onSelect) return;
    let best: Poi | null = null;
    let bestD = Infinity;
    pois.forEach((p) => {
      const q = toPx(p);
      const d = Math.hypot(q.x - px, q.y - py);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    });
    if (best && bestD < plan.width / 15) onSelect(best);
  };

  return <canvas ref={canvas} className="floorplan" onClick={click} />;
}
