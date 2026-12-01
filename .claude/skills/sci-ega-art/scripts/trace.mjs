// Turns finished screens into SCI0 pic commands: the part of the kit that knows how Sierra's interpreter draws.
//
// A pic is a list of lines, flood fills and pen marks. Two rules of the interpreter shape everything here:
//
//   * A fill only spreads over pixels that still show white on the visual screen (or 0 on the priority and
//     control screens), and stops at anything else. So a picture cannot be painted back to front with fills:
//     every area is bounded first, then filled once.
//   * A pixel of a dither pair that shows white (the white half of yellow/white, say) counts as blank: a fill
//     passes through it and paints it. So a line in such a pair does not hold a fill in.
//
// traceScreen() takes the picture you want and returns, region by region, the fewest lines that hold each fill
// in and the points to fill from. The canvas (egakit.mjs) checks the result against the app's own pic renderer.

/**
 * The pixels the interpreter's line routine plots from (x0, y0) to (x1, y1), in order (ditherLine in
 * src/lib/resources/pic-render.js). It is not symmetric: a line drawn the other way can differ by a pixel.
 * @returns {number[]} x0, y0, x1, y1, ... flattened
 */
export function linePixels(x0, y0, x1, y1) {
  const out = [];
  let x = x0, y = y0;
  const dx = Math.abs(x1 - x), dy = Math.abs(y1 - y);
  if (dx > dy) {
    const xMod = x1 < x ? -1 : 1, yMod = y1 < y ? -1 : 1;
    const incrNE = dx << 1, incrE = -(dy << 1);
    let d = dx - 1;
    while (x !== x1) {
      out.push(x, y);
      x += xMod;
      if ((d += incrE) < 0) { d += incrNE; y += yMod; }
    }
  } else {
    const yMod = y1 < y ? -1 : 1, xMod = x1 < x ? -1 : 1;
    const incrNE = dy << 1, incrE = -(dx << 1);
    let d = dy - 1;
    while (y !== y1) {
      out.push(x, y);
      y += yMod;
      if ((d += incrE) < 0) { d += incrNE; x += xMod; }
    }
  }
  out.push(x, y);
  return out;
}

/**
 * Cuts a chain of touching pixels into the longest lines the interpreter draws exactly along it.
 * @param {number[]} chain pixel indices (y * width + x), each one touching the next
 * @param {number} width
 * @returns {number[]} indices into `chain` of the polyline's vertices (first is 0, last is chain.length - 1)
 */
function fitChain(chain, width) {
  const n = chain.length;
  const vertices = [0];
  let i = 0;
  while (i < n - 1) {
    const x0 = chain[i] % width, y0 = (chain[i] / width) | 0;
    let best = i + 1, misses = 0;
    for (let j = i + 2; j < n && misses < 10; j++) {
      const x1 = chain[j] % width, y1 = (chain[j] / width) | 0;
      // A line has max(dx, dy) + 1 pixels; the chain can only match if it is that long.
      if (Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) !== j - i) { misses++; continue; }
      const px = linePixels(x0, y0, x1, y1);
      let ok = true;
      for (let k = 1; k < j - i; k++) {
        if (px[k * 2 + 1] * width + px[k * 2] !== chain[i + k]) { ok = false; break; }
      }
      if (ok) { best = j; misses = 0; } else misses++;
    }
    vertices.push(best);
    i = best;
  }
  return vertices;
}

/**
 * Covers a set of pixels with polylines (each a list of [x, y] vertices), following the pixels so that the
 * interpreter's lines draw exactly that set. A lone pixel becomes a one-point polyline.
 * @param {number[]} pixels indices (y * width + x)
 * @param {number} width @param {number} height
 * @param {Uint8Array} mark scratch buffer, width * height, all zero; left all zero
 */
export function pixelsToPolylines(pixels, width, height, mark) {
  for (const p of pixels) mark[p] = 1;
  const neighbours = (p) => {
    const x = p % width, y = (p / width) | 0;
    const list = [];
    // 4-neighbours first: a chain that takes every corner pixel leaves fewer stragglers.
    if (x > 0) list.push(p - 1);
    if (x < width - 1) list.push(p + 1);
    if (y > 0) list.push(p - width);
    if (y < height - 1) list.push(p + width);
    if (x > 0 && y > 0) list.push(p - width - 1);
    if (x < width - 1 && y > 0) list.push(p - width + 1);
    if (x > 0 && y < height - 1) list.push(p + width - 1);
    if (x < width - 1 && y < height - 1) list.push(p + width + 1);
    return list;
  };
  const degree = (p) => { let d = 0; for (const q of neighbours(p)) if (mark[q] === 1) d++; return d; };
  const walk = (start) => {
    const chain = [start];
    mark[start] = 2;
    let cur = start, dir = 0;
    for (;;) {
      let next = -1;
      if (dir && mark[cur + dir] === 1 && Math.abs(((cur + dir) % width) - (cur % width)) <= 1) next = cur + dir;
      if (next < 0) for (const q of neighbours(cur)) if (mark[q] === 1) { next = q; break; }
      if (next < 0) break;
      dir = next - cur;
      mark[next] = 2;
      chain.push(next);
      cur = next;
    }
    return chain;
  };
  const chains = [];
  // Start at loose ends, so an open curve is walked end to end rather than from its middle outwards.
  for (const p of pixels) if (mark[p] === 1 && degree(p) <= 1) chains.push(walk(p));
  for (const p of pixels) if (mark[p] === 1) chains.push(walk(p));
  for (const p of pixels) mark[p] = 0;

  const polylines = [];
  for (const chain of chains) {
    let pick = chain, vertices = fitChain(chain, width);
    if (chain.length > 2) {
      // The line routine is not symmetric, so the other direction may need fewer lines.
      const reversed = chain.slice().reverse();
      const v2 = fitChain(reversed, width);
      if (v2.length < vertices.length) { pick = reversed; vertices = v2; }
    }
    polylines.push(vertices.map((v) => [pick[v] % width, (pick[v] / width) | 0]));
  }
  return polylines;
}

/**
 * Covers a set of pixels with horizontal and vertical lines: for painting over what is already drawn, where
 * a fill cannot be used.
 * @param {Iterable<number>} pixels indices
 * @returns {Array<[number, number, number, number]>} lines as [x0, y0, x1, y1]
 */
export function pixelsToRuns(pixels, width, height, mark) {
  const list = [...pixels];
  for (const p of list) mark[p] = 1;
  const lines = [];
  const runH = (p) => { let a = p, b = p; const y = (p / width) | 0; while (a % width > 0 && mark[a - 1]) a--; while (b % width < width - 1 && mark[b + 1]) b++; return [a, b, y]; };
  const runV = (p) => { let a = p, b = p; while (a >= width && mark[a - width]) a -= width; while (b + width < width * height && mark[b + width]) b += width; return [a, b]; };
  // A pixel belongs to a vertical line when its column run is clearly the longer one.
  for (const p of list) {
    if (mark[p] !== 1) continue;
    const [ha, hb] = runH(p);
    const [va, vb] = runV(p);
    if ((vb - va) / width > (hb - ha) * 2 + 2) {
      lines.push([va % width, (va / width) | 0, vb % width, (vb / width) | 0]);
      for (let q = va; q <= vb; q += width) mark[q] = 2;
    }
  }
  for (const p of list) {
    if (mark[p] !== 1) continue;
    // Extend over pixels already covered by a vertical line too: longer lines, fewer of them.
    let a = p, b = p;
    while (a % width > 0 && mark[a - 1]) a--;
    while (b % width < width - 1 && mark[b + 1]) b++;
    const y = (p / width) | 0;
    lines.push([a % width, y, b % width, y]);
    for (let q = a; q <= b; q++) if (mark[q] === 1) mark[q] = 3;
  }
  for (const p of list) mark[p] = 0;
  return lines;
}

/**
 * Plans how to draw one screen from blank.
 *
 * @param {Uint8Array} target the value of every pixel (a colour unit for the visual screen, 0-15 otherwise)
 * @param {number} width @param {number} height
 * @param {object} rules
 * @param {number} rules.blank the value of an untouched pixel (0xff visual, 0 priority and control)
 * @param {(value: number, x: number, y: number) => boolean} rules.open whether a pixel painted with `value`
 *   still lets a fill through (it shows white, or is 0)
 * @returns {Array<{value: number, area: number, polylines: Array<Array<[number, number]>>, dots: Array<[number, number]>, seeds: Array<[number, number]>}>}
 *   steps in drawing order: draw the polylines and the single pixels (`dots`), then fill from each seed
 */
export function traceScreen(target, width, height, { blank, open }) {
  const n = width * height;
  const label = new Int32Array(n).fill(-1);
  const regions = [];
  const stack = [];
  for (let s = 0; s < n; s++) {
    if (label[s] >= 0 || target[s] === blank) continue;
    const value = target[s], id = regions.length, pixels = [];
    label[s] = id;
    stack.push(s);
    while (stack.length) {
      const p = stack.pop();
      pixels.push(p);
      const x = p % width;
      if (x > 0 && label[p - 1] < 0 && target[p - 1] === value) { label[p - 1] = id; stack.push(p - 1); }
      if (x < width - 1 && label[p + 1] < 0 && target[p + 1] === value) { label[p + 1] = id; stack.push(p + 1); }
      if (p >= width && label[p - width] < 0 && target[p - width] === value) { label[p - width] = id; stack.push(p - width); }
      if (p + width < n && label[p + width] < 0 && target[p + width] === value) { label[p + width] = id; stack.push(p + width); }
    }
    regions.push({ id, value, pixels, core: 0 });
  }
  // Pixels with all four neighbours in the same region: a region without any is pure linework.
  for (const r of regions) {
    for (const p of r.pixels) {
      const x = p % width;
      if ((x === 0 || label[p - 1] === r.id) && (x === width - 1 || label[p + 1] === r.id)
        && (p < width || label[p - width] === r.id) && (p + width >= n || label[p + width] === r.id)) r.core++;
    }
  }
  const painted = new Uint8Array(n);
  const inB = new Uint8Array(n);
  const mark = new Uint8Array(n);
  const seen = new Uint8Array(n);
  const isOpen = (q) => !painted[q] || open(target[q], q % width, (q / width) | 0);
  const result = [];
  const split = (polylines) => {
    const lines = [], dots = [];
    for (const l of polylines) (l.length === 1 ? dots : lines).push(l.length === 1 ? l[0] : l);
    return { polylines: lines, dots };
  };

  // Linework first: it has to be drawn pixel by pixel anyway, and then holds in the fills on both sides of it.
  // All the linework of one value is chained together, so a diagonal line (whose pixels only touch at their
  // corners, and so count as separate regions) is still one stroke.
  const thin = new Map();
  for (const r of regions) {
    if (r.core !== 0) continue;
    if (!thin.has(r.value)) thin.set(r.value, []);
    const list = thin.get(r.value);
    for (const p of r.pixels) list.push(p);
  }
  for (const [value, pixels] of [...thin].sort((a, b) => b[1].length - a[1].length)) {
    result.push({ value, area: pixels.length, ...split(pixelsToPolylines(pixels, width, height, mark)), seeds: [] });
    for (const p of pixels) painted[p] = 1;
  }

  // Then the areas, largest first: by the time the small ones come, most need nothing but a fill.
  const TINY = 2;
  for (const r of regions.filter((x) => x.core !== 0).sort((a, b) => b.pixels.length - a.pixels.length)) {
    const { id, value } = r;
    const B = [];
    const add = (p) => { if (!inB[p]) { inB[p] = 1; B.push(p); } };
    // The barrier: pixels of this region next to anything a fill could escape into.
    for (const p of r.pixels) {
      const x = p % width;
      let leak = false;
      if (x > 0 && label[p - 1] !== id && isOpen(p - 1)) leak = true;
      else if (x < width - 1 && label[p + 1] !== id && isOpen(p + 1)) leak = true;
      else if (p >= width && label[p - width] !== id && isOpen(p - width)) leak = true;
      else if (p + width < n && label[p + width] !== id && isOpen(p + width)) leak = true;
      if (!leak) continue;
      add(p);
      if (open(value, x, (p / width) | 0)) {
        // This barrier pixel shows white and holds nothing in: seal it off from the inside as well.
        if (x > 0 && label[p - 1] === id) add(p - 1);
        if (x < width - 1 && label[p + 1] === id) add(p + 1);
        if (p >= width && label[p - width] === id) add(p - width);
        if (p + width < n && label[p + width] === id) add(p + width);
      }
    }
    // What is left inside is filled, one fill per connected piece; crumbs are cheaper as line pixels.
    const seeds = [];
    for (const s of r.pixels) {
      if (inB[s] || seen[s]) continue;
      const piece = [s];
      seen[s] = 1;
      for (let k = 0; k < piece.length; k++) {
        const p = piece[k], x = p % width;
        if (x > 0 && label[p - 1] === id && !inB[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; piece.push(p - 1); }
        if (x < width - 1 && label[p + 1] === id && !inB[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; piece.push(p + 1); }
        if (p >= width && label[p - width] === id && !inB[p - width] && !seen[p - width]) { seen[p - width] = 1; piece.push(p - width); }
        if (p + width < n && label[p + width] === id && !inB[p + width] && !seen[p + width]) { seen[p + width] = 1; piece.push(p + width); }
      }
      if (piece.length <= TINY) for (const p of piece) add(p);
      else seeds.push([piece[0] % width, (piece[0] / width) | 0]);
    }
    for (const p of r.pixels) seen[p] = 0;
    const drawn = B.length ? pixelsToPolylines(B, width, height, mark) : [];
    for (const p of B) inB[p] = 0;
    for (const p of r.pixels) painted[p] = 1;
    result.push({ value, area: r.pixels.length, ...split(drawn), seeds });
  }
  return result;
}

/**
 * Orders points so that each is near the one before: single pixels are stored as pen marks, and a mark close
 * to the previous one takes one or two bytes instead of four.
 * @param {Array<[number, number]>} points
 */
export function nearestOrder(points) {
  if (points.length < 3) return points.slice();
  // Bucket by 8 x 8 cells; walk to the nearest unvisited point, searching rings of cells outwards.
  const cell = 8, cols = Math.ceil(320 / cell) + 1, rows = Math.ceil(200 / cell) + 1;
  const grid = Array.from({ length: cols * rows }, () => []);
  points.forEach((p, i) => grid[Math.floor(p[1] / cell) * cols + Math.floor(p[0] / cell)].push(i));
  const used = new Uint8Array(points.length);
  const out = [];
  let cur = 0;
  for (let i = 1; i < points.length; i++) if (points[i][1] < points[cur][1] || (points[i][1] === points[cur][1] && points[i][0] < points[cur][0])) cur = i;
  for (let k = 0; k < points.length; k++) {
    used[cur] = 1;
    out.push(points[cur]);
    if (k === points.length - 1) break;
    const [x, y] = points[cur], cx = Math.floor(x / cell), cy = Math.floor(y / cell);
    let best = -1, bd = Infinity;
    for (let ring = 0; ring < Math.max(cols, rows); ring++) {
      if (best >= 0 && (ring - 1) * cell > Math.sqrt(bd)) break;
      for (let gy = cy - ring; gy <= cy + ring; gy++) {
        if (gy < 0 || gy >= rows) continue;
        for (let gx = cx - ring; gx <= cx + ring; gx++) {
          if (gx < 0 || gx >= cols || (Math.abs(gx - cx) !== ring && Math.abs(gy - cy) !== ring)) continue;
          for (const i of grid[gy * cols + gx]) {
            if (used[i]) continue;
            const d = (points[i][0] - x) ** 2 + (points[i][1] - y) ** 2;
            if (d < bd) { bd = d; best = i; }
          }
        }
      }
    }
    cur = best;
  }
  return out;
}
