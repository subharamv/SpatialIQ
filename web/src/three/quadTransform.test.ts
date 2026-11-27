import { describe, expect, it } from 'vitest';
import { applyQuad, quadMatrix3d } from './quadTransform';

describe('quadMatrix3d', () => {
  it('maps the element corners onto a perspective quad', () => {
    const q: [number, number][] = [[100, 80], [420, 120], [400, 330], [110, 300]];
    const css = quadMatrix3d(640, 360, q);
    const corners: [number, number][] = [[0, 0], [640, 0], [640, 360], [0, 360]];
    corners.forEach(([X, Y], i) => {
      const [x, y] = applyQuad(css, X, Y);
      expect(x).toBeCloseTo(q[i][0], 3);
      expect(y).toBeCloseTo(q[i][1], 3);
    });
  });
});
