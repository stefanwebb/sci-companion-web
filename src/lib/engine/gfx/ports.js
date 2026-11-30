// GfxPorts: ports and windows of the SCI0 - SCI1.1 window manager, priority bands, and the coordinate
// adjustments between the current port and the screen. Ported from ScummVM engines/sci/graphics/ports.cpp,
// ports.h, helpers.h (Port, Window) and coordadjuster.cpp (GfxCoordAdjuster16, folded in here).
//
// Port and window ids are small numbers handed out exactly as ScummVM does (`_windowsById`): 0 and 1 are
// the window manager port, 2 is the picture window, script windows start at 3, 0xFFFF is the menu port.

import { SciVersion } from '../sci-version.js';
import {
  Rect, Point, CLIP,
  GFX_SCREEN_MASK_VISUAL, GFX_SCREEN_MASK_PRIORITY,
  PORTS_FIRSTWINDOWID, PORTS_FIRSTSCRIPTWINDOWID,
  SCI_TEXT16_ALIGNMENT_CENTER,
} from './helpers.js';

// window styles
export const SCI_WINDOWMGR_STYLE_TRANSPARENT = 1 << 0;
export const SCI_WINDOWMGR_STYLE_NOFRAME = 1 << 1;
export const SCI_WINDOWMGR_STYLE_TITLE = 1 << 2;
export const SCI_WINDOWMGR_STYLE_TOPMOST = 1 << 3;
export const SCI_WINDOWMGR_STYLE_USER = 1 << 7;

/** A drawing port: an origin on screen, a clip rectangle and pen state. */
export class Port {
  /** @param {number} theId */
  constructor(theId) {
    this.id = theId;
    /** Origin of the port on screen. */
    this.top = 0;
    this.left = 0;
    /** Clip rectangle, in port coordinates. */
    this.rect = new Rect();
    /** Pen position, in port coordinates. */
    this.curTop = 0;
    this.curLeft = 0;
    this.fontHeight = 0;
    this.fontId = 0;
    this.greyedOutput = false;
    this.penClr = 0;
    this.backClr = 0xff;
    this.penMode = 0;
    this.counterTillFree = 0;
  }

  isWindow() { return this.id >= PORTS_FIRSTWINDOWID && this.id !== 0xffff; }

  /** A copy of the Port part of this port (C++ `Port copy = *port`). */
  clonePort() {
    const copy = new Port(this.id);
    copy.assignPort(this);
    return copy;
  }

  /** Copies the Port fields of `other` into this port (C++ `*port = other`, which slices a Window). */
  assignPort(other) {
    this.id = other.id;
    this.top = other.top;
    this.left = other.left;
    this.rect = Rect.from(other.rect);
    this.curTop = other.curTop;
    this.curLeft = other.curLeft;
    this.fontHeight = other.fontHeight;
    this.fontId = other.fontId;
    this.greyedOutput = other.greyedOutput;
    this.penClr = other.penClr;
    this.backClr = other.backClr;
    this.penMode = other.penMode;
    this.counterTillFree = other.counterTillFree;
  }

  saveState() {
    return {
      id: this.id,
      top: this.top,
      left: this.left,
      rect: rectState(this.rect),
      curTop: this.curTop,
      curLeft: this.curLeft,
      fontHeight: this.fontHeight,
      fontId: this.fontId,
      greyedOutput: this.greyedOutput,
      penClr: this.penClr,
      backClr: this.backClr,
      penMode: this.penMode,
      counterTillFree: this.counterTillFree,
    };
  }

  loadState(state) {
    this.assignPort(state);
  }
}

/** A window: a port with a frame, and the screen contents it covers. */
export class Window extends Port {
  constructor(theId) {
    super(theId);
    /** client area of window */
    this.dims = new Rect();
    /** total area of window including borders */
    this.restoreRect = new Rect();
    this.wndStyle = 0;
    this.saveScreenMask = 0;
    /** Saved-bits handles (GfxPaint16.bitsSave) of the visual and the priority map under the window; 0 = none. */
    this.hSaved1 = 0;
    this.hSaved2 = 0;
    this.title = '';
    this.bDrawn = false;
  }

  saveState() {
    return {
      ...super.saveState(),
      dims: rectState(this.dims),
      restoreRect: rectState(this.restoreRect),
      wndStyle: this.wndStyle,
      saveScreenMask: this.saveScreenMask,
      hSaved1: this.hSaved1,
      hSaved2: this.hSaved2,
      title: this.title,
      bDrawn: this.bDrawn,
    };
  }

  loadState(state) {
    super.loadState(state);
    this.dims = Rect.from(state.dims);
    this.restoreRect = Rect.from(state.restoreRect);
    this.wndStyle = state.wndStyle;
    this.saveScreenMask = state.saveScreenMask;
    this.hSaved1 = state.hSaved1;
    this.hSaved2 = state.hSaved2;
    this.title = state.title;
    this.bDrawn = state.bDrawn;
  }
}

function rectState(r) {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

/**
 * Ports class, includes all port management for SCI0->SCI1.1 games. Ports are some sort of windows in SCI;
 * this class also handles adjusting coordinates to a specific port.
 */
export class GfxPorts {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;

    this._wmgrPort = null;
    this._picWind = null;
    this._menuPort = null;
    this._menuBarRect = new Rect();
    this._menuRect = new Rect();
    this._menuLine = new Rect();
    this._curPort = null;

    /** The list of open 'windows' (and ports), in visual order. */
    this._windowList = [];
    /** The list of all open 'windows' (and ports), ordered by their id. */
    this._windowsById = [];

    this._usesOldGfxFunctions = false;
    this._styleUser = 0;
    /** counts windows that got disposed but are not freed yet */
    this._freeCounter = 0;
    this._bounds = new Rect();

    // Priority Bands related variables
    this._priorityTop = 0;
    this._priorityBottom = 0;
    this._priorityBandCount = 0;
    this._priorityBands = new Uint8Array(200);
    /** ID of the port that has an edit text field */
    this._portIdWithEditText = -1;
  }

  // ScummVM keeps these public with their underscore; both spellings work.
  get wmgrPort() { return this._wmgrPort; }

  get picWind() { return this._picWind; }

  get menuPort() { return this._menuPort; }

  get menuBarRect() { return this._menuBarRect; }

  get menuRect() { return this._menuRect; }

  get menuLine() { return this._menuLine; }

  get curPort() { return this._curPort; }

  set curPort(port) { this._curPort = port; }

  /**
   * Creates the menu port, the window manager port and the picture window.
   * @param {boolean} usesOldGfxFunctions SCI0 interpreters before KQ4 .502
   */
  init(usesOldGfxFunctions) {
    const s = this.gfx.s;
    const screen = this.gfx.screen;
    const text16 = this.gfx.text16;

    this._usesOldGfxFunctions = usesOldGfxFunctions;
    this._freeCounter = 0;
    this._windowList = [];
    this._windowsById = [];

    // _menuPort has actually hardcoded id 0xFFFF. Its not meant to be known to windowmanager according to sierra sci
    this._menuPort = new Port(0xffff);
    this.openPort(this._menuPort);
    this.setPort(this._menuPort);
    text16.SetFont(0);
    this._menuPort.rect = new Rect(0, 0, screen.getScriptWidth(), screen.getScriptHeight());
    this._menuBarRect = new Rect(0, 0, screen.getScriptWidth(), 9);
    this._menuRect = new Rect(0, 0, screen.getScriptWidth(), 10);
    this._menuLine = new Rect(0, 9, screen.getScriptWidth(), 10);

    this._wmgrPort = new Port(1);
    this._windowsById.length = 2;
    this._windowsById[0] = this._wmgrPort; // wmgrPort is supposed to be accessible via id 0
    this._windowsById[1] = this._wmgrPort; //  but wmgrPort may not actually have id 0, so we assign id 1 (as well)
    // Background: sierra sci replies with the offset of curPort on kGetPort calls. If we reply with 0 there most games
    //             will work, but some scripts seem to check for 0 and initialize the variable again in that case
    //             resulting in problems.

    if (s.sciVersion >= SciVersion.V1_LATE) this._styleUser = SCI_WINDOWMGR_STYLE_USER;
    else this._styleUser = SCI_WINDOWMGR_STYLE_USER | SCI_WINDOWMGR_STYLE_TRANSPARENT;

    // Jones, Slater, Hoyle 3&4 and Crazy Nicks Laura Bow/Kings Quest were
    // called with parameter -Nw 0 0 200 320.
    // Mother Goose (SCI1, SCI11) uses -Nw 0 0 159 262. The game will later use
    // SetPort so we don't need to set the other fields.
    // This actually meant not skipping the first 10 pixellines in windowMgrPort
    let offTop = 10;
    switch (s.gameId) {
    case 'jones':
    case 'slater':
    case 'hoyle3':
    case 'hoyle4':
    case 'cnick-lb':
    case 'cnick-kq':
    case 'mothergoose256':
      offTop = 0;
      break;
    case 'fairytales':
      // Mixed-Up Fairy Tales (& its demo) uses -w 26 0 200 320. If we don't
      // also do this we will get not-fully-removed windows everywhere.
      offTop = 26;
      break;
    default:
      break;
    }

    this.openPort(this._wmgrPort);
    this.setPort(this._wmgrPort);
    // SCI0 games till kq4 (.502 - not including) did not adjust against _wmgrPort in kNewWindow
    //  We leave _wmgrPort top at 0, so the adjustment won't get done
    if (!this._usesOldGfxFunctions) {
      this.setOrigin(0, offTop);
      this._wmgrPort.rect.bottom = screen.getHeight() - offTop;
    } else {
      this._wmgrPort.rect.bottom = screen.getHeight();
    }
    this._wmgrPort.rect.right = screen.getScriptWidth();
    this._wmgrPort.rect.moveTo(0, 0);
    this._wmgrPort.curTop = 0;
    this._wmgrPort.curLeft = 0;
    this._windowList.unshift(this._wmgrPort);

    const picWindowRect = new Rect(0, offTop, screen.getScriptWidth(), screen.getScriptHeight());
    this._picWind = this.addWindow(picWindowRect, null, null, SCI_WINDOWMGR_STYLE_TRANSPARENT | SCI_WINDOWMGR_STYLE_NOFRAME, 0, true);
    // For SCI0 games till kq4 (.502 - not including) we set _picWind top to offTop instead
    //  Because of the menu/status bar
    if (this._usesOldGfxFunctions) this._picWind.top = offTop;

    this.kernelInitPriorityBands();
  }

  /**
   * Removes any windows from windowList; is used when restoring/restarting the game.
   * Sierra SCI actually saved the whole windowList, but in some games there are still windows active when
   * restoring, and leaving those open would create all sorts of issues.
   */
  reset() {
    this.setPort(this._picWind);

    // free everything after _picWind
    for (let id = PORTS_FIRSTSCRIPTWINDOWID; id < this._windowsById.length; id++) {
      const window = this._windowsById[id];
      if (window) this.freeWindow(window);
    }
    this._freeCounter = 0;
    this._windowList = [this._wmgrPort, this._picWind];
  }

  /** kSetPort(id) */
  kernelSetActive(portId) {
    if (this._freeCounter) {
      // Windows waiting to get freed
      for (let id = PORTS_FIRSTSCRIPTWINDOWID; id < this._windowsById.length; id++) {
        const window = this._windowsById[id];
        if (window) {
          if (window.counterTillFree) {
            window.counterTillFree--;
            if (!window.counterTillFree) {
              this.freeWindow(window);
              this._freeCounter--;
            }
          }
        }
      }
    }

    switch (portId) {
    case 0:
      this.setPort(this._wmgrPort);
      break;
    case 0xffff:
      this.setPort(this._menuPort);
      break;
    default: {
      const newPort = this.getPortById(portId);
      if (newPort) this.setPort(newPort);
      else throw new Error(`SetPort: the game selected port ${portId}, which does not exist`);
    }
    }
  }

  /** @returns {{rect: Rect, picTop: number, picLeft: number}} the picture window's rect and origin */
  kernelGetPicWindow() {
    return { rect: this._picWind.rect.clone(), picTop: this._picWind.top, picLeft: this._picWind.left };
  }

  /** kSetPort with 6 or 7 arguments: moves the picture window. */
  kernelSetPicWindow(rect, picTop, picLeft, initPriorityBandsFlag) {
    this._picWind.rect = Rect.from(rect);
    this._picWind.top = picTop;
    this._picWind.left = picLeft;
    if (initPriorityBandsFlag) this.kernelInitPriorityBands();
  }

  /** kGetPort: the id of the current port. */
  kernelGetActive() {
    return this.getPort().id;
  }

  /**
   * kNewWindow.
   * @param {Rect} dims client area, relative to the window manager port
   * @param {Rect} restoreRect area to save and restore; ignored when its bottom or right is 0
   * @param {string} title
   * @returns {number} the window id
   */
  kernelNewWindow(dims, restoreRect, style, priority, colorPen, colorBack, title) {
    let wnd = null;

    if (restoreRect.bottom !== 0 && restoreRect.right !== 0) wnd = this.addWindow(dims, restoreRect, title, style, priority, false);
    else wnd = this.addWindow(dims, null, title, style, priority, false);
    wnd.penClr = colorPen;
    wnd.backClr = colorBack;
    this.drawWindow(wnd);

    return wnd.id;
  }

  /** kDisposeWindow */
  kernelDisposeWindow(windowId, reanimate) {
    const wnd = this.getPortById(windowId);
    if (wnd && wnd.isWindow()) {
      if (!wnd.counterTillFree) {
        this.removeWindow(wnd, reanimate);
      } else {
        // an error in ScummVM; the original used the freed memory. Leave the window alone.
        this.gfx.s.warn(`kDisposeWindow: used already disposed window id ${windowId}`);
      }
    } else {
      this.gfx.s.warn(`kDisposeWindow: used unknown window id ${windowId}`);
    }

    if (windowId === this._portIdWithEditText) this._portIdWithEditText = -1;
  }

  setActiveWindowHasEditText() {
    this._portIdWithEditText = this.getPort().id;
  }

  isFrontWindow(pWnd) {
    return this._windowList[this._windowList.length - 1] === pWnd;
  }

  /** Puts back what is under every window in front of `wnd` (so that `wnd` can be drawn into). */
  beginUpdate(wnd) {
    const oldPort = this.setPort(this._wmgrPort);
    const end = this._windowList.indexOf(wnd);
    for (let i = this._windowList.length - 1; i > end; i--) {
      // We also store Port objects in the window list, but they
      // shouldn't be encountered during this iteration.
      const port = this._windowList[i];
      if (port.isWindow()) this.updateWindow(port);
    }
    this.setPort(oldPort);
  }

  /** Counterpart of beginUpdate(): saves what is now under the windows in front of `wnd` and redraws them. */
  endUpdate(wnd) {
    const oldPort = this.setPort(this._wmgrPort);
    const start = this._windowList.indexOf(wnd);
    if (start >= 0) {
      for (let i = start + 1; i < this._windowList.length; i++) {
        const port = this._windowList[i];
        if (port.isWindow()) this.updateWindow(port);
      }
    }

    if (this.gfx.s.sciVersion < SciVersion.V1_EGA_ONLY) this.gfx.paint16.kernelGraphRedrawBox(this._curPort.rect);

    this.setPort(oldPort);
  }

  /**
   * Creates a window and makes it the current port.
   * @param {Rect} dims
   * @param {Rect|null} restoreRect
   * @param {string|null} title
   * @param {boolean} draw draw it right away
   * @returns {Window}
   */
  addWindow(dims, restoreRect, title, style, priority, draw) {
    const s = this.gfx.s;
    const screen = this.gfx.screen;

    // Find an unused window/port id
    let id = PORTS_FIRSTWINDOWID;
    while (id < this._windowsById.length && this._windowsById[id]) {
      if (this._windowsById[id].counterTillFree) {
        // port that is already disposed, but not freed yet
        this.freeWindow(this._windowsById[id]);
        this._freeCounter--;
        break; // reuse the handle
        // we do this especially for sq4cd. it creates and disposes the
        //  inventory window all the time, but reuses old handles as well
        //  this worked somewhat under the original interpreter, because
        //  it put the new window where the old was.
      }
      ++id;
    }
    if (id === this._windowsById.length) this._windowsById.push(null);
    if (id >= 0xffff) throw new Error('The game opened too many windows');

    const pwnd = new Window(id);
    this._windowsById[id] = pwnd;

    // KQ1sci, KQ4, iceman, QfG2 always add windows to the back of the list.
    // KQ5CD checks style.
    // Hoyle3-demo also always adds to the back (#5040).
    const forceToBack = s.sciVersion <= SciVersion.V1_EGA_ONLY || (s.gameId === 'hoyle3' && !!s.isDemo);

    if (!forceToBack && (style & SCI_WINDOWMGR_STYLE_TOPMOST)) this._windowList.unshift(pwnd);
    else this._windowList.push(pwnd);
    this.openPort(pwnd);

    let r = Rect.from(dims);
    // This looks fishy, but it's exactly what Sierra did. They removed last
    // bit of the left dimension in their interpreter. It seems Sierra did it
    // for EGA byte alignment (EGA uses 1 byte for 2 pixels) and left it in
    // their interpreter even in the newer VGA games.
    r.left &= ~1;

    if (r.width() > screen.getScriptWidth()) {
      // We get invalid dimensions at least at the end of sq3 (script bug!).
      // Same happens very often in lsl5, sierra sci didn't fix it but it looked awful.
      s.warn(`Fixing too large window, left: ${dims.left}, right: ${dims.right}`);
      r.left = 0;
      r.right = screen.getScriptWidth() - 1;
      if (style !== this._styleUser && !(style & SCI_WINDOWMGR_STYLE_NOFRAME)) r.right--;
    }
    pwnd.rect = r.clone();
    if (restoreRect) pwnd.restoreRect = Rect.from(restoreRect);

    pwnd.wndStyle = style;
    pwnd.hSaved1 = 0;
    pwnd.hSaved2 = 0;
    pwnd.bDrawn = false;
    if ((style & SCI_WINDOWMGR_STYLE_TRANSPARENT) === 0) {
      pwnd.saveScreenMask = priority === -1 ? GFX_SCREEN_MASK_VISUAL : GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_PRIORITY;
    }

    if (title && (style & SCI_WINDOWMGR_STYLE_TITLE)) pwnd.title = title;

    r = pwnd.rect.clone();
    if (style !== this._styleUser && !(style & SCI_WINDOWMGR_STYLE_NOFRAME)) {
      r.grow(1);
      if (style & SCI_WINDOWMGR_STYLE_TITLE) {
        r.top -= 10;
        r.bottom++;
      }
    }

    pwnd.dims = r.clone();

    // Clip window, if needed
    const wmprect = this._wmgrPort.rect;

    const oldtop = pwnd.dims.top;
    const oldleft = pwnd.dims.left;

    // WORKAROUND (ScummVM): the restore rect is moved along with the window rect. SSCI does not do this,
    // which only matters for a restore rect that differs from the window and a window that had to be moved.
    if (wmprect.top > pwnd.dims.top) {
      pwnd.dims.moveTo(pwnd.dims.left, wmprect.top);
      if (restoreRect) pwnd.restoreRect.moveTo(pwnd.restoreRect.left, wmprect.top);
    }

    if (wmprect.bottom < pwnd.dims.bottom) {
      pwnd.dims.moveTo(pwnd.dims.left, wmprect.bottom - pwnd.dims.bottom + pwnd.dims.top);
      if (restoreRect) pwnd.restoreRect.moveTo(pwnd.restoreRect.left, wmprect.bottom - pwnd.restoreRect.bottom + pwnd.restoreRect.top);
    }

    if (wmprect.right < pwnd.dims.right) {
      pwnd.dims.moveTo(wmprect.right + pwnd.dims.left - pwnd.dims.right, pwnd.dims.top);
      if (restoreRect) pwnd.restoreRect.moveTo(wmprect.right + pwnd.restoreRect.left - pwnd.restoreRect.right, pwnd.restoreRect.top);
    }

    if (wmprect.left > pwnd.dims.left) {
      pwnd.dims.moveTo(wmprect.left, pwnd.dims.top);
      if (restoreRect) pwnd.restoreRect.moveTo(wmprect.left, pwnd.restoreRect.top);
    }

    pwnd.rect.moveTo(pwnd.rect.left + pwnd.dims.left - oldleft, pwnd.rect.top + pwnd.dims.top - oldtop);

    if (!restoreRect) pwnd.restoreRect = pwnd.dims.clone();

    if (draw) this.drawWindow(pwnd);
    this.setPort(pwnd);

    // All SCI0 games till kq4 .502 (not including) did not adjust against _wmgrPort, we set _wmgrPort->top to 0 in that case
    this.setOrigin(pwnd.rect.left, pwnd.rect.top + this._wmgrPort.top);
    pwnd.rect.moveTo(0, 0);
    return pwnd;
  }

  /** Saves what is under the window, then draws its frame, shadow, title bar and background, and shows it. */
  drawWindow(pWnd) {
    if (pWnd.bDrawn) return;
    const s = this.gfx.s;
    const paint16 = this.gfx.paint16;
    const wndStyle = pWnd.wndStyle;

    pWnd.bDrawn = true;
    const oldport = this.setPort(this._wmgrPort);
    this.penColor(0);
    if ((wndStyle & SCI_WINDOWMGR_STYLE_TRANSPARENT) === 0) {
      pWnd.hSaved1 = paint16.bitsSave(pWnd.restoreRect, GFX_SCREEN_MASK_VISUAL);
      if (pWnd.saveScreenMask & GFX_SCREEN_MASK_PRIORITY) {
        pWnd.hSaved2 = paint16.bitsSave(pWnd.restoreRect, GFX_SCREEN_MASK_PRIORITY);
        if ((wndStyle & SCI_WINDOWMGR_STYLE_USER) === 0) paint16.fillRect(pWnd.restoreRect, GFX_SCREEN_MASK_PRIORITY, 0, 15);
      }
    }

    // drawing frame,shadow and title
    if (s.sciVersion >= SciVersion.V1_LATE ? !(wndStyle & this._styleUser) : wndStyle !== this._styleUser) {
      const r = pWnd.dims.clone();

      if (!(wndStyle & SCI_WINDOWMGR_STYLE_NOFRAME)) {
        r.top++;
        r.left++;
        paint16.frameRect(r); // draw shadow
        r.translate(-1, -1);
        paint16.frameRect(r); // draw actual window frame

        if (wndStyle & SCI_WINDOWMGR_STYLE_TITLE) {
          // The frame of the title bar; its bottom line separates the title from the window content.
          // Sierra's interpreter (WINDOW.C, RDrawWindow) always draws it. ScummVM does so for SCI0 only
          // and from SCI01 on fills the whole window black instead before filling the content: the same
          // picture, except that a transparent window with a title would get a black inside.
          r.bottom = r.top + 10;
          paint16.frameRect(r);
          r.grow(-1);
          if (s.sciVersion <= SciVersion.V0_LATE) paint16.fillRect(r, GFX_SCREEN_MASK_VISUAL, 8); // grey titlebar for SCI0
          else paint16.fillRect(r, GFX_SCREEN_MASK_VISUAL, 0); // black titlebar for SCI01+
          if (pWnd.title.length) {
            const oldcolor = this.getPort().penClr;
            this.penColor(this.gfx.screen.getColorWhite());
            this.gfx.text16.Box(pWnd.title, 0, true, r, SCI_TEXT16_ALIGNMENT_CENTER, 0);
            this.penColor(oldcolor);
          }

          r.grow(+1);
          r.bottom = pWnd.dims.bottom - 1;
          r.top += 9;
        }

        r.grow(-1);
      }

      if (!(wndStyle & SCI_WINDOWMGR_STYLE_TRANSPARENT)) paint16.fillRect(r, GFX_SCREEN_MASK_VISUAL, pWnd.backClr);

      paint16.bitsShow(pWnd.dims);
    }
    this.setPort(oldport);
  }

  /** Takes a window off the screen: restores what was under it and makes the front window current. */
  removeWindow(pWnd, reanimate) {
    const paint16 = this.gfx.paint16;
    this.setPort(this._wmgrPort);
    paint16.bitsRestore(pWnd.hSaved1);
    pWnd.hSaved1 = 0;
    paint16.bitsRestore(pWnd.hSaved2);
    pWnd.hSaved2 = 0;
    if (!reanimate) paint16.bitsShow(pWnd.restoreRect);
    else paint16.kernelGraphRedrawBox(pWnd.restoreRect);
    const index = this._windowList.indexOf(pWnd);
    if (index >= 0) this._windowList.splice(index, 1);
    this.setPort(this._windowList[this._windowList.length - 1]);
    // We will actually free this window after 15 kSetPort-calls
    // Sierra sci freed the pointer immediately, but pointer to that port
    //  still worked till the memory got overwritten. Some games depend
    //  on this (dispose a window and then kSetPort to it again for once)
    //  Those are actually script bugs, but patching all of those out
    //  would be quite a hassle and this just keeps compatibility
    //  (examples: hoyle 4 game menu and sq4cd inventory)
    //  sq4cd gum wrapper requires more than 10
    pWnd.counterTillFree = 15;
    this._freeCounter++;
  }

  /** Releases a window's id and its saved bits. */
  freeWindow(pWnd) {
    const paint16 = this.gfx.paint16;
    if (pWnd.hSaved1) paint16.bitsFree(pWnd.hSaved1);
    if (pWnd.hSaved2) paint16.bitsFree(pWnd.hSaved2);
    pWnd.hSaved1 = 0;
    pWnd.hSaved2 = 0;
    this._windowsById[pWnd.id] = null;
  }

  /** Swaps the screen contents of a window's area with its saved bits. */
  updateWindow(wnd) {
    const paint16 = this.gfx.paint16;
    let handle;

    if (wnd.saveScreenMask && wnd.bDrawn) {
      handle = paint16.bitsSave(wnd.restoreRect, GFX_SCREEN_MASK_VISUAL);
      paint16.bitsRestore(wnd.hSaved1);
      wnd.hSaved1 = handle;
      if (wnd.saveScreenMask & GFX_SCREEN_MASK_PRIORITY) {
        handle = paint16.bitsSave(wnd.restoreRect, GFX_SCREEN_MASK_PRIORITY);
        paint16.bitsRestore(wnd.hSaved2);
        wnd.hSaved2 = handle;
      }
    }
  }

  /** @returns {Port|null} */
  getPortById(id) {
    return id >= 0 && id < this._windowsById.length ? (this._windowsById[id] ?? null) : null;
  }

  /** Makes `newPort` current. @returns {Port} the port that was current */
  setPort(newPort) {
    const oldPort = this._curPort;
    this._curPort = newPort;
    return oldPort;
  }

  getPort() {
    return this._curPort;
  }

  setOrigin(left, top) {
    this._curPort.left = left & ~1; // SSCI clears the last bit
    this._curPort.top = top;
  }

  moveTo(left, top) {
    this._curPort.curTop = top;
    this._curPort.curLeft = left;
  }

  move(left, top) {
    this._curPort.curTop += top;
    this._curPort.curLeft += left;
  }

  openPort(port) {
    port.fontId = 0;
    port.fontHeight = 8;

    const tmp = this._curPort;
    this._curPort = port;
    this.gfx.text16.SetFont(port.fontId);
    this._curPort = tmp;

    port.top = 0;
    port.left = 0;
    port.greyedOutput = false;
    port.penClr = 0;
    port.backClr = this.gfx.screen.getColorWhite();
    port.penMode = 0;
    port.rect = this._bounds.clone();
  }

  penColor(color) {
    this._curPort.penClr = color;
  }

  backColor(color) {
    this._curPort.backClr = color;
  }

  penMode(mode) {
    this._curPort.penMode = mode;
  }

  textGreyedOutput(state) {
    this._curPort.greyedOutput = !!state;
  }

  getPointSize() {
    return this._curPort.fontHeight;
  }

  /** Port coordinates to screen coordinates, in place. */
  offsetRect(r) {
    r.top += this._curPort.top;
    r.bottom += this._curPort.top;
    r.left += this._curPort.left;
    r.right += this._curPort.left;
  }

  /** Port coordinates to screen coordinates for both points, in place. */
  offsetLine(start, end) {
    start.x += this._curPort.left;
    start.y += this._curPort.top;
    end.x += this._curPort.left;
    end.y += this._curPort.top;
  }

  /** Clamps both points into the current port's rect, in place. */
  clipLine(start, end) {
    const rect = this._curPort.rect;
    start.y = CLIP(start.y, rect.top, rect.bottom - 1);
    start.x = CLIP(start.x, rect.left, rect.right - 1);
    end.y = CLIP(end.y, rect.top, rect.bottom - 1);
    end.x = CLIP(end.x, rect.left, rect.right - 1);
  }

  // ---- priority bands

  /**
   * priorityBandsInit(bandCount, top, bottom): computes the bands (bandCount -1 keeps the current count).
   * priorityBandsInit(data): reads 14 band limits from picture data (bytes).
   */
  priorityBandsInit(bandCount, top, bottom) {
    if (typeof bandCount !== 'number') {
      this._priorityBandsInitFromData(bandCount);
      return;
    }

    if (bandCount !== -1) this._priorityBandCount = bandCount;

    this._priorityTop = top;
    this._priorityBottom = bottom;

    // Do NOT modify this algo or optimize it anyhow, sierra sci used int32 for calculating the
    //  priority bands and by using double or anything rounding WILL destroy the result
    const bandSize = Math.trunc(((this._priorityBottom - this._priorityTop) * 2000) / this._priorityBandCount);

    const bands = this._priorityBands;
    bands.fill(0, 0, Math.max(0, Math.min(200, this._priorityTop)));
    let y;
    for (y = this._priorityTop; y < this._priorityBottom; y++) {
      if (y >= 0 && y < 200) bands[y] = 1 + Math.trunc(((y - this._priorityTop) * 2000) / bandSize);
    }
    if (this._priorityBandCount === 15) {
      // When having 15 priority bands, we actually replace band 15 with band 14, cause the original sci interpreter also
      //  does it that way as well
      y = this._priorityBottom;
      while (bands[--y] === this._priorityBandCount) bands[y]--;
    }
    // We fill space that is left over with the highest band (hardcoded 200 limit, because this algo isn't meant to be used on hires)
    for (y = Math.max(0, this._priorityBottom); y < 200; y++) bands[y] = this._priorityBandCount;

    // adjust, if bottom is 200 (one over the actual screen range) - we could otherwise go possible out of bounds
    //  sierra sci also adjust accordingly
    if (this._priorityBottom === 200) this._priorityBottom--;
  }

  _priorityBandsInitFromData(data) {
    let i = 0;
    let inx;

    for (inx = 0; inx < 14; inx++) {
      const priority = data[inx] ?? 0;
      while (i < priority && i < 200) this._priorityBands[i++] = inx;
    }
    while (i < 200) this._priorityBands[i++] = inx;
  }

  /** Gets used to read priority bands data from sci1.1 pictures: 14 little-endian words. */
  priorityBandsInitSci11(data) {
    const priorityBands = new Uint8Array(14);
    for (let bandNo = 0; bandNo < 14; bandNo++) {
      priorityBands[bandNo] = (data[bandNo * 2] ?? 0) | ((data[bandNo * 2 + 1] ?? 0) << 8);
    }
    this._priorityBandsInitFromData(priorityBands);
  }

  kernelInitPriorityBands() {
    if (this._usesOldGfxFunctions) {
      this.priorityBandsInit(15, 42, 200);
    } else if (this.gfx.s.sciVersion >= SciVersion.V1_1) {
      this.priorityBandsInit(14, 0, 190);
    } else {
      this.priorityBandsInit(14, 42, 190);
    }
  }

  kernelGraphAdjustPriority(top, bottom) {
    if (this._usesOldGfxFunctions) this.priorityBandsInit(15, top, bottom);
    else this.priorityBandsInit(14, top, bottom);
  }

  /** The priority band of a y coordinate. */
  kernelCoordinateToPriority(y) {
    if (y < 0) return this._priorityBands[0]; // Sierra did not check this, we do for safety reasons
    // do NOT check for _priorityTop in here. Sierra never did that and it would cause
    // at least priority issues in room 54 of lsl2 (airplane)
    // (the table has 200 lines; a bottom beyond it, set with kGraph(AdjustPriority), reads its last line)
    if (y > this._priorityBottom) return this._priorityBands[Math.min(this._priorityBottom, 199)];
    return this._priorityBands[Math.min(y, 199)];
  }

  /** The first y coordinate of a priority band. */
  kernelPriorityToCoordinate(priority) {
    priority &= 0xff;
    if (priority <= this._priorityBandCount) {
      for (let y = 0; y <= this._priorityBottom; y++) {
        if (this._priorityBands[y] === priority) return y;
      }
    }
    return this._priorityBottom;
  }

  // ---- GfxCoordAdjuster16

  /**
   * Screen coordinates to coordinates of the current port.
   * @returns {Point} a new point
   */
  kernelGlobalToLocal(x, y) {
    const curPort = this.getPort();
    return new Point(x - curPort.left, y - curPort.top);
  }

  /**
   * Coordinates of the current port to screen coordinates.
   * @returns {Point} a new point
   */
  kernelLocalToGlobal(x, y) {
    const curPort = this.getPort();
    return new Point(x + curPort.left, y + curPort.top);
  }

  /**
   * A rect in picture window coordinates, clipped to the picture window and moved to screen coordinates.
   * @returns {Rect} a new rect
   */
  onControl(rect) {
    const oldPort = this.setPort(this._picWind);
    const adjustedRect = new Rect(rect.left, rect.top, rect.right, rect.bottom);

    adjustedRect.clip(this.getPort().rect);
    this.offsetRect(adjustedRect);
    this.setPort(oldPort);
    return adjustedRect;
  }

  /** Port coordinates of a cursor position to screen coordinates, in place. */
  setCursorPos(pos) {
    pos.y += this.getPort().top;
    pos.x += this.getPort().left;
  }

  /** Adds the picture window's rect origin to a cursor position and clamps it into that rect, in place. */
  moveCursor(pos) {
    const rect = this._picWind.rect;
    pos.y += rect.top;
    pos.x += rect.left;

    pos.y = CLIP(pos.y, rect.top, rect.bottom - 1);
    pos.x = CLIP(pos.x, rect.left, rect.right - 1);
  }

  /** The area of the screen a picture is drawn into: the current port. */
  pictureGetDisplayArea() {
    const displayArea = new Rect(this.getPort().rect.right, this.getPort().rect.bottom);
    displayArea.moveTo(this.getPort().left, this.getPort().top);
    return displayArea;
  }

  // ---- save games

  /** Every saved-bits handle a window holds (for garbage collection of the handle table). */
  getSavedBitsHandles() {
    const handles = [];
    for (const port of this._windowsById) {
      if (port && port.isWindow()) {
        if (port.hSaved1) handles.push(port.hSaved1);
        if (port.hSaved2) handles.push(port.hSaved2);
      }
    }
    return handles;
  }

  saveState() {
    const windows = [];
    for (let id = PORTS_FIRSTWINDOWID; id < this._windowsById.length; id++) {
      const window = this._windowsById[id];
      if (window) windows.push(window.saveState());
    }
    const curPort = this._curPort;
    let curPortId = curPort ? curPort.id : 0;
    // a disposed-and-freed window can still be the current port: keep its state so that it survives
    const orphan = curPort && curPort !== this._menuPort && this.getPortById(curPort.id) !== curPort ? curPort.saveState() : null;
    if (orphan) curPortId = -1;
    return {
      usesOldGfxFunctions: this._usesOldGfxFunctions,
      styleUser: this._styleUser,
      freeCounter: this._freeCounter,
      wmgrPort: this._wmgrPort.saveState(),
      menuPort: this._menuPort.saveState(),
      menuBarRect: rectState(this._menuBarRect),
      menuRect: rectState(this._menuRect),
      menuLine: rectState(this._menuLine),
      windows,
      windowCount: this._windowsById.length,
      windowList: this._windowList.map((port) => port.id),
      curPortId,
      orphan,
      priorityTop: this._priorityTop,
      priorityBottom: this._priorityBottom,
      priorityBandCount: this._priorityBandCount,
      priorityBands: this._priorityBands.slice(),
      portIdWithEditText: this._portIdWithEditText,
    };
  }

  loadState(state) {
    this._usesOldGfxFunctions = state.usesOldGfxFunctions;
    this._styleUser = state.styleUser;
    this._freeCounter = state.freeCounter;
    this._wmgrPort = new Port(1);
    this._wmgrPort.loadState(state.wmgrPort);
    this._menuPort = new Port(0xffff);
    this._menuPort.loadState(state.menuPort);
    this._menuBarRect = Rect.from(state.menuBarRect);
    this._menuRect = Rect.from(state.menuRect);
    this._menuLine = Rect.from(state.menuLine);

    this._windowsById = new Array(state.windowCount).fill(null);
    this._windowsById[0] = this._wmgrPort;
    this._windowsById[1] = this._wmgrPort;
    for (const windowState of state.windows) {
      const window = new Window(windowState.id);
      window.loadState(windowState);
      this._windowsById[window.id] = window;
    }
    this._picWind = this._windowsById[PORTS_FIRSTWINDOWID];
    this._windowList = state.windowList.map((id) => this._windowsById[id]).filter(Boolean);

    if (state.orphan) {
      const orphan = 'dims' in state.orphan ? new Window(state.orphan.id) : new Port(state.orphan.id);
      orphan.loadState(state.orphan);
      this._curPort = orphan;
    } else if (state.curPortId === 0xffff) {
      this._curPort = this._menuPort;
    } else {
      this._curPort = this.getPortById(state.curPortId) ?? this._picWind;
    }

    this._priorityTop = state.priorityTop;
    this._priorityBottom = state.priorityBottom;
    this._priorityBandCount = state.priorityBandCount;
    this._priorityBands.set(state.priorityBands);
    this._portIdWithEditText = state.portIdWithEditText;
  }
}
