/** CSS matrix3d that maps a w x h element (transform-origin 0 0) onto a screen quad: top-left, top-right,
 *  bottom-right, bottom-left corners in px. A projective map, so a flat panel seen at an angle lines up exactly. */
export function quadMatrix3d(w: number, h: number, q: [number, number][]): string {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  let a, b, d, e, g, hh;
  if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
    a = x1 - x0; b = x3 - x0; d = y1 - y0; e = y3 - y0; g = 0; hh = 0;
  } else {
    const det = dx1 * dy2 - dx2 * dy1;
    g = (dx3 * dy2 - dx2 * dy3) / det;
    hh = (dx1 * dy3 - dx3 * dy1) / det;
    a = x1 - x0 + g * x1; b = x3 - x0 + hh * x3;
    d = y1 - y0 + g * y1; e = y3 - y0 + hh * y3;
  }
  // unit square (u, v) -> quad; element pixels (X, Y) -> (u, v) = (X / w, Y / h). Column-major.
  const m = [a / w, d / w, 0, g / w, b / h, e / h, 0, hh / h, 0, 0, 1, 0, x0, y0, 0, 1];
  return `matrix3d(${m.map((v) => +v.toPrecision(10)).join(',')})`;
}

/** Apply a quadMatrix3d result to a point (for tests). */
export function applyQuad(css: string, X: number, Y: number): [number, number] {
  const m = css.slice(9, -1).split(',').map(Number);
  const x = m[0] * X + m[4] * Y + m[12];
  const y = m[1] * X + m[5] * Y + m[13];
  const w = m[3] * X + m[7] * Y + m[15];
  return [x / w, y / w];
}
