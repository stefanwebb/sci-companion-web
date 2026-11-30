// Polygon pathfinding of the SCI1 / SCI1.1 point-and-click games: the algorithms behind kAvoidPath, kMergePoly
// and kIntersections, without any reference to the heap (the kernel side is ../kernel/pathing.js).
//
// A port of ScummVM's engines/sci/engine/kpathing.cpp (16-bit games only: no SCI32 branches, no debug drawing).
// Function, structure and variable names are ScummVM's, in the order of the C++ file, so both can be read side
// by side. What differs:
//  - polygons come in as plain data, `{ type, points: [{ x, y }] }`, and paths go out as arrays of `{ x, y }`
//    ending with the sentinel point (POLY_LAST_POINT, POLY_LAST_POINT);
//  - `g_sci->getGameId()` / `currentRoomNumber()` are the `gameId` / `roomNumber` of the `env` argument, and
//    `warning()` is `env.warn`;
//  - C++ `float` arithmetic is reproduced with Math.fround, `int16` points with a 16-bit wrap, so the rounding
//    of near points and intersections is ScummVM's.

export const POLY_LAST_POINT = 0x7777;
export const POLY_POINT_SIZE = 4;

// SCI-defined polygon types
export const POLY_TOTAL_ACCESS = 0;
export const POLY_NEAREST_ACCESS = 1;
export const POLY_BARRED_ACCESS = 2;
export const POLY_CONTAINED_ACCESS = 3;

// Polygon containment types
export const CONT_OUTSIDE = 0;
export const CONT_ON_EDGE = 1;
export const CONT_INSIDE = 2;

const HUGE_DISTANCE = 0xFFFFFFFF;

// Error codes
const PF_OK = 0;
const PF_ERROR = -1;
const PF_FATAL = -2;

const f32 = Math.fround;

/** A number wrapped to a signed 16-bit value (what storing into a Common::Point does). */
function int16(v) { return (v << 16) >> 16; }

/** A number wrapped to a signed 32-bit value. */
function int32(v) { return v | 0; }

/** C++ integer division (truncating) of two int32 values. */
function idiv(a, b) { return (a / b) | 0; }

// ---------------------------------------------------------------------------------------------------------
// Common::Point

function Point(x, y) { return { x: int16(x), y: int16(y) }; }

function pointEquals(a, b) { return a.x === b.x && a.y === b.y; }

/** Common::Point::sqrDist */
function sqrDist(a, b) {
  const diffx = Math.abs(b.x - a.x);
  if (diffx >= 0x1000) return 0xFFFFFF;
  const diffy = Math.abs(b.y - a.y);
  if (diffy >= 0x1000) return 0xFFFFFF;
  return diffx * diffx + diffy * diffy;
}

// ---------------------------------------------------------------------------------------------------------
// FloatPoint (single precision)

function FloatPoint(x = 0, y = 0) { return { x: f32(x), y: f32(y) }; }

/** FloatPoint::toPoint */
function toPoint(p) { return Point(Math.trunc(p.x + 0.5), Math.trunc(p.y + 0.5)); }

/** FloatPoint::operator*(const FloatPoint &): the dot product */
function fdot(a, b) { return f32(f32(a.x * b.x) + f32(a.y * b.y)); }

/** FloatPoint::operator*(float) */
function fscale(a, l) { return FloatPoint(f32(l * a.x), f32(l * a.y)); }

/** FloatPoint::operator- */
function fsub(a, b) { return FloatPoint(f32(a.x - b.x), f32(a.y - b.y)); }

/** FloatPoint::norm (the squared length) */
function fnorm(a) { return f32(f32(a.x * a.x) + f32(a.y * a.y)); }

// ---------------------------------------------------------------------------------------------------------

export class Vertex {
  /** @param {{x: number, y: number}} p */
  constructor(p) {
    // Location
    this.v = Point(p.x, p.y);
    // Vertex circular list entry
    this._next = null;
    this._prev = null;
    // A* cost variables
    this.costF = 0;
    this.costG = HUGE_DISTANCE;
    // Previous vertex in shortest path
    this.path_prev = null;
  }
}

const CLIST_NEXT = (elm) => elm._next;
const CLIST_PREV = (elm) => elm._prev;
const VERTEX_HAS_EDGES = (v) => v !== CLIST_NEXT(v);

export class CircularVertexList {
  constructor() {
    this._head = null;
  }

  first() { return this._head; }

  insertAtEnd(elm) {
    if (this._head === null) {
      elm._next = elm._prev = elm;
      this._head = elm;
    } else {
      elm._next = this._head;
      elm._prev = this._head._prev;
      this._head._prev = elm;
      elm._prev._next = elm;
    }
  }

  insertHead(elm) {
    this.insertAtEnd(elm);
    this._head = elm;
  }

  static insertAfter(listelm, elm) {
    elm._prev = listelm;
    elm._next = listelm._next;
    listelm._next._prev = elm;
    listelm._next = elm;
  }

  remove(elm) {
    if (elm._next === elm) {
      this._head = null;
    } else {
      if (this._head === elm) this._head = elm._next;
      elm._prev._next = elm._next;
      elm._next._prev = elm._prev;
    }
  }

  empty() { return this._head === null; }

  size() {
    let n = 0;
    for (let v = this.first(); v; v = (v._next === this.first() ? null : v._next)) ++n;
    return n;
  }

  /** Reverse the order of the elements in this circular list. */
  reverse() {
    if (!this._head) return;
    let elm = this._head;
    do {
      const t = elm._prev;
      elm._prev = elm._next;
      elm._next = t;
      elm = elm._next;
    } while (elm !== this._head);
  }

  /** CLIST_FOREACH */
  * [Symbol.iterator]() {
    for (let v = this.first(); v; v = (v._next === this.first() ? null : v._next)) yield v;
  }
}

export class Polygon {
  /** @param {number} t SCI polygon type */
  constructor(t) {
    this.type = t;
    // Circular list of vertices
    this.vertices = new CircularVertexList();
  }
}

/** Pathfinding state */
export class PathfindingState {
  /**
   * @param {number} width
   * @param {number} height
   * @param {{gameId?: string, roomNumber?: number, warn?: (message: string) => void}} [env]
   */
  constructor(width, height, env = {}) {
    // List of all polygons
    this.polygons = [];
    // Start and end points for pathfinding
    this.vertex_start = null;
    this.vertex_end = null;
    // Array of all vertices, used for sorting
    this.vertex_index = null;
    // Total number of vertices
    this.vertices = 0;
    // Point to prepend and append to final path
    this._prependPoint = null;
    this._appendPoint = null;
    // Screen size
    this._width = width;
    this._height = height;
    // The game and room the workarounds look at, and where warnings go
    this._gameId = env.gameId ?? '';
    this._roomNumber = env.roomNumber ?? -1;
    this._warn = env.warn ?? (() => {});
  }

  /**
   * Determines if a point lies on the screen border
   * @returns {boolean} true if p lies on the screen border, false otherwise
   */
  pointOnScreenBorder(p) {
    return (p.x === 0) || (p.x === this._width - 1) || (p.y === 0) || (p.y === this._height - 1);
  }

  /**
   * Determines if an edge lies on the screen border
   * @returns {boolean} true if (p, q) lies on the screen border, false otherwise
   */
  edgeOnScreenBorder(p, q) {
    return ((p.x === 0 && q.x === 0) || (p.y === 0 && q.y === 0)
      || ((p.x === this._width - 1) && (q.x === this._width - 1))
      || ((p.y === this._height - 1) && (q.y === this._height - 1)));
  }

  /**
   * Computes the near point of a point contained in a polygon
   * @param {{x: number, y: number}} p The point
   * @param {Polygon} polygon The polygon
   * @param {{x: number, y: number}} ret Receives the near point of p in polygon on success
   * @returns {number} PF_OK on success, PF_FATAL otherwise
   */
  findNearPoint(p, polygon, ret) {
    let near_p = FloatPoint();
    let dist = HUGE_DISTANCE;

    for (const vertex of polygon.vertices) {
      const p1 = vertex.v;
      const p2 = CLIST_NEXT(vertex).v;

      // Ignore edges on the screen border, except for contained access polygons
      if ((polygon.type !== POLY_CONTAINED_ACCESS) && (this.edgeOnScreenBorder(p1, p2))) continue;

      // Compute near point
      let u = f32(f32((p.x - p1.x) * (p2.x - p1.x) + (p.y - p1.y) * (p2.y - p1.y)) / f32(sqrDist(p1, p2)));

      // Clip to edge
      if (u < 0.0) u = 0.0;
      if (u > 1.0) u = 1.0;

      const new_point = FloatPoint(f32(p1.x + f32(u * (p2.x - p1.x))), f32(p1.y + f32(u * (p2.y - p1.y))));

      const new_dist = sqrDist(p, toPoint(new_point));

      if (new_dist < dist) {
        near_p = new_point;
        dist = new_dist;
      }
    }

    // Find point not contained in polygon
    return find_free_point(near_p, polygon, ret);
  }
}

// ---------------------------------------------------------------------------------------------------------
// The debug dump (ScummVM prints it; here it is returned)

/**
 * One polygon as "type: (x, y) (x, y) … (x0, y0);".
 * @param {{type: number, points: {x: number, y: number}[]}} polygon
 * @returns {string}
 */
export function print_polygon(polygon) {
  let out = `${polygon.type}:`;
  for (const point of polygon.points) out += ` (${point.x}, ${point.y})`;
  if (polygon.points.length) out += ` (${polygon.points[0].x}, ${polygon.points[0].y})`;
  return `${out};`;
}

/**
 * The pathfinding input as ScummVM's debug console shows it.
 * @param {{type: number, points: {x: number, y: number}[]}[] | null} polygons null: there is no polygon list
 * @param {{x: number, y: number}} start
 * @param {{x: number, y: number}} end
 * @param {number} opt
 * @returns {string}
 */
export function print_input(polygons, start, end, opt) {
  const lines = [
    `Start point: (${start.x}, ${start.y})`,
    `End point: (${end.x}, ${end.y})`,
    `Optimization level: ${opt}`,
  ];
  if (polygons) {
    lines.push('Polygons:');
    for (const polygon of polygons) lines.push(print_polygon(polygon));
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------

/**
 * Computes the area of a triangle
 * @returns {number} The area multiplied by two
 */
function area(a, b, c) {
  return (b.x - a.x) * (a.y - c.y) - (c.x - a.x) * (a.y - b.y);
}

/**
 * Determines whether or not a point is to the left of a directed line
 * @returns {boolean} true if c is to the left of (a, b), false otherwise
 */
function left(a, b, c) {
  return area(a, b, c) > 0;
}

/**
 * Determines whether or not three points are collinear
 * @returns {boolean} true if a, b, and c are collinear, false otherwise
 */
function collinear(a, b, c) {
  return area(a, b, c) === 0;
}

/**
 * Determines whether or not a point lies on a line segment
 * @returns {boolean} true if c lies on (a, b), false otherwise
 */
function between(a, b, c) {
  if (!collinear(a, b, c)) return false;

  // Assumes a != b.
  if (a.x !== b.x) return ((a.x <= c.x) && (c.x <= b.x)) || ((a.x >= c.x) && (c.x >= b.x));
  return ((a.y <= c.y) && (c.y <= b.y)) || ((a.y >= c.y) && (c.y >= b.y));
}

/**
 * Determines whether or not two line segments properly intersect
 * @returns {boolean} true if (a, b) properly intersects (c, d), false otherwise
 */
function intersect_proper(a, b, c, d) {
  const ab = (left(a, b, c) && left(b, a, d)) || (left(a, b, d) && left(b, a, c));
  const cd = (left(c, d, a) && left(d, c, b)) || (left(c, d, b) && left(d, c, a));

  return ab && cd;
}

/**
 * Polygon containment test
 * @param {{x: number, y: number}} p The point
 * @param {Polygon} polygon The polygon
 * @returns {number} CONT_INSIDE if p is strictly contained in polygon, CONT_ON_EDGE if p lies on an edge of
 *   polygon, CONT_OUTSIDE otherwise (inverted for contained access polygons)
 */
export function contained(p, polygon) {
  // Number of ray crossing left and right
  let lcross = 0;
  let rcross = 0;

  // Iterate over edges
  for (const vertex of polygon.vertices) {
    const v1 = vertex.v;
    const v2 = CLIST_NEXT(vertex).v;

    // Check if p is a vertex
    if (pointEquals(p, v1)) return CONT_ON_EDGE;

    // Check if edge straddles the ray
    const rstrad = (v1.y < p.y) !== (v2.y < p.y);
    const lstrad = (v1.y > p.y) !== (v2.y > p.y);

    if (lstrad || rstrad) {
      // Compute intersection point x / xq
      let x = v2.x * v1.y - v1.x * v2.y + (v1.x - v2.x) * p.y;
      let xq = v1.y - v2.y;

      // Multiply by -1 if xq is negative (for comparison that follows)
      if (xq < 0) {
        x = -x;
        xq = -xq;
      }

      // Avoid floats by multiplying instead of dividing
      if (rstrad && (x > xq * p.x)) rcross++;
      else if (lstrad && (x < xq * p.x)) lcross++;
    }
  }

  // If we counted an odd number of total crossings the point is on an edge
  if ((lcross + rcross) % 2 === 1) return CONT_ON_EDGE;

  // If there are an odd number of crossings to one side the point is contained in the polygon
  if (rcross % 2 === 1) {
    // Invert result for contained access polygons.
    if (polygon.type === POLY_CONTAINED_ACCESS) return CONT_OUTSIDE;
    return CONT_INSIDE;
  }

  // Point is outside polygon. Invert result for contained access polygons
  if (polygon.type === POLY_CONTAINED_ACCESS) return CONT_INSIDE;

  return CONT_OUTSIDE;
}

/**
 * Computes polygon area
 * @returns {number} The area multiplied by two
 */
function polygon_area(polygon) {
  const first = polygon.vertices.first();
  let size = 0;

  let v = CLIST_NEXT(first);

  while (CLIST_NEXT(v) !== first) {
    size += area(first.v, v.v, CLIST_NEXT(v).v);
    v = CLIST_NEXT(v);
  }

  return size;
}

/**
 * Fixes the vertex order of a polygon if incorrect. Contained access polygons should have their vertices
 * ordered clockwise, all other types anti-clockwise
 */
function fix_vertex_order(polygon) {
  const a = polygon_area(polygon);

  // When the polygon area is positive the vertices are ordered anti-clockwise. When the area is negative the
  // vertices are ordered clockwise
  if (((a > 0) && (polygon.type === POLY_CONTAINED_ACCESS))
      || ((a < 0) && (polygon.type !== POLY_CONTAINED_ACCESS))) {
    polygon.vertices.reverse();
  }
}

/**
 * Determines whether or not a line from a point to a vertex intersects the interior of the polygon, locally
 * at that vertex
 * @returns {number} 1 if the line (p, vertex.v) intersects the interior of the polygon, locally at the
 *   vertex. 0 otherwise
 */
function inside(p, vertex) {
  // Check that it's not a single-vertex polygon
  if (VERTEX_HAS_EDGES(vertex)) {
    const prev = CLIST_PREV(vertex).v;
    const next = CLIST_NEXT(vertex).v;
    const cur = vertex.v;

    if (left(prev, cur, next)) {
      // Convex vertex, line (p, cur) intersects the inside if p is located left of both edges
      if (left(cur, next, p) && left(prev, cur, p)) return 1;
    } else {
      // Non-convex vertex, line (p, cur) intersects the inside if p is located left of either edge
      if (left(cur, next, p) || left(prev, cur, p)) return 1;
    }
  }

  return 0;
}

/**
 * Returns a list of all vertices that are visible from a particular vertex.
 * @param {PathfindingState} s the pathfinding state
 * @param {Vertex} vertex_cur the vertex
 * @returns {Vertex[]} list of vertices that are visible from vert
 */
function visible_vertices(s, vertex_cur) {
  const visVerts = [];

  for (let i = 0; i < s.vertices; i++) {
    const vertex = s.vertex_index[i];

    // Make sure we don't intersect a polygon locally at the vertices
    if ((vertex === vertex_cur) || (inside(vertex.v, vertex_cur)) || (inside(vertex_cur.v, vertex))) continue;

    // Check for intersecting edges
    let j;
    for (j = 0; j < s.vertices; j++) {
      const edge = s.vertex_index[j];
      if (VERTEX_HAS_EDGES(edge)) {
        if (between(vertex_cur.v, vertex.v, edge.v)) {
          // If we hit a vertex, make sure we can pass through it without intersecting its polygon
          if ((inside(vertex_cur.v, edge)) || (inside(vertex.v, edge))) break;

          // This edge won't properly intersect, so we continue
          continue;
        }

        if (intersect_proper(vertex_cur.v, vertex.v, edge.v, CLIST_NEXT(edge).v)) break;
      }
    }

    if (j === s.vertices) visVerts.unshift(vertex);
  }

  return visVerts;
}

/**
 * Searches for a nearby point that is not contained in a polygon
 * @param {{x: number, y: number}} f The (float) point to search nearby
 * @param {Polygon} polygon The polygon
 * @param {{x: number, y: number}} ret Receives the non-contained point on success
 * @returns {number} PF_OK on success, PF_FATAL otherwise
 */
function find_free_point(f, polygon, ret) {
  // Try nearest point first
  let p = Point(Math.floor(f.x + 0.5), Math.floor(f.y + 0.5));

  if (contained(p, polygon) !== CONT_INSIDE) {
    ret.x = p.x;
    ret.y = p.y;
    return PF_OK;
  }

  p = Point(Math.floor(f.x), Math.floor(f.y));

  // Try (x, y), (x + 1, y), (x , y + 1) and (x + 1, y + 1)
  if (contained(p, polygon) === CONT_INSIDE) {
    p.x = int16(p.x + 1);
    if (contained(p, polygon) === CONT_INSIDE) {
      p.y = int16(p.y + 1);
      if (contained(p, polygon) === CONT_INSIDE) {
        p.x = int16(p.x - 1);
        if (contained(p, polygon) === CONT_INSIDE) return PF_FATAL;
      }
    }
  }

  ret.x = p.x;
  ret.y = p.y;
  return PF_OK;
}

/**
 * Computes the intersection point of a line segment and an edge (not including the vertices themselves)
 * @param {{x: number, y: number}} a
 * @param {{x: number, y: number}} b The line segment (a, b)
 * @param {Vertex} vertex The first vertex of the edge
 * @param {{x: number, y: number}} ret Receives the (float) intersection point
 * @returns {number} PF_OK on success, PF_ERROR otherwise
 */
function intersection(a, b, vertex, ret) {
  const c = vertex.v;
  const d = CLIST_NEXT(vertex).v;

  // Numerator and denominator of equations
  const denom = f32(f32(f32(f32(a.x * (d.y - c.y)) + f32(b.x * (c.y - d.y)))
    + f32(d.x * (b.y - a.y))) + f32(c.x * (a.y - b.y)));

  if (denom === 0.0) {
    // Segments are parallel, no intersection
    return PF_ERROR;
  }

  let num = f32(f32(f32(a.x * (d.y - c.y)) + f32(c.x * (a.y - d.y))) + f32(d.x * (c.y - a.y)));

  // Parameters of parametric equations
  const s = f32(num / denom);

  num = f32(-f32(f32(f32(a.x * (c.y - b.y)) + f32(b.x * (a.y - c.y))) + f32(c.x * (b.y - a.y))));

  const t = f32(num / denom);

  if ((0.0 <= s) && (s <= 1.0) && (0.0 < t) && (t < 1.0)) {
    // Intersection found
    ret.x = f32(a.x + f32(s * (b.x - a.x)));
    ret.y = f32(a.y + f32(s * (b.y - a.y)));
    return PF_OK;
  }

  return PF_ERROR;
}

/**
 * Computes the nearest intersection point of a line segment and the polygon set. Intersection points that
 * are reached from the inside of a polygon are ignored as are improper intersections which do not obstruct
 * visibility
 * @param {PathfindingState} s The pathfinding state
 * @param {{x: number, y: number}} p
 * @param {{x: number, y: number}} q The line segment (p, q)
 * @param {{x: number, y: number}} ret Receives, on success, the closest intersection point
 * @returns {number} PF_OK on success, PF_ERROR when no intersections were found, PF_FATAL otherwise
 */
function nearest_intersection(s, p, q, ret) {
  let isec = FloatPoint();
  let ipolygon = null;
  let dist = HUGE_DISTANCE;

  for (const polygon of s.polygons) {
    for (const vertex of polygon.vertices) {
      const new_isec = FloatPoint();

      // Check for intersection with vertex
      if (between(p, q, vertex.v)) {
        // Skip this vertex if we hit it from the inside of the polygon
        if (inside(q, vertex)) {
          new_isec.x = vertex.v.x;
          new_isec.y = vertex.v.y;
        } else {
          continue;
        }
      } else {
        // Check for intersection with edges

        // Skip this edge if we hit it from the inside of the polygon
        if (!left(vertex.v, CLIST_NEXT(vertex).v, q)) continue;

        if (intersection(p, q, vertex, new_isec) !== PF_OK) continue;
      }

      const new_dist = sqrDist(p, toPoint(new_isec));
      if (new_dist < dist) {
        ipolygon = polygon;
        isec = new_isec;
        dist = new_dist;
      }
    }
  }

  if (dist === HUGE_DISTANCE) return PF_ERROR;

  // Find point not contained in polygon
  return find_free_point(isec, ipolygon, ret);
}

/**
 * Checks whether a point is nearby a contained-access polygon (distance 1 pixel)
 * @param {{x: number, y: number}} point the point
 * @param {Polygon} polygon the contained-access polygon
 * @returns {boolean} true when point is nearby polygon, false otherwise
 */
function nearbyPolygon(point, polygon) {
  return ((contained(Point(point.x, point.y + 1), polygon) !== CONT_INSIDE)
      || (contained(Point(point.x, point.y - 1), polygon) !== CONT_INSIDE)
      || (contained(Point(point.x + 1, point.y), polygon) !== CONT_INSIDE)
      || (contained(Point(point.x - 1, point.y), polygon) !== CONT_INSIDE));
}

/**
 * Checks that the start point is in a valid position, and takes appropriate action if it's not.
 * @param {PathfindingState} s the pathfinding state
 * @param {{x: number, y: number}} start the start point
 * @returns {{x: number, y: number} | null} a valid start point on success, null otherwise
 */
function fixup_start_point(s, start) {
  let it = 0;
  const new_start = Point(start.x, start.y);

  while (it !== s.polygons.length) {
    const polygon = s.polygons[it];
    const cont = contained(start, polygon);
    const type = polygon.type;

    switch (type) {
      case POLY_TOTAL_ACCESS:
        // Remove totally accessible polygons that contain the start point
        if (cont !== CONT_OUTSIDE) {
          s.polygons.splice(it, 1);
          continue;
        }
        break;
      case POLY_CONTAINED_ACCESS:
        // Remove contained access polygons that do not contain the start point (containment test is
        // inverted here). SSCI appears to be using a small margin of error here, so we do the same.
        if ((cont === CONT_INSIDE) && !nearbyPolygon(start, polygon)) {
          s.polygons.splice(it, 1);
          continue;
        }
        // Fall through
      case POLY_BARRED_ACCESS:
      case POLY_NEAREST_ACCESS:
        if (cont !== CONT_OUTSIDE) {
          if (s._prependPoint !== null) {
            // We shouldn't get here twice. We need to break in this case, otherwise we'll end in an
            // infinite loop.
            s._warn('AvoidPath: start point is contained in multiple polygons');

            // WORKAROUND: LB2 room 530 has two barred access polygons obstacles with the second completely
            // contained in the first. To walk down the stairs, the script places ego within the inner
            // polygon to walk along a path that's also contained by both polygons. Our algorithm fixes up
            // the start point against the first polygon that contains it, and so the staircase polygon is
            // ignored. Instead ego's start position is set just outside the first (outer) polygon. The
            // destination is then unreachable and so the script proceeds without ego ever walking down the
            // stairs. The workaround is to ignore the fixup against the first polygon.
            const ignoreEarlierPolygon = s._gameId === 'laurabow2'
              && s._roomNumber === 530
              && polygon.vertices.size() === 14;
            if (ignoreEarlierPolygon) {
              s._prependPoint = null;
            } else {
              break;
            }
          }

          if (s.findNearPoint(start, polygon, new_start) !== PF_OK) return null;

          // The original start position is in an invalid location, so we use the moved point and add the
          // original one to the final path later on.
          if (!pointEquals(start, new_start)) s._prependPoint = Point(start.x, start.y);
        }
        break;
      default:
        break;
    }

    ++it;
  }

  return new_start;
}

/**
 * Checks that the end point is in a valid position, and takes appropriate action if it's not.
 * @param {PathfindingState} s the pathfinding state
 * @param {{x: number, y: number}} end the end point
 * @returns {{x: number, y: number} | null} a valid end point on success, null otherwise
 */
function fixup_end_point(s, end) {
  let it = 0;
  const new_end = Point(end.x, end.y);

  while (it !== s.polygons.length) {
    const polygon = s.polygons[it];
    const cont = contained(end, polygon);
    const type = polygon.type;

    switch (type) {
      case POLY_TOTAL_ACCESS:
        // Remove totally accessible polygons that contain the end point
        if (cont !== CONT_OUTSIDE) {
          s.polygons.splice(it, 1);
          continue;
        }
        break;
      case POLY_CONTAINED_ACCESS:
      case POLY_BARRED_ACCESS:
      case POLY_NEAREST_ACCESS:
        if (cont !== CONT_OUTSIDE) {
          if (s._appendPoint !== null) {
            // We shouldn't get here twice. Happens in LB2CD, inside the speakeasy when walking from the
            // speakeasy (room 310) into the bathroom (room 320), after having consulted the notebook
            // (bug #5029). We need to break in this case, otherwise we'll end in an infinite loop.
            s._warn('AvoidPath: end point is contained in multiple polygons');
            break;
          }

          // The original end position is in an invalid location, so we move the point
          if (s.findNearPoint(end, polygon, new_end) !== PF_OK) return null;

          // For near-point access polygons we need to add the original end point to the path after
          // pathfinding.
          if ((type === POLY_NEAREST_ACCESS) && !pointEquals(end, new_end)) s._appendPoint = Point(end.x, end.y);
        }
        break;
      default:
        break;
    }

    ++it;
  }

  return new_end;
}

/**
 * Merges a point into the polygon set. A new vertex is allocated for this point, unless a matching vertex
 * already exists. If the point is on an already existing edge that edge is split up into two edges connected
 * by the new vertex
 * @param {PathfindingState} s The pathfinding state
 * @param {{x: number, y: number}} v The point to merge
 * @returns {Vertex} The vertex corresponding to v
 */
function merge_point(s, v) {
  // Check for already existing vertex
  for (const polygon of s.polygons) {
    for (const vertex of polygon.vertices) {
      if (pointEquals(vertex.v, v)) return vertex;
    }
  }

  const v_new = new Vertex(v);

  // Check for point being on an edge
  for (const polygon of s.polygons) {
    // Skip single-vertex polygons
    if (VERTEX_HAS_EDGES(polygon.vertices.first())) {
      for (const vertex of polygon.vertices) {
        const next = CLIST_NEXT(vertex);

        if (between(vertex.v, next.v, v)) {
          // Split edge by adding vertex
          CircularVertexList.insertAfter(vertex, v_new);
          return v_new;
        }
      }
    }
  }

  // Add point as single-vertex polygon
  const polygon = new Polygon(POLY_BARRED_ACCESS);
  polygon.vertices.insertHead(v_new);
  s.polygons.unshift(polygon);

  return v_new;
}

/**
 * Converts an SCI polygon into a Polygon
 * @param {{type: number, points: {x: number, y: number}[]}} polygon The SCI polygon to convert
 * @returns {Polygon | null} The converted polygon, or null if it has no vertices
 */
export function convert_polygon(polygon) {
  const size = polygon.points.length;

  if (size === 0) {
    // If the polygon has no vertices, we skip it
    return null;
  }

  const poly = new Polygon(polygon.type);

  for (let i = 0; i < size; i++) {
    const vertex = new Vertex(polygon.points[i]);
    poly.vertices.insertHead(vertex);
  }

  fix_vertex_order(poly);

  return poly;
}

/**
 * Changes the polygon list for optimization level 0 (used for keyboard support). Totally accessible polygons
 * are removed and near-point accessible polygons are changed into totally accessible polygons.
 * @param {PathfindingState} s The pathfinding state
 */
function change_polygons_opt_0(s) {
  let it = 0;
  while (it !== s.polygons.length) {
    const polygon = s.polygons[it];

    if (polygon.type === POLY_TOTAL_ACCESS) {
      s.polygons.splice(it, 1);
    } else {
      if (polygon.type === POLY_NEAREST_ACCESS) polygon.type = POLY_TOTAL_ACCESS;
      ++it;
    }
  }
}

/**
 * Converts the SCI input data for pathfinding
 * @param {({type: number, points: {x: number, y: number}[]} | null)[] | null} poly_list Polygon list (null
 *   entries, like polygons without points, are skipped)
 * @param {{x: number, y: number}} start The start point
 * @param {{x: number, y: number}} end The end point
 * @param {number} width
 * @param {number} height
 * @param {number} opt Optimization level (0, 1 or 2)
 * @param {{gameId?: string, roomNumber?: number, warn?: (message: string) => void}} [env]
 * @returns {PathfindingState | null} On success a new pathfinding state, null otherwise
 */
export function convert_polygon_set(poly_list, start, end, width, height, opt, env = {}) {
  const pf_s = new PathfindingState(width, height, env);
  start = Point(start.x, start.y);
  end = Point(end.x, end.y);

  // Convert all polygons
  if (poly_list) {
    for (const node of poly_list) {
      // The node value might be null, in which case there's no polygon to parse.
      // Happens in LB2 floppy - refer to bug #5195
      const polygon = node ? convert_polygon(node) : null;

      if (polygon) pf_s.polygons.push(polygon);
    }
  }

  if (opt === 0) change_polygons_opt_0(pf_s);

  let new_start = fixup_start_point(pf_s, start);

  if (!new_start) {
    pf_s._warn('AvoidPath: Couldn\'t fixup start position for pathfinding');
    return null;
  }

  const new_end = fixup_end_point(pf_s, end);

  if (!new_end) {
    pf_s._warn('AvoidPath: Couldn\'t fixup end position for pathfinding');
    return null;
  }

  if (opt === 0) {
    // Keyboard support. Only the first edge of the path we compute here matches the path returned by SSCI.
    // This is assumed to be sufficient as all known use cases only use the first two vertices of the
    // returned path.
    // Pharkas uses this mode for a secondary polygon set containing rectangular polygons used to block an
    // actor's path.

    // If we have a prepended point, we do nothing here as the actor is in barred territory and should be
    // moved outside of it ASAP. This matches the behavior of SSCI.
    if (!pf_s._prependPoint) {
      // Actor position is OK, find nearest obstacle.
      const err = nearest_intersection(pf_s, start, new_end, new_start);

      if (err === PF_FATAL) {
        pf_s._warn('AvoidPath: error finding nearest intersection');
        return null;
      }

      if (err === PF_OK) pf_s._prependPoint = Point(start.x, start.y);
    }
  } else {
    // WORKAROUND LSL5 room 660. Priority glitch due to us choosing a different path than SSCI. Happens when
    // Patti walks to the control room.
    if (pf_s._gameId === 'lsl5' && (pf_s._roomNumber === 660) && pointEquals(Point(67, 131), new_start)
        && pointEquals(Point(229, 101), new_end)) {
      pf_s._prependPoint = new_start;
      new_start = Point(77, 107);
    }
  }

  // Merge start and end points into polygon set
  pf_s.vertex_start = merge_point(pf_s, new_start);
  pf_s.vertex_end = merge_point(pf_s, new_end);

  // Allocate and build vertex index
  pf_s.vertex_index = [];

  for (const polygon of pf_s.polygons) {
    for (const vertex of polygon.vertices) pf_s.vertex_index.push(vertex);
  }

  pf_s.vertices = pf_s.vertex_index.length;

  return pf_s;
}

/**
 * Computes a shortest path from vertex_start to vertex_end. The caller can construct the resulting path by
 * following the path_prev links from vertex_end back to vertex_start. If no path exists
 * vertex_end.path_prev will be null
 * @param {PathfindingState} s The pathfinding state
 */
export function AStar(s) {
  // Vertices of which the shortest path is known
  const closedSet = new Set();

  // The remaining vertices (the front of ScummVM's list is index 0)
  const openSet = [];

  openSet.unshift(s.vertex_start);
  s.vertex_start.costG = 0;
  s.vertex_start.costF = Math.trunc(f32(Math.sqrt(f32(sqrDist(s.vertex_start.v, s.vertex_end.v)))));

  while (openSet.length !== 0) {
    // Find vertex in open set with lowest F cost
    let vertex_min_it = -1;
    let vertex_min = null;
    let min = HUGE_DISTANCE;

    for (let it = 0; it < openSet.length; ++it) {
      const vertex = openSet[it];
      if (vertex.costF < min) {
        vertex_min_it = it;
        vertex_min = vertex;
        min = vertex.costF;
      }
    }

    // The vertex cost should never be bigger than HUGE_DISTANCE (an assert in ScummVM)
    if (vertex_min === null) break;

    // Check if we are done
    if (vertex_min === s.vertex_end) break;

    // Move vertex from set open to set closed
    closedSet.add(vertex_min);
    openSet.splice(vertex_min_it, 1);

    const visVerts = visible_vertices(s, vertex_min);

    for (const vertex of visVerts) {
      if (closedSet.has(vertex)) continue;

      if (!openSet.includes(vertex)) openSet.unshift(vertex);

      let new_dist = vertex_min.costG + Math.trunc(f32(Math.sqrt(f32(sqrDist(vertex_min.v, vertex.v)))));

      // When travelling to a vertex on the screen edge, we add a penalty score to make this path less
      // appealing.
      // NOTE: If an obstacle has only one vertex on a screen edge, later SSCI pathfinders will treat that
      // vertex like any other, while we apply a penalty to paths traversing it. This difference might lead
      // to problems, but none are known at the time of writing.

      // WORKAROUND: This check is needed in SCI1.1 games, such as LB2. Until our algorithm matches better
      // what SSCI is doing, we exempt certain rooms where the check fails.
      const penaltyWorkaround =
        // QFG1VGA room 81 - Hero gets stuck when walking to the SE corner (bug #6140).
        (s._gameId === 'qfg1vga' && s._roomNumber === 81);

      if (s.pointOnScreenBorder(vertex.v) && !penaltyWorkaround) new_dist += 10000;

      if (new_dist < vertex.costG) {
        vertex.costG = new_dist;
        vertex.costF = vertex.costG + Math.trunc(f32(Math.sqrt(f32(sqrDist(vertex.v, s.vertex_end.v)))));
        vertex.path_prev = vertex_min;
      }
    }
  }
}

/**
 * Builds the final path
 * @param {PathfindingState} p The pathfinding state
 * @returns {{x: number, y: number}[]} The path, ending with the sentinel point
 */
export function output_path(p) {
  let path_len = 0;
  const output = [];
  let vertex = p.vertex_end;
  const unreachable = vertex.path_prev === null;

  if (!unreachable) {
    while (vertex) {
      // Compute path length
      path_len++;
      vertex = vertex.path_prev;
    }
  }

  if (unreachable) {
    // If pathfinding failed we only return the path up to vertex_start

    if (p._prependPoint) output[0] = Point(p._prependPoint.x, p._prependPoint.y);
    else output[0] = Point(p.vertex_start.v.x, p.vertex_start.v.y);

    output[1] = Point(p.vertex_start.v.x, p.vertex_start.v.y);
    output[2] = Point(POLY_LAST_POINT, POLY_LAST_POINT);

    return output;
  }

  let offset = 0;

  if (p._prependPoint) {
    output[offset] = Point(p._prependPoint.x, p._prependPoint.y);
    offset++;
  }

  vertex = p.vertex_end;
  for (let i = path_len - 1; i >= 0; i--) {
    output[offset + i] = Point(vertex.v.x, vertex.v.y);
    vertex = vertex.path_prev;
  }
  offset += path_len;

  if (p._appendPoint) output[offset++] = Point(p._appendPoint.x, p._appendPoint.y);

  // Sentinel
  output[offset] = Point(POLY_LAST_POINT, POLY_LAST_POINT);

  return output;
}

/**
 * kAvoidPath with a start and an end point: the path from `start` to `end` around the polygons.
 * @param {({type: number, points: {x: number, y: number}[]} | null)[] | null} poly_list
 * @param {{x: number, y: number}} start
 * @param {{x: number, y: number}} end
 * @param {number} [opt] optimisation level: 0 (keyboard movement: only the first leg is meaningful), 1 or 2
 * @param {{width?: number, height?: number, gameId?: string, roomNumber?: number,
 *   warn?: (message: string) => void}} [env] `width` × `height` is the walkable screen (320 × 190)
 * @returns {{x: number, y: number}[]} the polyline, ending with the point (POLY_LAST_POINT, POLY_LAST_POINT)
 */
export function avoidPath(poly_list, start, end, opt = 1, env = {}) {
  // SCI1.1 and older games always ran with an internal resolution of 320x200
  const width = env.width ?? 320;
  const height = env.height ?? 190;

  const p = convert_polygon_set(poly_list, start, end, width, height, opt, env);

  if (!p) {
    const warn = env.warn ?? (() => {});
    const input = print_input(poly_list ? poly_list.filter(Boolean) : null, start, end, opt);
    warn(`[avoidpath] Error: pathfinding failed for following input:\n${input}`);
    warn('[avoidpath] Returning direct path from start point to end point');

    return [Point(start.x, start.y), Point(end.x, end.y), Point(POLY_LAST_POINT, POLY_LAST_POINT)];
  }

  // Apply Dijkstra
  AStar(p);

  return output_path(p);
}

/**
 * kAvoidPath with a point and one polygon: is the point in (or on the edge of) the polygon?
 * @param {{x: number, y: number}} point
 * @param {{type: number, points: {x: number, y: number}[]}} sciPolygon its type is ignored
 * @returns {boolean}
 */
export function inPolygon(point, sciPolygon) {
  const polygon = convert_polygon(sciPolygon);

  if (!polygon) return false;

  // Override polygon type to prevent inverted result for contained access polygons
  polygon.type = POLY_BARRED_ACCESS;

  return contained(Point(point.x, point.y), polygon) !== CONT_OUTSIDE;
}

// ---------------------------------------------------------------------------------------------------------
// kIntersections

function PointInRect(point, rectX1, rectY1, rectX2, rectY2) {
  rectX1 = int16(rectX1);
  rectY1 = int16(rectY1);
  rectX2 = int16(rectX2);
  rectY2 = int16(rectY2);
  const top = Math.min(rectY1, rectY2);
  const leftEdge = Math.min(rectX1, rectX2);
  const bottom = int16(Math.max(rectY1, rectY2) + 1);
  const right = int16(Math.max(rectX1, rectX2) + 1);

  // Add a one pixel margin of error (Common::Rect::grow(1), then Common::Rect::contains)
  return (int16(leftEdge - 1) <= point.x) && (point.x < int16(right + 1))
    && (int16(top - 1) <= point.y) && (point.y < int16(bottom + 1));
}

/**
 * kIntersections: the points where a query line crosses a polyline or polygon (the "freeway pathing" of
 * Mixed-Up Mother Goose CD). All arithmetic is in whole pixels and centipixels, as in the interpreter.
 * @param {{x: number, y: number}} qSource start of the query line
 * @param {{x: number, y: number}} qDest end of the query line
 * @param {ArrayLike<number> | ((index: number) => number)} inpBuf the script's array of 16-bit values, indexed
 *   in values: x at `index`, y at `index + 1`; bit 13 of the first x marks a closed polygon
 * @param {number} startIndex index of the first point
 * @param {number} endIndex index of the last point
 * @param {number} stepSize distance between two points, in values
 * @param {boolean} backtrack extend the query line from `qDest` through `qSource` to the screen edge
 * @returns {{x: number, y: number, index: number}[]} each crossing with the index of the end point of the
 *   polygon edge it is on
 */
export function intersections(qSource, qDest, inpBuf, startIndex, endIndex, stepSize, backtrack) {
  const inp = typeof inpBuf === 'function' ? inpBuf : (index) => inpBuf[index] ?? 0;
  let qSourceX = int16(qSource.x);
  let qSourceY = int16(qSource.y);
  const qDestX = int16(qDest.x);
  const qDestY = int16(qDest.y);
  startIndex &= 0xffff;
  endIndex &= 0xffff;
  stepSize &= 0xffff;

  const kVertical = 0x7fffffff;
  const out = [];

  let curIndex = startIndex;

  // Slope and y-intercept of the query line in centipixels
  let qIntercept;
  let qSlope;

  if (qSourceX !== qDestX) {
    // Compute slope of the line and round to nearest centipixel
    qSlope = idiv(1000 * (qSourceY - qDestY), qSourceX - qDestX);

    if (qSlope >= 0) qSlope += 5;
    else qSlope -= 5;

    qSlope = idiv(qSlope, 10);

    // Compute y-intercept in centipixels
    qIntercept = int32((100 * qDestY) - Math.imul(qSlope, qDestX));

    if (backtrack) {
      // If backtrack is set we extend the line from dest to source until we hit a screen edge and place the
      // source point there

      // First we try to place the source point on the left or right screen edge
      if (qSourceX >= qDestX) qSourceX = 319;
      else qSourceX = 0;

      // Compute the y-coordinate
      qSourceY = idiv(int32(Math.imul(qSlope, qSourceX) + qIntercept), 100);

      // If the y-coordinate is off-screen, the point we want is on the top or bottom edge of the screen
      // instead
      if (qSourceY < 0 || qSourceY > 189) {
        if (qSourceY < 0) qSourceY = 0;
        else if (qSourceY > 189) qSourceY = 189;

        // Compute the x-coordinate (a horizontal line whose end is above or below the screen never reaches
        // that edge: ScummVM divides by zero there, we keep the left or right edge)
        if (qSlope !== 0) {
          qSourceX = idiv(int32(idiv(Math.imul(int32((qSourceY * 100) - qIntercept), 10), qSlope) + 5), 10);
        }
      }
    }
  } else {
    // The query line is vertical
    qIntercept = qSlope = kVertical;

    if (backtrack) {
      // If backtrack is set, extend to screen edge
      if (qSourceY >= qDestY) qSourceY = 189;
      else qSourceY = 0;
    }
  }

  let pSourceX = int16(inp(curIndex));
  let pSourceY = int16(inp(curIndex + 1));

  // If it's a polygon, we include the first point again at the end
  let doneIndex;
  if (pSourceX & (1 << 13)) doneIndex = int16(startIndex);
  else doneIndex = int16(endIndex);

  pSourceX &= 0x1ff;

  if (stepSize === 0 && curIndex !== doneIndex) {
    // ScummVM divides by zero when it checks the output buffer, and would never leave its loop
    throw new Error('Intersections: the step between two points of the polyline is 0');
  }

  let guard = 0;

  curIndex = (curIndex + stepSize) & 0xffff;

  for (;;) {
    const pDestX = int16(inp(curIndex)) & 0x1ff;
    const pDestY = int16(inp(curIndex + 1));

    // Slope and y-intercept of the polygon edge in centipixels
    let pIntercept;
    let pSlope;

    if (pSourceX !== pDestX) {
      // Compute slope and y-intercept (as above)
      pSlope = idiv((pDestY - pSourceY) * 1000, pDestX - pSourceX);

      if (pSlope >= 0) pSlope += 5;
      else pSlope -= 5;

      pSlope = idiv(pSlope, 10);

      pIntercept = int32((pDestY * 100) - Math.imul(pSlope, pDestX));
    } else {
      // Polygon edge is vertical
      pSlope = pIntercept = kVertical;
    }

    let foundIntersection = true;
    let intersectionX = 0;
    let intersectionY = 0;

    if (qSlope === pSlope) {
      // If the lines overlap, we test the source and destination points against the poly segment
      if ((pIntercept === qIntercept)
          && PointInRect(Point(pSourceX, pSourceY), qSourceX, qSourceY, qDestX, qDestY)) {
        intersectionX = pSourceX * 100;
        intersectionY = pSourceY * 100;
      } else if ((pIntercept === qIntercept)
          && PointInRect(Point(qDestX, qDestY), pSourceX, pSourceY, pDestX, pDestY)) {
        intersectionX = qDestX * 100;
        intersectionY = qDestY * 100;
      } else {
        // Lines are parallel or segments don't overlap, no intersection
        foundIntersection = false;
      }
    } else {
      // Lines are not parallel
      if (qSlope === kVertical) {
        // Query segment is vertical, polygon segment is not vertical
        intersectionX = qSourceX * 100;
        intersectionY = int32(Math.imul(pSlope, qSourceX) + pIntercept);
      } else if (pSlope === kVertical) {
        // Polygon segment is vertical, query segment is not vertical
        intersectionX = pDestX * 100;
        intersectionY = int32(Math.imul(qSlope, pDestX) + qIntercept);
      } else {
        // Neither line is vertical
        intersectionX = idiv(Math.imul(int32(pIntercept - qIntercept), 100), int32(qSlope - pSlope));
        intersectionY = idiv(int32(Math.imul(intersectionX, pSlope) + Math.imul(pIntercept, 100)), 100);
      }
    }

    if (foundIntersection) {
      // Round back to pixels
      intersectionX = idiv(int32(intersectionX + 50), 100);
      intersectionY = idiv(int32(intersectionY + 50), 100);

      // If intersection point lies on both the query line segment and the poly line segment, add it to the
      // output
      const point = Point(intersectionX, intersectionY);
      if (PointInRect(point, pSourceX, pSourceY, pDestX, pDestY)
          && PointInRect(point, qSourceX, qSourceY, qDestX, qDestY)) {
        out.push({ x: point.x, y: point.y, index: curIndex });
      }
    }

    if (curIndex === doneIndex) {
      // End of polyline/polygon reached
      return out;
    }

    if (++guard > 0x10000) {
      // ScummVM would run on over memory that is not the polygon's
      throw new Error('Intersections: the polyline never reaches its last point (check its indices and step)');
    }

    if (curIndex !== endIndex) {
      // Go to next point in polyline/polygon
      curIndex = (curIndex + stepSize) & 0xffff;
    } else {
      // Wrap-around for polygon case
      curIndex = startIndex;
    }

    // Current destination point is source for the next line segment
    pSourceX = pDestX;
    pSourceY = pDestY;
  }
}

// ---------------------------------------------------------------------------------------------------------
// kMergePoly utility functions

/** Compute square of the distance of p to the segment a-b. */
function pointSegDistance(a, b, p) {
  const ba = FloatPoint(int16(b.x - a.x), int16(b.y - a.y));
  const pa = FloatPoint(int16(p.x - a.x), int16(p.y - a.y));
  const bp = FloatPoint(int16(b.x - p.x), int16(b.y - p.y));

  // Check if the projection of p on the line a-b lies between a and b
  if (fdot(ba, pa) >= 0.0 && fdot(ba, bp) >= 0.0) {
    // If yes, return the (squared) distance of p to the line a-b:
    // translate a to origin, project p and subtract
    const linedist = fnorm(fsub(fscale(ba, f32(fdot(ba, pa) / fdot(ba, ba))), pa));

    return linedist;
  }

  // If no, return the (squared) distance to either a or b, whichever is closest.

  // distance to a:
  const adist = fnorm(pa);
  // distance to b:
  const bdist = fnorm(FloatPoint(int16(p.x - b.x), int16(p.y - b.y)));

  return Math.min(adist, bdist);
}

/**
 * Find intersection between edges of two polygons. Endpoints count, except v2._next.
 * `intp` receives the intersection point (and may be changed when there is none, as in ScummVM).
 */
function segSegIntersect(v1, v2, intp) {
  const a = v1.v;
  const b = v1._next.v;
  const c = v2.v;
  const d = v2._next.v;

  // First handle the endpoint cases manually

  if (collinear(a, b, c) && collinear(a, b, d)) return false;

  if (collinear(a, b, c)) {
    // a, b, c collinear
    // return true/c if c is between a and b
    intp.x = c.x;
    intp.y = c.y;
    if (a.x !== b.x) {
      if ((a.x <= c.x && c.x <= b.x) || (b.x <= c.x && c.x <= a.x)) return true;
    } else {
      if ((a.y <= c.y && c.y <= b.y) || (b.y <= c.y && c.y <= a.y)) return true;
    }
  }

  if (collinear(a, b, d)) {
    intp.x = d.x;
    intp.y = d.y;
    // a, b, d collinear
    // return false/d if d is between a and b
    if (a.x !== b.x) {
      if ((a.x <= d.x && d.x <= b.x) || (b.x <= d.x && d.x <= a.x)) return false;
    } else {
      if ((a.y <= d.y && d.y <= b.y) || (b.y <= d.y && d.y <= a.y)) return false;
    }
  }

  const len_dc = sqrDist(c, d);

  if (!len_dc) throw new Error('MergePoly: zero length edge in polygon (two consecutive points are the same)');

  if (pointSegDistance(c, d, a) <= 2.0) {
    intp.x = a.x;
    intp.y = a.y;
    return true;
  }

  if (pointSegDistance(c, d, b) <= 2.0) {
    intp.x = b.x;
    intp.y = b.y;
    return true;
  }

  // If not an endpoint, call the generic intersection function

  const p = FloatPoint();
  if (intersection(a, b, v2, p) === PF_OK) {
    const ip = toPoint(p);
    intp.x = ip.x;
    intp.y = ip.y;
    return true;
  }
  return false;
}

/**
 * For intersecting polygon segments, determine if
 * - the v2 edge enters polygon 1 at this intersection: positive return value
 * - the v2 edge and the v1 edges are parallel: zero return value
 * - the v2 edge exits polygon 1 at this intersection: negative return value
 */
function intersectDir(v1, v2) {
  const p1 = Point(v1._next.v.x - v1.v.x, v1._next.v.y - v1.v.y);
  const p2 = Point(v2._next.v.x - v2.v.x, v2._next.v.y - v2.v.y);
  return (p1.x * p2.y - p2.x * p1.y);
}

/** Direction of edge in degrees from pos. x-axis, between -180 and 180 */
function edgeDir(v) {
  const p = Point(v._next.v.x - v.v.x, v._next.v.y - v.v.y);
  // Math::rad2deg<float, int>
  let deg = Math.trunc(f32(f32(Math.atan2(p.y, p.x)) * f32(57.2957795130823)));
  if (deg < -180) deg += 360;
  if (deg > 180) deg -= 360;
  return deg;
}

/**
 * For points p1, p2 on the polygon segment v, determine if
 * - p1 lies before p2: negative return value
 * - p1 and p2 are the same: zero return value
 * - p1 lies after p2: positive return value
 */
function liesBefore(v, p1, p2) {
  return sqrDist(v.v, p1) - sqrDist(v.v, p2);
}

// Structure describing an "extension" to the work polygon following edges of the polygon being merged
// (ScummVM's struct Patch):
//
// The patch begins on the point intersection1, being the intersection of the edges starting at
// indexw1/vertexw1 on the work polygon, and at indexp1/vertexp1 on the polygon being merged.
// It ends with the point intersection2, being the analogous intersection.
// `disabled`: if true, this Patch was made superfluous by another Patch.

/** Check if the given vertex on the work polygon is bypassed by this patch. */
function isVertexCovered(p, wi) {
  //         /             v       (outside)
  //  ---w1--1----p----w2--2----
  //         ^             \       (inside)
  if (wi > p.indexw1 && wi <= p.indexw2) return true;

  //         v             /       (outside)
  //  ---w2--2----p----w1--1----
  //         \             ^       (inside)
  if (p.indexw1 > p.indexw2 && (wi <= p.indexw2 || wi > p.indexw1)) return true;

  //         v  /                  (outside)
  //  ---w1--2--1-------p-----
  //     w2  \  ^                  (inside)
  if (p.indexw1 === p.indexw2 && liesBefore(p.vertexw1, p.intersection1, p.intersection2) > 0) {
    return true; // This patch actually covers _all_ vertices on work
  }

  return false;
}

/** Check if patch p1 makes patch p2 superfluous. */
function isPatchCovered(p1, p2) {
  // Same exit and entry points
  if (pointEquals(p1.intersection1, p2.intersection1) && pointEquals(p1.intersection2, p2.intersection2)) {
    return true;
  }

  //           /         *         v       (outside)
  //  ---p1w1--1----p2w1-1---p1w2--2----
  //           ^         *         \       (inside)
  if (p1.indexw1 < p2.indexw1 && p2.indexw1 < p1.indexw2) return true;
  if (p1.indexw1 > p1.indexw2 && (p2.indexw1 > p1.indexw1 || p2.indexw1 < p1.indexw2)) return true;

  //            /         *          v       (outside)
  //  ---p1w1--11----p2w2-2---p1w2--12----
  //            ^         *          \       (inside)
  if (p1.indexw1 < p2.indexw2 && p2.indexw2 < p1.indexw2) return true;
  if (p1.indexw1 > p1.indexw2 && (p2.indexw2 > p1.indexw1 || p2.indexw2 < p1.indexw2)) return true;

  // Opposite of two above situations
  if (p2.indexw1 < p1.indexw1 && p1.indexw1 < p2.indexw2) return false;
  if (p2.indexw1 > p2.indexw2 && (p1.indexw1 > p2.indexw1 || p1.indexw1 < p2.indexw2)) return false;

  if (p2.indexw1 < p1.indexw2 && p1.indexw2 < p2.indexw2) return false;
  if (p2.indexw1 > p2.indexw2 && (p1.indexw2 > p2.indexw1 || p1.indexw2 < p2.indexw2)) return false;

  // The above checks covered the cases where one patch covers the other and the intersections of the
  // patches are on different edges.

  // So, if we passed the above checks, we have to check the order of intersections on edges.

  if (p1.indexw1 !== p1.indexw2) {
    //            /    *              v       (outside)
    //  ---p1w1--11---21--------p1w2--2----
    //     p2w1   ^    *              \       (inside)
    if (p1.indexw1 === p2.indexw1) return (liesBefore(p1.vertexw1, p1.intersection1, p2.intersection1) < 0);

    //            /                *    v       (outside)
    //  ---p1w1--11---------p1w2--21---12----
    //            ^         p2w1   *    \       (inside)
    if (p1.indexw2 === p2.indexw1) return (liesBefore(p1.vertexw2, p1.intersection2, p2.intersection1) > 0);

    // If neither of the above, then the intervals of the polygon covered by patch1 and patch2 are disjoint
    return false;
  }

  // p1w1 == p1w2
  // Also, p1w1/p1w2 isn't strictly between p2

  //            v   /             *      (outside)
  //  ---p1w1--12--11-------p2w1-21----
  //     p1w2   \   ^             *      (inside)

  //            v   /   /               (outside)
  //  ---p1w1--12--21--11---------
  //     p1w2   \   ^   ^               (inside)
  //     p2w1
  if (liesBefore(p1.vertexw1, p1.intersection1, p1.intersection2) > 0) return (p1.indexw1 !== p2.indexw1);

  // CHECKME: This is meaningless if p2w1 != p2w2 ??
  if (liesBefore(p2.vertexw1, p2.intersection1, p2.intersection2) > 0) return false;

  // CHECKME: This is meaningless if p1w1 != p2w1 ??
  if (liesBefore(p2.vertexw1, p2.intersection1, p1.intersection1) <= 0) return false;

  // CHECKME: This is meaningless if p1w2 != p2w1 ??
  if (liesBefore(p2.vertexw1, p2.intersection1, p1.intersection2) >= 0) return false;

  return true;
}

/**
 * Merge a single polygon into the work polygon. If there is an intersection between work and polygon, this
 * function returns true, and replaces the vertex list of work by an extended version, that covers polygon.
 *
 * NOTE: The strategy used matches qfg1new closely, and is a bit error-prone. A more robust strategy would be
 * inserting all intersection points directly into both vertex lists as a first pass. This would make finding
 * the merged polygon a much more straightforward edge-walk, and avoid cases where SSCI's algorithm mixes up
 * the order of multiple intersections on a single edge.
 * @param {Polygon} work
 * @param {Polygon} polygon
 * @returns {boolean}
 */
export function mergeSinglePolygon(work, polygon) {
  const workSize = work.vertices.size();
  const polygonSize = polygon.vertices.size();

  let patchCount = 0;
  const patchList = [];

  let workv = work.vertices._head;
  let polyv = polygon.vertices._head;
  for (let wi = 0; wi < workSize; ++wi, workv = workv._next) {
    for (let pi = 0; pi < polygonSize; ++pi, polyv = polyv._next) {
      const intersection1 = Point(0, 0);
      const intersection2 = Point(0, 0);

      let intersects = segSegIntersect(workv, polyv, intersection1);
      if (!intersects) continue;

      if (intersectDir(workv, polyv) >= 0) continue;

      let angle = 0;
      let baseAngle = edgeDir(workv);

      // We now found the point where an edge of 'polygon' left 'work'.
      // Now find the re-entry point.

      // NOTE: The order in which this searches does not always work properly if the correct patch would
      // only use a single partial edge of poly. Because it starts at polyv._next, it will skip the correct
      // re-entry and proceed to the next.

      let workv2 = workv;
      let polyv2 = polyv._next;

      intersects = false;

      let pi2;
      let wi2 = 0;
      for (pi2 = 0; pi2 < polygonSize; ++pi2, polyv2 = polyv2._next) {
        const newAngle = edgeDir(polyv2);

        let relAngle = newAngle - baseAngle;
        if (relAngle > 180) relAngle -= 360;
        if (relAngle < -180) relAngle += 360;

        angle += relAngle;
        baseAngle = newAngle;

        workv2 = workv;
        for (wi2 = 0; wi2 < workSize; ++wi2, workv2 = workv2._next) {
          intersects = segSegIntersect(workv2, polyv2, intersection2);
          if (!intersects) continue;

          if (intersectDir(workv2, polyv2) > 0) break; // found re-entry point
        }

        if (intersects) break;
      }

      if (!intersects || angle < 0) continue;

      if (patchCount >= 8) throw new Error('MergePoly: Too many patches (the polygons cross in more than 8 places)');

      // convert relative to absolute vertex indices
      pi2 = (pi + 1 + pi2) % polygonSize;
      wi2 = (wi + wi2) % workSize;

      const newPatch = {
        indexw1: wi,
        vertexw1: workv,
        indexp1: pi,
        vertexp1: polyv,
        intersection1,

        indexw2: wi2,
        vertexw2: workv2,
        indexp2: pi2,
        vertexp2: polyv2,
        intersection2,
        disabled: false,
      };
      patchList[patchCount] = newPatch;

      if (patchCount === 0) {
        patchCount++;
        continue;
      }

      let necessary = true;
      for (let i = 0; i < patchCount; ++i) {
        if (isPatchCovered(patchList[i], newPatch)) {
          necessary = false;
          break;
        }
      }

      if (!necessary) continue;

      patchCount++;

      if (patchCount > 1) {
        // check if this patch makes other patches superfluous
        for (let i = 0; i < patchCount - 1; ++i) {
          if (isPatchCovered(newPatch, patchList[i])) patchList[i].disabled = true;
        }
      }
    }
  }

  if (patchCount === 0) return false; // nothing changed

  // Determine merged work by doing a walk over the edges of work, crossing over to polygon when encountering
  // a patch.

  const output = new Polygon(0);

  workv = work.vertices._head;
  for (let wi = 0; wi < workSize; ++wi, workv = workv._next) {
    let covered = false;
    for (let p = 0; p < patchCount; ++p) {
      if (patchList[p].disabled) continue;
      if (isVertexCovered(patchList[p], wi)) {
        covered = true;
        break;
      }
    }

    if (!covered) {
      // Add vertex to output
      output.vertices.insertAtEnd(new Vertex(workv.v));
    }

    // CHECKME: Why is this the correct order in which to process the patches? (What if two of them start on
    // this line segment in the opposite order?)

    for (let p = 0; p < patchCount; ++p) {
      const patch = patchList[p];
      if (patch.disabled) continue;
      if (patch.indexw1 !== wi) continue;
      if (!pointEquals(patch.intersection1, workv.v)) {
        // Add intersection point to output
        output.vertices.insertAtEnd(new Vertex(patch.intersection1));
      }

      // Add vertices from polygon between vertexp1 (excl) and vertexp2 (incl)
      for (polyv = patch.vertexp1._next; polyv !== patch.vertexp2; polyv = polyv._next) {
        output.vertices.insertAtEnd(new Vertex(polyv.v));
      }

      output.vertices.insertAtEnd(new Vertex(patch.vertexp2.v));

      if (!pointEquals(patch.intersection2, patch.vertexp2.v)) {
        // Add intersection point to output
        output.vertices.insertAtEnd(new Vertex(patch.intersection2));
      }

      // TODO: We could continue after the re-entry point here?
    }
  }
  // Remove last vertex if it's the same as the first vertex
  if (output.vertices._head && pointEquals(output.vertices._head.v, output.vertices._head._prev.v)) {
    output.vertices.remove(output.vertices._head._prev);
  }

  // Slight hack: swap vertex lists of output and work polygons.
  work.vertices._head = output.vertices._head;

  return true;
}

/**
 * kMergePoly: extends a polygon so that it also covers every polygon of a list it intersects with.
 * @param {{x: number, y: number}[]} points the polygon to extend (without the sentinel point)
 * @param {({type: number, points: {x: number, y: number}[]} | null)[]} poly_list
 * @returns {{points: {x: number, y: number}[], merged: boolean[]}} `points`: the merged polygon, ending with
 *   the sentinel point; `merged[i]`: polygon i was merged in (the kernel function then adds 0x10 to its type)
 */
export function mergePoly(points, poly_list) {
  // The work polygon which we're going to merge with the polygons in list
  const work = new Polygon(0);

  for (const p of points) work.vertices.insertAtEnd(new Vertex(p));

  const merged = [];

  // TODO: Check behaviour for single-vertex polygons
  for (const node of poly_list) {
    const polygon = node ? convert_polygon(node) : null;
    let intersected = false;

    if (polygon) {
      // CHECKME: Confirm vertex order that convert_polygon and fix_vertex_order output. For now, we
      // re-reverse the order since convert_polygon reads the vertices reversed, and fix up head.
      polygon.vertices.reverse();
      polygon.vertices._head = polygon.vertices._head._next;

      // Merge this polygon into the work polygon if there is an intersection.
      intersected = mergeSinglePolygon(work, polygon);
    }

    merged.push(intersected);
  }

  // Copy work.vertices into the output
  const output = [];
  for (const vertex of work.vertices) {
    if (vertex === work.vertices._head || !pointEquals(vertex.v, vertex._prev.v)) {
      output.push(Point(vertex.v.x, vertex.v.y));
    }
  }

  output.push(Point(POLY_LAST_POINT, POLY_LAST_POINT));

  return { points: output, merged };
}
