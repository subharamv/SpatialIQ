import { describe, expect, it } from 'vitest';
import { chooseProfile } from './scanProfile';

const flagship = { memoryGb: 8, cores: 8, freeStorageMb: 40_000 };
const midrange = { memoryGb: 4, cores: 8, freeStorageMb: 20_000 };
const budget = { memoryGb: 2, cores: 4, freeStorageMb: 3_000 };
const almostFull = { memoryGb: 8, cores: 8, freeStorageMb: 300 };

describe('scan profiles', () => {
  it('max quality uses the biggest, least compressed photos on any phone', () => {
    for (const d of [flagship, budget]) {
      const p = chooseProfile('max', d);
      expect(p.photoMaxSide).toBe(1920);
      expect(p.jpegQuality).toBeGreaterThanOrEqual(0.95);
    }
  });

  it('balanced follows the device: flagship > mid-range > budget', () => {
    const [hi, mid, lo] = [flagship, midrange, budget].map((d) => chooseProfile('balanced', d));
    expect(hi.tier).toBe('high');
    expect(mid.tier).toBe('medium');
    expect(lo.tier).toBe('low');
    expect(hi.photoMaxSide).toBeGreaterThan(mid.photoMaxSide);
    expect(mid.photoMaxSide).toBeGreaterThan(lo.photoMaxSide);
    expect(lo.intervalMs).toBeGreaterThan(hi.intervalMs); // slower capture on weak phones
  });

  it('a nearly full phone is treated as low-end in balanced mode', () => {
    expect(chooseProfile('balanced', almostFull).tier).toBe('low');
  });

  it('sizes the frame limit to memory: less RAM, fewer frames, and max quality allows fewer frames', () => {
    expect(chooseProfile('balanced', flagship).maxFrames).toBeGreaterThan(chooseProfile('balanced', budget).maxFrames);
    expect(chooseProfile('max', flagship).maxFrames).toBeLessThan(chooseProfile('balanced', flagship).maxFrames);
    for (const d of [flagship, midrange, budget]) {
      const p = chooseProfile('max', d);
      expect(p.maxFrames).toBeGreaterThanOrEqual(200);
      expect((p.maxFrames * p.frameKb) / 1024).toBeLessThanOrEqual(720); // recording fits the memory budget
    }
  });

  it('unknown device values fall back to mid-range', () => {
    expect(chooseProfile('balanced', { memoryGb: null, cores: null, freeStorageMb: null }).tier).toBe('medium');
  });
});
