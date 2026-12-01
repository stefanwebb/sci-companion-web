// Geometry for hand-drawn outlines, and the one-point perspective of a Sierra SCI0 background.
// Pure functions: every outline is an array of [column, row] points in picture space (320 x 190, row 0 at the
// top). Art pixels are 1.2 times as tall as wide, so a circle on the monitor is `ry = rx / 1.2` in pixels.
//
// Everything random takes a `seed` and gives the same result every run, so a scene script is reproducible:
// change the seed to get another variation of the same shape.

export const WIDTH = 320;
export const HEIGHT = 190;
/** An art pixel is this much taller than wide (320 x 200 shown on a 4:3 monitor). */
export const PIXEL_ASPECT = 1.2;

/**
 * A small seeded random number generator (mulberry32).
 * @param {number} seed
 * @returns {(() => number) & {range: (a: number, b: number) => number, int: (a: number, b: number) => number, pick: (list: any[]) => any}}
 *   call it for a number in [0, 1); `range(a, b)` gives a float, `int(a, b)` an integer in [a, b], `pick` an element
 */
export function rng(seed = 1) {
  let a = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.range = (lo, hi) => lo + (hi - lo) * next();
  next.int = (lo, hi) => Math.floor(lo + (hi - lo + 1) * next());
  next.pick = (list) => list[Math.floor(next() * list.length)];
  return next;
}

const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/**
 * Makes a ruled outline look hand traced: every edge is cut into pieces about `step` pixels long and each new
 * point is pushed sideways by up to `amp` pixels. The original corners stay where they are.
 * @param {Array<[number, number]>} points
 * @param {{amp?: number, step?: number, seed?: number, closed?: boolean}} [options] `closed` (default true)
 *   also wobbles the edge from the last point back to the first
 */
export function wobble(points, { amp = 1.5, step = 7, seed = 1, closed = true } = {}) {
  const r = rng(seed);
  const out = [];
  const n = points.length;
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = points[i], b = points[(i + 1) % n];
    out.push([a[0], a[1]]);
    const len = dist(a, b);
    const pieces = Math.max(1, Math.round(len / step));
    const nx = -(b[1] - a[1]) / (len || 1), ny = (b[0] - a[0]) / (len || 1);
    for (let k = 1; k < pieces; k++) {
      const t = (k + r.range(-0.25, 0.25)) / pieces;
      const off = r.range(-amp, amp);
      out.push([a[0] + (b[0] - a[0]) * t + nx * off, a[1] + (b[1] - a[1]) * t + ny * off]);
    }
  }
  if (!closed) out.push([...points[n - 1]]);
  return out;
}

/**
 * A jittered line from `a` to `b`: the edge of a path, a shore, a crack. Open (not a polygon).
 * @param {[number, number]} a @param {[number, number]} b
 * @param {{amp?: number, step?: number, seed?: number}} [options]
 */
export function ragged(a, b, { amp = 2, step = 8, seed = 1 } = {}) {
  return wobble([a, b], { amp, step, seed, closed: false });
}

/**
 * A smooth curve through the given points (Catmull-Rom): a winding path, a river bank, a hill, a hanging rope.
 * @param {Array<[number, number]>} points
 * @param {{closed?: boolean, step?: number}} [options] `step`: about how many pixels between the points made (5)
 */
export function curve(points, { closed = false, step = 5 } = {}) {
  const n = points.length;
  if (n < 3) return points.map((q) => [...q]);
  const at = (i) => (closed ? points[((i % n) + n) % n] : points[Math.max(0, Math.min(n - 1, i))]);
  const out = [];
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    const pieces = Math.max(1, Math.round(dist(p1, p2) / step));
    for (let k = 0; k < pieces; k++) {
      const t = k / pieces, t2 = t * t, t3 = t2 * t;
      out.push([0, 1].map((d) => 0.5 * (2 * p1[d] + (-p0[d] + p2[d]) * t + (2 * p0[d] - 5 * p1[d] + 4 * p2[d] - p3[d]) * t2 + (-p0[d] + 3 * p1[d] - 3 * p2[d] + p3[d]) * t3)));
    }
  }
  if (!closed) out.push([...points[n - 1]]);
  return out;
}

/**
 * A band that follows a centre line with a width that can change along it: a path or river that narrows as it
 * goes back. Closed.
 * @param {Array<[number, number]>} centre the middle of the band, near end first
 * @param {number|number[]} width full width in pixels: one number, or [atStart, atEnd]
 */
export function ribbon(centre, width) {
  const n = centre.length, left = [], right = [];
  for (let i = 0; i < n; i++) {
    const a = centre[Math.max(0, i - 1)], b = centre[Math.min(n - 1, i + 1)];
    const len = dist(a, b) || 1, nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
    const w = (Array.isArray(width) ? width[0] + (width[1] - width[0]) * (i / (n - 1)) : width) / 2;
    left.push([centre[i][0] + nx * w, centre[i][1] + ny * w]);
    right.push([centre[i][0] - nx * w, centre[i][1] - ny * w]);
  }
  return [...left, ...right.reverse()];
}

/**
 * Points round an ellipse, clockwise from its right-hand end.
 * @param {number} cx @param {number} cy @param {number} rx @param {number} ry
 * @param {number} [n] number of points (default: enough for a smooth outline)
 */
export function ellipse(cx, cy, rx, ry, n) {
  const count = n ?? Math.max(8, Math.min(48, Math.round((rx + ry) * 0.9)));
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = (i / count) * Math.PI * 2;
    out.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
  }
  return out;
}

/**
 * Part of an ellipse, as an open line: the front of a round wall, the rim of a well or barrel, an arch.
 * Angles are in degrees, clockwise on the screen from the right-hand end (0 right, 90 bottom, 180 left, 270 top).
 * @param {number} cx @param {number} cy @param {number} rx @param {number} ry
 * @param {number} from @param {number} to
 */
export function arc(cx, cy, rx, ry, from, to, n) {
  const count = n ?? Math.max(4, Math.round((Math.abs(to - from) / 360) * Math.max(10, (rx + ry) * 0.9)));
  const out = [];
  for (let i = 0; i <= count; i++) {
    const t = ((from + ((to - from) * i) / count) * Math.PI) / 180;
    out.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
  }
  return out;
}

/**
 * The outline of a round-topped or pointed opening or slab: a door, a window, a niche, a gravestone. Closed.
 * @param {number} x0 @param {number} x1 left and right @param {number} base bottom row
 * @param {number} spring the row where the sides end and the top begins @param {number} apex the top row
 * @param {{pointed?: boolean}} [options] a pointed (Gothic) top instead of a round one
 */
export function arch(x0, x1, base, spring, apex, { pointed = false } = {}) {
  const cx = (x0 + x1) / 2, rx = (x1 - x0) / 2, ry = spring - apex;
  const top = pointed
    ? [...arc(x0 + rx * 2, spring, rx * 2, ry * 1.16, 180, 240).filter(([x]) => x <= cx), [cx, apex], ...arc(x1 - rx * 2, spring, rx * 2, ry * 1.16, 300, 360).filter(([x]) => x >= cx)]
    : arc(cx, spring, rx, ry, 180, 360);
  return [[x0, base], ...top, [x1, base]];
}

/**
 * A tapering spike with uneven sides: a stalagmite (tip above the base), a stalactite or icicle (tip below), a
 * spire, a thorn. Closed.
 * @param {number} x column of the middle of the base @param {number} base row of the base @param {number} tip row of the tip
 * @param {number} halfWidth half the width at the base
 * @param {{lean?: number, seed?: number}} [options] `lean` columns the tip is off centre
 */
export function cone(x, base, tip, halfWidth, { lean = 0, seed = 1 } = {}) {
  const r = rng(seed);
  const side = (sign) => [0.3, 0.6, 0.85].map((f) => [x + sign * halfWidth * (1 - f) * r.range(0.75, 1.15) + lean * f, base + (tip - base) * f]);
  const right = side(1), left = side(-1).reverse();
  return [[x - halfWidth, base], [x + halfWidth, base], ...right, [x + lean + 0.5, tip], [x + lean - 0.5, tip], ...left];
}

/**
 * Leans a shape: every point is moved sideways in proportion to its height above `baseRow`. Crooked gravestones,
 * a wind-bent tree, a tumbledown fence.
 * @param {Array<[number, number]>} points @param {number} baseRow the row that stays put
 * @param {number} k columns of lean per row of height (0.2 is a clear lean; negative leans left)
 */
export function shear(points, baseRow, k) {
  return points.map(([x, y]) => [x + (baseRow - y) * k, y]);
}

/**
 * A lumpy closed outline: a rock, a bush, a crown of leaves, a cloud, a puddle. Never a clean ellipse.
 * @param {number} cx @param {number} cy centre
 * @param {number} rx @param {number} ry half width and half height in pixels
 * @param {{lumps?: number, rough?: number, seed?: number, flatBottom?: number}} [options]
 *   `lumps` bumps round the outline (default 7), `rough` how deep the dips between them are (0 smooth .. 0.5
 *   craggy, default 0.25), `flatBottom` 0..1 squashes the lower half (a cloud, a bush sitting on the ground)
 */
export function blob(cx, cy, rx, ry, { lumps = 7, rough = 0.25, seed = 1, flatBottom = 0 } = {}) {
  const r = rng(seed);
  const radii = Array.from({ length: lumps }, () => 1 - rough * r());
  const phase = r() * Math.PI * 2;
  const perLump = 4;
  const n = lumps * perLump;
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * Math.PI * 2;
    const u = (i / perLump) % lumps;
    const k = Math.floor(u), f = u - k;
    // Each lump bulges between two dips.
    const base = radii[k] * (1 - f) + radii[(k + 1) % lumps] * f;
    const bulge = 1 + rough * 0.6 * Math.sin(f * Math.PI);
    const rad = base * bulge;
    let y = Math.sin(t + phase) * ry * rad;
    if (flatBottom > 0 && y > 0) y *= 1 - flatBottom;
    out.push([cx + Math.cos(t + phase) * rx * rad, cy + y]);
  }
  return out;
}

/**
 * A row of uneven bumps from column `x0` to `x1` along row `y`: the top of a tree line, a hedge, a cloud bank,
 * distant hills (large bumps), surf. Open; add the bottom corners to close it into a polygon, or use
 * `scallopBand` for that.
 * @param {number} x0 @param {number} x1 @param {number} y the row the dips between the bumps touch
 * @param {{bump?: number, height?: number, vary?: number, seed?: number, points?: number}} [options]
 *   `bump` the usual width of a bump in pixels (12), `height` how far a bump rises (6), `vary` 0..1 how unequal
 *   the bumps are (0.5), `points` per bump (4)
 */
export function scallop(x0, x1, y, { bump = 12, height = 6, vary = 0.5, seed = 1, points = 4 } = {}) {
  const r = rng(seed);
  const out = [[x0, y]];
  let x = x0;
  while (x < x1 - 1) {
    const w = Math.min(x1 - x, Math.max(3, bump * (1 + vary * r.range(-0.6, 0.9))));
    const h = height * (1 + vary * r.range(-0.6, 0.8));
    for (let k = 1; k <= points; k++) {
      const f = k / points;
      const lift = Math.sin(f * Math.PI) * h + (k < points ? r.range(-0.6, 0.6) : 0);
      out.push([x + w * f, y - lift + (k === points ? r.range(-1, 1) * vary * 1.5 : 0)]);
    }
    x += w;
  }
  out[out.length - 1] = [x1, out[out.length - 1][1]];
  return out;
}

/**
 * A closed band with a scalloped top edge and a flat (or given) bottom: a tree line, a hedge, a far ridge.
 * @param {number} x0 @param {number} x1 @param {number} top row of the dips of the top edge
 * @param {number} bottom row of the flat bottom edge
 * @param {object} [options] as for `scallop`
 */
export function scallopBand(x0, x1, top, bottom, options = {}) {
  return [...scallop(x0, x1, top, options), [x1, bottom], [x0, bottom]];
}

/**
 * A mountain or hill skyline from `x0` to `x1`: peaks of different heights joined by jagged slopes. Closed
 * down to row `base`.
 * @param {number} x0 @param {number} x1 @param {number} base row of the foot
 * @param {{peaks?: number, height?: number, jag?: number, seed?: number}} [options] `height` of the highest
 *   peak in rows (30), `jag` sideways raggedness of the slopes (1.5)
 */
export function ridge(x0, x1, base, { peaks = 4, height = 30, jag = 1.5, seed = 1 } = {}) {
  const r = rng(seed);
  const pts = [[x0, base - height * r.range(0.2, 0.5)]];
  const span = (x1 - x0) / peaks;
  for (let i = 0; i < peaks; i++) {
    const px = x0 + span * (i + r.range(0.3, 0.7));
    pts.push([px, base - height * r.range(0.55, 1)]);
    if (i < peaks - 1) pts.push([x0 + span * (i + 1) + r.range(-0.15, 0.15) * span, base - height * r.range(0.15, 0.45)]);
  }
  pts.push([x1, base - height * r.range(0.2, 0.5)]);
  return [...wobble(pts, { amp: jag, step: 6, seed: seed + 7, closed: false }), [x1, base], [x0, base]];
}

/**
 * A conifer silhouette: tiers of drooping boughs, wider towards the foot (the fir trees of King's Quest IV).
 * Closed. Draw the trunk separately, under it.
 * @param {number} x column of the tip @param {number} top row of the tip @param {number} bottom row of the lowest boughs
 * @param {number} halfWidth half the width at the foot
 * @param {{tiers?: number, seed?: number}} [options]
 */
export function fir(x, top, bottom, halfWidth, { tiers = 6, seed = 1 } = {}) {
  const r = rng(seed);
  const left = [], right = [];
  for (let i = 1; i <= tiers; i++) {
    const f = i / tiers;
    const y = top + (bottom - top) * f;
    const w = halfWidth * (0.25 + 0.75 * f) * r.range(0.8, 1.1);
    const tuck = w * r.range(0.45, 0.65);
    const droop = (bottom - top) / tiers * 0.35;
    right.push([x + w, y + r.range(-1, 1)], [x + tuck, y - droop]);
    left.push([x - w, y + r.range(-1, 1)], [x - tuck, y - droop]);
  }
  right.pop(); left.pop();
  // Tip, down the right side tier by tier, across the foot, back up the left side.
  const out = [[x, top]];
  for (let i = 0; i < right.length; i += 2) {
    if (i > 0) out.push(right[i - 1]);
    out.push(right[i]);
  }
  for (let i = left.length - 1; i >= 0; i -= 2) {
    out.push(left[i]);
    if (i > 0) out.push(left[i - 1]);
  }
  return out;
}

/**
 * A straight-sided shape whose sides lean: a tree trunk, a post, a chimney. Closed.
 * @param {number} x column of the centre of its foot @param {number} top row @param {number} bottom row
 * @param {number} widthTop @param {number} widthBottom
 * @param {{lean?: number, flare?: number}} [options] `lean` columns the top is shifted; `flare` extra half
 *   width of the root flare on the bottom two rows
 */
export function trunk(x, top, bottom, widthTop, widthBottom, { lean = 0, flare = 0 } = {}) {
  const pts = [
    [x + lean - widthTop / 2, top], [x + lean + widthTop / 2, top],
    [x + widthBottom / 2, bottom - 3], [x + widthBottom / 2 + flare, bottom],
    [x - widthBottom / 2 - flare, bottom], [x - widthBottom / 2, bottom - 3],
  ];
  return pts;
}

/** The outline of a rectangle, corners inclusive. */
export function rect(x0, y0, x1, y1) {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

/** The outline of the whole width of the picture between two rows: the area of a sky, a meadow, a sea. */
export function strip(y0, y1) {
  return [[0, y0], [WIDTH - 1, y0], [WIDTH - 1, y1], [0, y1]];
}

/** Moves every point by (dx, dy). */
export function shift(points, dx, dy) {
  return points.map(([x, y]) => [x + dx, y + dy]);
}

/** Scales points about (cx, cy). */
export function scale(points, sx, sy = sx, cx = 0, cy = 0) {
  return points.map(([x, y]) => [cx + (x - cx) * sx, cy + (y - cy) * sy]);
}

/** Mirrors points left to right about column `cx` (default: the middle of the picture). */
export function mirror(points, cx = (WIDTH - 1) / 2) {
  return points.map(([x, y]) => [2 * cx - x, y]).reverse();
}

/** The bounding box of an outline: {x0, y0, x1, y1}. */
export function bounds(points) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of points) {
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { x0, y0, x1, y1 };
}

/** Whether a point is inside a closed outline (even-odd rule). */
export function inside(points, x, y) {
  let hit = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i], [xj, yj] = points[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

/**
 * Sierra's camera, for placing things in depth: a level camera looking straight ahead, the vanishing point on
 * the horizon row, the ground a plane below the eye. Distances are in person-heights (the player character is 1
 * tall), X to the right of the picture's middle, Y up from the ground, Z away from the camera.
 *
 *   const stage = new Stage({ horizon: 50, hero: 40, feet: 165 });
 *   stage.ground(-2, stage.z(120))    // the point on the ground 2 person-heights left of centre, seen on row 120
 *   stage.size(120)                    // how many rows tall a person standing on row 120 would be drawn
 *
 * @param {{horizon?: number, hero?: number, feet?: number, vx?: number, lens?: number}} [options]
 *   `horizon` the eye-level row (exteriors 25-60, interiors 60-100), `hero` the player character's height in rows
 *   (33-53), `feet` the row where the character is that tall (150-175), `vx` the vanishing point's column (160),
 *   `lens` the focal length in rows (Sierra's is about 200; longer flattens, shorter steepens)
 */
export class Stage {
  constructor({ horizon = 50, hero = 40, feet = 165, vx = 160, lens = 200 } = {}) {
    this.horizon = horizon;
    this.hero = hero;
    this.feet = feet;
    this.vx = vx;
    this.lens = lens;
    /** Height of the eye above the ground, in person-heights (Sierra's is 2 to 3). */
    this.eye = (feet - horizon) / hero;
  }

  /** The vanishing point, [column, row]. */
  get vp() { return [this.vx, this.horizon]; }

  /** Distance from the camera of the ground seen on a row (rows at or above the horizon have none: Infinity). */
  z(row) { return row > this.horizon ? (this.lens * this.eye) / (row - this.horizon) : Infinity; }

  /** The row on which the ground at distance z is seen. */
  row(z) { return this.horizon + (this.lens * this.eye) / z; }

  /** Picture position of the point (X, Y, Z). */
  project(X, Y, Z) {
    return [this.vx + (PIXEL_ASPECT * this.lens * X) / Z, this.horizon - (this.lens * (Y - this.eye)) / Z];
  }

  /** Picture position of the point on the ground at (X, Z). */
  ground(X, Z) { return this.project(X, 0, Z); }

  /** Rows per person-height for something standing on the ground at `row`: a person there is this tall. */
  size(row) { return (this.hero * (row - this.horizon)) / (this.feet - this.horizon); }

  /** Columns per person-height of width at that row. */
  width(row) { return this.size(row) * PIXEL_ASPECT; }

  /** The point a fraction `t` of the way from `point` to the vanishing point (0 stays, 1 arrives). */
  toward(point, t) {
    return [point[0] + (this.vx - point[0]) * t, point[1] + (this.horizon - point[1]) * t];
  }

  /**
   * The point where the line from the vanishing point through `point` reaches a given row or column: where a
   * receding edge (a wall's foot, a path's side, a row of planks) crosses the picture's border.
   * @param {[number, number]} point @param {{row?: number, col?: number}} at
   */
  extend(point, { row, col }) {
    const dx = point[0] - this.vx, dy = point[1] - this.horizon;
    if (row !== undefined) return [this.vx + (dx * (row - this.horizon)) / (dy || 1e-9), row];
    return [col, this.horizon + (dy * (col - this.vx)) / (dx || 1e-9)];
  }

  /**
   * The five surfaces of a one-point room, from its back wall: outlines that run past the picture's border (the
   * canvas clips them). Draw floor, ceiling and side walls first, then the back wall.
   * @param {{left: number, right: number, top: number, bottom: number}} back the back wall's rectangle; `bottom`
   *   is the row where it meets the floor
   * @returns {{back, floor, ceiling, left, right}} five closed outlines
   */
  room({ left, right, top, bottom }) {
    const far = 6;
    const out = (p) => [p[0] + (p[0] - this.vx) * far, p[1] + (p[1] - this.horizon) * far];
    const tl = [left, top], tr = [right, top], bl = [left, bottom], br = [right, bottom];
    return {
      back: [tl, tr, br, bl],
      floor: [bl, br, out(br), out(bl)],
      ceiling: [tl, tr, out(tr), out(tl)],
      left: [tl, bl, out(bl), out(tl)],
      right: [tr, br, out(br), out(tr)],
    };
  }

  /**
   * A box standing on the ground, in the room's perspective: a table, a chest, a crate, a wall, a house. Its
   * front faces the camera; the side that shows is the one towards the vanishing point.
   * @param {{x0: number, x1: number, row: number, depth: number, height: number}} box `x0`, `x1`: columns of the
   *   front's left and right edges; `row`: the row where the front meets the ground; `depth` and `height` in
   *   person-heights
   * @returns {{front, top, side, shadow, farRow, topRow}} closed outlines (`side` is null when the box straddles
   *   the vanishing point's column; `top` is only seen when the box is lower than the eye), a shadow patch along
   *   its foot, the row of its far foot and the row of the front's top edge
   */
  box({ x0, x1, row, depth, height }) {
    const farRow = this.row(this.z(row) + depth);
    const k = this.size(farRow) / this.size(row);
    const fx0 = this.vx + (x0 - this.vx) * k, fx1 = this.vx + (x1 - this.vx) * k;
    const hNear = height * this.size(row), hFar = height * this.size(farRow);
    const topRow = row - hNear, farTop = farRow - hFar;
    const front = [[x0, topRow], [x1, topRow], [x1, row], [x0, row]];
    const top = [[fx0, farTop], [fx1, farTop], [x1, topRow], [x0, topRow]];
    let side = null;
    if (x1 < this.vx) side = [[x1, topRow], [fx1, farTop], [fx1, farRow], [x1, row]];
    else if (x0 > this.vx) side = [[x0, topRow], [fx0, farTop], [fx0, farRow], [x0, row]];
    const shadow = [[x0, row], [x1, row], [x1 + 5, row + 3], [x0 + 3, row + 3]];
    return { front, top, side, shadow, farRow, topRow };
  }

  /** Rows per person-height at distance z: how tall a person there would be drawn in true perspective. */
  sizeAt(z) { return this.lens / z; }

  /**
   * A rectangle on the floor between two distances: a walkway, a rug, a floor panel, a lane. X in
   * person-heights right of centre, Z in person-heights from the camera (`stage.z(row)` gives a row's).
   */
  onFloor(x0, x1, z0, z1) {
    return [this.project(x0, 0, z1), this.project(x1, 0, z1), this.project(x1, 0, z0), this.project(x0, 0, z0)];
  }

  /**
   * A rectangle on a side wall that runs away from the camera at X = `x` (negative: the left wall), between
   * distances z0 and z1 and heights y0 and y1 above the floor: a door, a panel, a window, a rib of a corridor.
   */
  onWall(x, z0, z1, y0, y1) {
    return [this.project(x, y1, z0), this.project(x, y1, z1), this.project(x, y0, z1), this.project(x, y0, z0)];
  }

  /** A rectangle facing the camera at distance z, from x0 to x1 across and y0 to y1 above the floor. */
  facing(x0, x1, y0, y1, z) {
    return [this.project(x0, y1, z), this.project(x1, y1, z), this.project(x1, y0, z), this.project(x0, y0, z)];
  }

  /** A rectangle on a ceiling at height `y`, like `onFloor`. */
  onCeiling(x0, x1, z0, z1, y) {
    return [this.project(x0, y, z0), this.project(x1, y, z0), this.project(x1, y, z1), this.project(x0, y, z1)];
  }

  /**
   * A house with a pitched roof, its front to the camera and its ridge running across: front wall, the gable
   * end that shows (the one towards the vanishing point), and the front slope of the roof.
   * @param {{x0: number, x1: number, row: number, depth: number, wall: number, roof: number, eaves?: number}} house
   *   `x0`, `x1`: columns of the front wall; `row`: where it meets the ground; `depth`, `wall` (height to the
   *   eaves) and `roof` (height of the ridge above the eaves) in person-heights; `eaves`: columns the roof
   *   overhangs the walls (3)
   * @returns {{front, side, roof, ridge, shadow, farRow, eavesRow, ridgeRow}} closed outlines (`side` is null
   *   when the house straddles the vanishing point's column), the ridge as a line of two points, and rows
   */
  house({ x0, x1, row, depth, wall, roof, eaves = 3 }) {
    const z0 = this.z(row), z1 = z0 + depth, zm = z0 + depth / 2;
    const X = (col) => ((col - this.vx) * z0) / (PIXEL_ASPECT * this.lens);
    const a = X(x0), b = X(x1);
    const front = [this.project(a, wall, z0), this.project(b, wall, z0), this.project(b, 0, z0), this.project(a, 0, z0)];
    const ridge = [this.project(a, wall + roof, zm), this.project(b, wall + roof, zm)];
    const roofFront = [[ridge[0][0] - eaves, ridge[0][1]], [ridge[1][0] + eaves, ridge[1][1]], [front[1][0] + eaves, front[1][1] + 1], [front[0][0] - eaves, front[0][1] + 1]];
    let side = null;
    const gable = (x) => [this.project(x, wall, z0), this.project(x, wall + roof, zm), this.project(x, wall, z1), this.project(x, 0, z1), this.project(x, 0, z0)];
    if (x1 < this.vx) side = gable(b); else if (x0 > this.vx) side = gable(a);
    const shadow = [[x0, row], [x1, row], [x1 + 5, row + 3], [x0 + 3, row + 3]];
    return { front, side, roof: roofFront, ridge, shadow, farRow: this.row(z1), eavesRow: front[0][1], ridgeRow: ridge[0][1] };
  }

  /**
   * Lines across a floor that get closer together with distance (plank ends, tile rows): the rows at which
   * equally spaced ground lines are seen, from `nearRow` back to `farRow`.
   * @param {number} nearRow @param {number} farRow @param {number} spacing distance between lines, person-heights
   * @returns {number[]} rows, near to far
   */
  rows(nearRow, farRow, spacing) {
    const out = [];
    const z1 = this.z(farRow);
    for (let z = this.z(nearRow); z <= z1 + 1e-6; z += spacing) out.push(this.row(z));
    return out;
  }
}
