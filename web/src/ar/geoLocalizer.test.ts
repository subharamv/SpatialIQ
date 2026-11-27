import { describe, expect, it } from 'vitest';
import { confirmedPoints } from './geoLocalizer';

const f = (...pts: number[][]) => new Float32Array(pts.flat());

describe('confirmedPoints', () => {
  it('keeps cells seen in two frames and drops one-off points', () => {
    const wall = [[1.01, 1.02, 2.01], [1.51, 1.02, 2.01]];
    const a = f(...wall, [3.3, 0.2, 0.7]); // stray reading only in this frame
    const b = f(...wall.map(([x, y, z]) => [x + 0.005, y, z]));
    const out = confirmedPoints([a, b], 2, 1000);
    expect(out.length / 3).toBe(2);
  });

  it('counts a cell once per frame, and accepts everything while there is a single frame', () => {
    const dense = f([0.01, 0, 0], [0.02, 0, 0], [0.03, 0, 0]); // one cell, one frame
    expect(confirmedPoints([dense, f([5, 5, 5])], 2, 100).length).toBe(0);
    expect(confirmedPoints([dense], 2, 100).length / 3).toBe(1);
  });
});
