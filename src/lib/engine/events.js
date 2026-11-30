// Input events: the queue the game reads with kGetEvent, and the conversion from what a host (a browser's
// keyboard and pointer events, or a test script) reports to what SCI expects.
//
// SCI keyboard messages are ASCII codes, or the PC scan code in the high byte for keys without one (arrows,
// function keys, Alt combinations).

export const SciEventType = Object.freeze({
  None: 0,
  MousePress: 1,
  MouseRelease: 1 << 1,
  Mouse: 3,
  KeyDown: 1 << 2,
  KeyUp: 1 << 3,
  Key: (1 << 2) | (1 << 3),
  Direction: 1 << 6,
  Direction16: 1 << 6,
  Said: 1 << 7,
  Quit: 1 << 11,
  Peek: 1 << 15,
  Any: 0x7fff,
});

export const SciKeyModifiers = Object.freeze({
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
  NonSticky: 0x0f,
  All: 0xffff,
});

export const SciKey = Object.freeze({
  Etx: 3, Backspace: 8, Tab: 9, Enter: 13, Esc: 27, ShiftTab: 15 << 8,
  Home: 71 << 8, Up: 72 << 8, PageUp: 73 << 8, Left: 75 << 8, Center: 76 << 8, Right: 77 << 8,
  End: 79 << 8, Down: 80 << 8, PageDown: 81 << 8, Insert: 82 << 8, Delete: 83 << 8,
  F1: 59 << 8, F10: 68 << 8, ShiftF1: 84 << 8,
});

const namedKeys = {
  ArrowUp: SciKey.Up, ArrowDown: SciKey.Down, ArrowLeft: SciKey.Left, ArrowRight: SciKey.Right,
  Home: SciKey.Home, End: SciKey.End, PageUp: SciKey.PageUp, PageDown: SciKey.PageDown,
  Insert: SciKey.Insert, Delete: SciKey.Delete, Clear: SciKey.Center,
  Enter: SciKey.Enter, Escape: SciKey.Esc, Backspace: SciKey.Backspace,
};

const altRows = [[0x10, 'QWERTYUIOP[]'], [0x1e, "ASDFGHJKL;'\\"], [0x2c, 'ZXCVBNM,./']];

/** The scan code message of Alt + a printable character. */
function altify(ch) {
  const c = String.fromCharCode(ch).toUpperCase();
  for (const [offset, keys] of altRows) {
    const i = keys.indexOf(c);
    if (i >= 0) return (offset + i) << 8;
  }
  return ch;
}

// ISO 8859-1 0x80..0xff to the DOS code page SCI fonts use ('?' where there is no match).
const latin1ToDos = (() => {
  const map = new Uint8Array(0x80).fill(0x3f);
  const pairs = {
    0xa1: 0xad, 0xa2: 0x9b, 0xa3: 0x9c, 0xa5: 0x9d, 0xa7: 0x9e, 0xaa: 0xa6, 0xab: 0xae, 0xac: 0xaa, 0xba: 0xa7, 0xbb: 0xaf,
    0xbc: 0xac, 0xbd: 0xab, 0xbf: 0xa8, 0xc4: 0x8e, 0xc5: 0x8f, 0xc6: 0x92, 0xc7: 0x80, 0xc9: 0x90, 0xd1: 0xa5, 0xd6: 0x99,
    0xdc: 0x9a, 0xdf: 0xe1, 0xe0: 0x85, 0xe1: 0xa0, 0xe2: 0x83, 0xe4: 0x84, 0xe5: 0x86, 0xe6: 0x91, 0xe7: 0x87, 0xe8: 0x8a,
    0xe9: 0x82, 0xea: 0x88, 0xeb: 0x89, 0xec: 0x8d, 0xed: 0xa1, 0xee: 0x8c, 0xef: 0x8b, 0xf1: 0xa4, 0xf2: 0x95, 0xf3: 0xa2,
    0xf4: 0x93, 0xf6: 0x94, 0xf9: 0x97, 0xfa: 0xa3, 0xfb: 0x96, 0xfc: 0x81, 0xff: 0x98,
  };
  for (const [from, to] of Object.entries(pairs)) map[from - 0x80] = to;
  return map;
})();

/**
 * Converts a key press to the SCI keyboard message.
 * @param {{key: string, code?: string, ctrlKey?: boolean, altKey?: boolean, shiftKey?: boolean}} ev the fields
 *   of a DOM KeyboardEvent: `key` is the character or key name ("a", "Enter", "ArrowUp", "F5"), `code` the
 *   physical key ("Numpad8")
 * @param {boolean} fontIsExtended whether the game's fonts have characters above 127
 * @returns {number} the message, or 0 for a key SCI has no message for
 */
export function keyToSci(ev, fontIsExtended = false) {
  let { key } = ev;
  // With Alt held, some systems report the character Alt composes (macOS: Alt+A is "å"). The game wants the
  // key itself, which the physical key code still names.
  if (ev.altKey && typeof ev.code === 'string') {
    const letter = /^Key([A-Z])$/.exec(ev.code);
    const digit = /^Digit([0-9])$/.exec(ev.code);
    if (letter) key = letter[1].toLowerCase();
    else if (digit) key = digit[1];
  }
  let ch = 0;
  if (key.length === 1) {
    ch = key.charCodeAt(0);
    if (ch > 0xff) return 0;
    if (ch >= 0x80) {
      if (!fontIsExtended) return 0;
      ch = latin1ToDos[ch & 0x7f];
    }
  } else if (key === 'Tab') {
    ch = ev.shiftKey ? SciKey.ShiftTab : SciKey.Tab;
  } else if (/^F([1-9]|10)$/.test(key)) {
    ch = (ev.shiftKey ? SciKey.ShiftF1 : SciKey.F1) + ((Number(key.slice(1)) - 1) << 8);
  } else if (key in namedKeys) {
    ch = namedKeys[key];
  } else {
    return 0;
  }
  if (ev.altKey) {
    if (ch > 0 && ch < 27) ch += 96;
    ch = altify(ch & 0xff) || ch;
  } else if (ev.ctrlKey && !ev.shiftKey && ch >= 0x61 && ch <= 0x7a) {
    ch -= 96;
  } else if (ev.ctrlKey && ch >= 0x41 && ch <= 0x5a) {
    ch -= 64;
  }
  return ch;
}

export class EventManager {
  /** @param {{sciVersion: number, version: object}} s */
  constructor(s) {
    this.s = s;
    /** @type {{type: number, modifiers: number, character: number, mousePos: {x: number, y: number}}[]} */
    this.queue = [];
    /** Mouse position in screen coordinates (320x200). */
    this.mousePos = { x: 160, y: 100 };
    this.modifiers = 0;
    /** Called when an event is queued (a host waiting for input can wake the game). */
    this.onInput = null;
    // Whether the mouse moved since the game last asked for an event.
    this._moved = false;
  }

  _push(event) {
    if (this.queue.length > 256) this.queue.shift();
    this.queue.push(event);
    this.onInput?.();
  }

  _modifiersOf(ev) {
    let m = 0;
    if (ev.altKey) m |= SciKeyModifiers.Alt;
    if (ev.ctrlKey) m |= SciKeyModifiers.Ctrl;
    if (ev.shiftKey) m |= SciKeyModifiers.Shift;
    return m;
  }

  /** A key went down. Returns true if the game has a message for it (so the host can swallow the key). */
  keyDown(ev) {
    this.modifiers = this._modifiersOf(ev);
    const character = keyToSci(ev, !!this.s.version.FontExtendedChars);
    if (!character) return false;
    this._push({ type: SciEventType.KeyDown, modifiers: this.modifiers, character, mousePos: { ...this.mousePos } });
    return true;
  }

  /** A key went up (only SCI1.1 games see key releases). */
  keyUp(ev) {
    this.modifiers = this._modifiersOf(ev);
    if (this.s.sciVersion < 8) return;
    this._push({ type: SciEventType.KeyUp, modifiers: this.modifiers, character: 0x8000, mousePos: { ...this.mousePos } });
  }

  /** Queues a keyboard message directly (tests, scripted input): an ASCII code or a SciKey value. */
  keyMessage(character, modifiers = 0) {
    this._push({ type: SciEventType.KeyDown, modifiers, character, mousePos: { ...this.mousePos } });
  }

  /** Types a string, one key press per character ("\n" is Enter). */
  typeText(text) {
    for (const c of text) this.keyMessage(c === '\n' ? SciKey.Enter : c.charCodeAt(0) & 0xff);
  }

  mouseMove(x, y) {
    const nx = Math.max(0, Math.min(319, Math.round(x)));
    const ny = Math.max(0, Math.min(199, Math.round(y)));
    if (nx !== this.mousePos.x || ny !== this.mousePos.y) this._moved = true;
    this.mousePos.x = nx;
    this.mousePos.y = ny;
  }

  /**
   * @param {number} button 0 left, 1 middle, 2 right
   * @param {boolean} down
   */
  mouseButton(button, down, ev = {}) {
    let modifiers = this._modifiersOf(ev);
    // The original mouse driver reported the right button as Shift and the middle one as Ctrl.
    if (button === 2) modifiers |= SciKeyModifiers.Shift;
    else if (button === 1) modifiers |= SciKeyModifiers.Ctrl;
    // A click that comes with a jump of the mouse (a tap on a touch screen, a scripted click) is held back
    // for one poll, so the game first sees the mouse at its new place, as it would have with a real mouse
    // moving there. Games track what is under the mouse from those idle polls and trip over a click on
    // something they have not seen the mouse reach (QFG1 VGA's character screen sends to a null object).
    const hold = this._moved || this.queue.some((e) => e.hold > 0) ? 1 : 0;
    this._push({ type: down ? SciEventType.MousePress : SciEventType.MouseRelease, modifiers, character: 0, mousePos: { ...this.mousePos }, hold });
  }

  /** Asks the game to quit. */
  quit() {
    this._push({ type: SciEventType.Quit, modifiers: 0, character: 0, mousePos: { ...this.mousePos } });
  }

  /**
   * The oldest queued event of one of the types in `mask`; with SciEventType.Peek it stays queued.
   * When there is none: an event of type None with the current mouse position and modifier keys.
   */
  getSciEvent(mask) {
    const i = this.queue.findIndex((e) => (e.type & mask) !== 0 && !(e.hold > 0));
    this._moved = false;
    for (const e of this.queue) if (e.hold > 0) e.hold--;
    if (i < 0) return { type: SciEventType.None, modifiers: this.modifiers, character: 0, mousePos: { ...this.mousePos } };
    const event = this.queue[i];
    if (!(mask & SciEventType.Peek)) this.queue.splice(i, 1);
    return event;
  }

  flushEvents() { this.queue.length = 0; }

  saveState() { return { mousePos: { ...this.mousePos } }; }

  loadState(state) {
    this.queue.length = 0;
    this.mousePos = { ...state.mousePos };
  }
}
