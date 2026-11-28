// Room polygons of SCI1.1 games (the obstacles the path finder walks around).
// Port of SCICompanion's Resources/Polygon.cpp and the polygon tool of PicView.cpp
// (GPL-2.0-or-later, (c) Philip Fortier).
//
// SCICompanion doesn't keep polygons in a resource: each pic NNN has a script header poly/NNN.shp next
// to the game, which room scripts include, e.g.
//
//   // 110.shp -- Produced by SCI Companion
//   // This file should only be edited with the SCI Companion polygon editor
//
//   (local
//       P_Default110[11] = (1 PContainedAccess 4 319 189 319 50 0 50 0 189 )
//
//   )
//
// P_Default<pic> holds the room's unnamed polygons: a count, then per polygon its type, point count and
// points. Each named polygon gets a variable of its own (holding a count of 1 and that polygon).
// The room adds them with AddPolygonsToRoom(@P_Default110).
//
// Model (plain data):
//   Polygon = { type: PolygonType, name: string ('' for a default polygon), points: Array<{x, y}> }

import { bytesToString, stringToBytes } from '../core/stream.js';

export const PolygonType = Object.freeze({ TotalAccess: 0, NearestAccess: 1, BarredAccess: 2, ContainedAccess: 3 });

/** Script names of the polygon types, indexed by PolygonType. */
export const POLYGON_TYPE_NAMES = Object.freeze(['PTotalAccess', 'PNearestAccess', 'PBarredAccess', 'PContainedAccess']);

export const POLYGON_FOLDER = 'poly';
export const DEFAULT_POLYGON_NAME = 'P_Default'; // P_Default[nnn] where [nnn] is the pic number
export const ADD_POLYGONS_PROCEDURE = 'AddPolygonsToRoom'; // the export in main of the SCI1.1 template game
/** How close (in pixels, per axis) the pointer must be to grab a polygon's point or edge. */
export const POLYGON_HIT_TEST_MARGIN = 4;

const i16 = (v) => (v << 16) >> 16;

// ---- model ---------------------------------------------------------------------------------------

/** @returns {Polygon} */
export function createPolygon(type = PolygonType.BarredAccess, points = [], name = '') {
  return { type, name, points: points.map((p) => ({ x: p.x, y: p.y })) };
}

export function clonePolygon(polygon) {
  return createPolygon(polygon.type, polygon.points, polygon.name);
}

/** Returns a copy of the polygon with a point added at the end. */
export function appendPolygonPoint(polygon, point) {
  return { ...polygon, points: [...polygon.points, { x: point.x, y: point.y }] };
}

/** Returns a copy without point `index` (unchanged copy when out of range). */
export function deletePolygonPoint(polygon, index) {
  const points = polygon.points.map((p) => ({ ...p }));
  if (index >= 0 && index < points.length) points.splice(index, 1);
  return { ...polygon, points };
}

/** Returns a copy with point `index` moved. */
export function setPolygonPoint(polygon, index, point) {
  const points = polygon.points.map((p) => ({ ...p }));
  if (index >= 0 && index < points.length) points[index] = { x: point.x, y: point.y };
  return { ...polygon, points };
}

/** Returns a copy with a point inserted after point `index` (i.e. on the edge that starts there). */
export function insertPolygonPoint(polygon, index, point) {
  const points = polygon.points.map((p) => ({ ...p }));
  if (index >= 0 && index < points.length) points.splice(index + 1, 0, { x: point.x, y: point.y });
  return { ...polygon, points };
}

// ---- winding order -------------------------------------------------------------------------------

/** @returns {'cw'|'ccw'} winding of the points in screen coordinates (y down) */
export function determineWindingOrder(points) {
  let total = 0;
  for (let i = 0; i < points.length; i++) {
    const cur = points[i], next = points[(i + 1) % points.length];
    total += (next.x - cur.x) * (next.y + cur.y);
  }
  return total < 0 ? 'cw' : 'ccw';
}

/**
 * The interpreter wants contained-access polygons wound counter-clockwise and every other type clockwise;
 * returns the polygon with its points reversed if they are the wrong way round (FixupPolygon).
 */
export function fixupPolygon(polygon) {
  const desired = polygon.type === PolygonType.ContainedAccess ? 'ccw' : 'cw';
  const points = polygon.points.map((p) => ({ ...p }));
  if (determineWindingOrder(points) !== desired) points.reverse();
  return { ...polygon, points };
}

/** Sum of the turning angles of the outline in degrees: +-360 for a simple polygon (CalcTotalAngle). */
export function calcTotalAngle(points) {
  let total = 0, prev = 0;
  for (let i = 0; i < points.length; i++) {
    const cur = points[i], next = points[(i + 1) % points.length];
    const angle = Math.atan2(cur.y - next.y, cur.x - next.x);
    let diff = angle - prev;
    if (diff > Math.PI) diff -= Math.PI * 2;
    else if (diff < -Math.PI) diff += Math.PI * 2;
    total += diff;
    prev = angle;
  }
  return Math.trunc((total * 180) / Math.PI);
}

/** A polygon needs at least three points before the editor accepts it. */
export function isValidPolygon(polygon) {
  return polygon.points.length >= 3;
}

// ---- hit-testing ---------------------------------------------------------------------------------

/** Even-odd test (pnpoly). */
export function pointInPolygon(points, x, y) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i], b = points[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * Whether an actor may stand at (x, y) given the room's polygons (_CanBeInPolygons): it must be inside
 * every contained-access polygon and outside all the others.
 */
export function canBeInPolygons(polygons, x, y) {
  for (const poly of polygons) {
    const inside = pointInPolygon(poly.points, x, y);
    if (poly.type === PolygonType.ContainedAccess ? !inside : inside) return false;
  }
  return true;
}

/** Whole-pixel distance from point p to the segment a-b (SegmentDistToPoint). */
export function segmentDistanceToPoint(a, b, p) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  let u = lengthSq === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq;
  if (u > 1) u = 1;
  else if (u < 0) u = 0;
  const x = a.x + u * dx, y = a.y + u * dy;
  return Math.trunc(Math.sqrt((x - p.x) * (x - p.x) + (y - p.y) * (y - p.y)));
}

/** Index of the first point of the polygon within `margin` pixels of (x, y), or -1. */
export function hitTestPolygonPoint(polygon, x, y, margin = POLYGON_HIT_TEST_MARGIN) {
  for (let i = 0; i < polygon.points.length; i++) {
    const p = polygon.points[i];
    if (Math.max(Math.abs(x - p.x), Math.abs(y - p.y)) <= margin) return i;
  }
  return -1;
}

/**
 * Index of the first edge within `margin` pixels of (x, y), or -1. Edge i runs from point i to point i + 1
 * (wrapping); pass the index to insertPolygonPoint to split that edge.
 */
export function hitTestPolygonEdge(polygon, x, y, margin = POLYGON_HIT_TEST_MARGIN) {
  const n = polygon.points.length;
  for (let i = 0; i < n; i++) {
    if (segmentDistanceToPoint(polygon.points[i], polygon.points[(i + 1) % n], { x, y }) <= margin) return i;
  }
  return -1;
}

// ---- parsing -------------------------------------------------------------------------------------

function tokenize(text) {
  // Comments: // and ; to the end of the line, and /* */ blocks.
  const tokens = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ',') { i++; continue; }
    if (ch === ';' || (ch === '/' && text[i + 1] === '/')) {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if ('()[]='.includes(ch)) { tokens.push(ch); i++; continue; }
    let j = i;
    while (j < n && !' \t\r\n,()[]=;'.includes(text[j])) j++;
    tokens.push(text.slice(i, j));
    i = j;
  }
  return tokens;
}

function toNumber(token) {
  if (token === undefined) return NaN;
  if (/^-?\d+$/.test(token)) return parseInt(token, 10);
  if (/^-?\$[0-9a-fA-F]+$/.test(token)) return (token[0] === '-' ? -1 : 1) * parseInt(token.replace(/^-?\$/, ''), 16);
  return NaN;
}

function extractPolygons(name, values, out) {
  // [count] then per polygon: type, point count, points (_ExtractPolygonsFromStatements)
  let i = 0;
  let count = 0;
  const first = toNumber(values[0]);
  if (!Number.isNaN(first)) {
    count = first;
    i = 1;
  }
  for (let p = 0; p < count && i < values.length; p++) {
    const type = POLYGON_TYPE_NAMES.indexOf(values[i++]);
    if (type < 0) continue;
    let pointCount = toNumber(values[i++]);
    if (Number.isNaN(pointCount)) continue;
    const polygon = { type, name, points: [] };
    while (pointCount > 0 && i < values.length) {
      const x = toNumber(values[i++]);
      if (i < values.length) {
        const y = toNumber(values[i++]);
        if (!Number.isNaN(x) && !Number.isNaN(y)) polygon.points.push({ x: i16(x), y: i16(y) });
      }
      pointCount--;
    }
    out.push(polygon);
  }
}

/**
 * Parses the text of a .shp polygon header, in either script syntax (Studio: `name[n] = (...)`,
 * Sierra: `[name n] = [...]`). Variables whose name starts with "P_Default" hold the unnamed polygons;
 * any other variable is a polygon of that name. Anything that doesn't parse is skipped.
 * @param {string} text
 * @returns {Polygon[]}
 */
export function parsePolygons(text) {
  const tokens = tokenize(text);
  const polygons = [];
  let i = 0;
  const n = tokens.length;
  while (i < n) {
    // Find "(local"
    if (!(tokens[i] === '(' && tokens[i + 1] && tokens[i + 1].toLowerCase() === 'local')) { i++; continue; }
    i += 2;
    let depthDone = false;
    while (i < n && !depthDone) {
      if (tokens[i] === ')') { i++; depthDone = true; break; }
      // A declaration: name | name [ size ] | [ name size ], optionally followed by = value | = ( values ) | = [ values ]
      let name;
      if (tokens[i] === '[') {
        name = tokens[i + 1];
        i += 2;
        while (i < n && tokens[i] !== ']') i++;
        i++;
      } else {
        name = tokens[i++];
        if (tokens[i] === '[') {
          while (i < n && tokens[i] !== ']') i++;
          i++;
        }
      }
      const values = [];
      if (tokens[i] === '=') {
        i++;
        if (tokens[i] === '(' || tokens[i] === '[') {
          const close = tokens[i] === '(' ? ')' : ']';
          i++;
          while (i < n && tokens[i] !== close) values.push(tokens[i++]);
          i++;
        } else if (i < n) {
          values.push(tokens[i++]);
        }
      }
      if (typeof name === 'string' && name.length && values.length) {
        // Names must be longer than the prefix to count as the default polygons, as in the original.
        const isDefault = name.length > DEFAULT_POLYGON_NAME.length && name.startsWith(DEFAULT_POLYGON_NAME);
        extractPolygons(isDefault ? '' : name, values, polygons);
      }
    }
  }
  return polygons;
}

// ---- generating ----------------------------------------------------------------------------------

function polygonValues(polygon) {
  const values = [POLYGON_TYPE_NAMES[polygon.type] ?? POLYGON_TYPE_NAMES[PolygonType.BarredAccess], String(polygon.points.length)];
  for (const p of polygon.points) values.push(String(i16(p.x)), String(i16(p.y)));
  return values;
}

/** "110.shp" */
export function getPolygonFileName(picNumber) {
  return `${picNumber}.shp`;
}

/** "poly/110.shp" - the path of a pic's polygon file inside the game folder. */
export function getPolygonFilePath(picNumber) {
  return `${POLYGON_FOLDER}/${getPolygonFileName(picNumber)}`;
}

/** "P_Default110" - the variable holding the unnamed polygons of a pic. */
export function getDefaultPolygonName(picNumber) {
  return `${DEFAULT_POLYGON_NAME}${picNumber}`;
}

/**
 * The statement a room script uses to add the pic's default polygons (GetSetUpPolyProcedureCall).
 * @param {'studio'|'sci'} [syntax='studio']
 */
export function getAddPolygonsCall(picNumber, syntax = 'studio') {
  const name = getDefaultPolygonName(picNumber);
  return syntax === 'studio' ? `${ADD_POLYGONS_PROCEDURE}(@${name})` : `(${ADD_POLYGONS_PROCEDURE} @${name})`;
}

/**
 * Generates the text of a pic's .shp polygon header (PolygonComponent::Commit).
 * @param {Polygon[]} polygons
 * @param {number} picNumber
 * @param {object} [options]
 * @param {'studio'|'sci'} [options.syntax='studio'] script syntax of the game: SCI Studio syntax
 *   (`//` comments) or Sierra syntax (`;;;` comments)
 * @returns {string}
 */
export function generatePolygons(polygons, picNumber, { syntax = 'studio' } = {}) {
  const sci = syntax === 'sci';
  const comment = sci ? ';;;' : '//';
  const decls = [];
  // Start with the default polygons.
  const defaults = polygons.filter((p) => !p.name);
  const defaultValues = [String(defaults.length)];
  for (const p of defaults) defaultValues.push(...polygonValues(p));
  decls.push([getDefaultPolygonName(picNumber), defaultValues]);
  // Now the named ones: a single polygon each.
  for (const p of polygons) {
    if (p.name) decls.push([p.name, ['1', ...polygonValues(p)]]);
  }

  let out = '';
  if (sci) out += ';;; Sierra Script 1.0 - (do not remove this comment)\n';
  out += `${comment} ${getPolygonFileName(picNumber)} -- Produced by SCI Companion\n`;
  out += `${comment} This file should only be edited with the SCI Companion polygon editor\n`;
  if (sci) {
    out += '(local\n';
    for (const [name, values] of decls) {
      out += values.length > 1 ? `\t[${name} ${values.length}] = [${values.join(' ')}]\n` : `\t${name} = ${values[0]}\n`;
    }
    out += ')\n';
  } else {
    out += '\n(local\n';
    for (const [name, values] of decls) {
      out += values.length > 1 ? `    ${name}[${values.length}] = (${values.join(' ')} )\n` : `    ${name} = ${values[0]}\n`;
    }
    out += '\n)\n';
  }
  return out;
}

// ---- game folder helpers -------------------------------------------------------------------------

/**
 * Reads the polygons of a pic from the game's poly folder.
 * @param {{readFile(name: string): Uint8Array|undefined}} game a core Game
 * @returns {Polygon[]} empty when the pic has no polygon file
 */
export function loadPolygons(game, picNumber) {
  const bytes = game.readFile(getPolygonFilePath(picNumber));
  return bytes ? parsePolygons(bytesToString(bytes)) : [];
}

/** Which script syntax a polygon file (or any script text) is written in. */
export function detectPolygonSyntax(text) {
  return /^\s*;/m.test(text) && !/^\s*\/\//m.test(text) ? 'sci' : 'studio';
}

/**
 * The script syntax of a game, from game.ini ([Game] Language: "sci" = Sierra syntax, "sc" = SCI Studio
 * syntax, which is also the default).
 * @param {{ini?: {get(section: string, key: string, fallback?: string): string|undefined}}} game
 * @returns {'studio'|'sci'}
 */
export function getGameScriptSyntax(game) {
  const value = game.ini?.get('Game', 'Language');
  return typeof value === 'string' && value.trim().toLowerCase() === 'sci' ? 'sci' : 'studio';
}

/**
 * Writes the polygons of a pic to the game's poly folder (creating or replacing poly/NNN.shp). Like the
 * original, the file is written in the game's current script syntax, whatever it was written in before.
 * @param {{writeFile(name: string, bytes: Uint8Array): string, ini?: object}} game a core Game
 * @param {object} [options] `syntax`: 'studio' | 'sci' to override the game's setting
 * @returns {string} the path that was written
 */
export function savePolygons(game, picNumber, polygons, { syntax } = {}) {
  syntax ??= getGameScriptSyntax(game);
  return game.writeFile(getPolygonFilePath(picNumber), stringToBytes(generatePolygons(polygons, picNumber, { syntax })));
}
