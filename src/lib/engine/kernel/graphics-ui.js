// Kernel functions of the "user interface half" of the graphics: cursor, kGraph, text, ports and windows,
// controls and menus. Ported from ScummVM engines/sci/engine/kgraphics.cpp, kmenu.cpp and the two
// coordinate functions of kevent.cpp.
//
// Each function gets the engine state and its arguments (uint16 values); it returns a number to set the
// accumulator and undefined to leave it alone. MenuSelect is a generator (the menu loop waits for events).

import { SciVersion, toSigned } from '../sci-version.js';
import { Rect, Point, GFX_SCREEN_MASK_ALL } from '../gfx/helpers.js';
import { strSplit, strSplitLanguage } from '../gfx/text16.js';
import {
  SCI_CONTROLS_TYPE_BUTTON, SCI_CONTROLS_TYPE_TEXT, SCI_CONTROLS_TYPE_TEXTEDIT, SCI_CONTROLS_TYPE_ICON,
  SCI_CONTROLS_TYPE_LIST, SCI_CONTROLS_TYPE_LIST_ALIAS, SCI_CONTROLS_TYPE_DUMMY,
} from '../gfx/controls16.js';

/** SelectorType.Variable (kSelectorVariable) */
const kSelectorVariable = 1;

/** An argument as a signed number; 0 when the script passed fewer arguments (the original read the stack). */
function sarg(args, index) {
  return toSigned(args[index] ?? 0);
}

function uarg(args, index) {
  return (args[index] ?? 0) & 0xffff;
}

function adjustGraphColor(s, color) {
  // WORKAROUND: EGA and Amiga games can set invalid colors (above 0 - 15).
  // It seems only the lower nibble was used in these games.
  // Confirmed in EGA games KQ4(late), QFG1(ega), LB1 that
  // at least FillBox (only one of the functions using adjustGraphColor)
  // behaves like this.
  if (s.resMan.viewType === 'ega') return color & 0x0f; // 0 - 15
  return color;
}

function kSetCursorSci0(s, args) {
  const cursor = s.gfx.cursor;
  const argc = args.length;
  let cursorId = sarg(args, 0);

  // Set pointer position, if requested
  if (argc >= 4) cursor.kernelSetPos(new Point(sarg(args, 2), sarg(args, 3)));

  if (argc >= 2 && sarg(args, 1) === 0) cursorId = -1;

  cursor.kernelSetShape(cursorId);
  return undefined;
}

function kSetCursorSci11(s, args) {
  const cursor = s.gfx.cursor;
  const argc = args.length;
  let hotspot = null;

  switch (argc) {
  case 1:
    switch (sarg(args, 0)) {
    case 0:
      cursor.kernelHide();
      break;
    case -1:
      cursor.kernelClearZoomZone();
      break;
    case -2:
      cursor.kernelResetMoveZone();
      break;
    default:
      cursor.kernelShow();
      break;
    }
    break;
  case 2:
    cursor.kernelSetPos(new Point(sarg(args, 0), sarg(args, 1)));
    break;
  case 4: {
    const top = sarg(args, 0);
    const left = sarg(args, 1);
    // bottom/right needs to be included into our movezone, because we compare it like any regular Common::Rect
    const bottom = sarg(args, 2) + 1;
    const right = sarg(args, 3) + 1;

    if (right >= left && bottom >= top) {
      cursor.kernelSetMoveZone(new Rect(left, top, right, bottom));
    } else {
      s.warn(`kSetCursor: Ignoring invalid mouse zone (${left}, ${top})-(${right}, ${bottom})`);
    }
    break;
  }
  case 9: // case for kq5cd, we are getting calling with 4 additional 900d parameters
  case 5:
    hotspot = new Point(sarg(args, 3), sarg(args, 4));
    // fall through
  case 3:
    cursor.kernelSetView(uarg(args, 0), uarg(args, 1), uarg(args, 2), hotspot);
    break;
  case 10:
    // Freddy pharkas, when using the whiskey glass to read the prescription
    cursor.kernelSetZoomZone(uarg(args, 0),
      new Rect(uarg(args, 1), uarg(args, 2), uarg(args, 3), uarg(args, 4)),
      uarg(args, 5), uarg(args, 6), uarg(args, 7),
      uarg(args, 8), uarg(args, 9));
    break;
  default:
    throw new Error(`kSetCursor: Unhandled case: ${argc} arguments given`);
  }
  return undefined;
}

function getGraphRect(args, base) {
  let x = sarg(args, base + 1);
  let y = sarg(args, base);
  let x1 = sarg(args, base + 3);
  let y1 = sarg(args, base + 2);
  if (x > x1) [x, x1] = [x1, x];
  if (y > y1) [y, y1] = [y1, y];
  return new Rect(x, y, x1, y1);
}

function getGraphPoint(args, base) {
  return new Point(sarg(args, base + 1), sarg(args, base));
}

// kGraph subfunctions; `args` are the arguments after the subfunction number.
const graphSubops = {
  // 1 - load bits
  2: function kGraphGetColorCount(s) {
    return s.gfx.screen.gfxDriver().numColors();
  },
  // 3 - set palette via resource
  4: function kGraphDrawLine(s, args) {
    const color = adjustGraphColor(s, sarg(args, 4));
    const priority = args.length > 5 ? sarg(args, 5) : -1;
    const control = args.length > 6 ? sarg(args, 6) : -1;

    s.gfx.paint16.kernelGraphDrawLine(getGraphPoint(args, 0), getGraphPoint(args, 2), color, priority, control);
    return undefined;
  },
  // 5 - nop
  // 6 - draw pattern
  7: function kGraphSaveBox(s, args) {
    const rect = getGraphRect(args, 0);
    const screenMask = uarg(args, 4) & GFX_SCREEN_MASK_ALL;
    return s.gfx.paint16.kernelGraphSaveBox(rect, screenMask);
  },
  8: function kGraphRestoreBox(s, args) {
    // this may get called with invalid handles; they are ignored, as sierra sci did
    s.gfx.paint16.kernelGraphRestoreBox(uarg(args, 0));
    return undefined;
  },
  9: function kGraphFillBoxBackground(s, args) {
    s.gfx.paint16.kernelGraphFillBoxBackground(getGraphRect(args, 0));
    return undefined;
  },
  10: function kGraphFillBoxForeground(s, args) {
    s.gfx.paint16.kernelGraphFillBoxForeground(getGraphRect(args, 0));
    return undefined;
  },
  11: function kGraphFillBoxAny(s, args) {
    const rect = getGraphRect(args, 0);
    const colorMask = uarg(args, 4);
    const color = adjustGraphColor(s, sarg(args, 5));
    const priority = sarg(args, 6); // yes, we may read from stack sometimes here
    const control = sarg(args, 7); // sierra did the same

    s.gfx.paint16.kernelGraphFillBox(rect, colorMask, color, priority, control);
    return undefined;
  },
  12: function kGraphUpdateBox(s, args) {
    const rect = getGraphRect(args, 0);
    // args[4] is the map (1 for visual, etc.)
    // 6 arguments on upscaled hires
    // The original interpreter skips the update if args[5] is given and is not 0.
    if (args.length <= 5 || args[5] === 0) s.gfx.paint16.kernelGraphUpdateBox(rect);
    return undefined;
  },
  13: function kGraphRedrawBox(s, args) {
    s.gfx.paint16.kernelGraphRedrawBox(getGraphRect(args, 0));
    return undefined;
  },
  // Seems to be only implemented for SCI0/SCI01 games
  14: function kGraphAdjustPriority(s, args) {
    s.gfx.ports.kernelGraphAdjustPriority(uarg(args, 0), uarg(args, 1));
    return undefined;
  },
  // KQ6 hires only: there are no hires graphics here
  15: function kGraphSaveUpscaledHiresBox() {
    return 0;
  },
};

// Original top-left must stay on kControl rects, we adjust accordingly because
// sierra sci actually won't draw rects that are upside down (example: jones,
// when challenging jones - one button is a duplicate and also has lower-right
// which is 0, 0)
function kControlCreateRect(x, y, x1, y1) {
  if (x > x1) x1 = x;
  if (y > y1) y1 = y;
  return new Rect(x, y, x1, y1);
}

/**
 * Draws (or, with `hilite`, inverts) the control described by an object.
 * @returns {number|undefined} for a text control the heap address of its |r| reference rectangles (0 for
 *   none), which becomes the accumulator; undefined for the other controls
 */
function _k_GenericDrawControl(s, controlObject, hilite) {
  const sel = s.sel;
  const controls16 = s.gfx.controls16;
  const type = s.readSelectorSigned(controlObject, sel.type);
  const style = s.readSelectorSigned(controlObject, sel.state);
  const x = s.readSelectorSigned(controlObject, sel.nsLeft);
  const y = s.readSelectorSigned(controlObject, sel.nsTop);
  const fontId = s.readSelector(controlObject, sel.font);
  const textReference = s.readSelector(controlObject, sel.text);
  let text = '';
  let isAlias = false;

  const rect = kControlCreateRect(x, y,
    s.readSelectorSigned(controlObject, sel.nsRight),
    s.readSelectorSigned(controlObject, sel.nsBottom));

  if (textReference) text = s.heap.getString(textReference);

  let languageSplitter = 0;
  let splitText = '';

  switch (type) {
  case SCI_CONTROLS_TYPE_BUTTON:
  case SCI_CONTROLS_TYPE_TEXTEDIT: {
    const split = strSplitLanguage(s, text, null);
    splitText = split.text;
    languageSplitter = split.languageSplitter;
    break;
  }
  case SCI_CONTROLS_TYPE_TEXT: {
    const split = strSplitLanguage(s, text, s.gameId === 'pq2' ? '\r' : '\r----------\r');
    splitText = split.text;
    languageSplitter = split.languageSplitter;
    break;
  }
  default:
    break;
  }

  switch (type) {
  case SCI_CONTROLS_TYPE_BUTTON:
    controls16.kernelDrawButton(rect, controlObject, splitText, languageSplitter, fontId, style, hilite);
    return undefined;

  case SCI_CONTROLS_TYPE_TEXT: {
    const alignment = s.readSelectorSigned(controlObject, sel.mode);
    controls16.kernelDrawText(rect, controlObject, splitText, languageSplitter, fontId, alignment, style, hilite);
    return s.gfx.text16.allocAndFillReferenceRectArray();
  }

  case SCI_CONTROLS_TYPE_TEXTEDIT: {
    const mode = s.readSelectorSigned(controlObject, sel.mode);
    const maxChars = s.readSelectorSigned(controlObject, sel.max);
    let cursorPos = s.readSelectorSigned(controlObject, sel.cursor);
    if (cursorPos > text.length) {
      // if cursor is outside of text, adjust accordingly
      cursorPos = text.length;
      s.writeSelector(controlObject, sel.cursor, cursorPos);
    }
    controls16.kernelDrawTextEdit(rect, controlObject, splitText, languageSplitter, fontId, mode, style, cursorPos, maxChars, hilite);
    return undefined;
  }

  case SCI_CONTROLS_TYPE_ICON: {
    const viewId = s.readSelector(controlObject, sel.view);
    const l = s.readSelector(controlObject, sel.loop);
    const loopNo = (l & 0x80) ? l - 256 : l;
    const c = s.readSelector(controlObject, sel.cel);
    const celNo = (c & 0x80) ? c - 256 : c;
    // Check if the control object specifies a priority selector (like in Jones)
    let priority;
    if (sel.priority !== undefined && sel.priority !== -1 && s.lookupSelector(controlObject, sel.priority) === kSelectorVariable) {
      priority = s.readSelectorSigned(controlObject, sel.priority);
    } else {
      priority = -1;
    }
    controls16.kernelDrawIcon(rect, controlObject, viewId, loopNo, celNo, priority, style, hilite);
    return undefined;
  }

  case SCI_CONTROLS_TYPE_LIST:
  case SCI_CONTROLS_TYPE_LIST_ALIAS: {
    if (type === SCI_CONTROLS_TYPE_LIST_ALIAS) isAlias = true;

    const maxChars = s.readSelectorSigned(controlObject, sel.x); // max chars per entry
    const cursorOffset = s.readSelector(controlObject, sel.cursor);
    let upperOffset;
    if (sel.topString !== undefined && sel.topString !== -1) {
      // Games from early SCI1 onwards use topString
      upperOffset = s.readSelector(controlObject, sel.topString);
    } else if (sel.brTop !== undefined && sel.brTop !== -1 && s.lookupSelector(controlObject, sel.brTop) === kSelectorVariable) {
      // Earlier games use lsTop or brTop
      upperOffset = s.readSelector(controlObject, sel.brTop);
    } else {
      upperOffset = s.readSelector(controlObject, sel.lsTop);
    }

    // Count string entries in NULL terminated string list
    const listStrings = [];
    let cursorPos = 0;
    let upperPos = 0;
    let listSeeker = textReference;
    // (a list that never ends or an entry size of 0 would hang the original; stop at the end of the heap)
    while (textReference && s.heap.r8(listSeeker) !== 0 && listStrings.length < 0x10000) {
      // We create a list of the different strings, we also find out whats upper and cursor position
      if (listSeeker === upperOffset) upperPos = listStrings.length;
      if (listSeeker === cursorOffset) cursorPos = listStrings.length;
      listStrings.push(s.heap.getString(listSeeker));
      if (maxChars <= 0) break;
      listSeeker = (listSeeker + maxChars) & 0xffff;
    }
    const listCount = listStrings.length;

    controls16.kernelDrawList(rect, controlObject, maxChars, listCount, listStrings, fontId, style, upperPos, cursorPos, isAlias, hilite);
    return undefined;
  }

  case SCI_CONTROLS_TYPE_DUMMY:
    // Actually this here does nothing at all, its required by at least QfG1/EGA that we accept this type
    return undefined;

  default:
    throw new Error(`unsupported control type ${type}`);
  }
}

export const uiKernels = {
  /** SetCursor: the SCI0 - SCI1 form (cursor resources) or the SCI1.1 form (views, move and zoom zones). */
  SetCursor(s, args) {
    switch (s.features.detectSetCursorType()) {
    case SciVersion.V0_EARLY:
      return kSetCursorSci0(s, args);
    case SciVersion.V1_1:
      return kSetCursorSci11(s, args);
    default:
      throw new Error('Unknown SetCursor type');
    }
  },

  MoveCursor(s, args) {
    s.gfx.cursor.kernelSetPos(new Point(sarg(args, 0), sarg(args, 1)));
    return undefined;
  },

  /** PicNotValid([newValue]): returns the old value */
  PicNotValid(s, args) {
    const newPicNotValid = args.length > 0 ? toSigned(args[0]) : -1;
    return s.gfx.screen.kernelPicNotValid(newPicNotValid) & 0xffff;
  },

  /** Graph(subfunction, ...) */
  Graph(s, args) {
    const subop = graphSubops[args[0]];
    if (!subop) {
      s.warn(`kGraph: subfunction ${args[0]} is not implemented`);
      return undefined;
    }
    return subop(s, args.slice(1));
  },

  /** TextSize(@rect, text, font [, maxWidth [, separator]]): rect gets 0, 0, height, width */
  TextSize(s, args) {
    const dest = args[0];
    const text = s.heap.getString(args[1]);
    const font = toSigned(args[2]);
    const maxWidth = args.length > 3 ? toSigned(args[3]) : 0;

    if (!dest) return undefined;

    let separator = null;
    if (args.length > 4 && args[4]) separator = s.heap.getString(args[4]);

    s.heap.w16(dest, 0);
    s.heap.w16(dest + 2, 0);

    if (!text.length) { // Empty text
      s.heap.w16(dest + 4, 0);
      s.heap.w16(dest + 6, 0);
      return undefined;
    }

    const split = strSplitLanguage(s, text, separator);

    const { textWidth, textHeight } = s.gfx.text16.kernelTextSize(split.text, split.languageSplitter, font, maxWidth);

    s.heap.w16(dest + 4, textHeight & 0xffff);
    s.heap.w16(dest + 6, textWidth & 0xffff);

    return undefined;
  },

  /** Display(text | textResource index, options...) */
  Display(s, args) {
    const textp = args[0];
    const index = args.length > 1 ? args[1] : 0;
    let rest;
    let text;

    // The original's rule: a first argument below 1000 is a text resource number, followed by the index
    // of the string in it; anything else is a pointer to the string.
    if (textp >= 1000) {
      rest = args.slice(1);
      text = s.heap.getString(textp);
    } else {
      rest = args.slice(2);
      text = s.lookupText(textp, index);
    }

    const split = strSplitLanguage(s, text, s.gameId === 'pq2' ? '\r' : '\r----------\r');

    return s.gfx.paint16.kernelDisplay(split.text, split.languageSplitter, rest);
  },

  GetPort(s) {
    return s.gfx.ports.kernelGetActive();
  },

  /** SetPort(id) or SetPort(top, left, bottom, right, picTop, picLeft [, initPriorityBands]) */
  SetPort(s, args) {
    const ports = s.gfx.ports;

    switch (args.length) {
    case 1:
      ports.kernelSetActive(args[0] & 0xffff);
      break;

    case 7:
    case 6: {
      const initPriorityBandsFlag = args.length === 7;
      const picRect = new Rect();
      picRect.top = sarg(args, 0);
      picRect.left = sarg(args, 1);
      picRect.bottom = sarg(args, 2);
      picRect.right = sarg(args, 3);
      ports.kernelSetPicWindow(picRect, sarg(args, 4), sarg(args, 5), initPriorityBandsFlag);
      break;
    }

    default:
      throw new Error(`SetPort was called with ${args.length} parameters`);
    }
    return undefined;
  },

  /** DisposeWindow(id [, don't redraw the cast]) */
  DisposeWindow(s, args) {
    const windowId = args[0] & 0xffff;
    let reanimate = false;
    if (args.length !== 2 || args[1] === 0) reanimate = true;

    s.gfx.ports.kernelDisposeWindow(windowId, reanimate);
    return undefined;
  },

  /**
   * NewWindow(top, left, bottom, right, [restoreTop, restoreLeft, restoreBottom, restoreRight,] title, style
   * [, priority [, penColor [, backColor]]]); the restore rect is given by PQ3 and the SCI1.1 games.
   * Returns the window id.
   */
  NewWindow(s, args) {
    const argc = args.length;
    const rect1 = new Rect(sarg(args, 1), sarg(args, 0), sarg(args, 3), sarg(args, 2));
    let rect2 = new Rect();
    const argextra = argc >= 13 ? 4 : 0; // Triggers in PQ3 and SCI1.1 games, argc 13 for DOS argc 15 for mac
    const style = sarg(args, 5 + argextra);
    const priority = argc > 6 + argextra ? sarg(args, 6 + argextra) : -1;
    const colorPen = adjustGraphColor(s, argc > 7 + argextra ? sarg(args, 7 + argextra) : 0);
    const colorBack = adjustGraphColor(s, argc > 8 + argextra ? sarg(args, 8 + argextra) : 255);

    if (argc >= 13) rect2 = new Rect(sarg(args, 5), sarg(args, 4), sarg(args, 7), sarg(args, 6));

    let title = '';
    const titlePtr = uarg(args, 4 + argextra);
    if (titlePtr) title = strSplit(s, s.heap.getString(titlePtr), null);

    return s.gfx.ports.kernelNewWindow(rect1, rect2, style & 0xffff, priority, colorPen, colorBack, title);
  },

  /** DrawStatus(text [, penColor [, backColor]]) */
  DrawStatus(s, args) {
    const textReference = args[0];
    const colorPen = args.length > 1 ? sarg(args, 1) : 0;
    const colorBack = args.length > 2 ? sarg(args, 2) : s.gfx.screen.getColorWhite();

    if (textReference) {
      // Sometimes this is called without giving text, if that's the case don't process it.
      const text = s.heap.getString(textReference);
      s.gfx.menu.kernelDrawStatus(strSplit(s, text, null), colorPen, colorBack);
    }
    return undefined;
  },

  /** DrawMenuBar(show) */
  DrawMenuBar(s, args) {
    const clear = !args[0];
    s.gfx.menu.kernelDrawMenuBar(clear);
    return undefined;
  },

  /** AddMenu(title, items) */
  AddMenu(s, args) {
    const title = s.heap.getString(args[0]);
    const content = s.heap.getString(args[1]);

    s.gfx.menu.kernelAddEntry(title, content, args[1]);
    return undefined;
  },

  /** SetMenu(menu << 8 | item, attribute, value, ...) */
  SetMenu(s, args) {
    const menuId = uarg(args, 0) >> 8;
    const itemId = uarg(args, 0) & 0xff;
    let argPos = 1;

    while (argPos < args.length) {
      const attributeId = uarg(args, argPos);
      // Happens in the fanmade game Cascade Quest when loading: the value is missing
      const value = argPos + 1 < args.length ? uarg(args, argPos + 1) : 0;
      s.gfx.menu.kernelSetAttribute(menuId, itemId, attributeId, value);
      argPos += 2;
    }
    return undefined;
  },

  /** GetMenu(menu << 8 | item, attribute) */
  GetMenu(s, args) {
    const menuId = uarg(args, 0) >> 8;
    const itemId = uarg(args, 0) & 0xff;
    const attributeId = uarg(args, 1);

    return s.gfx.menu.kernelGetAttribute(menuId, itemId, attributeId);
  },

  /** MenuSelect(event [, pauseSound]): generator, the interactive menu waits for input */
  *MenuSelect(s, args) {
    const eventObject = args[0];
    const pauseSound = args.length <= 1 || args[1] !== 0;

    return yield* s.gfx.menu.kernelSelect(eventObject, pauseSound);
  },

  /**
   * DrawControl(control). Most of the time the accumulator becomes 0, but |r| text codes of a text control
   * make it a pointer to their rectangles.
   */
  DrawControl(s, args) {
    const controlObject = args[0];
    return _k_GenericDrawControl(s, controlObject, false) ?? 0;
  },

  HiliteControl(s, args) {
    const controlObject = args[0];
    return _k_GenericDrawControl(s, controlObject, true);
  },

  /** EditControl(control, event): the line editor of a text edit control */
  EditControl(s, args) {
    const controlObject = args[0];
    const eventObject = args[1] ?? 0;

    if (controlObject) {
      const controlType = s.readSelectorSigned(controlObject, s.sel.type);

      switch (controlType) {
      case SCI_CONTROLS_TYPE_TEXTEDIT:
        // Only process textedit controls in here
        s.gfx.controls16.kernelTexteditChange(controlObject, eventObject);
        break;
      default:
        break;
      }
    }
    return undefined;
  },

  /** GlobalToLocal(event): the object's x and y from screen to port coordinates */
  GlobalToLocal(s, args) {
    const obj = args[0];

    if (obj) {
      const x = s.readSelectorSigned(obj, s.sel.x);
      const y = s.readSelectorSigned(obj, s.sel.y);

      const p = s.gfx.ports.kernelGlobalToLocal(x, y);

      s.writeSelector(obj, s.sel.x, p.x & 0xffff);
      s.writeSelector(obj, s.sel.y, p.y & 0xffff);
    }

    return undefined;
  },

  /** LocalToGlobal(event): the object's x and y from port to screen coordinates */
  LocalToGlobal(s, args) {
    const obj = args[0];

    if (obj) {
      const x = s.readSelectorSigned(obj, s.sel.x);
      const y = s.readSelectorSigned(obj, s.sel.y);

      const p = s.gfx.ports.kernelLocalToGlobal(x, y);

      s.writeSelector(obj, s.sel.x, p.x & 0xffff);
      s.writeSelector(obj, s.sel.y, p.y & 0xffff);
    }

    return undefined;
  },

  // New calls for SCI11. Using those is only needed when using text-codes so that
  // one is able to change font and/or color multiple times during kDisplay and
  // kDrawControl
  TextFonts(s, args) {
    s.gfx.text16.kernelTextFonts(args);
    return undefined;
  },

  TextColors(s, args) {
    s.gfx.text16.kernelTextColors(args);
    return undefined;
  },
};
