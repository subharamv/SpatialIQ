import { describe, expect, it } from 'vitest';
import type { Poi, Route } from '../api';
import type { Navigator, P3 } from './navmesh';
import { nearestOnPolyline, planRoute, routesTo } from './routing';

const poi = (id: string, x: number, z: number): Poi => ({ id, x, y: 0, z } as Poi);
const route = (from: string, to: string, pts: [number, number][], twoWay = true): Route => ({
  id: `${from}-${to}`, map_id: 'm', name: '', from_poi: from, to_poi: to, two_way: twoWay,
  points: pts.map(([x, z]) => [x, 0, z] as [number, number, number]),
});
/** Navmesh stand-in: straight lines everywhere. */
const straight = { path: (a: P3, b: P3) => [a, b] } as unknown as Navigator;

describe('routing', () => {
  it('projects onto the nearest segment', () => {
    const n = nearestOnPolyline([{ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }], { x: 4, y: 0, z: 2 });
    expect(n?.seg).toBe(0);
    expect(n?.point.x).toBeCloseTo(4);
    expect(n?.dist).toBeCloseTo(2);
  });

  it('ignores routes on another floor', () => {
    expect(nearestOnPolyline([{ x: 0, y: 4, z: 0 }, { x: 10, y: 4, z: 0 }], { x: 4, y: 0, z: 0 })).toBeNull();
  });

  it('orients two-way routes to end at the destination', () => {
    const r = [route('a', 'b', [[0, 0], [5, 0], [5, 5]])];
    expect(routesTo(r, 'a')[0][2]).toEqual({ x: 0, y: 0, z: 0 });
    expect(routesTo([route('a', 'b', [[0, 0], [5, 5]], false)], 'a')).toEqual([]);
  });

  it('walks to the saved route, then follows it to the destination', () => {
    const r = [route('a', 'b', [[0, 0], [5, 0], [5, 5], [10, 5]])];
    const path = planRoute(straight, { x: 3, y: 0, z: -1 }, poi('b', 10, 5), r);
    expect(path[0]).toEqual({ x: 3, y: 0, z: -1 }); // from the user
    expect(path[2]).toEqual({ x: 5, y: 0, z: 0 }); // joins at (3, 0) then follows the route's corners
    expect(path[path.length - 1]).toEqual({ x: 10, y: 0, z: 5 });
  });

  it('falls back to the automatic path when the saved route is a huge detour', () => {
    const r = [route('a', 'b', [[0, 0], [0, 60], [60, 60], [1, 0]])];
    const path = planRoute(straight, { x: 0, y: 0, z: 0 }, poi('b', 1, 0), r);
    expect(path).toHaveLength(2);
  });
});
