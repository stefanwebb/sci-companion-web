// Polygon pathfinding (kAvoidPath, kMergePoly, kIntersections): the algorithms on plain data and the kernel
// functions on a fake engine state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  POLY_LAST_POINT, POLY_TOTAL_ACCESS, POLY_NEAREST_ACCESS, POLY_BARRED_ACCESS, POLY_CONTAINED_ACCESS,
  CONT_OUTSIDE, CONT_ON_EDGE, CONT_INSIDE,
  avoidPath, inPolygon, contained, convert_polygon, convert_polygon_set, AStar, output_path,
  mergePoly, intersections, print_input,
} from '../src/lib/engine/pathing/avoid-path.js';
import { pathingKernels, printAvoidPathInput } from '../src/lib/engine/kernel/pathing.js';

const P = (x, y) => ({ x, y });
const END = P(POLY_LAST_POINT, POLY_LAST_POINT);
const rect = (type, l, t, r, b) => ({ type, points: [P(l, t), P(r, t), P(r, b), P(l, b)] });
const pts = (...flat) => {
  const out = [];
  for (let i = 0; i < flat.length; i += 2) out.push(P(flat[i], flat[i + 1]));
  return out;
};

/** The path without its sentinel, after checking that the sentinel is there. */
function body(path) {
  assert.deepEqual(path.at(-1), END, 'the path ends with the sentinel point');
  return path.slice(0, -1);
}

// ---------------------------------------------------------------------------------------------------------
// Independent geometry for the checks (floating point, convex polygons only)

const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/** The same convex polygon with the interior on the left of each edge (cross > 0). */
function oriented(poly) {
  let area = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    area += a.x * b.y - b.x * a.y;
  }
  return area > 0 ? poly : [...poly].reverse();
}

/** Length of the part of the segment a-b that lies strictly inside a convex polygon. */
function insideLength(a, b, convex) {
  const poly = oriented(convex);
  let t0 = 0;
  let t1 = 1;
  const d = P(b.x - a.x, b.y - a.y);
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    const q = poly[(i + 1) % poly.length];
    const e = P(q.x - p.x, q.y - p.y);
    const f0 = e.x * (a.y - p.y) - e.y * (a.x - p.x); // > 0: a is on the inner side of this edge
    const fd = e.x * d.y - e.y * d.x;
    if (fd === 0) {
      if (f0 <= 0) return 0;
      continue;
    }
    const t = -f0 / fd;
    if (fd > 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t1 <= t0) return 0;
  }
  return (t1 - t0) * Math.hypot(d.x, d.y);
}

/** Is p inside or on the border of a convex polygon? */
function inOrOn(p, convex) {
  const poly = oriented(convex);
  for (let i = 0; i < poly.length; i++) {
    if (cross(poly[i], poly[(i + 1) % poly.length], p) < 0) return false;
  }
  return true;
}

function assertOutside(path, obstacles, tolerance = 1e-6) {
  for (let i = 0; i + 1 < path.length; i++) {
    for (const obstacle of obstacles) {
      const len = insideLength(path[i], path[i + 1], obstacle.points ?? obstacle);
      assert.ok(len <= tolerance, `segment (${path[i].x},${path[i].y})-(${path[i + 1].x},${path[i + 1].y}) `
        + `runs ${len.toFixed(3)} pixels inside an obstacle`);
    }
  }
}

function convexHull(points) {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const lower = [];
  const upper = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), p) <= 0) lower.pop();
    lower.push(p);
  }
  for (const p of sorted.reverse()) {
    while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/** mulberry32 */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------------------
// A stand-in for the engine state: a 64K heap with a bump allocator, polygon objects, lists

const SEL = { points: 40, size: 41, type: 42 };

function makeState({ gameId = 'sci-fanmade', room = 1 } = {}) {
  const bytes = new Uint8Array(0x10000);
  let top = 0x2000;
  const objects = new Map();
  const lists = new Map();
  const s = {
    gameId,
    sel: SEL,
    warnings: [],
    allocations: [],
    heap: {
      bytes,
      r8: (addr) => bytes[addr],
      w8: (addr, v) => { bytes[addr] = v & 0xff; },
      r16: (addr) => bytes[addr] | (bytes[addr + 1] << 8),
      w16: (addr, v) => {
        bytes[addr] = v & 0xff;
        bytes[addr + 1] = (v >> 8) & 0xff;
      },
      alloc(size) {
        if (top + size > 0x10000) throw new Error('out of heap');
        const addr = top;
        top += size + (size & 1);
        s.allocations.push({ addr, size });
        return addr;
      },
      free() {},
    },
    lists: { values: (addr) => lists.get(addr) ?? [] },
    readSelector: (obj, selector) => objects.get(obj)?.[selector] ?? 0,
    writeSelector: (obj, selector, value) => { objects.get(obj)[selector] = value & 0xffff; },
    currentRoomNumber: () => room,
    warn: (message) => s.warnings.push(message),

    /** Stores values as consecutive little-endian 16-bit words and returns their address. */
    words(values) {
      const addr = s.heap.alloc(values.length * 2);
      values.forEach((v, i) => s.heap.w16(addr + i * 2, v & 0xffff));
      return addr;
    },
    /** A Polygon object: returns its address. */
    polygon({ type, points }) {
      const obj = s.heap.alloc(8);
      objects.set(obj, {
        [SEL.points]: s.words(points.flatMap((p) => [p.x, p.y])),
        [SEL.size]: points.length,
        [SEL.type]: type,
      });
      return obj;
    },
    /** A list of object addresses: returns its address. */
    list(values) {
      const addr = s.heap.alloc(4);
      lists.set(addr, values);
      return addr;
    },
    polygonList(polygons) {
      return s.list(polygons.map((polygon) => s.polygon(polygon)));
    },
    /** Reads an array of points up to and without the sentinel. */
    readPath(addr) {
      const out = [];
      for (let i = 0; i < 1000; i++) {
        const x = s.heap.r16(addr + i * 4);
        const y = s.heap.r16(addr + i * 4 + 2);
        if (x === POLY_LAST_POINT) {
          assert.equal(y, POLY_LAST_POINT);
          return out;
        }
        out.push(P((x << 16) >> 16, (y << 16) >> 16));
      }
      throw new Error('the path has no end marker');
    },
  };
  return s;
}

const u16 = (v) => v & 0xffff;

// ---------------------------------------------------------------------------------------------------------
// AvoidPath on plain data

test('containment test and vertex order', () => {
  const box = convert_polygon(rect(POLY_BARRED_ACCESS, 100, 50, 200, 150));
  assert.equal(contained(P(150, 100), box), CONT_INSIDE);
  assert.equal(contained(P(100, 100), box), CONT_ON_EDGE);
  assert.equal(contained(P(200, 150), box), CONT_ON_EDGE);
  assert.equal(contained(P(99, 100), box), CONT_OUTSIDE);
  // The same points in the other direction give the same polygon
  const reversed = convert_polygon({ type: POLY_BARRED_ACCESS, points: pts(100, 150, 200, 150, 200, 50, 100, 50) });
  assert.equal(contained(P(150, 100), reversed), CONT_INSIDE);
  assert.equal(contained(P(99, 100), reversed), CONT_OUTSIDE);
  // Contained access polygons are inside out
  const room = convert_polygon(rect(POLY_CONTAINED_ACCESS, 100, 50, 200, 150));
  assert.equal(contained(P(150, 100), room), CONT_OUTSIDE);
  assert.equal(contained(P(99, 100), room), CONT_INSIDE);
  assert.equal(contained(P(100, 100), room), CONT_ON_EDGE);
  assert.equal(convert_polygon({ type: POLY_BARRED_ACCESS, points: [] }), null);
});

test('point in polygon (the 3 argument form) ignores the polygon type', () => {
  for (const type of [POLY_TOTAL_ACCESS, POLY_NEAREST_ACCESS, POLY_BARRED_ACCESS, POLY_CONTAINED_ACCESS]) {
    const box = rect(type, 100, 50, 200, 150);
    assert.equal(inPolygon(P(150, 100), box), true);
    assert.equal(inPolygon(P(100, 100), box), true, 'the edge counts');
    assert.equal(inPolygon(P(99, 100), box), false);
  }
  assert.equal(inPolygon(P(1, 1), { type: 2, points: [] }), false);
});

test('straight path when there are no polygons', () => {
  for (const polygons of [null, []]) {
    for (const opt of [0, 1, 2]) {
      assert.deepEqual(avoidPath(polygons, P(10, 10), P(200, 100), opt), [P(10, 10), P(200, 100), END]);
    }
  }
  // Off-screen and negative coordinates are fine
  assert.deepEqual(avoidPath(null, P(-20, 250), P(340, -5)), [P(-20, 250), P(340, -5), END]);
  // A polygon that is not in the way changes nothing
  const away = rect(POLY_BARRED_ACCESS, 10, 150, 60, 180);
  assert.deepEqual(avoidPath([away], P(10, 10), P(200, 100)), [P(10, 10), P(200, 100), END]);
  // Null entries and polygons without points are skipped
  assert.deepEqual(avoidPath([null, { type: 2, points: [] }], P(10, 10), P(200, 100)), [P(10, 10), P(200, 100), END]);
});

test('barred rectangle between start and end, optimisation level 1', () => {
  const wall = rect(POLY_BARRED_ACCESS, 100, 50, 200, 150);
  // Going over the top (40 pixels up) is shorter than around the bottom (60 pixels down)
  const path = body(avoidPath([wall], P(50, 90), P(250, 90), 1));
  assert.deepEqual(path, pts(50, 90, 100, 50, 200, 50, 250, 90));
  assertOutside(path, [wall]);
  // and the other way round
  const below = body(avoidPath([wall], P(50, 110), P(250, 110), 1));
  assert.deepEqual(below, pts(50, 110, 100, 150, 200, 150, 250, 110));
  assertOutside(below, [wall]);
  // Level 2 is treated like level 1
  assert.deepEqual(body(avoidPath([wall], P(50, 90), P(250, 90), 2)), path);
  // The vertex order of the polygon does not matter
  const reversed = { type: POLY_BARRED_ACCESS, points: [...wall.points].reverse() };
  assert.deepEqual(body(avoidPath([reversed], P(50, 90), P(250, 90), 1)), path);
});

test('barred rectangle between start and end, optimisation level 0', () => {
  const wall = rect(POLY_BARRED_ACCESS, 100, 50, 200, 150);
  // The first leg stops where the straight line hits the obstacle: x = 100, y = 90 - 10 * 50 / 200 = 87.5,
  // rounded to 88. The rest goes around.
  const path = body(avoidPath([wall], P(50, 90), P(250, 80), 0));
  assert.deepEqual(path.slice(0, 2), pts(50, 90, 100, 88));
  assert.deepEqual(path, pts(50, 90, 100, 88, 100, 50, 200, 50, 250, 80));
  assertOutside(path, [wall]);
  // Nothing in the way: the direct path
  assert.deepEqual(body(avoidPath([wall], P(50, 20), P(250, 30), 0)), pts(50, 20, 250, 30));
  // A line that enters the obstacle exactly at a corner stops at that corner
  const diagonal = body(avoidPath([wall], P(50, 0), P(250, 200), 0));
  assert.deepEqual(diagonal.slice(0, 2), pts(50, 0, 100, 50));
  assert.deepEqual(diagonal.at(-1), P(250, 200));
  assert.equal(diagonal.length, 4, 'around one more corner, then straight to the end');
  assertOutside(diagonal, [wall]);
  // A line that only touches a corner, or runs along an edge, is not stopped. (The corner is in the path all
  // the same: distances are whole pixels rounded down, and 70 + 70 is less than 141.)
  assert.deepEqual(body(avoidPath([wall], P(50, 100), P(150, 0), 0)), pts(50, 100, 100, 50, 150, 0));
  assert.deepEqual(body(avoidPath([wall], P(50, 100), P(150, 0), 1)), pts(50, 100, 100, 50, 150, 0));
  assert.deepEqual(body(avoidPath([wall], P(100, 20), P(100, 180), 0)), pts(100, 20, 100, 180));
  assert.deepEqual(body(avoidPath([wall], P(100, 20), P(100, 180), 1)), pts(100, 20, 100, 180));
});

test('a start point inside a barred polygon is moved out', () => {
  const wall = rect(POLY_BARRED_ACCESS, 100, 50, 200, 150);
  // (110, 100) is nearest to the left edge: ego is first moved to (100, 100), the original point stays first
  const path = body(avoidPath([wall], P(110, 100), P(250, 90), 1));
  assert.deepEqual(path, pts(110, 100, 100, 100, 100, 50, 200, 50, 250, 90));
  assertOutside(path.slice(1), [wall]);
  // The same with optimisation level 0: no search for the nearest obstacle, ego has to leave first
  const path0 = body(avoidPath([wall], P(110, 100), P(250, 90), 0));
  assert.deepEqual(path0, path);
  // A start point on the edge is not inside
  assert.deepEqual(body(avoidPath([wall], P(100, 100), P(20, 100), 1)), pts(100, 100, 20, 100));
});

test('an end point inside a barred polygon becomes the nearest point on its border', () => {
  const wall = rect(POLY_BARRED_ACCESS, 100, 50, 200, 150);
  // (190, 90) is 10 pixels from the right edge
  const path = body(avoidPath([wall], P(50, 90), P(190, 90), 1));
  assert.deepEqual(path, pts(50, 90, 100, 50, 200, 50, 200, 90));
  assertOutside(path, [wall]);
  // Nearest to the left edge: reachable in a straight line
  assert.deepEqual(body(avoidPath([wall], P(50, 90), P(105, 90), 1)), pts(50, 90, 100, 90));
});

test('an end point inside a nearest-access polygon is approached at its border, then entered', () => {
  const zone = rect(POLY_NEAREST_ACCESS, 100, 50, 200, 150);
  const path = body(avoidPath([zone], P(50, 90), P(190, 90), 1));
  assert.deepEqual(path, pts(50, 90, 100, 50, 200, 50, 200, 90, 190, 90));
  // With optimisation level 0 a nearest-access polygon is a total-access one: walk straight in
  assert.deepEqual(body(avoidPath([zone], P(50, 90), P(190, 90), 0)), pts(50, 90, 190, 90));
});

test('contained-access polygon keeps the path inside', () => {
  const room = rect(POLY_CONTAINED_ACCESS, 20, 20, 300, 180);
  // An end point outside is clamped to the border
  assert.deepEqual(body(avoidPath([room], P(50, 100), P(310, 100), 1)), pts(50, 100, 300, 100));
  assert.deepEqual(body(avoidPath([room], P(50, 100), P(310, 5), 1)), pts(50, 100, 300, 20));
  assert.deepEqual(body(avoidPath([room], P(50, 100), P(310, 100), 0)), pts(50, 100, 300, 100));
  // Inside, nothing changes
  assert.deepEqual(body(avoidPath([room], P(50, 100), P(280, 30), 1)), pts(50, 100, 280, 30));
  // A start point one pixel outside is pulled in (the original point stays first)
  assert.deepEqual(body(avoidPath([room], P(19, 100), P(100, 100), 1)), pts(19, 100, 20, 100, 100, 100));
  // A start point further out means that this polygon does not apply to the actor at all
  assert.deepEqual(body(avoidPath([room], P(5, 100), P(100, 100), 1)), pts(5, 100, 100, 100));

  // A concave room: the path follows the inner corner
  const lShape = { type: POLY_CONTAINED_ACCESS, points: pts(20, 20, 300, 20, 300, 100, 160, 100, 160, 180, 20, 180) };
  const path = body(avoidPath([lShape], P(40, 170), P(290, 90), 1));
  assert.deepEqual(path, pts(40, 170, 160, 100, 290, 90));
  // With an obstacle in the room
  const pillar = rect(POLY_BARRED_ACCESS, 100, 50, 200, 150);
  const around = body(avoidPath([room, pillar], P(50, 90), P(250, 90), 1));
  assert.deepEqual(around, pts(50, 90, 100, 50, 200, 50, 250, 90));
});

test('total-access polygons do not block a path that starts or ends in them', () => {
  const zone = rect(POLY_TOTAL_ACCESS, 100, 50, 200, 150);
  // End point inside, start point inside, both inside: straight lines
  assert.deepEqual(body(avoidPath([zone], P(50, 90), P(190, 90), 1)), pts(50, 90, 190, 90));
  assert.deepEqual(body(avoidPath([zone], P(150, 90), P(250, 90), 1)), pts(150, 90, 250, 90));
  assert.deepEqual(body(avoidPath([zone], P(110, 60), P(190, 140), 1)), pts(110, 60, 190, 140));
  // With optimisation level 0 they are dropped altogether
  assert.deepEqual(body(avoidPath([zone], P(50, 90), P(250, 90), 0)), pts(50, 90, 250, 90));
  // Passing by (both points outside), the optimised path avoids them, as in ScummVM
  assert.deepEqual(body(avoidPath([zone], P(50, 90), P(250, 90), 1)), pts(50, 90, 100, 50, 200, 50, 250, 90));
});

test('two overlapping obstacles', () => {
  const a = rect(POLY_BARRED_ACCESS, 100, 50, 160, 150);
  const b = rect(POLY_BARRED_ACCESS, 140, 20, 200, 120);
  // Under both: 70.7 + 60 + 103 pixels; over both would be 70.7 + 50 + 60 + 94.3
  const path = body(avoidPath([a, b], P(50, 100), P(250, 100), 1));
  assert.deepEqual(path, pts(50, 100, 100, 150, 160, 150, 250, 100));
  assertOutside(path, [a, b]);
  // From higher up the way over both is shorter
  const over = body(avoidPath([a, b], P(50, 60), P(250, 60), 1));
  assert.deepEqual(over, pts(50, 60, 140, 20, 200, 20, 250, 60));
  assertOutside(over, [a, b]);
  // The order of the polygons does not matter here
  assert.deepEqual(body(avoidPath([b, a], P(50, 100), P(250, 100), 1)), path);
});

test('unreachable target: the path stops at the start point', () => {
  // A "C" whose opening is closed by a second polygon; the target is in the pocket
  const c = { type: POLY_BARRED_ACCESS, points: pts(100, 50, 200, 50, 200, 70, 120, 70, 120, 130, 200, 130, 200, 150, 100, 150) };
  const lid = rect(POLY_BARRED_ACCESS, 190, 40, 210, 160);
  assert.deepEqual(avoidPath([c, lid], P(20, 100), P(150, 100), 1), [P(20, 100), P(20, 100), END]);
  // Without the lid there is a way in
  const path = body(avoidPath([c], P(20, 100), P(150, 100), 1));
  assert.deepEqual(path.at(0), P(20, 100));
  assert.deepEqual(path.at(-1), P(150, 100));
  assert.equal(path.length, 5);
  // Unreachable with a start point that had to be moved: the original and the moved start point
  const pillar = rect(POLY_BARRED_ACCESS, 10, 90, 40, 110);
  assert.deepEqual(avoidPath([c, lid, pillar], P(12, 100), P(150, 100), 1), [P(12, 100), P(10, 100), END]);
});

test('screen edges: edges on the border are ignored for near points, border vertices are penalised', () => {
  // An obstacle hanging from the top of the screen: its top edge lies on the screen border, so a point in it
  // is moved to one of the other edges even when the top is nearest
  const hanging = rect(POLY_BARRED_ACCESS, 100, 0, 200, 100);
  assert.deepEqual(body(avoidPath([hanging], P(20, 150), P(140, 5), 1)).at(-1), P(100, 5));
  const floating = rect(POLY_BARRED_ACCESS, 100, 1, 200, 100);
  assert.deepEqual(body(avoidPath([floating], P(20, 150), P(140, 5), 1)).at(-1), P(140, 1));
  // In a contained access polygon the border edges count
  const room = rect(POLY_CONTAINED_ACCESS, 0, 0, 319, 189);
  assert.deepEqual(body(avoidPath([room], P(20, 150), P(140, -20), 1)).at(-1), P(140, 0));

  // A wall from the top edge of the screen (y = 0) down to y = 100. Along the border it is 281 pixels from
  // (20, 10) to (300, 10), underneath 336: the detour wins, because vertices on the border cost 10000 extra
  const wall = rect(POLY_BARRED_ACCESS, 150, 0, 170, 100);
  assert.deepEqual(body(avoidPath([wall], P(20, 10), P(300, 10), 1)), pts(20, 10, 150, 100, 170, 100, 300, 10));
  // ScummVM's exception for QFG1 VGA room 81: no penalty
  assert.deepEqual(body(avoidPath([wall], P(20, 10), P(300, 10), 1, { gameId: 'qfg1vga', roomNumber: 81 })),
    pts(20, 10, 150, 0, 170, 0, 300, 10));
  assert.deepEqual(body(avoidPath([wall], P(20, 10), P(300, 10), 1, { gameId: 'qfg1vga', roomNumber: 82 })),
    pts(20, 10, 150, 100, 170, 100, 300, 10));
  // The bottom border is at height - 1 (189 for the 320 x 190 walkable screen)
  const floorWall = rect(POLY_BARRED_ACCESS, 150, 90, 170, 189);
  assert.deepEqual(body(avoidPath([floorWall], P(20, 180), P(300, 180), 1)), pts(20, 180, 150, 90, 170, 90, 300, 180));
  assert.deepEqual(body(avoidPath([floorWall], P(20, 180), P(300, 180), 1, { height: 200 })),
    pts(20, 180, 150, 189, 170, 189, 300, 180));
});

test('ScummVM workarounds for LSL5 room 660 and Laura Bow 2 room 530', () => {
  assert.deepEqual(body(avoidPath([], P(67, 131), P(229, 101), 1, { gameId: 'lsl5', roomNumber: 660 })),
    pts(67, 131, 77, 107, 229, 101));
  assert.deepEqual(body(avoidPath([], P(67, 131), P(229, 101), 1, { gameId: 'lsl5', roomNumber: 661 })),
    pts(67, 131, 229, 101));
  assert.deepEqual(body(avoidPath([], P(67, 131), P(229, 101), 0, { gameId: 'lsl5', roomNumber: 660 })),
    pts(67, 131, 229, 101));

  // Ego inside a 14-vertex polygon that lies in another barred polygon
  const outer = rect(POLY_BARRED_ACCESS, 50, 50, 250, 150);
  const inner = { type: POLY_BARRED_ACCESS, points: [] };
  for (let i = 0; i < 14; i++) {
    inner.points.push(P(120 + Math.round(20 * Math.cos(i * Math.PI / 7)), 100 + Math.round(20 * Math.sin(i * Math.PI / 7))));
  }
  const warnings = [];
  const normal = body(avoidPath([outer, inner], P(118, 95), P(300, 100), 1, { warn: (m) => warnings.push(m) }));
  assert.deepEqual(warnings, ['AvoidPath: start point is contained in multiple polygons']);
  assert.deepEqual(normal.slice(0, 2), pts(118, 95, 118, 50), 'moved out of the first polygon only');
  const lb2 = body(avoidPath([outer, inner], P(118, 95), P(300, 100), 1, { gameId: 'laurabow2', roomNumber: 530 }));
  assert.deepEqual(lb2[0], P(118, 95));
  const fromCentre = Math.hypot(lb2[1].x - 120, lb2[1].y - 100);
  assert.ok(fromCentre > 17 && fromCentre < 21, 'moved to the border of the inner polygon');
  // Only for a polygon of 14 points in that room
  const other = body(avoidPath([outer, inner], P(118, 95), P(300, 100), 1, { gameId: 'laurabow2', roomNumber: 531 }));
  assert.deepEqual(other, normal);
});

test('the three stages can be used separately, as in ScummVM', () => {
  const wall = rect(POLY_BARRED_ACCESS, 100, 50, 200, 150);
  const state = convert_polygon_set([wall], P(50, 90), P(250, 90), 320, 190, 1);
  // the wall, and the start and end points as single-vertex polygons
  assert.equal(state.polygons.length, 3);
  assert.equal(state.vertices, 6);
  assert.deepEqual(state.vertex_start.v, P(50, 90));
  assert.deepEqual(state.vertex_end.v, P(250, 90));
  assert.equal(state.vertex_end.path_prev, null);
  AStar(state);
  assert.deepEqual(state.vertex_end.path_prev.v, P(200, 50));
  assert.deepEqual(output_path(state), [...pts(50, 90, 100, 50, 200, 50, 250, 90), END]);

  // A start point on an edge becomes a vertex of that polygon
  const onEdge = convert_polygon_set([wall], P(100, 100), P(250, 90), 320, 190, 1);
  assert.equal(onEdge.polygons.length, 2);
  assert.equal(onEdge.vertices, 6);
});

test('the debug dump', () => {
  const wall = rect(POLY_BARRED_ACCESS, 100, 50, 200, 150);
  assert.equal(print_input([wall], P(50, 90), P(250, -5), 1), [
    'Start point: (50, 90)',
    'End point: (250, -5)',
    'Optimization level: 1',
    'Polygons:',
    '2: (100, 50) (200, 50) (200, 150) (100, 150) (100, 50);',
  ].join('\n'));
  assert.equal(print_input(null, P(1, 2), P(3, 4), 0),
    'Start point: (1, 2)\nEnd point: (3, 4)\nOptimization level: 0');
});

test('random convex obstacles: the path never crosses the interior of a barred polygon', () => {
  let reached = 0;
  let detours = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const random = rng(seed);
    const int = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1));

    // Up to five convex obstacles, which may overlap
    const hulls = [];
    for (let i = int(1, 5); i > 0; i--) {
      const cx = int(40, 280);
      const cy = int(30, 160);
      const radius = int(8, 45);
      const cloud = [];
      for (let j = int(3, 8); j > 0; j--) cloud.push(P(cx + int(-radius, radius), cy + int(-radius, radius)));
      const hull = convexHull(cloud);
      if (hull.length >= 3) hulls.push(hull);
    }
    const freePoint = () => {
      for (;;) {
        const p = P(int(1, 318), int(1, 188));
        if (!hulls.some((hull) => inOrOn(p, hull))) return p;
      }
    };
    const start = freePoint();
    const end = freePoint();

    for (const opt of [1, 0]) {
      // either vertex order
      const polygons = hulls.map((hull) => ({ type: POLY_BARRED_ACCESS, points: random() < 0.5 ? hull : [...hull].reverse() }));
      const path = body(avoidPath(polygons, start, end, opt));
      const where = `seed ${seed}, opt ${opt}`;

      assert.deepEqual(path[0], start, where);
      assert.ok(path.length >= 2, where);
      // With level 0 the first leg ends on an intersection point rounded to whole pixels, which may be just
      // inside a neighbouring polygon
      assertOutside(path, hulls, opt === 0 ? 2 : 1e-6);

      if (opt === 1) {
        const last = path.at(-1);
        if (last.x === end.x && last.y === end.y) {
          reached++;
          if (path.length > 2) detours++;
          // every corner of the path is a vertex of an obstacle
          for (const corner of path.slice(1, -1)) {
            assert.ok(hulls.some((hull) => hull.some((v) => v.x === corner.x && v.y === corner.y)), where);
          }
          // and when the direct line is free the path is no longer than it. (Not always the direct line itself:
          // distances are whole pixels, rounded down for each leg, which can make a path over a vertex next
          // to the line look shorter. ScummVM does the same.)
          const direct = hulls.every((hull) => insideLength(start, end, hull) <= 1e-6);
          if (direct) {
            let length = 0;
            for (let i = 0; i + 1 < path.length; i++) length += Math.hypot(path[i + 1].x - path[i].x, path[i + 1].y - path[i].y);
            assert.ok(length < Math.hypot(end.x - start.x, end.y - start.y) + path.length - 1, where);
          }
        } else {
          // unreachable: the path stays at the start point
          assert.deepEqual(path, [start, start], where);
        }
      }
    }
  }
  assert.ok(reached > 350, `only ${reached} targets reached`);
  assert.ok(detours > 50, `only ${detours} paths had to go around something`);
});

// ---------------------------------------------------------------------------------------------------------
// MergePoly

test('MergePoly on overlapping rectangles', () => {
  const work = pts(100, 100, 200, 100, 200, 200, 100, 200);
  // Overlapping the bottom right corner
  const corner = rect(POLY_BARRED_ACCESS, 150, 150, 250, 250);
  const far = rect(POLY_BARRED_ACCESS, 10, 10, 30, 30);
  const result = mergePoly(work, [corner, far]);
  assert.deepEqual(result.merged, [true, false]);
  assert.deepEqual(result.points, [...pts(100, 100, 200, 100, 200, 150, 250, 150, 250, 250, 150, 250, 150, 200, 100, 200), END]);

  // Sticking out of the right side
  assert.deepEqual(mergePoly(work, [rect(POLY_BARRED_ACCESS, 150, 120, 250, 180)]), {
    points: [...pts(100, 100, 200, 100, 200, 120, 250, 120, 250, 180, 200, 180, 200, 200, 100, 200), END],
    merged: [true],
  });

  // Crossing from top to bottom: two patches
  assert.deepEqual(mergePoly(work, [rect(POLY_BARRED_ACCESS, 150, 50, 180, 250)]), {
    points: [...pts(100, 100, 150, 100, 150, 50, 180, 50, 180, 100, 200, 100, 200, 200, 180, 200, 180, 250, 150, 250,
      150, 200, 100, 200), END],
    merged: [true],
  });

  // Nothing to merge: the polygon comes back unchanged
  assert.deepEqual(mergePoly(work, [far, null, { type: 2, points: [] }]), { points: [...work, END], merged: [false, false, false] });
  assert.deepEqual(mergePoly(work, []), { points: [...work, END], merged: [] });

  // Two polygons one after the other
  const both = mergePoly(work, [corner, rect(POLY_BARRED_ACCESS, 50, 120, 120, 180)]);
  assert.deepEqual(both.merged, [true, true]);
  assert.deepEqual(both.points, [...pts(100, 100, 200, 100, 200, 150, 250, 150, 250, 250, 150, 250, 150, 200, 100, 200,
    100, 180, 50, 180, 50, 120, 100, 120), END]);

  // The vertex order of the list's polygon does not matter
  const reversed = { type: POLY_BARRED_ACCESS, points: [...corner.points].reverse() };
  assert.deepEqual(mergePoly(work, [reversed]).points, result.points);
});

// ---------------------------------------------------------------------------------------------------------
// Intersections

test('Intersections on hand-computed cases', () => {
  // A vertical polyline from (50, 0) to (100, 100)... first a single vertical edge at x = 50
  const edge = [50, 0, 50, 100];
  // horizontal query line: slope 0, intercept 5000 centipixels; x = 50, y = 0 * 50 + 5000 = 50.00
  assert.deepEqual(intersections(P(0, 50), P(100, 50), edge, 0, 2, 2, false), [{ x: 50, y: 50, index: 2 }]);
  // the same through a function
  assert.deepEqual(intersections(P(0, 50), P(100, 50), (i) => edge[i], 0, 2, 2, false), [{ x: 50, y: 50, index: 2 }]);
  // too short to reach it
  assert.deepEqual(intersections(P(60, 50), P(100, 50), edge, 0, 2, 2, false), []);
  // one pixel of tolerance at the ends
  assert.deepEqual(intersections(P(51, 50), P(100, 50), edge, 0, 2, 2, false), [{ x: 50, y: 50, index: 2 }]);
  assert.deepEqual(intersections(P(52, 50), P(100, 50), edge, 0, 2, 2, false), []);
  // backtrack: the line is extended from the end point through the start point to the screen edge (x = 0)
  assert.deepEqual(intersections(P(60, 50), P(100, 50), edge, 0, 2, 2, true), [{ x: 50, y: 50, index: 2 }]);
  // and to the right edge when it points that way
  assert.deepEqual(intersections(P(40, 50), P(10, 50), edge, 0, 2, 2, false), []);
  assert.deepEqual(intersections(P(40, 50), P(10, 50), edge, 0, 2, 2, true), [{ x: 50, y: 50, index: 2 }]);

  // Two diagonals: slopes 100 and -100 centipixels per pixel, intercepts 0 and 10000:
  // x = (10000 - 0) * 100 / 200 = 5000, y = (5000 * -100 + 10000 * 100) / 100 = 5000
  assert.deepEqual(intersections(P(0, 0), P(100, 100), [0, 100, 100, 0], 0, 2, 2, false), [{ x: 50, y: 50, index: 2 }]);

  // A slope that is not a whole number of centipixels: (0, 0)-(90, 40) has slope 44 (0.444 rounded), the
  // vertical edge at x = 45 is crossed at y = 44 * 45 / 100 = 19.8 → 20
  assert.deepEqual(intersections(P(0, 0), P(90, 40), [45, 0, 45, 100], 0, 2, 2, false), [{ x: 45, y: 20, index: 2 }]);

  // A polyline of three edges, 3 values per point (the third is ignored): (10,10) (60,10) (60,90) (10,90)
  const polyline = [10, 10, 99, 60, 10, 99, 60, 90, 99, 10, 90, 99];
  // a vertical query line at x = 30 crosses the first and the last edge, not the missing closing edge
  assert.deepEqual(intersections(P(30, 0), P(30, 100), polyline, 0, 9, 3, false),
    [{ x: 30, y: 10, index: 3 }, { x: 30, y: 90, index: 9 }]);
  // a horizontal one at y = 50 crosses only the right edge
  assert.deepEqual(intersections(P(0, 50), P(100, 50), polyline, 0, 9, 3, false), [{ x: 60, y: 50, index: 6 }]);
  // part of the polyline only
  assert.deepEqual(intersections(P(30, 0), P(30, 100), polyline, 3, 9, 3, false), [{ x: 30, y: 90, index: 9 }]);

  // The same points as a closed polygon (bit 13 of the first x): the closing edge counts, and is reported
  // with the index of the first point
  const polygon = [10 | 0x2000, 10, 99, 60, 10, 99, 60, 90, 99, 10, 90, 99];
  assert.deepEqual(intersections(P(0, 50), P(100, 50), polygon, 0, 9, 3, false),
    [{ x: 60, y: 50, index: 6 }, { x: 10, y: 50, index: 0 }]);
  assert.deepEqual(intersections(P(30, 0), P(30, 100), polygon, 0, 9, 3, false),
    [{ x: 30, y: 10, index: 3 }, { x: 30, y: 90, index: 9 }]);

  // Overlapping parallel segments: the start of the polygon edge if the query line covers it, otherwise the
  // end of the query line if it is on the edge
  assert.deepEqual(intersections(P(0, 50), P(100, 50), [40, 50, 60, 50], 0, 2, 2, false), [{ x: 40, y: 50, index: 2 }]);
  assert.deepEqual(intersections(P(50, 50), P(55, 50), [40, 50, 60, 50], 0, 2, 2, false), [{ x: 55, y: 50, index: 2 }]);
  assert.deepEqual(intersections(P(50, 0), P(50, 100), [50, 20, 50, 30], 0, 2, 2, false), [{ x: 50, y: 20, index: 2 }]);
  // Parallel, not on the same line
  assert.deepEqual(intersections(P(0, 50), P(100, 50), [40, 60, 60, 60], 0, 2, 2, false), []);
  assert.deepEqual(intersections(P(50, 0), P(50, 100), [70, 20, 70, 30], 0, 2, 2, false), []);

  assert.throws(() => intersections(P(0, 50), P(100, 50), edge, 0, 2, 0, false), /step/);
  assert.throws(() => intersections(P(0, 50), P(100, 50), edge, 0, 3, 2, false), /never reaches/);
});

// ---------------------------------------------------------------------------------------------------------
// The kernel functions

test('kAvoidPath: argument forms and the array it returns', () => {
  const s = makeState();
  const wall = rect(POLY_BARRED_ACCESS, 100, 50, 200, 150);
  const list = s.polygonList([wall]);

  // 6 arguments: start, end, polygon list, list size; the optimisation level is 1
  let before = s.allocations.length;
  let addr = pathingKernels.AvoidPath(s, [50, 90, 250, 90, list, 1]);
  assert.deepEqual(s.readPath(addr), pts(50, 90, 100, 50, 200, 50, 250, 90));
  // one new block: 4 points and the terminator, 4 bytes each, ending with 0x7777 0x7777
  assert.equal(s.allocations.length, before + 1);
  assert.deepEqual(s.allocations.at(-1), { addr, size: 5 * 4 });
  assert.deepEqual([...s.heap.bytes.subarray(addr, addr + 20)],
    [50, 0, 90, 0, 100, 0, 50, 0, 200, 0, 50, 0, 250, 0, 90, 0, 0x77, 0x77, 0x77, 0x77]);

  // 7 arguments: with the optimisation level
  addr = pathingKernels.AvoidPath(s, [50, 90, 250, 80, list, 1, 0]);
  assert.deepEqual(s.readPath(addr), pts(50, 90, 100, 88, 100, 50, 200, 50, 250, 80));
  addr = pathingKernels.AvoidPath(s, [50, 90, 250, 90, list, 1, 1]);
  assert.deepEqual(s.readPath(addr), pts(50, 90, 100, 50, 200, 50, 250, 90));
  // 8 arguments are accepted too
  addr = pathingKernels.AvoidPath(s, [50, 90, 250, 90, list, 1, 1, 0]);
  assert.deepEqual(s.readPath(addr), pts(50, 90, 100, 50, 200, 50, 250, 90));

  // No polygon list: the direct path
  addr = pathingKernels.AvoidPath(s, [50, 90, 250, 90, 0, 0]);
  assert.deepEqual(s.readPath(addr), pts(50, 90, 250, 90));
  assert.equal(s.allocations.at(-1).size, 3 * 4);

  // Signed coordinates in the arguments, in the polygon and in the result
  const offScreen = s.polygonList([rect(POLY_BARRED_ACCESS, -30, 50, 100, 150)]);
  addr = pathingKernels.AvoidPath(s, [u16(-40), 60, 150, 60, offScreen, 1]);
  assert.deepEqual(s.readPath(addr), pts(-40, 60, -30, 50, 100, 50, 150, 60));
  assert.equal(s.heap.r16(addr), 0xffd8);

  // 3 arguments: is the point in the polygon?
  before = s.allocations.length;
  const polygon = s.polygon(rect(POLY_CONTAINED_ACCESS, 100, 50, 200, 150));
  assert.equal(pathingKernels.AvoidPath(s, [150, 100, polygon]), 1);
  assert.equal(pathingKernels.AvoidPath(s, [100, 100, polygon]), 1);
  assert.equal(pathingKernels.AvoidPath(s, [99, 100, polygon]), 0);
  assert.equal(pathingKernels.AvoidPath(s, [u16(-5), 100, polygon]), 0);
  assert.equal(pathingKernels.AvoidPath(s, [150, 100, s.polygon({ type: 2, points: [] })]), 0);
  assert.equal(s.allocations.length, before + 4, 'nothing allocated but the test polygons');

  // Any other number of arguments
  assert.deepEqual(s.warnings, []);
  assert.equal(pathingKernels.AvoidPath(s, [50, 90, 250, 90]), 0);
  assert.equal(pathingKernels.AvoidPath(s, [50, 90]), 0);
  assert.deepEqual(s.warnings, ['Unknown AvoidPath subfunction 4', 'Unknown AvoidPath subfunction 2']);
});

test('kAvoidPath: polygon lists with unusable entries, room and game', () => {
  const s = makeState();
  const wall = s.polygon(rect(POLY_BARRED_ACCESS, 100, 50, 200, 150));
  const empty = s.polygon({ type: POLY_BARRED_ACCESS, points: [] });
  // a polygon whose points were freed (pointer 0), and a null node value
  const freed = s.polygon(rect(POLY_BARRED_ACCESS, 0, 0, 319, 189));
  s.writeSelector(freed, SEL.points, 0);
  const list = s.list([empty, 0, freed, wall]);
  const addr = pathingKernels.AvoidPath(s, [50, 90, 250, 90, list, 4]);
  assert.deepEqual(s.readPath(addr), pts(50, 90, 100, 50, 200, 50, 250, 90));
  assert.deepEqual(s.warnings, ['convert_polygon: Polygon data pointer is invalid, skipping polygon']);

  // points running over the end of the heap
  s.warnings.length = 0;
  const broken = s.polygon(rect(POLY_BARRED_ACCESS, 0, 0, 319, 189));
  s.writeSelector(broken, SEL.points, 0xfffa);
  const addr2 = pathingKernels.AvoidPath(s, [50, 90, 250, 90, s.list([broken]), 1]);
  assert.deepEqual(s.readPath(addr2), pts(50, 90, 250, 90));
  assert.match(s.warnings[0], /Not enough memory allocated for polygon points. Expected 16, got 6/);

  // The room number and the game reach the workarounds
  const lsl5 = makeState({ gameId: 'lsl5', room: 660 });
  assert.deepEqual(lsl5.readPath(pathingKernels.AvoidPath(lsl5, [67, 131, 229, 101, 0, 0])), pts(67, 131, 77, 107, 229, 101));
  const other = makeState({ gameId: 'lsl5', room: 100 });
  assert.deepEqual(other.readPath(pathingKernels.AvoidPath(other, [67, 131, 229, 101, 0, 0])), pts(67, 131, 229, 101));

  // The debug dump of a call
  assert.equal(printAvoidPathInput(s, [50, 90, 250, u16(-5), list, 4, 0]), [
    'Start point: (50, 90)',
    'End point: (250, -5)',
    'Optimization level: 0',
    'Polygons:',
    '2: (100, 50) (200, 50) (200, 150) (100, 150) (100, 50);',
  ].join('\n'));
  assert.equal(printAvoidPathInput(s, [50, 90, 250, 90, 0, 0]),
    'Start point: (50, 90)\nEnd point: (250, 90)\nOptimization level: 1');
});

test('kMergePoly', () => {
  const s = makeState();
  const data = s.words([100, 100, 200, 100, 200, 200, 100, 200, 0x7777, 0x7777]);
  const corner = s.polygon(rect(POLY_BARRED_ACCESS, 150, 150, 250, 250));
  const far = s.polygon(rect(POLY_NEAREST_ACCESS, 10, 10, 30, 30));
  const list = s.list([corner, 0, far]);

  const addr = pathingKernels.MergePoly(s, [data, list, 3]);
  assert.deepEqual(s.readPath(addr), pts(100, 100, 200, 100, 200, 150, 250, 150, 250, 250, 150, 250, 150, 200, 100, 200));
  assert.deepEqual(s.allocations.at(-1), { addr, size: 9 * 4 });
  // The merged polygon is flagged in its type, the others are left alone
  assert.equal(s.readSelector(corner, SEL.type), POLY_BARRED_ACCESS + 0x10);
  assert.equal(s.readSelector(far, SEL.type), POLY_NEAREST_ACCESS);
  // The input is untouched
  assert.deepEqual(s.readPath(data), pts(100, 100, 200, 100, 200, 200, 100, 200));

  // Nothing intersects: a copy of the polygon
  const copy = pathingKernels.MergePoly(s, [data, s.list([far]), 1]);
  assert.notEqual(copy, data);
  assert.deepEqual(s.readPath(copy), pts(100, 100, 200, 100, 200, 200, 100, 200));

  assert.deepEqual(s.warnings, []);
  assert.equal(pathingKernels.MergePoly(s, [0, list, 3]), 0);
  assert.deepEqual(s.warnings, ['kMergePoly: Polygon data pointer is invalid']);
});

test('kIntersections', () => {
  const s = makeState();
  // (10,10) (60,10) (60,90) (10,90) as a closed polygon, 2 values per point
  const input = s.words([10 | 0x2000, 10, 60, 10, 60, 90, 10, 90]);
  const output = s.words(new Array(12).fill(0xeeee));
  const count = pathingKernels.Intersections(s, [0, 50, 100, 50, input, 0, 6, 2, output, 0]);
  assert.equal(count, 2);
  const words = [];
  for (let i = 0; i < 12; i++) words.push(s.heap.r16(output + i * 2));
  // x, y, index of the edge's end point; the rest of the buffer is untouched
  assert.deepEqual(words, [60, 50, 4, 10, 50, 0, 0xeeee, 0xeeee, 0xeeee, 0xeeee, 0xeeee, 0xeeee]);

  // backtrack: from (80, 50) towards (100, 50) nothing; extended backwards to x = 0, both edges
  assert.equal(pathingKernels.Intersections(s, [80, 50, 100, 50, input, 0, 6, 2, output, 0]), 0);
  assert.equal(pathingKernels.Intersections(s, [80, 50, 100, 50, input, 0, 6, 2, output, 1]), 2);

  // signed arguments
  assert.equal(pathingKernels.Intersections(s, [u16(-20), 50, 30, 50, input, 0, 6, 2, output, 0]), 1);
  assert.deepEqual([s.heap.r16(output), s.heap.r16(output + 2), s.heap.r16(output + 4)], [10, 50, 0]);

  assert.deepEqual(s.warnings, []);
  assert.equal(pathingKernels.Intersections(s, [0, 50, 100, 50, 0, 0, 6, 2, output, 0]), 0);
  assert.equal(pathingKernels.Intersections(s, [0, 50, 100, 50, input, 0, 6, 2, 0, 0]), 0);
  assert.deepEqual(s.warnings, ['Intersections: input buffer invalid', 'Intersections: output buffer invalid']);
});
