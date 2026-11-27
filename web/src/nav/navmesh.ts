import { init, importNavMesh, NavMesh, NavMeshQuery } from 'recast-navigation';
import { fileUrl } from '../api';

export type P3 = { x: number; y: number; z: number };

let ready: Promise<void> | null = null;

/** Navmesh built by the server, loaded for routing on the client (PC and phone). */
export class Navigator {
  private constructor(
    private navMesh: NavMesh,
    private query: NavMeshQuery,
  ) {}

  static async load(mapId: string, version?: number, rev?: string | number): Promise<Navigator | null> {
    ready ??= init();
    await ready;
    const r = await fetch(fileUrl(mapId, 'navmesh.bin', version, rev));
    if (!r.ok) return null;
    const { navMesh } = importNavMesh(new Uint8Array(await r.arrayBuffer()));
    if (!navMesh) return null;
    return new Navigator(navMesh, new NavMeshQuery(navMesh));
  }

  /** Nearest walkable point (searching 2 m sideways and 3 m vertically). */
  snap(p: P3): P3 | null {
    const res = this.query.findClosestPoint(p, { halfExtents: { x: 2, y: 3, z: 2 } });
    return res.success ? res.point : null;
  }

  /** Move from `from` towards `to` on the walkable surface: slides along walls and edges, never leaves the
   *  navmesh, follows floor height (ramps, steps). null when `from` is not near walkable floor. */
  step(from: P3, to: P3): P3 | null {
    const start = this.query.findClosestPoint(from, { halfExtents: { x: 0.6, y: 2, z: 0.6 } });
    if (!start.success || !start.polyRef) return null;
    const mv = this.query.moveAlongSurface(start.polyRef, start.point, to);
    if (!mv.success) return null;
    const ref = mv.visited[mv.visited.length - 1] ?? start.polyRef;
    const h = this.query.getPolyHeight(ref, mv.resultPosition);
    return { x: mv.resultPosition.x, y: h.success ? h.height : mv.resultPosition.y, z: mv.resultPosition.z };
  }

  path(from: P3, to: P3): P3[] {
    const a = this.snap(from);
    const b = this.snap(to);
    if (!a || !b) return [];
    const res = this.query.computePath(a, b, { halfExtents: { x: 2, y: 3, z: 2 } });
    return res.success ? res.path : [];
  }

  dispose() {
    this.query.destroy();
    this.navMesh.destroy();
  }
}

export function pathLength(path: P3[]): number {
  let d = 0;
  for (let i = 1; i < path.length; i++) d += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y, path[i].z - path[i - 1].z);
  return d;
}
