// GfxCursor: the mouse cursor's shape, visibility and position.
// Ported from ScummVM engines/sci/graphics/cursor.cpp / cursor.h (no Mac or Windows cursors, no upscaling).
//
// There is no operating system cursor to hand the shape to: the current cursor is kept here as an image
// of palette indices and the host draws it (`getCursorImage()`, `isVisible()`, `getPosition()`). `version`
// goes up whenever the image, the visibility or a position set by the game changes.

import { ResourceType } from '../../core/resource-types.js';
import { SciVersion } from '../sci-version.js';
import { Rect, Point, kSciEvent } from './helpers.js';

export const SCI_CURSOR_SCI0_HEIGHTWIDTH = 16;
export const SCI_CURSOR_SCI0_RESOURCESIZE = 68;
export const SCI_CURSOR_SCI0_TRANSPARENCYCOLOR = 1;
export const SCI_CURSOR_SCI1_GRAY = 7;

// This list contains all mandatory set cursor changes, that need special handling
// Refer to GfxCursor::setPosition() below
//    Game,            newPosition,  validRect
const setPositionWorkarounds = [
  { gameId: 'islandbrain', newPositionY: 84, newPositionX: 109, rectTop: 46, rectLeft: 76, rectBottom: 174, rectRight: 243 }, // Island of Dr. Brain, game menu
  { gameId: 'islandbrain', newPositionY: 143, newPositionX: 135, rectTop: 57, rectLeft: 102, rectBottom: 163, rectRight: 218 }, // Island of Dr. Brain, pause menu within copy protection
  { gameId: 'lsl5', newPositionY: 23, newPositionX: 171, rectTop: 0, rectLeft: 0, rectBottom: 26, rectRight: 320 }, // Larry 5, skip forward helper pop-up
  { gameId: 'qfg1vga', newPositionY: 64, newPositionX: 174, rectTop: 40, rectLeft: 37, rectBottom: 74, rectRight: 284 }, // Quest For Glory 1 VGA, run/walk/sleep sub-menu
  { gameId: 'qfg3', newPositionY: 70, newPositionX: 170, rectTop: 40, rectLeft: 61, rectBottom: 81, rectRight: 258 }, // Quest For Glory 3, run/walk/sleep sub-menu
];

export class GfxCursor {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;

    /** Goes up whenever the cursor image, its visibility or its game-set position changes. */
    this.version = 0;
    this._isVisible = true;
    /**
     * The current cursor.
     * @type {{width: number, height: number, hotspotX: number, hotspotY: number, pixels: Uint8Array, transparent: number}|null}
     */
    this._image = null;
    /** Where the game last put the cursor (screen coordinates). */
    this._position = new Point(160, 100);

    // center mouse cursor
    const screen = gfx.screen;
    const width = screen ? screen.getScriptWidth() : 320;
    const height = screen ? screen.getScriptHeight() : 200;
    this.setPosition(new Point(width >> 1, height >> 1));
    this._moveZoneActive = false;
    this._moveZone = new Rect(); // Rectangle in which the pointer can move

    this._zoomZoneActive = false;
    this._zoomZone = new Rect();
    this._zoomCursorView = null;
    this._zoomCursorLoop = 0;
    this._zoomCursorCel = 0;
    this._zoomPicView = null;
    this._zoomColor = 0;
    this._zoomMultiplier = 0;
    this._cursorSurface = null;
  }

  /** Whether the host should draw the cursor. */
  get visible() { return this._isVisible; }

  /**
   * The cursor to draw, or null before the game set one: `pixels` are palette indices, row by row;
   * pixels equal to `transparent` are not drawn; (hotspotX, hotspotY) is the pixel that sits on the
   * mouse position.
   */
  getCursorImage() {
    return this._image;
  }

  _replaceCursor(pixels, width, height, hotspotX, hotspotY, transparent) {
    this._image = { width, height, hotspotX, hotspotY, pixels, transparent };
    this.version++;
  }

  kernelShow() {
    if (!this._isVisible) this.version++;
    this._isVisible = true;
  }

  kernelHide() {
    if (this._isVisible) this.version++;
    this._isVisible = false;
  }

  isVisible() {
    return this._isVisible;
  }

  /** ScummVM keeps its own cache of cursor views; the views come from the view cache here. */
  purgeCache() {}

  /**
   * Sets the cursor to a cursor resource (SCI0 - SCI1): two words of hot spot, then 16 rows of
   * transparency mask and 16 rows of colour mask. -1 hides the cursor.
   */
  kernelSetShape(resourceId) {
    if (resourceId === -1) {
      // no resourceId given, so we actually hide the cursor
      this.kernelHide();
      return;
    }

    const s = this.gfx.s;
    const screen = this.gfx.screen;

    // Load cursor resource...
    const resource = s.resMan.find(ResourceType.Cursor, resourceId);
    if (!resource) throw new Error(`cursor resource ${resourceId} not found`);
    if (resource.length !== SCI_CURSOR_SCI0_RESOURCESIZE) throw new Error(`cursor resource ${resourceId} has invalid size`);

    const u16 = (offset) => resource[offset] | (resource[offset + 1] << 8);

    const hotspot = new Point();
    const isSci0Cursor = s.sciVersion <= SciVersion.V01;
    if (isSci0Cursor) {
      // SCI0 cursors contain hotspot flags, not actual hotspot coordinates.
      // If bit 0 of resourceData[3] is set, the hotspot should be centered,
      // otherwise it's in the top left of the mouse cursor.
      hotspot.x = resource[3] ? SCI_CURSOR_SCI0_HEIGHTWIDTH / 2 : 0;
      hotspot.y = hotspot.x;
    } else {
      // Cursors in newer SCI versions contain actual hotspot coordinates.
      hotspot.x = u16(0);
      hotspot.y = u16(2);
    }

    // SCI0 cursors are black and white and transparent.
    // SCI1 cursors introduce gray when both masks are set.
    // These colors are hard-coded in the video driver.
    const colorMapping = [
      0, // black
      screen.getColorWhite(),
      SCI_CURSOR_SCI0_TRANSPARENCYCOLOR,
      isSci0Cursor ? screen.getColorWhite() : SCI_CURSOR_SCI1_GRAY,
    ];

    const heightWidth = SCI_CURSOR_SCI0_HEIGHTWIDTH;
    const rawBitmap = new Uint8Array(heightWidth * heightWidth);

    let out = 0;
    for (let y = 0; y < heightWidth; y++) {
      const maskA = u16(4 + (y << 1));
      const maskB = u16(4 + 32 + (y << 1));

      for (let x = 0; x < heightWidth; x++) {
        const color = (((maskA << x) & 0x8000) | (((maskB << x) >> 1) & 0x4000)) >> 14;
        rawBitmap[out++] = colorMapping[color];
      }
    }

    if (hotspot.x >= heightWidth || hotspot.y >= heightWidth) {
      throw new Error(`cursor ${resourceId}'s hotspot (${hotspot.x}, ${hotspot.y}) is out of range of the cursor's dimensions (${heightWidth}x${heightWidth})`);
    }

    this._replaceCursor(rawBitmap, heightWidth, heightWidth, hotspot.x, hotspot.y, SCI_CURSOR_SCI0_TRANSPARENCYCOLOR);

    this.kernelShow();
  }

  /**
   * Sets the cursor to a cel of a view (SCI1.1).
   * @param {{x: number, y: number}|null} hotspot null: computed from the cel's displacement
   */
  kernelSetView(viewNum, loopNum, celNum, hotspot = null) {
    const cursorView = this.gfx.cache.getView(viewNum);

    const celInfo = cursorView.getCelInfo(loopNum, celNum);
    const width = celInfo.width;
    const height = celInfo.height;
    const clearKey = celInfo.clearKey;
    let cursorHotspot = hotspot;

    if (!cursorHotspot) {
      // Compute hotspot from xoffset/yoffset
      cursorHotspot = new Point((celInfo.width >> 1) - celInfo.displaceX, celInfo.height - celInfo.displaceY - 1);
    }

    // Eco Quest 1 uses a 1x1 transparent cursor to hide the cursor from the
    // user. Some scalers don't seem to support this
    if (width < 2 || height < 2) {
      this.kernelHide();
      return;
    }

    const rawBitmap = cursorView.getBitmap(loopNum, celNum);
    this._replaceCursor(rawBitmap.slice(0, width * height), width, height, cursorHotspot.x, cursorHotspot.y, clearKey);

    this.kernelShow();
  }

  /**
   * Moves the mouse pointer (screen coordinates): records the position in `s.events.mousePos`.
   * A host that cannot move the real pointer may ignore it; see the workaround below.
   */
  setPosition(pos) {
    // Don't set position, when cursor is not visible.
    // This fixes eco quest 1 (floppy) right at the start, which is setting
    // mouse cursor to (0,0) all the time during the intro. It's escapeable
    // (now) by moving to the left or top, but it's getting on your nerves. This
    // could theoretically break some things, although sierra normally sets
    // position only when showing the cursor.
    if (!this._isVisible) return;

    const s = this.gfx.s;
    this._position.x = pos.x;
    this._position.y = pos.y;
    if (s.events && s.events.mousePos) {
      s.events.mousePos.x = pos.x;
      s.events.mousePos.y = pos.y;
    }
    this.version++;

    // WORKAROUNDS for games with windows that are hidden when the mouse cursor
    // is moved outside them - also check setPositionWorkarounds above.
    //
    // Some games display a new menu, set mouse position somewhere within and
    // expect it to be in there. This is fine for a real mouse, but on platforms
    // where the pointer cannot be moved (a touch screen, a browser), the affected
    // menus would close immediately, because the mouse cursor's position won't be
    // what the game scripts expect.
    // We identify these cases via the cursor position set. If the mouse position
    // is outside the expected rectangle, kGetEvent reports back to the game scripts
    // that it's actually inside it, the first time that the mouse position is polled.
    // The state is left on the engine state for the event code:
    // cursorWorkaroundActive, cursorWorkaroundPosCount, cursorWorkaroundPoint, cursorWorkaroundRect.
    for (const workaround of setPositionWorkarounds) {
      if (workaround.gameId === s.gameId && workaround.newPositionX === pos.x && workaround.newPositionY === pos.y) {
        s.cursorWorkaroundActive = true;
        s.cursorWorkaroundPosCount = 5;
        s.cursorWorkaroundPoint = { x: pos.x, y: pos.y };
        s.cursorWorkaroundRect = {
          left: workaround.rectLeft, top: workaround.rectTop, right: workaround.rectRight, bottom: workaround.rectBottom,
        };
        return;
      }
    }
  }

  /** The mouse position in screen coordinates. @returns {Point} */
  getPosition() {
    const events = this.gfx.s.events;
    if (events && events.mousePos) return new Point(events.mousePos.x, events.mousePos.y);
    return this._position.clone();
  }

  /** Keeps the mouse inside the move zone and updates the zoom cursor. Called when events are read. */
  refreshPosition() {
    const mousePoint = this.getPosition();

    if (this._moveZoneActive) {
      let clipped = false;

      if (mousePoint.x < this._moveZone.left) {
        mousePoint.x = this._moveZone.left;
        clipped = true;
      } else if (mousePoint.x >= this._moveZone.right) {
        mousePoint.x = this._moveZone.right - 1;
        clipped = true;
      }

      if (mousePoint.y < this._moveZone.top) {
        mousePoint.y = this._moveZone.top;
        clipped = true;
      } else if (mousePoint.y >= this._moveZone.bottom) {
        mousePoint.y = this._moveZone.bottom - 1;
        clipped = true;
      }

      if (clipped) this.setPosition(mousePoint);
    }

    if (this._zoomZoneActive) {
      // Cursor
      const cursorCelInfo = this._zoomCursorView.getCelInfo(this._zoomCursorLoop, this._zoomCursorCel);
      const cursorBitmap = this._zoomCursorView.getBitmap(this._zoomCursorLoop, this._zoomCursorCel);
      // Pic
      const picCelInfo = this._zoomPicView.getCelInfo(0, 0);
      const rawPicBitmap = this._zoomPicView.getBitmap(0, 0);

      // Compute hotspot of cursor
      const cursorHotspot = new Point((cursorCelInfo.width >> 1) - cursorCelInfo.displaceX, cursorCelInfo.height - cursorCelInfo.displaceY - 1);

      let targetX = (mousePoint.x - this._moveZone.left) * this._zoomMultiplier;
      let targetY = (mousePoint.y - this._moveZone.top) * this._zoomMultiplier;
      if (targetX < 0) targetX = 0;
      if (targetY < 0) targetY = 0;

      targetX -= cursorHotspot.x;
      targetY -= cursorHotspot.y;

      // Sierra SCI actually drew only within zoom area, thus removing the need to fill any other pixels with upmost/left
      //  color of the picture cel. This also made the cursor not appear on top of everything. They actually drew the
      //  cursor manually within kAnimate processing and used a hidden cursor for moving.

      // Replace the special magnifier color with the associated magnified pixels
      const surface = this._cursorSurface;
      for (let x = 0; x < cursorCelInfo.width; x++) {
        for (let y = 0; y < cursorCelInfo.height; y++) {
          const curPos = cursorCelInfo.width * y + x;
          if (cursorBitmap[curPos] === this._zoomColor) {
            const rawY = targetY + y;
            const rawX = targetX + x;
            if (rawY >= 0 && rawY < picCelInfo.height && rawX >= 0 && rawX < picCelInfo.width) {
              surface[curPos] = rawPicBitmap[picCelInfo.width * rawY + rawX];
            } else {
              surface[curPos] = rawPicBitmap[0]; // use left and upmost pixel color
            }
          }
        }
      }

      this._replaceCursor(surface.slice(0, cursorCelInfo.width * cursorCelInfo.height), cursorCelInfo.width, cursorCelInfo.height,
        cursorHotspot.x, cursorHotspot.y, cursorCelInfo.clearKey);
    }
  }

  /** Removes limit for mouse movement */
  kernelResetMoveZone() {
    this._moveZoneActive = false;
  }

  /** Limits the mouse movement to a given rectangle. */
  kernelSetMoveZone(zone) {
    this._moveZone = Rect.from(zone);
    this._moveZoneActive = true;
  }

  kernelClearZoomZone() {
    this.kernelResetMoveZone();
    this._zoomZone = new Rect();
    this._zoomColor = 0;
    this._zoomMultiplier = 0;
    this._zoomZoneActive = false;
    this._zoomCursorView = null;
    this._zoomPicView = null;
    this._cursorSurface = null;
  }

  /**
   * Creates a dynamic zoom cursor, that is used to zoom on specific parts of the screen,
   * using a separate larger picture. This was only used by two SCI1.1 games, Laura Bow 2
   * (for examining the glyphs), and Freddy Pharkas (for examining the prescription with
   * the whisky glass).
   */
  kernelSetZoomZone(multiplier, zone, viewNum, loopNum, celNum, picNum, zoomColor) {
    this.kernelClearZoomZone();

    this._zoomMultiplier = multiplier & 0xff;

    if (this._zoomMultiplier !== 1 && this._zoomMultiplier !== 2 && this._zoomMultiplier !== 4) {
      throw new Error('Unexpected zoom multiplier (expected 1, 2 or 4)');
    }

    this._zoomViewNum = viewNum;
    this._zoomPicNum = picNum;
    this._zoomCursorView = this.gfx.cache.getView(viewNum);
    this._zoomCursorLoop = loopNum & 0xff;
    this._zoomCursorCel = celNum & 0xff;
    this._zoomPicView = this.gfx.cache.getView(picNum);
    this._cursorSurface = this._zoomCursorView.getBitmap(this._zoomCursorLoop, this._zoomCursorCel).slice();

    this._zoomZone = Rect.from(zone);
    this.kernelSetMoveZone(this._zoomZone);

    this._zoomColor = zoomColor & 0xff;
    this._zoomZoneActive = true;
  }

  /** kSetCursor with a position: `pos` is in coordinates of the current port. */
  kernelSetPos(pos) {
    const p = new Point(pos.x, pos.y);
    this.gfx.ports.setCursorPos(p);
    this.kernelMoveCursor(p);
  }

  kernelMoveCursor(pos) {
    const s = this.gfx.s;
    const screen = this.gfx.screen;
    const p = new Point(pos.x, pos.y);
    this.gfx.ports.moveCursor(p);
    if (p.x > screen.getScriptWidth() || p.y > screen.getScriptHeight()) {
      s.warn(`attempt to place cursor at invalid coordinates (${p.y}, ${p.x})`);
      return;
    }

    this.setPosition(p);

    // Trigger event reading to make sure the mouse coordinates will
    // actually have changed the next time we read them.
    if (s.events && typeof s.events.getSciEvent === 'function') s.events.getSciEvent(kSciEvent.Peek);
  }

  // ---- save games

  saveState() {
    const image = this._image;
    return {
      isVisible: this._isVisible,
      image: image ? { ...image, pixels: image.pixels.slice() } : null,
      position: { x: this._position.x, y: this._position.y },
      moveZoneActive: this._moveZoneActive,
      moveZone: {
        left: this._moveZone.left, top: this._moveZone.top, right: this._moveZone.right, bottom: this._moveZone.bottom,
      },
      zoom: this._zoomZoneActive ? {
        multiplier: this._zoomMultiplier,
        zone: {
          left: this._zoomZone.left, top: this._zoomZone.top, right: this._zoomZone.right, bottom: this._zoomZone.bottom,
        },
        viewNum: this._zoomViewNum,
        loopNum: this._zoomCursorLoop,
        celNum: this._zoomCursorCel,
        picNum: this._zoomPicNum,
        zoomColor: this._zoomColor,
      } : null,
    };
  }

  loadState(state) {
    this._isVisible = state.isVisible;
    this._image = state.image ? { ...state.image, pixels: state.image.pixels.slice() } : null;
    this._position = new Point(state.position.x, state.position.y);
    this.kernelClearZoomZone();
    if (state.zoom) {
      const z = state.zoom;
      this.kernelSetZoomZone(z.multiplier, z.zone, z.viewNum, z.loopNum, z.celNum, z.picNum, z.zoomColor);
    }
    this._moveZoneActive = state.moveZoneActive;
    this._moveZone = Rect.from(state.moveZone);
    this.version++;
  }
}
