import type { Poi, Route } from '../api';
import { pathLength, type Navigator, type P3 } from './navmesh';

/** A saved route counts unless it is a big detour compared with the automatic path. */
const MAX_DETOUR = 1.5;
const DETOUR_SLACK_M = 10;

const toP3 = ([x, y, z]: [number, number, number]): P3 => ({ x, y, z });

/** Closest point (horizontally, same storey) on a polyline. */
export function nearestOnPolyline(pts: P3[], q: P3): { seg: number; point: P3; dist: number } | null {
  let best: { seg: number; point: P3; dist: number } | null = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz;
    const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.z - a.z) * dz) / len2)) : 0;
    const p = { x: a.x + dx * t, y: a.y + (b.y - a.y) * t, z: a.z + dz * t };
    if (Math.abs(p.y - q.y) > 1.5) continue; // another floor
    const d = Math.hypot(p.x - q.x, p.z - q.z);
    if (!best || d < best.dist) best = { seg: i, point: p, dist: d };
  }
  return best;
}

/** Drop consecutive points closer than 1 cm (the join point appears at the end of the lead-in and the start of the route). */
function dedupe(path: P3[]): P3[] {
  return path.filter((p, i) => i === 0 || Math.hypot(p.x - path[i - 1].x, p.y - path[i - 1].y, p.z - path[i - 1].z) > 0.01);
}

/** Routes that end at `destId`, oriented so they finish there. */
export function routesTo(routes: Route[], destId: string): P3[][] {
  return routes
    .filter((r) => r.to_poi === destId || (r.two_way && r.from_poi === destId))
    .map((r) => (r.to_poi === destId ? r.points : [...r.points].reverse()).map(toP3));
}

/** Walking path from `from` to `dest`: follows a saved route to `dest` when there is one (walking the
 *  navmesh to the nearest point on it first), otherwise the automatic navmesh path. */
export function planRoute(nav: Navigator | null, from: P3, dest: Poi, routes: Route[]): P3[] {
  const target: P3 = { x: dest.x, y: dest.y, z: dest.z };
  const auto = nav ? nav.path(from, target) : [];
  const autoLen = auto.length ? pathLength(auto) : Infinity;
  let best: { path: P3[]; len: number } | null = null;
  for (const pts of routesTo(routes, dest.id)) {
    if (pts.length < 2) continue;
    const join = nearestOnPolyline(pts, from);
    if (!join) continue;
    const lead = join.dist < 0.3 ? [from] : nav ? nav.path(from, join.point) : [];
    if (!lead.length && join.dist > 1.5) continue; // cannot walk to the route
    const tail = [join.point, ...pts.slice(join.seg + 1)];
    const path = dedupe([...(lead.length ? lead : [from]), ...tail]);
    const len = pathLength(path);
    if (len > autoLen * MAX_DETOUR + DETOUR_SLACK_M) continue;
    if (!best || len < best.len) best = { path, len };
  }
  return best ? best.path : auto;
}
