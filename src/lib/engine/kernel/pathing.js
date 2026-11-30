// kAvoidPath, kMergePoly and kIntersections: the heap side of ScummVM's engines/sci/engine/kpathing.cpp.
// The algorithms are in ../pathing/avoid-path.js; this module reads the polygon objects and point lists out
// of the heap and stores the results in it.
//
// A Polygon object has the properties `points` (heap address of `size` points), `size` and `type`; a point
// is two little-endian int16 (x, y). The paths returned by AvoidPath and MergePoly are new arrays of points
// ending with (0x7777, 0x7777), which the scripts free themselves.

import { toSigned } from '../sci-version.js';
import {
  POLY_LAST_POINT, POLY_POINT_SIZE,
  avoidPath, inPolygon, intersections, mergePoly, print_input,
} from '../pathing/avoid-path.js';

const HEAP_SIZE = 0x10000;

function readPoint(s, list, offset) {
  const addr = list + offset * POLY_POINT_SIZE;
  return { x: toSigned(s.heap.r16(addr)), y: toSigned(s.heap.r16(addr + 2)) };
}

function writePoint(s, ref, offset, point) {
  const addr = ref + offset * POLY_POINT_SIZE;
  s.heap.w16(addr, point.x & 0xffff);
  s.heap.w16(addr + 2, point.y & 0xffff);
}

/**
 * The heap side of ScummVM's convert_polygon: reads an SCI polygon object.
 * @param {object} s the engine state
 * @param {number} polygon address of the Polygon object
 * @param {string} caller name used in the warnings
 * @param {(message: string) => void} [warn] where the warnings go (default: `s.warn`)
 * @returns {{type: number, points: {x: number, y: number}[]} | null} null when the polygon has no vertices or
 *   its points cannot be read
 */
function readPolygon(s, polygon, caller, warn = (message) => s.warn(message)) {
  const points = s.readSelector(polygon, s.sel.points);
  const size = s.readSelector(polygon, s.sel.size);

  if (size === 0) {
    // If the polygon has no vertices, we skip it
    return null;
  }

  // Check if the target polygon is still valid. It may have been released in the meantime (e.g. in LSL6,
  // room 700, when using the elevator). Refer to bug #4946.
  if (points === 0) {
    warn(`${caller}: Polygon data pointer is invalid, skipping polygon`);
    return null;
  }

  // Make sure that we have enough points
  if (points + size * POLY_POINT_SIZE > HEAP_SIZE) {
    warn(`${caller}: Not enough memory allocated for polygon points. Expected ${size * POLY_POINT_SIZE}, `
      + `got ${HEAP_SIZE - points}. Skipping polygon`);
    return null;
  }

  const result = { type: s.readSelector(polygon, s.sel.type), points: [] };

  for (let i = 0; i < size; i++) result.points.push(readPoint(s, points, i));

  return result;
}

/**
 * Reads the polygons of an SCI list of Polygon objects.
 * @returns {{objects: number[], polygons: ({type: number, points: {x: number, y: number}[]} | null)[]} | null}
 *   null when there is no list; `polygons[i]` is null for a node without object or with unreadable points
 */
function readPolygonList(s, poly_list, caller, warn) {
  if (!poly_list) return null;

  const objects = s.lists.values(poly_list);
  // The node value might be null, in which case there's no polygon to parse.
  // Happens in LB2 floppy - refer to bug #5195
  const polygons = objects.map((value) => (value ? readPolygon(s, value, caller, warn) : null));

  return { objects, polygons };
}

/** Stores a path in newly allocated heap memory and returns its address. */
function allocateOutputArray(s, points) {
  const output = s.heap.alloc(POLY_POINT_SIZE * points.length);
  for (let i = 0; i < points.length; i++) writePoint(s, output, i, points[i]);
  return output;
}

/**
 * The input of an AvoidPath call as text (ScummVM's print_input, for a debugger).
 * @param {object} s the engine state
 * @param {number[]} args the arguments of the kAvoidPath call (6 to 8 of them)
 * @returns {string}
 */
export function printAvoidPathInput(s, args) {
  const start = { x: toSigned(args[0]), y: toSigned(args[1]) };
  const end = { x: toSigned(args[2]), y: toSigned(args[3]) };
  const opt = args.length > 6 ? args[6] : 1;
  const list = readPolygonList(s, args[4], 'print_polygon', () => {});
  return print_input(list ? list.polygons.filter(Boolean) : null, start, end, opt);
}

export const pathingKernels = {
  /**
   * AvoidPath(x, y, polygon): is the point in the polygon?
   * AvoidPath(startX, startY, endX, endY, polygonList, listSize [, opt]): a new array with the path from
   * start to end around the polygons.
   */
  AvoidPath(s, args) {
    const argc = args.length;
    const start = { x: toSigned(args[0]), y: toSigned(args[1]) };

    switch (argc) {
      case 3: {
        const polygon = readPolygon(s, args[2], 'convert_polygon');

        if (!polygon) return 0;

        return inPolygon(start, polygon) ? 1 : 0;
      }
      case 6:
      case 7:
      case 8: {
        const end = { x: toSigned(args[2]), y: toSigned(args[3]) };
        let opt = 1;

        // SCI1.1 and older games always ran with an internal resolution of 320x200
        const poly_list = args[4];
        const width = 320;
        const height = 190;
        if (argc > 6) opt = args[6];

        const list = readPolygonList(s, poly_list, 'convert_polygon');

        const output = avoidPath(list ? list.polygons : null, start, end, opt, {
          width,
          height,
          gameId: s.gameId,
          roomNumber: s.currentRoomNumber(),
          warn: (message) => s.warn(message),
        });

        // Memory is freed by explicit calls to Memory
        return allocateOutputArray(s, output);
      }

      default:
        s.warn(`Unknown AvoidPath subfunction ${argc}`);
        return 0;
    }
  },

  /**
   * Intersections(qSourceX, qSourceY, qDestX, qDestY, inpBuf, startIndex, endIndex, stepSize, outBuf,
   * backtrack): computes intersection points for the "freeway pathing" in MUMG CD. Stores (x, y, index of the
   * polygon point) for each of them in outBuf and returns their number.
   */
  Intersections(s, args) {
    const qSource = { x: toSigned(args[0]), y: toSigned(args[1]) };
    const qDest = { x: toSigned(args[2]), y: toSigned(args[3]) };
    const inpBuf = args[4];
    const startIndex = args[5];
    const endIndex = args[6];
    const stepSize = args[7];
    const outBuf = args[8];
    const backtrack = args[9] !== 0;

    if (!inpBuf || inpBuf + (endIndex + 2) * 2 > HEAP_SIZE) {
      s.warn('Intersections: input buffer invalid');
      return 0;
    }

    const outSize = stepSize ? Math.trunc((endIndex - startIndex + 2) / stepSize) * 3 : 0;
    if (!outBuf || outBuf + outSize * 2 > HEAP_SIZE) {
      s.warn('Intersections: output buffer invalid');
      return 0;
    }

    const found = intersections(qSource, qDest, (index) => s.heap.r16((inpBuf + index * 2) & 0xffff),
      startIndex, endIndex, stepSize, backtrack);

    let outCount = 0;
    for (const point of found) {
      const addr = outBuf + outCount * 6;
      if (addr + 6 > HEAP_SIZE) break;
      s.heap.w16(addr, point.x & 0xffff);
      s.heap.w16(addr + 2, point.y & 0xffff);
      s.heap.w16(addr + 4, point.index);
      outCount++;
    }

    return outCount;
  },

  /**
   * MergePoly(polygonData, polygonList, listSize): this is a quite rare kernel function. An example of when
   * it's called is in QFG1VGA, after killing any monster.
   *
   * It takes a polygon, and extends it to also cover any polygons from the input list with which it
   * intersects. Any of those polygons so covered from the input list are marked by adding 0x10 to their type
   * field. Returns a new array with the merged polygon.
   */
  MergePoly(s, args) {
    // 3 parameters: raw polygon data, polygon list, list size
    const polygonData = args[0];

    // The size of the "work" point list SSCI uses. We use a dynamic one instead
    // const listSize = args[2];

    if (!polygonData) {
      s.warn('kMergePoly: Polygon data pointer is invalid');
      return 0;
    }

    // The work polygon which we're going to merge with the polygons in list
    const work = [];
    for (let i = 0; true; ++i) {
      if (polygonData + (i + 1) * POLY_POINT_SIZE > HEAP_SIZE) {
        s.warn('kMergePoly: Polygon data has no end marker');
        return 0;
      }

      const p = readPoint(s, polygonData, i);
      if (p.x === POLY_LAST_POINT) break;

      work.push(p);
    }

    const list = readPolygonList(s, args[1], 'convert_polygon') ?? { objects: [], polygons: [] };

    const { points, merged } = mergePoly(work, list.polygons);

    // Flag the polygons that were merged
    for (let i = 0; i < merged.length; i++) {
      if (merged[i]) s.writeSelector(list.objects[i], s.sel.type, (list.polygons[i].type + 0x10) & 0xffff);
    }

    return allocateOutputArray(s, points);
  },
};
