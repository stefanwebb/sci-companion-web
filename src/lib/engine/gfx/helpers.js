// Shared graphics types and constants for the 16-bit SCI graphics classes.
// Ported from ScummVM: common/rect.h, engines/sci/graphics/helpers.h, screen.h, text16.h and event.h.

/** Common::Point: a plain x/y pair. */
export class Point {
  /**
   * @param {number} [x]
   * @param {number} [y]
   */
  constructor(x = 0, y = 0) {
    this.x = x;
    this.y = y;
  }

  clone() { return new Point(this.x, this.y); }

  equals(p) { return this.x === p.x && this.y === p.y; }
}

/**
 * Common::Rect. `right` and `bottom` are exclusive: a rect covers the pixels
 * left <= x < right, top <= y < bottom.
 *
 * Constructors, as in C++: `new Rect()` (all zero), `new Rect(w, h)` (0, 0, w, h) and
 * `new Rect(left, top, right, bottom)`. Unlike the C++ class the four-argument form does not assert
 * that the rect is valid: scripts do hand in upside-down rectangles.
 */
export class Rect {
  constructor(a, b, c, d) {
    if (c === undefined) {
      this.left = 0;
      this.top = 0;
      this.right = a ?? 0;
      this.bottom = b ?? 0;
    } else {
      this.left = a;
      this.top = b;
      this.right = c;
      this.bottom = d;
    }
  }

  /** A Rect from any object with left/top/right/bottom (for example a saved state). */
  static from(o) { return new Rect(o.left, o.top, o.right, o.bottom); }

  width() { return this.right - this.left; }

  height() { return this.bottom - this.top; }

  setWidth(w) { this.right = this.left + w; }

  setHeight(h) { this.bottom = this.top + h; }

  clone() { return new Rect(this.left, this.top, this.right, this.bottom); }

  /** Copies the four edges of another rect into this one (C++ assignment). */
  copyFrom(r) {
    this.left = r.left;
    this.top = r.top;
    this.right = r.right;
    this.bottom = r.bottom;
    return this;
  }

  equals(r) {
    return this.left === r.left && this.top === r.top && this.right === r.right && this.bottom === r.bottom;
  }

  /**
   * contains(x, y), contains(point) or contains(rect).
   * A point on the right or bottom edge is outside; a rect must lie fully inside.
   */
  contains(x, y) {
    if (typeof x === 'object') {
      if ('left' in x) {
        return this.left <= x.left && x.right <= this.right && this.top <= x.top && x.bottom <= this.bottom;
      }
      return this.contains(x.x, x.y);
    }
    return this.left <= x && x < this.right && this.top <= y && y < this.bottom;
  }

  intersects(r) {
    return this.left < r.right && r.left < this.right && this.top < r.bottom && r.top < this.bottom;
  }

  /** Grows this rect to the bounding box of itself and `r`. */
  extend(r) {
    this.left = Math.min(this.left, r.left);
    this.right = Math.max(this.right, r.right);
    this.top = Math.min(this.top, r.top);
    this.bottom = Math.max(this.bottom, r.bottom);
  }

  /** Moves every edge outwards by `offset` (inwards when negative). */
  grow(offset) {
    this.top -= offset;
    this.left -= offset;
    this.bottom += offset;
    this.right += offset;
  }

  /**
   * Clips this rect to `r`, edge by edge, exactly like Common::Rect::clip: a rect that lies
   * completely outside `r` collapses onto the nearest edge of `r` (and so becomes empty).
   */
  clip(r) {
    if (this.top < r.top) this.top = r.top;
    else if (this.top > r.bottom) this.top = r.bottom;

    if (this.left < r.left) this.left = r.left;
    else if (this.left > r.right) this.left = r.right;

    if (this.bottom > r.bottom) this.bottom = r.bottom;
    else if (this.bottom < r.top) this.bottom = r.top;

    if (this.right > r.right) this.right = r.right;
    else if (this.right < r.left) this.right = r.left;
  }

  isEmpty() { return this.left >= this.right || this.top >= this.bottom; }

  isValidRect() { return this.left <= this.right && this.top <= this.bottom; }

  /** Moves the top-left corner to (x, y), keeping the size. */
  moveTo(x, y) {
    this.bottom += y - this.top;
    this.right += x - this.left;
    this.top = y;
    this.left = x;
  }

  translate(dx, dy) {
    this.left += dx;
    this.right += dx;
    this.top += dy;
    this.bottom += dy;
  }
}

/** CLIP<T>(v, min, max) of common/util.h. */
export function CLIP(v, min, max) {
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

// screen.h: GfxScreenMasks
export const GFX_SCREEN_MASK_VISUAL = 1;
export const GFX_SCREEN_MASK_PRIORITY = 2;
export const GFX_SCREEN_MASK_CONTROL = 4;
/** Older ScummVM versions: "the display screen only". Not used by the 320x200 code paths. */
export const GFX_SCREEN_MASK_DISPLAY = 8;
export const GFX_SCREEN_MASK_ALL = GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_PRIORITY | GFX_SCREEN_MASK_CONTROL;

export const DITHERED_BG_COLORS_SIZE = 256;

// helpers.h
export const MAX_CACHED_CURSORS = 10;
export const MAX_CACHED_FONTS = 20;
export const MAX_CACHED_VIEWS = 50;

/** ShakeDirection */
export const kShakeVertical = 1;
export const kShakeHorizontal = 2;

export const PORTS_FIRSTWINDOWID = 2;
export const PORTS_FIRSTSCRIPTWINDOWID = 3;

// text16.h
export const SCI_TEXT16_ALIGNMENT_RIGHT = -1;
export const SCI_TEXT16_ALIGNMENT_CENTER = 1;
export const SCI_TEXT16_ALIGNMENT_LEFT = 0;

// event.h. The engine's events.js exports the same values as SciEventType / SciKeyModifiers; they are
// repeated here so that the graphics classes do not depend on that module.

/** SciEventType (kSciEvent...) */
export const kSciEvent = Object.freeze({
  None: 0,
  MousePress: 1,
  MouseRelease: 1 << 1,
  Mouse: 3,
  KeyDown: 1 << 2,
  KeyUp: 1 << 3,
  Key: (1 << 2) | (1 << 3),
  Direction16: 1 << 6,
  Said: 1 << 7,
  Quit: 1 << 11,
  Peek: 1 << 15,
  Any: 0x7fff,
});

/** SciKeyCode (kSciKey...) */
export const kSciKey = Object.freeze({
  Etx: 3,
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Esc: 27,
  ShiftTab: 15 << 8,
  Home: 71 << 8,
  Up: 72 << 8,
  PageUp: 73 << 8,
  Left: 75 << 8,
  Center: 76 << 8,
  Right: 77 << 8,
  End: 79 << 8,
  Down: 80 << 8,
  PageDown: 81 << 8,
  Insert: 82 << 8,
  Delete: 83 << 8,
  F1: 59 << 8,
  F2: 60 << 8,
  F3: 61 << 8,
  F4: 62 << 8,
  F5: 63 << 8,
  F6: 64 << 8,
  F7: 65 << 8,
  F8: 66 << 8,
  F9: 67 << 8,
  F10: 68 << 8,
});

/** SciKeyModifiers (kSciKeyMod...) */
export const kSciKeyMod = Object.freeze({
  None: 0,
  RShift: 1,
  LShift: 1 << 1,
  Shift: 3,
  Ctrl: 1 << 2,
  Alt: 1 << 3,
  ScrLock: 1 << 4,
  NumLock: 1 << 5,
  CapsLock: 1 << 6,
  Insert: 1 << 7,
  NonSticky: 1 | (1 << 1) | (1 << 2) | (1 << 3),
});

/** The byte at `index` of a one-char-per-byte string, 0 past its end (a C string's terminator). */
export function charAt(text, index) {
  return index >= 0 && index < text.length ? text.charCodeAt(index) & 0xff : 0;
}
