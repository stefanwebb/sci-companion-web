// Editing helpers for pics: command constructors, list edits, descriptions, geometry / hit-testing and
// the conversions the pic editor offers. Ports the non-drawing parts of SCICompanion's PicCommands.cpp,
// PicOperations.cpp, PicDoc.cpp, PicView.cpp (CommandModifier, priority bars, palette edits) and
// BitmapToPicDialog.cpp (GPL-2.0-or-later, (c) Philip Fortier).
//
// Everything here is pure: functions take command arrays / pics and return new ones (command objects
// that did not change are reused, which is what PicRenderer#setPic relies on to keep its cache).

import { EGA_COLORS } from '../core/ega.js';
import { createPalette, clonePalette } from './palette.js';
import {
  DEFAULT_PRIORITY_BARS, DEFAULT_EGA_PALETTE, NUM_PRIORITY_BARS, EGA_PALETTE_SIZE,
  DEFAULT_PIC_WIDTH, DEFAULT_PIC_HEIGHT, PIC_WIDTH_MAX, PIC_HEIGHT_MAX, getPicTraits,
} from './pic.js';
import { PicScreenFlags, EGA_MIXED_COLORS, createPicState, drawCommand, createPicScreens } from './pic-render.js';

const i16 = (v) => (v << 16) >> 16;

// ---- command constructors ------------------------------------------------------------------------

export function createLine(xFrom, yFrom, xTo, yTo) {
  return { type: 'line', xFrom: i16(xFrom), yFrom: i16(yFrom), xTo: i16(xTo), yTo: i16(yTo) };
}

/**
 * A pen mark.
 * @param {number} size 0-7
 * @param {number} patternNR 0-119: which spray texture (only matters when `usePattern`)
 * @param {boolean} usePattern textured (spray) instead of solid
 * @param {boolean} rectangle square instead of round
 */
export function createPattern(x, y, size = 0, patternNR = 0, usePattern = false, rectangle = false) {
  return { type: 'pattern', x: i16(x), y: i16(y), size: size & 7, patternNR: patternNR & 0x7f, usePattern: !!usePattern, rectangle: !!rectangle };
}

export function createFill(x, y) {
  return { type: 'fill', x: i16(x), y: i16(y) };
}

/** EGA: draw with entry `index` (0-39) of dither palette `palette` (0-3; the editor always uses 0). */
export function createSetVisual(palette, index) {
  return { type: 'setVisual', palette, index };
}

/** VGA: draw with palette colour `color` (0-255). */
export function createSetVisualVGA(color) {
  return { type: 'setVisual', color: color & 0xff };
}

export function createSetPriority(value) {
  return { type: 'setPriority', value: value & 0xf };
}

export function createSetControl(value) {
  return { type: 'setControl', value: value & 0xff };
}

export function createDisableVisual() { return { type: 'disableVisual' }; }
export function createDisablePriority() { return { type: 'disablePriority' }; }
export function createDisableControl() { return { type: 'disableControl' }; }

/** EGA: replace dither palette `palette` (0-3). `colors`: 40 colour pairs, see makeEgaColor. */
export function createSetPalette(palette, colors = DEFAULT_EGA_PALETTE) {
  const c = new Uint8Array(EGA_PALETTE_SIZE);
  for (let i = 0; i < EGA_PALETTE_SIZE; i++) c[i] = colors[i] ?? 0;
  return { type: 'setPalette', palette, colors: c };
}

/** EGA: change entry `index` (0-39) of dither palette `palette` (0-3) to the colour pair `color`. */
export function createSetPaletteEntry(palette, index, color) {
  return { type: 'setPaletteEntry', palette, index, color: color & 0xff };
}

/** @param {ArrayLike<number>} [bars] 14 y coordinates; the standard bands when omitted */
export function createSetPriorityBars(bars = DEFAULT_PRIORITY_BARS) {
  const b = new Array(NUM_PRIORITY_BARS);
  for (let i = 0; i < NUM_PRIORITY_BARS; i++) b[i] = bars[i] ?? 0;
  return { type: 'setPriorityBars', bars: b };
}

/**
 * An embedded image.
 * @param {{width, height, pixels: Uint8Array, transparentColor?: number}} cel top-down pixels (e.g. a view cel)
 * @param {number} [x=0] @param {number} [y=0] where its top left corner goes
 */
export function createDrawBitmap(cel, x = 0, y = 0) {
  return { type: 'drawBitmap', x, y, width: cel.width, height: cel.height, transparentColor: cel.transparentColor ?? 255, pixels: cel.pixels };
}

/** An ellipse inscribed in the rectangle between the two corners (saved as lines). */
export function createCircle(xFrom, yFrom, xTo, yTo) {
  return { type: 'circle', xFrom: i16(xFrom), yFrom: i16(yFrom), xTo: i16(xTo), yTo: i16(yTo) };
}

// ---- EGA colour pairs ----------------------------------------------------------------------------

/** A dither pair: pixels where (x ^ y) is odd get `color1`, the others `color2` (each 0-15). */
export function makeEgaColor(color1, color2 = color1) {
  return ((color1 & 0xf) << 4) | (color2 & 0xf);
}
export function egaColor1(color) { return (color >> 4) & 0xf; }
export function egaColor2(color) { return color & 0xf; }

// ---- pen styles ----------------------------------------------------------------------------------

/**
 * The pen style for a cell of the 32-cell pen chooser (PatternInfoFromIndex): sizes repeat every 8,
 * cells 8-15 and 24-31 are textured, cells 16-31 are square.
 * @returns {{size, usePattern, rectangle, patternNR}}
 */
export function penStyleFromIndex(index) {
  return { size: index % 8, usePattern: (Math.trunc(index / 8) % 2) !== 0, rectangle: Math.trunc(index / 16) !== 0, patternNR: 0 };
}

/** Inverse of penStyleFromIndex. */
export function indexFromPenStyle(style) {
  return (style.rectangle ? 16 : 0) + (style.usePattern ? 8 : 0) + (style.size & 7);
}

/**
 * The shape of a pen as a small bitmap, for pen choosers and cursors (CreatePatternBitmap).
 * @returns {{width, height, pixels: Uint8Array}} (2*size+2) x (2*size+1), 1 where the pen draws
 */
export function getPenBitmap(size, patternNR = 0, usePattern = false, rectangle = false) {
  size &= 7;
  const width = size * 2 + 2, height = size * 2 + 1;
  const screens = createPicScreens(width, height, { isVGA: true });
  const state = createPicState();
  state.paletteOffset = 0;
  drawCommand(createPattern(size, size, size, patternNR, usePattern, rectangle), screens, state);
  const pixels = new Uint8Array(width * height);
  for (let i = 0; i < pixels.length; i++) pixels[i] = screens.visual[i] === 0 ? 1 : 0;
  return { width, height, pixels };
}

// ---- classification and description --------------------------------------------------------------

/** True for commands that put pixels on a screen from coordinates the user placed (line, pen, fill, circle). */
export function isDrawCommand(command) {
  return command.type === 'line' || command.type === 'pattern' || command.type === 'fill' || command.type === 'circle';
}

/** True for commands that only change the drawing state (colours, enabled screens, palettes, priority bars). */
export function isStateCommand(command) {
  return !isDrawCommand(command) && command.type !== 'drawBitmap';
}

/** PastedCommands_ContainDrawCommands */
export function containsDrawCommands(commands) {
  return commands.some(isDrawCommand);
}

/**
 * The text the original shows for a command in its command list (PicCommand::GetName).
 * @returns {string} e.g. "Line: 10x20 - 30x40", "Pen: 5x6 Pat-C(3-0a)", "Set Visual: 0,12", "Fill: 100x50"
 */
export function describeCommand(command) {
  const c = command;
  switch (c.type) {
    case 'line': return `Line: ${c.xFrom}x${c.yFrom} - ${c.xTo}x${c.yTo}`;
    case 'pattern': {
      const nr = c.usePattern ? `-${(c.patternNR & 0xff).toString(16).padStart(2, '0')}` : '';
      return `Pen: ${c.x}x${c.y} ${c.usePattern ? 'Pat' : 'Sld'}-${c.rectangle ? 'R' : 'C'}(${c.size}${nr})`;
    }
    case 'fill': return `Fill: ${c.x}x${c.y}`;
    case 'setVisual': return c.color !== undefined ? `Set Visual: ${c.color}` : `Set Visual: ${c.palette},${c.index}`;
    case 'setPriority': return `Set Priority: ${c.value}`;
    case 'setControl': return `Set Control: ${c.value}`;
    case 'disableVisual': return 'Disable Visual';
    case 'disablePriority': return 'Disable Priority';
    case 'disableControl': return 'Disable Control';
    case 'setPalette': return `Set palette: ${c.palette}`;
    case 'setPaletteEntry': return `Set palette entry: ${c.palette},${c.index}`;
    case 'setPriorityBars': return 'Set priority bars';
    case 'drawBitmap': return `Image (${c.width}x${c.height}),T:${c.transparentColor}`;
    case 'circle': return `Circle: ${c.xFrom}x${c.yFrom} - ${c.xTo}x${c.yTo}`;
    default: return String(c.type);
  }
}

/** The colour the original gives a command's text in the list (Command_GetColor), as [r, g, b]. */
export function getCommandColor(command) {
  switch (command.type) {
    case 'setPalette':
    case 'setPaletteEntry':
      return [180, 0, 0];
    case 'setVisual':
    case 'setPriority':
    case 'setControl':
      return [0, 0, 180];
    case 'disableVisual':
    case 'disablePriority':
    case 'disableControl':
      return [128, 128, 128];
    case 'fill':
      return [180, 0, 180];
    case 'line':
      return [0, 180, 0];
    default:
      return [0, 0, 0];
  }
}

/** Names of the 16 control colours as scripts know them. */
export const CONTROL_COLOR_NAMES = Object.freeze([
  'ctlBLACK', 'ctlNAVY', 'ctlGREEN', 'ctlTEAL', 'ctlMAROON', 'ctlPURPLE', 'ctlBROWN', 'ctlSILVER',
  'ctlGREY', 'ctlBLUE', 'ctlLIME', 'ctlCYAN', 'ctlRED', 'ctlFUCHSIA', 'ctlYELLOW', 'ctlWHITE',
]);

/**
 * Whether a command can be part of a pic of the given version - use it to filter pasted commands
 * (_AllowCommand): no pen marks in SCI1.1, no EGA palette commands in VGA pics, no priority bar commands
 * where the bars can't be changed, no embedded images in SCI0.
 */
export function isCommandAllowed(command, version) {
  const traits = getPicTraits(version);
  if (!traits.supportsPenCommands && command.type === 'pattern') return false;
  if (traits.isVGA && (command.type === 'setPalette' || command.type === 'setPaletteEntry')) return false;
  if (!traits.isVGA && command.type === 'setVisual' && command.color !== undefined) return false;
  if (traits.isVGA && command.type === 'setVisual' && command.color === undefined) return false;
  if (!traits.canChangePriorityLines && command.type === 'setPriorityBars') return false;
  return true;
}

export function filterCommandsForVersion(commands, version) {
  return commands.filter((c) => isCommandAllowed(c, version));
}

// ---- list edits ----------------------------------------------------------------------------------

const OPPOSITES = {
  setVisual: 'disableVisual', setPriority: 'disablePriority', setControl: 'disableControl',
  disableVisual: 'setVisual', disablePriority: 'setPriority', disableControl: 'setControl',
};
const isSet = (c) => c.type === 'setVisual' || c.type === 'setPriority' || c.type === 'setControl';

/**
 * Inserts commands at `index` (-1 = at the end), as the editor does (InsertCommands): when a single
 * set/disable visual, priority or control command lands right after its opposite, the opposite is removed
 * instead of piling up toggles (and a disable then isn't inserted at all).
 * @returns {{commands: PicCommand[], delta: number}} the new list and how far a draw position at or after
 *   `index` should move
 */
export function insertCommands(commands, index, newCommands) {
  if (!Array.isArray(newCommands)) newCommands = [newCommands];
  if (index < 0 || index > commands.length) index = commands.length;
  if (newCommands.length === 1 && index > 0) {
    const opposite = OPPOSITES[newCommands[0].type];
    if (opposite && commands[index - 1].type === opposite) {
      const out = commands.slice();
      if (isSet(newCommands[0])) {
        out.splice(index - 1, 1, newCommands[0]);
        return { commands: out, delta: 0 };
      }
      out.splice(index - 1, 1);
      return { commands: out, delta: -1 };
    }
  }
  const out = commands.slice();
  out.splice(index, 0, ...newCommands);
  return { commands: out, delta: newCommands.length };
}

/** Removes `count` commands starting at `start`. */
export function removeCommands(commands, start, count = 1) {
  if (start < 0 || start >= commands.length || count <= 0) return commands.slice();
  const out = commands.slice();
  out.splice(start, count);
  return out;
}

/** Removes commands start..end inclusive; -1 means the last command (RemoveCommandRange). */
export function removeCommandRange(commands, start, end) {
  if (start === -1) start = commands.length - 1;
  if (end === -1) end = commands.length - 1;
  return removeCommands(commands, start, end - start + 1);
}

/** Replaces `count` commands at `start` with `newCommands`. */
export function replaceCommands(commands, start, count, newCommands) {
  if (!Array.isArray(newCommands)) newCommands = [newCommands];
  const out = commands.slice();
  out.splice(start, count, ...newCommands);
  return out;
}

/**
 * Where the editor's draw position should be after commands start..end (inclusive) were removed
 * (CPicDoc::RemoveCommandRange).
 */
export function positionAfterRemove(position, start, end) {
  if (end < position) return Math.max(0, position - (end - start + 1));
  if (start < position) return start;
  return position;
}

/** A copy of the pic with another command list. */
export function withCommands(pic, commands) {
  return { ...pic, commands };
}

// ---- geometry ------------------------------------------------------------------------------------

/**
 * The rectangle that contains every coordinate of the drawing commands (PastedCommands_GetBounds).
 * @returns {{left, top, right, bottom}} right / bottom are exclusive
 */
export function getCommandsBounds(commands, width = DEFAULT_PIC_WIDTH, height = DEFAULT_PIC_HEIGHT) {
  let left = width - 1, right = 0, top = height - 1, bottom = 0;
  const add = (x, y) => {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  };
  for (const c of commands) {
    switch (c.type) {
      case 'line':
      case 'circle':
        add(c.xFrom, c.yFrom);
        add(c.xTo, c.yTo);
        break;
      case 'pattern':
      case 'fill':
        add(c.x, c.y);
        break;
      default:
        break;
    }
  }
  return { left, top, right: right + 1, bottom: bottom + 1 };
}

export function ptInRect(rect, x, y) {
  return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
}

function adjustCoord(x, y, a, width, height) {
  const b = a.bounds, n = a.newBounds;
  if (a.hFlip) x = b.right - (x - b.left);
  if (a.vFlip) y = b.bottom - (y - b.top);
  let dx = x - b.left, dy = y - b.top;
  const bw = b.right - b.left, bh = b.bottom - b.top;
  if (bw > 0) dx = Math.trunc((dx * (n.right - n.left)) / bw);
  x = dx + n.left;
  if (bh > 0) dy = Math.trunc((dy * (n.bottom - n.top)) / bh);
  y = dy + n.top;
  if (a.angle) {
    const xCenter = Math.trunc((n.right + n.left) / 2), yCenter = Math.trunc((n.bottom + n.top) / 2);
    const xo = x - xCenter, yo = y - yCenter;
    const rad = (a.angle / 360.0) * 6.28;
    x = Math.trunc(Math.cos(rad) * xo - Math.sin(rad) * yo + xCenter);
    y = Math.trunc(Math.sin(rad) * xo + Math.cos(rad) * yo + yCenter);
  }
  return x >= 0 && y >= 0 && x < width && y < height ? { x, y } : null;
}

/**
 * Moves / stretches / flips / rotates one command (Command_Adjust). Non-drawing commands are returned
 * unchanged.
 * @param {{bounds, newBounds, hFlip?, vFlip?, angle?}} adjust `bounds`: the original rectangle (see
 *   getCommandsBounds), `newBounds`: where it should end up, `angle`: rotation in degrees
 * @returns {PicCommand|null} null when the result would be off screen
 */
export function adjustCommand(command, adjust, width = DEFAULT_PIC_WIDTH, height = DEFAULT_PIC_HEIGHT) {
  switch (command.type) {
    case 'line':
    case 'circle': {
      const from = adjustCoord(command.xFrom, command.yFrom, adjust, width, height);
      if (!from) return null;
      const to = adjustCoord(command.xTo, command.yTo, adjust, width, height);
      if (!to) return null;
      return { ...command, xFrom: from.x, yFrom: from.y, xTo: to.x, yTo: to.y };
    }
    case 'pattern':
    case 'fill': {
      const p = adjustCoord(command.x, command.y, adjust, width, height);
      return p ? { ...command, x: p.x, y: p.y } : null;
    }
    default:
      return command;
  }
}

/** Adjusts pasted commands, dropping the ones that end up off screen (PastedCommands_Adjust). */
export function adjustCommands(commands, adjust, width = DEFAULT_PIC_WIDTH, height = DEFAULT_PIC_HEIGHT) {
  const out = [];
  for (const c of commands) {
    const a = adjustCommand(c, adjust, width, height);
    if (a) out.push(a);
  }
  return out;
}

/** Shifts the coordinates of drawing commands by (dx, dy), dropping those that leave the screen. */
export function offsetCommands(commands, dx, dy, width = DEFAULT_PIC_WIDTH, height = DEFAULT_PIC_HEIGHT) {
  const bounds = getCommandsBounds(commands, width, height);
  const newBounds = { left: bounds.left + dx, top: bounds.top + dy, right: bounds.right + dx, bottom: bounds.bottom + dy };
  return adjustCommands(commands, { bounds, newBounds }, width, height);
}

// ---- hit-testing and moving the points of commands -----------------------------------------------

/**
 * The editable points of the commands of one type, in order (_EnsurateCoordinates). A line contributes
 * its start as { index, first: false } and its end as { index: index + 1, first: true }; a circle its two
 * corners { index, first: true } and { index, first: false }; fills and pen marks { index, first: false }.
 * Pass a hit to beginModify() to edit it.
 * @param {PicCommand[]} commands
 * @param {string} type 'line', 'pattern', 'fill' or 'circle'
 * @param {object} [options]
 * @param {number} [options.upTo] only look at the first `upTo` commands (default: all)
 * @param {number} [options.screens=PicScreenFlags.All] only commands drawn while one of these screens was
 *   enabled count (the original only offers points of the screen being viewed)
 * @returns {Array<{index, x, y, first}>}
 */
export function getCommandPoints(commands, type, { upTo, screens = PicScreenFlags.All } = {}) {
  const out = [];
  const end = Math.min(upTo === undefined || upTo < 0 ? commands.length : upTo, commands.length);
  let enabled = PicScreenFlags.Visual;
  for (let pos = 0; pos < end; pos++) {
    const c = commands[pos];
    switch (c.type) {
      case 'setVisual': enabled |= PicScreenFlags.Visual; break;
      case 'setPriority': enabled |= PicScreenFlags.Priority; break;
      case 'setControl': enabled |= PicScreenFlags.Control; break;
      case 'disableVisual': enabled &= ~PicScreenFlags.Visual; break;
      case 'disablePriority': enabled &= ~PicScreenFlags.Priority; break;
      case 'disableControl': enabled &= ~PicScreenFlags.Control; break;
      default: break;
    }
    if (c.type !== type || (screens & enabled) === 0) continue;
    if (type === 'line') {
      out.push({ index: pos, x: c.xFrom, y: c.yFrom, first: false });
      out.push({ index: pos + 1, x: c.xTo, y: c.yTo, first: true });
    } else if (type === 'circle') {
      out.push({ index: pos, x: c.xFrom, y: c.yFrom, first: true });
      out.push({ index: pos, x: c.xTo, y: c.yTo, first: false });
    } else {
      out.push({ index: pos, x: c.x, y: c.y, first: false });
    }
  }
  return out;
}

/** Squared distance within which the original grabs a point (4 pixels). */
export const HIT_TEST_DISTANCE_SQ = 16;
/** Squared distance within which the original highlights nearby points (30 pixels). */
export const LIGHT_UP_DISTANCE_SQ = 900;

/**
 * The point of a command of `type` closest to (x, y).
 * @param {object} [options] as getCommandPoints, plus `maxDistanceSq` (default HIT_TEST_DISTANCE_SQ)
 * @returns {{index, x, y, first, distanceSq}|null}
 */
export function hitTestCommandPoints(commands, type, x, y, options = {}) {
  const max = options.maxDistanceSq ?? HIT_TEST_DISTANCE_SQ;
  let best = null;
  for (const p of getCommandPoints(commands, type, options)) {
    const d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
    if (d < max && (!best || d < best.distanceSq)) best = { ...p, distanceSq: d };
  }
  return best;
}

/**
 * Starts editing a point found by getCommandPoints / hitTestCommandPoints (CommandModifier::Begin). For
 * lines, the neighbouring line that shares the point is picked up as well, so joined lines stay joined.
 * @returns {object} a modifier for moveModifiedPoint / deleteModifiedPoint / cutModifiedLine
 */
export function beginModify(commands, type, index, first) {
  const m = { type, index, first: !!first, original: null, originalAlt: null };
  if (type === 'line') {
    if (first) {
      m.originalAlt = commands[index - 1];
      const next = commands[index];
      if (next && next.type === 'line' && next.xFrom === m.originalAlt.xTo && next.yFrom === m.originalAlt.yTo) m.original = next;
    } else {
      m.original = commands[index];
      const prev = commands[index - 1];
      if (prev && prev.type === 'line' && prev.xTo === m.original.xFrom && prev.yTo === m.original.yFrom) m.originalAlt = prev;
    }
  } else {
    m.original = commands[index];
  }
  return m;
}

/** The current position of the point a modifier refers to (CommandModifier::GetTransformCoord). */
export function getModifiedPoint(commands, m) {
  if (m.type === 'line') {
    return m.original ? { x: commands[m.index].xFrom, y: commands[m.index].yFrom } : { x: commands[m.index - 1].xTo, y: commands[m.index - 1].yTo };
  }
  const c = commands[m.index];
  if (m.type === 'circle') return m.first ? { x: c.xFrom, y: c.yFrom } : { x: c.xTo, y: c.yTo };
  return { x: c.x, y: c.y };
}

/**
 * Moves the point by (dx, dy) relative to where it was when beginModify was called
 * (CommandModifier::ApplyDifference). Coordinates are kept non-negative.
 * @returns {PicCommand[]} new command list
 */
export function moveModifiedPoint(commands, m, dx, dy) {
  const out = commands.slice();
  const clamp = (v) => Math.max(v, 0);
  if (m.type === 'line') {
    if (m.original) out[m.index] = { ...m.original, xFrom: clamp(m.original.xFrom + dx), yFrom: clamp(m.original.yFrom + dy) };
    if (m.originalAlt) out[m.index - 1] = { ...m.originalAlt, xTo: clamp(m.originalAlt.xTo + dx), yTo: clamp(m.originalAlt.yTo + dy) };
  } else if (m.type === 'circle') {
    const o = m.original;
    out[m.index] = m.first
      ? { ...o, xFrom: clamp(o.xFrom + dx), yFrom: clamp(o.yFrom + dy) }
      : { ...o, xTo: clamp(o.xTo + dx), yTo: clamp(o.yTo + dy) };
  } else {
    const o = m.original;
    out[m.index] = { ...o, x: clamp(o.x + dx), y: clamp(o.y + dy) };
  }
  return out;
}

/**
 * Deletes the point (CommandModifier::Delete): a fill, pen mark or circle disappears; deleting the point
 * between two joined lines merges them into one.
 */
export function deleteModifiedPoint(commands, m) {
  const out = commands.slice();
  if (m.type !== 'line') {
    if (m.index < out.length) out.splice(m.index, 1);
    return out;
  }
  if (m.original) {
    const cur = out[m.index], prev = out[m.index - 1];
    if (prev && prev.type === 'line' && cur.xFrom === prev.xTo && cur.yFrom === prev.yTo) {
      out.splice(m.index, 1);
      out[m.index - 1] = { ...prev, xTo: cur.xTo, yTo: cur.yTo };
    } else {
      out.splice(m.index, 1);
    }
  } else {
    out.splice(m.index - 1, 1);
  }
  return out;
}

/** Removes the line(s) that meet at the point instead of joining them (CommandModifier::CutLine). */
export function cutModifiedLine(commands, m) {
  const out = commands.slice();
  if (m.type === 'line') out.splice(m.index - 1, m.original ? 2 : 1);
  return out;
}

// ---- fake ego ------------------------------------------------------------------------------------

/** y is the bottom of the ego, x its middle - like in the game (HitTestEgoBox). */
export function hitTestEgoBox(xCursor, yCursor, xEgo, yEgo, boxWidth, boxHeight) {
  const half = boxWidth >> 1;
  if (yCursor > yEgo) return false;
  if (yCursor < Math.max(0, yEgo - boxHeight)) return false;
  if (xCursor > half + xEgo) return false;
  if (xCursor < Math.max(0, xEgo - half)) return false;
  return true;
}

/** The rectangle a view cel standing at (xEgo, yEgo) covers (GetViewRect). */
export function getViewRect(xEgo, yEgo, cel) {
  const x = xEgo + (cel.placement?.x ?? 0), y = yEgo + (cel.placement?.y ?? 0);
  return { left: x - (cel.width >> 1), top: y - cel.height, right: x + (cel.width >> 1), bottom: y };
}

export function hitTestView(xCursor, yCursor, xEgo, yEgo, cel) {
  const x = xEgo + (cel.placement?.x ?? 0), y = yEgo + (cel.placement?.y ?? 0);
  if (x < 0 || y < 0) return false;
  return hitTestEgoBox(xCursor, yCursor, x, y, cel.width, cel.height);
}

/** The "base rectangle" of an actor - what is tested against control lines (GetViewBoundsRect; yStep 2). */
export function getViewBoundsRect(xEgo, yEgo, cel, yStep = 2) {
  const left = xEgo - (cel.placement?.x ?? 0) - (cel.width >> 1);
  const bottom = yEgo + 1;
  return { left, top: bottom - yStep, right: left + cel.width, bottom };
}

/**
 * Whether an actor whose base rectangle is `rect` (inclusive on all sides) may stand there: false if any
 * control pixel under it has a colour in `controlMask` (bit n = control colour n; default: white, 0x8000).
 * @param {Uint8Array} control control screen
 */
export function canBeHere(control, width, height, rect, controlMask = 0x8000) {
  const x0 = Math.max(rect.left, 0), y0 = Math.max(rect.top, 0);
  const x1 = Math.min(rect.right, width - 1), y1 = Math.min(rect.bottom, height - 1);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (controlMask & (1 << (control[y * width + x] & 0xf))) return false;
    }
  }
  return true;
}

// ---- priority bars -------------------------------------------------------------------------------

/** The bars in effect for a pic: those of its first setPriorityBars command, else the standard ones. */
export function getPriorityBars(pic) {
  const c = pic.commands.find((cmd) => cmd.type === 'setPriorityBars');
  return c ? c.bars.slice() : [...DEFAULT_PRIORITY_BARS];
}

/**
 * Makes sure the pic has a setPriorityBars command, inserting one with the standard bars at the very
 * start if needed (_EnsurePriorityBarCommand).
 * @returns {{pic, index}} the (possibly new) pic and the index of its setPriorityBars command
 */
export function ensurePriorityBars(pic) {
  const index = pic.commands.findIndex((c) => c.type === 'setPriorityBars');
  if (index >= 0) return { pic, index };
  return { pic: withCommands(pic, [createSetPriorityBars(), ...pic.commands]), index: 0 };
}

/**
 * Moves one priority bar (_MovePriorityBar). The bar can't cross its neighbours or leave the picture.
 * @param {number} barIndex 0-13
 * @param {number} y new position
 * @returns {Pic} new pic
 */
export function setPriorityBar(pic, barIndex, y) {
  const ensured = ensurePriorityBars(pic);
  const command = ensured.pic.commands[ensured.index];
  const bars = command.bars.slice();
  const min = barIndex > 0 ? bars[barIndex - 1] : 0;
  const max = barIndex < NUM_PRIORITY_BARS - 1 ? bars[barIndex + 1] : (pic.height ?? DEFAULT_PIC_HEIGHT) - 1;
  bars[barIndex] = Math.max(min, Math.min(max, y));
  return withCommands(ensured.pic, replaceCommands(ensured.pic.commands, ensured.index, 1, [{ ...command, bars }]));
}

/** Replaces all 14 priority bars. */
export function setPriorityBars(pic, bars) {
  const ensured = ensurePriorityBars(pic);
  return withCommands(ensured.pic, replaceCommands(ensured.pic.commands, ensured.index, 1, [createSetPriorityBars(bars)]));
}

/** The bar within a pixel of `y`, as the original's priority bar gutter does (_HitTestPriorityBar), or -1. */
export function hitTestPriorityBar(y, bars) {
  for (let i = 0; i < NUM_PRIORITY_BARS; i++) {
    if (y >= bars[i] - 1 && y <= bars[i]) return i;
  }
  return -1;
}

// ---- EGA palette editing -------------------------------------------------------------------------

/**
 * The commands that turn the four EGA palettes `oldPalettes` into `newPalettes` (InsertPaletteCommands):
 * whole setPalette commands for each palette that changed when `writeEntire`, else one setPaletteEntry per
 * changed entry. Insert them at the draw position the palettes were taken from (`state.palettes`).
 * @param {Uint8Array} oldPalettes 160 colour pairs @param {Uint8Array} newPalettes 160 colour pairs
 * @returns {PicCommand[]} possibly empty
 */
export function createPaletteCommands(oldPalettes, newPalettes, writeEntire = false) {
  const out = [];
  if (writeEntire) {
    for (let p = 0; p < 4; p++) {
      const a = oldPalettes.subarray(p * EGA_PALETTE_SIZE, (p + 1) * EGA_PALETTE_SIZE);
      const b = newPalettes.subarray(p * EGA_PALETTE_SIZE, (p + 1) * EGA_PALETTE_SIZE);
      if (a.some((v, i) => v !== b[i])) out.push(createSetPalette(p, b));
    }
  } else {
    for (let i = 0; i < 4 * EGA_PALETTE_SIZE; i++) {
      if (oldPalettes[i] !== newPalettes[i]) out.push(createSetPaletteEntry(Math.trunc(i / EGA_PALETTE_SIZE), i % EGA_PALETTE_SIZE, newPalettes[i]));
    }
  }
  return out;
}

// ---- VGA conversions -----------------------------------------------------------------------------

/**
 * Drops every set visual command, and the drawing commands that are left with nothing to draw on - for
 * bringing the priority / control parts of an EGA pic into a VGA game (RemoveSetVisual).
 */
export function removeSetVisual(commands) {
  const out = [];
  let enabled = 0;
  for (const c of commands) {
    let discard = false;
    switch (c.type) {
      case 'setVisual': discard = true; break;
      case 'setControl': enabled |= PicScreenFlags.Control; break;
      case 'setPriority': enabled |= PicScreenFlags.Priority; break;
      case 'disableControl': enabled &= ~PicScreenFlags.Control; break;
      case 'disablePriority': enabled &= ~PicScreenFlags.Priority; break;
      case 'circle':
      case 'fill':
      case 'pattern':
      case 'line':
        discard = enabled === 0;
        break;
      default: break;
    }
    if (!discard) out.push(c);
  }
  return out;
}

/**
 * Replaces the pic's background image (its first drawBitmap command), or adds one at the start of the pic
 * when there is none (_ReplaceDrawVisual), and optionally its palette.
 * @param {Pic} pic a VGA pic
 * @param {{width, height, pixels, transparentColor?}} cel
 * @param {Palette} [palette] new embedded palette (kept when omitted)
 * @returns {Pic} new pic
 */
export function setBackgroundBitmap(pic, cel, palette) {
  const command = createDrawBitmap(cel, cel.x ?? 0, cel.y ?? 0);
  const index = pic.commands.findIndex((c) => c.type === 'drawBitmap');
  let commands;
  if (index >= 0) {
    commands = replaceCommands(pic.commands, index, 1, [command]);
  } else {
    // At the very start - but after the priority bars, which is where an SCI1.1 pic keeps its image.
    const at = pic.commands[0]?.type === 'setPriorityBars' ? 1 : 0;
    commands = [...pic.commands.slice(0, at), command, ...pic.commands.slice(at)];
  }
  const out = { ...pic, commands };
  if (palette) out.palette = palette;
  // SCI1.1 pics grow to the height of their background (up to 200 lines).
  out.height = Math.min(PIC_HEIGHT_MAX, Math.max(pic.height ?? DEFAULT_PIC_HEIGHT, cel.height));
  return out;
}

/** The pic's background image (its first drawBitmap command) or null. */
export function getBackgroundBitmap(pic) {
  return pic.commands.find((c) => c.type === 'drawBitmap') ?? null;
}

/** A copy of the pic with another size (ChangeDimensions): 320 wide, 190 to 200 high. */
export function setPicSize(pic, width, height) {
  return {
    ...pic,
    width: Math.max(1, Math.min(PIC_WIDTH_MAX, width)),
    height: Math.max(1, Math.min(PIC_HEIGHT_MAX, height)),
  };
}

function medianCut(colors, counts, maxColors) {
  // colors: Uint32Array of unique 0xRRGGBB values; counts: occurrences. Returns [{r, g, b}] <= maxColors.
  let boxes = [{ items: Array.from(colors.keys()) }];
  const measure = (box) => {
    let rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0, n = 0;
    for (const i of box.items) {
      const c = colors[i];
      const r = c >> 16, g = (c >> 8) & 0xff, b = c & 0xff;
      if (r < rMin) rMin = r; if (r > rMax) rMax = r;
      if (g < gMin) gMin = g; if (g > gMax) gMax = g;
      if (b < bMin) bMin = b; if (b > bMax) bMax = b;
      n += counts[i];
    }
    const dr = rMax - rMin, dg = gMax - gMin, db = bMax - bMin;
    box.channel = dr >= dg && dr >= db ? 16 : dg >= db ? 8 : 0;
    box.range = Math.max(dr, dg, db);
    box.count = n;
  };
  measure(boxes[0]);
  while (boxes.length < maxColors) {
    let pick = -1, score = 0;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.items.length < 2) continue;
      const s = b.range * Math.sqrt(b.count);
      if (s > score) { score = s; pick = i; }
    }
    if (pick < 0) break;
    const box = boxes[pick];
    const shift = box.channel;
    box.items.sort((a, b) => ((colors[a] >> shift) & 0xff) - ((colors[b] >> shift) & 0xff));
    let acc = 0, cut = 1;
    for (let i = 0; i < box.items.length - 1; i++) {
      acc += counts[box.items[i]];
      if (acc * 2 >= box.count) { cut = i + 1; break; }
      cut = i + 1;
    }
    const a = { items: box.items.slice(0, cut) }, b = { items: box.items.slice(cut) };
    measure(a);
    measure(b);
    boxes.splice(pick, 1, a, b);
  }
  return boxes.map((box) => {
    let r = 0, g = 0, b = 0, n = 0;
    for (const i of box.items) {
      const c = colors[i], k = counts[i];
      r += (c >> 16) * k; g += ((c >> 8) & 0xff) * k; b += (c & 0xff) * k; n += k;
    }
    n = Math.max(1, n);
    return { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) };
  });
}

/**
 * Converts an RGBA image into a cel plus palette for use as a VGA pic background (the conversion behind
 * the original's "import image" dialog, without its dithering options).
 *
 * mode 'quantize' (default): a new palette is generated. Entries of `palette` whose `used` flag is
 *   non-zero are kept as they are (and marked used = 1); the image's colours are reduced to fit the
 *   remaining free entries, which are marked used = 3 - so pass the game's global palette restricted to
 *   the colours the pic must not touch, or nothing to use the whole palette.
 * mode 'match': the image is mapped onto the existing colours of `palette` (its used entries, or the
 *   entries listed in `usableColors`); the palette is returned unchanged.
 *
 * Pixels whose alpha is below `alphaThreshold` become `transparentColor`, which is never used for image
 * colours.
 * @param {{width: number, height: number, data: Uint8Array|Uint8ClampedArray}} image RGBA, e.g. ImageData
 * @param {object} [options]
 * @param {'quantize'|'match'} [options.mode='quantize']
 * @param {Palette} [options.palette] reference palette (see above)
 * @param {Iterable<number>} [options.usableColors] 'match': palette indices that may be used
 * @param {number} [options.transparentColor=255]
 * @param {number} [options.alphaThreshold=128]
 * @returns {{cel: {width, height, transparentColor, pixels}, palette: Palette}}
 */
export function convertImageToVGA(image, { mode = 'quantize', palette, usableColors, transparentColor = 255, alphaThreshold = 128 } = {}) {
  const { width, height, data } = image;
  const total = width * height;
  if (!(width > 0 && height > 0) || data.length < total * 4) throw new Error('The image to import is empty or malformed');
  const pixels = new Uint8Array(total);
  const outPalette = palette ? clonePalette(palette) : createPalette();

  // Unique opaque colours.
  const index = new Map();
  const list = [];
  const counts = [];
  const pixelColor = new Int32Array(total);
  for (let i = 0; i < total; i++) {
    if (data[i * 4 + 3] < alphaThreshold) {
      pixelColor[i] = -1;
      continue;
    }
    const key = (data[i * 4] << 16) | (data[i * 4 + 1] << 8) | data[i * 4 + 2];
    let k = index.get(key);
    if (k === undefined) {
      k = list.length;
      index.set(key, k);
      list.push(key);
      counts.push(0);
    }
    counts[k]++;
    pixelColor[i] = k;
  }

  let slots; // palette indices image colours may map to
  if (mode === 'match') {
    slots = usableColors ? [...usableColors] : outPalette.colors.map((c, i) => (c.used ? i : -1)).filter((i) => i >= 0);
    slots = slots.filter((i) => i !== transparentColor && i >= 0 && i < 256);
    if (!slots.length) throw new Error('The palette has no colours the image could be matched to');
  } else {
    slots = [];
    for (let i = 0; i < 256; i++) {
      if (i === transparentColor) continue;
      if (!palette || !palette.colors[i].used) slots.push(i);
      else outPalette.colors[i] = { ...palette.colors[i], used: 1 };
    }
    if (!slots.length) throw new Error('The palette has no free entries for the image');
    const reduced = medianCut(Uint32Array.from(list), counts, slots.length);
    reduced.forEach((c, i) => { outPalette.colors[slots[i]] = { r: c.r, g: c.g, b: c.b, used: 3 }; });
    slots = slots.slice(0, reduced.length);
  }

  // Map each unique colour to its nearest slot.
  const nearest = new Uint8Array(list.length);
  for (let k = 0; k < list.length; k++) {
    const r = list[k] >> 16, g = (list[k] >> 8) & 0xff, b = list[k] & 0xff;
    let best = slots[0], bestD = Infinity;
    for (const s of slots) {
      const c = outPalette.colors[s];
      const d = (c.r - r) * (c.r - r) + (c.g - g) * (c.g - g) + (c.b - b) * (c.b - b);
      if (d < bestD) { bestD = d; best = s; }
    }
    nearest[k] = best;
  }
  for (let i = 0; i < total; i++) pixels[i] = pixelColor[i] < 0 ? transparentColor : nearest[pixelColor[i]];
  return { cel: { width, height, transparentColor, pixels }, palette: outPalette };
}

/**
 * Lays `cel` over an existing background: transparent pixels of `cel` (and everything outside it) show
 * the background (_Overlay). The result has the background's size.
 */
export function overlayBitmap(cel, background) {
  const pixels = background.pixels.slice();
  for (let y = 0; y < Math.min(cel.height, background.height); y++) {
    for (let x = 0; x < Math.min(cel.width, background.width); x++) {
      const v = cel.pixels[y * cel.width + x];
      if (v !== cel.transparentColor) pixels[y * background.width + x] = v;
    }
  }
  return { width: background.width, height: background.height, transparentColor: background.transparentColor, pixels };
}

/**
 * Imports an RGBA image as the background of a VGA pic: converts it (convertImageToVGA), then replaces
 * the pic's background image and palette (the original's "Import image" for VGA pics).
 * @param {Pic} pic a VGA pic
 * @param {{width, height, data}} image at most 320 x 200; larger images are cropped
 * @param {object} [options] convertImageToVGA options, plus:
 * @param {boolean} [options.overlay=false] keep the current background where the image is transparent
 * @param {number} [options.insertAt] SCI1 only: instead of replacing the background, insert the image as an
 *   additional drawBitmap command at this command index, matched to the pic's existing palette
 * @returns {Pic} new pic
 */
export function importBackgroundVGA(pic, image, options = {}) {
  if (!pic.isVGA) throw new Error('Only VGA pics can have a background image; use convertImageToEGACommands for EGA pics');
  const maxW = pic.width ?? DEFAULT_PIC_WIDTH;
  let img = image;
  if (image.width > maxW || image.height > PIC_HEIGHT_MAX) {
    const w = Math.min(image.width, maxW), h = Math.min(image.height, PIC_HEIGHT_MAX);
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) data.set(image.data.subarray(y * image.width * 4, y * image.width * 4 + w * 4), y * w * 4);
    img = { width: w, height: h, data };
  }
  if (options.insertAt !== undefined) {
    const { cel } = convertImageToVGA(img, { ...options, mode: 'match', palette: options.palette ?? pic.palette ?? undefined });
    return withCommands(pic, insertCommands(pic.commands, options.insertAt, [createDrawBitmap(cel)]).commands);
  }
  const converted = convertImageToVGA(img, options);
  let cel = converted.cel;
  const current = getBackgroundBitmap(pic);
  if (options.overlay && current) cel = overlayBitmap(cel, current);
  return setBackgroundBitmap(pic, cel, converted.palette);
}

// ---- image to EGA commands -----------------------------------------------------------------------

function mixPlain(i, j) {
  const a = EGA_COLORS[i], b = EGA_COLORS[j];
  return [(a[0] + b[0]) >> 1, (a[1] + b[1]) >> 1, (a[2] + b[2]) >> 1];
}

const brightness = (i) => EGA_COLORS[i][0] + EGA_COLORS[i][1] + EGA_COLORS[i][2];
const rgbDistance = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/**
 * The colour pairs the image converter can choose from (FillCOLORREFArray):
 *   'all'    the 136 distinct pairs (darker colour first),
 *   'solid'  the 16 pure colours,
 *   'smooth' pairs of colours that are close enough to blend well.
 * @returns {number[]} colour pair bytes
 */
export function getEgaColorSet(kind = 'all') {
  const out = [];
  for (let i = 0; i < 16; i++) {
    for (let j = i; j < 16; j++) {
      const swap = brightness(i) > brightness(j);
      const pair = makeEgaColor(swap ? j : i, swap ? i : j);
      if (kind === 'solid') {
        if (i === j) out.push(pair);
      } else if (kind === 'smooth') {
        if (Math.trunc(Math.sqrt(rgbDistance(EGA_COLORS[i], EGA_COLORS[j]))) < 200) out.push(pair);
      } else {
        out.push(pair);
      }
    }
  }
  return out;
}

/**
 * The colour pair from `set` that looks most like (r, g, b) (GetClosestEGAColorFromSet, RGB distance).
 * Ties go to the pair whose two colours are most alike.
 * @param {ArrayLike<number>} set colour pair bytes
 * @param {boolean} [gammaCorrected=true] blend the pair in linear light rather than averaging
 */
export function findClosestEgaColor(r, g, b, set, gammaCorrected = true) {
  let closest = Infinity, leastDithered = Infinity, result = 0;
  const target = [r, g, b];
  for (let k = 0; k < set.length; k++) {
    const pair = set[k];
    const mixed = gammaCorrected ? EGA_MIXED_COLORS[pair] : mixPlain(pair >> 4, pair & 0xf);
    const closeness = rgbDistance(mixed, target);
    if (closeness > closest) continue;
    let use = true;
    if (closeness === closest) {
      const ditherness = rgbDistance(EGA_COLORS[pair >> 4], EGA_COLORS[pair & 0xf]);
      if (ditherness < leastDithered) leastDithered = ditherness;
      else use = false;
    }
    if (use) {
      closest = closeness;
      result = pair;
    }
  }
  return result;
}

/**
 * Turns an RGBA image into EGA pic commands that reproduce it with horizontal lines and dots (the
 * original's "Import image" for EGA pics; the colour matching offers only its plain RGB metric).
 *
 * The commands are: a setPalette for palette 0 holding the colours that were chosen (unless `picPalette`
 * is given), then for each colour a setVisual followed by lines / size 0 pen marks. Insert them into an EGA pic
 * with insertCommands. The result can be large: check the size of writePic's output (the limit is 64K).
 *
 * @param {{width, height, data}} image RGBA; cropped to 320 x 190
 * @param {object} [options]
 * @param {'all'|'solid'|'smooth'} [options.colorSet='all'] which colour pairs may be used (getEgaColorSet)
 * @param {Uint8Array} [options.picPalette] use exactly these 40 colour pairs (the pic's current palette 0,
 *   `state.palettes.subarray(0, 40)`) instead of choosing colours; no setPalette command is produced
 * @param {number} [options.maxColors=40] how many different colour pairs to use (at most 40)
 * @param {boolean} [options.ignoreWhite=false] don't draw white areas that touch the left or right edge
 * @param {boolean} [options.gammaCorrected=true]
 * @returns {PicCommand[]}
 */
export function convertImageToEGACommands(image, { colorSet = 'all', picPalette, maxColors = EGA_PALETTE_SIZE, ignoreWhite = false, gammaCorrected = true } = {}) {
  const width = Math.min(image.width, DEFAULT_PIC_WIDTH), height = Math.min(image.height, DEFAULT_PIC_HEIGHT);
  if (!(width > 0 && height > 0)) throw new Error('The image to import is empty');
  const src = image.data;
  const total = width * height;
  const WHITE = 0xff;

  // Figure out which colour pair each pixel maps to, and how often each pair appears.
  const set = picPalette ? Array.from(picPalette.subarray(0, EGA_PALETTE_SIZE)) : getEgaColorSet(colorSet);
  const ega = new Uint8Array(total);
  const colorCounts = new Int32Array(256);
  const cache = new Map();
  const closest = (rgbKey, candidates) => {
    const key = rgbKey;
    let v = cache.get(key);
    if (v === undefined) {
      v = findClosestEgaColor(rgbKey >> 16, (rgbKey >> 8) & 0xff, rgbKey & 0xff, candidates, gammaCorrected);
      cache.set(key, v);
    }
    return v;
  };
  const rgbAt = (i) => {
    const y = Math.trunc(i / width), x = i - y * width;
    const o = (y * image.width + x) * 4;
    // Transparent pixels are treated as white (the pic's background).
    if (src[o + 3] < 128) return 0xffffff;
    return (src[o] << 16) | (src[o + 1] << 8) | src[o + 2];
  };
  for (let i = 0; i < total; i++) {
    const c = closest(rgbAt(i), set);
    ega[i] = c;
    colorCounts[c]++;
  }

  // The most common colours make up the palette.
  let colors;
  if (picPalette) {
    colors = set;
  } else {
    colors = [];
    const limit = Math.max(1, Math.min(maxColors, EGA_PALETTE_SIZE));
    for (let n = 0; n < limit; n++) {
      let best = -1, count = 0;
      for (let j = 0; j < 256; j++) {
        if (colorCounts[j] > count) { count = colorCounts[j]; best = j; }
      }
      if (best === -1) break;
      colors.push(best);
      colorCounts[best] = 0;
    }
    // Pixels of a colour that didn't make it are matched again, against the chosen ones.
    const chosen = new Uint8Array(256);
    for (const c of colors) chosen[c] = 1;
    cache.clear();
    for (let i = 0; i < total; i++) {
      if (!chosen[ega[i]]) ega[i] = closest(rgbAt(i), colors);
    }
  }
  const cColors = colors.length;
  const paletteIndexOf = new Int16Array(256).fill(0);
  for (let i = cColors - 1; i >= 0; i--) paletteIndexOf[colors[i]] = i;

  const commands = [];
  if (!picPalette) {
    const pal = new Uint8Array(EGA_PALETTE_SIZE);
    pal.set(colors);
    commands.push({ type: 'setPalette', palette: 0, colors: pal });
  }

  // For each line, order the colours by how many fragments of them the line has.
  const orderedPerLine = new Array(height);
  const fragments = new Int32Array(256);
  for (let line = 0; line < height; line++) {
    fragments.fill(0);
    const row = line * width;
    let cur = ega[row];
    let startFragment = 0, endFragment = 0;
    for (let x = 1; x < width; x++) {
      const color = ega[row + x];
      if (color !== cur) {
        // A single dot counts less than a real fragment (dots are cheap), but every colour must be
        // counted at least once or it would be left out of the line.
        if (startFragment === endFragment) {
          if (fragments[cur] === 0) fragments[cur]++;
        } else {
          fragments[cur]++;
        }
        startFragment = endFragment = x;
        cur = color;
      } else {
        endFragment = x;
      }
    }
    fragments[cur]++;
    // Drawing white first on every line is essential when white is being ignored.
    if (ignoreWhite) fragments[WHITE] = DEFAULT_PIC_WIDTH + 1;
    const ordered = [];
    for (let i = 0; i < cColors; i++) {
      let count = 0, best = 0;
      for (let j = 0; j < cColors; j++) {
        if (fragments[colors[j]] > count) { count = fragments[colors[j]]; best = j; }
      }
      if (count === 0) break;
      ordered.push(colors[best]);
      fragments[colors[best]] = 0;
    }
    orderedPerLine[line] = ordered;
  }

  // Draw colour position by colour position: a run of the current colour may run across pixels whose
  // colours are drawn later (they will be painted over), which keeps the number of lines down.
  const currentPos = new Int32Array(height);
  for (let pos = 0; pos < cColors; pos++) {
    for (let line = 0; line < height; line++) {
      if (!(pos < orderedPerLine[line].length && currentPos[line] === pos)) continue;
      const color = orderedPerLine[line][pos];
      commands.push({ type: 'setVisual', palette: 0, index: paletteIndexOf[color] });
      for (let real = line; real < height; real++) {
        const ordered = orderedPerLine[real];
        if (ordered[pos] !== color) continue;
        const row = real * width;
        for (let x = 0; x < width; x++) {
          if (ega[row + x] !== color) continue;
          const xStart = x;
          let xLastExact = xStart;
          for (; x < width; x++) {
            const c = ega[row + x];
            if (c === color) {
              xLastExact = x;
              continue;
            }
            // Can't run across a colour that has already been drawn.
            let used = false;
            for (let k = 0; k < pos; k++) {
              if (ordered[k] === c) { used = true; break; }
            }
            if (used) break;
          }
          const xEnd = xLastExact;
          if (!(ignoreWhite && color === WHITE && (xStart === 0 || xEnd === width - 1))) {
            if (xStart === xEnd) commands.push({ type: 'pattern', x: xStart, y: real, size: 0, patternNR: 0, usePattern: false, rectangle: false });
            else commands.push({ type: 'line', xFrom: xStart, yFrom: real, xTo: xEnd, yTo: real });
          }
        }
        currentPos[real]++;
      }
    }
  }
  return commands;
}
