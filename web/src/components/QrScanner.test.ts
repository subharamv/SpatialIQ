// @vitest-environment node
import { describe, expect, it } from 'vitest';

(globalThis as { location?: { origin: string } }).location = { origin: 'https://192.168.0.107:8443' };
const { appPathFromQr } = await import('./QrScanner');

describe('appPathFromQr', () => {
  it('opens codes printed with an older server address on this server', () => {
    expect(appPathFromQr('https://192.168.1.102:8443/ar?map=abc&anchor=q1')).toBe('/ar?map=abc&anchor=q1');
  });
  it('ignores other codes', () => {
    expect(appPathFromQr('https://example.com/menu')).toBeNull();
    expect(appPathFromQr('WIFI:S:office;;')).toBeNull();
  });
});
