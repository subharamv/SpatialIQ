import { describe, expect, it } from 'vitest';
import { guidance } from './navGuide';

// Map frame: +Y up, heading 0 = facing -z. Looking down from above with -z "up the screen", +x is to the right.
const p = (x: number, z: number) => ({ x, y: 0, z });

describe('guidance', () => {
  it('turns right when the route bends toward +x after walking along -z', () => {
    const g = guidance([p(0, 0), p(0, -10), p(6, -10)], 0);
    expect(g.maneuver).toBe('right');
    expect(g.inMeters).toBeCloseTo(10, 5);
    expect(g.remaining).toBeCloseTo(16, 5);
  });

  it('turns left when the route bends toward -x', () => {
    expect(guidance([p(0, 0), p(0, -10), p(-6, -10)], 0).maneuver).toBe('left');
  });

  it('says bear right for a gentle bend', () => {
    expect(guidance([p(0, 0), p(0, -10), p(4, -16)], 0).maneuver).toBe('slight-right');
  });

  it('says turn around when the route starts behind the user', () => {
    expect(guidance([p(0, 0), p(0, 10), p(5, 10)], 0).maneuver).toBe('around');
  });

  it('heading matters: facing +x, a route going +x then +z is a right turn', () => {
    // heading pi/2 = facing -x (dir = (-sin h, -cos h)); facing +x is -pi/2
    expect(guidance([p(0, 0), p(10, 0), p(10, 6)], -Math.PI / 2).maneuver).toBe('right');
  });

  it('announces the destination on a short straight route', () => {
    const g = guidance([p(0, 0), p(0, -5)], 0);
    expect(g.maneuver).toBe('arrive');
    expect(g.inMeters).toBeCloseTo(5, 5);
  });
});

describe('live direction cue', () => {
  // Route goes straight ahead along -z from the user.
  const route = [p(0, 0), p(0, -10)];

  it('says go straight when facing the route', () => {
    const g = guidance(route, 0);
    expect(g.cue).toBe('ahead');
    expect(Math.abs(g.offDeg!)).toBeLessThan(1);
  });

  it('tells which side to turn: route to the right when facing -x (west)', () => {
    const g = guidance(route, Math.PI / 2); // heading +90 deg = facing -x
    expect(g.cue).toBe('right');
    expect(g.offDeg).toBeCloseTo(90, 0);
  });

  it('says turn around (with the shorter side) when facing away', () => {
    const g = guidance(route, Math.PI - 0.3); // facing +z, slightly turned
    expect(g.cue).toBe('behind-right');
    expect(guidance(route, -(Math.PI - 0.3)).cue).toBe('behind-left');
  });
});

describe('smoothRoute', () => {
  it('bends a right-angle turn into a curve that stays near the corner', async () => {
    const THREE = await import('three');
    const { smoothRoute } = await import('./navGuide');
    const pts = [new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -5), new THREE.Vector3(5, 0, -5)];
    const s = smoothRoute(pts);
    expect(s[0].equals(pts[0])).toBe(true);
    expect(s[s.length - 1].distanceTo(pts[2])).toBeLessThan(1e-6);
    // no sharp corner left: consecutive directions change by less than 20 deg
    for (let i = 2; i < s.length; i++) {
      const a = s[i - 1].clone().sub(s[i - 2]).normalize();
      const b = s[i].clone().sub(s[i - 1]).normalize();
      expect(THREE.MathUtils.radToDeg(a.angleTo(b))).toBeLessThan(20);
    }
    // the curve cuts the corner by at most ~0.15 m (inside the 0.25 m walking margin)
    const cut = Math.min(...s.map((q) => q.distanceTo(pts[1])));
    expect(cut).toBeLessThan(0.16);
  });
});

describe('one instruction at a time', () => {
  it('facing away from the route: a single turn-to-face instruction, never also a turn ahead', async () => {
    const { instruction } = await import('./navGuide');
    const ins = instruction(guidance([p(0, 0), p(0, -10), p(6, -10)], Math.PI)); // facing +z, route goes -z
    expect(ins.kind).toBe('face');
    expect(ins.text).toBe('Turn around');
  });

  it('turned 90 deg from the route: says which way to face it', async () => {
    const { instruction } = await import('./navGuide');
    expect(instruction(guidance([p(0, 0), p(0, -10)], Math.PI / 2)).text).toBe('Turn right'); // facing -x, route -z
    expect(instruction(guidance([p(0, 0), p(0, -10)], -Math.PI / 2)).text).toBe('Turn left');
  });

  it('facing the route: the next real turn with its distance', async () => {
    const { instruction } = await import('./navGuide');
    const ins = instruction(guidance([p(0, 0), p(0, -10), p(6, -10)], 0));
    expect(ins.kind).toBe('turn');
    expect(ins.text).toBe('Turn right');
    expect(ins.meters).toBeCloseTo(10, 0);
  });

  it('a slight misalignment does not trigger turn-to-face', async () => {
    const { instruction } = await import('./navGuide');
    expect(instruction(guidance([p(0, 0), p(0, -20)], 0.4)).kind).toBe('straight'); // ~23 deg off
  });
});
