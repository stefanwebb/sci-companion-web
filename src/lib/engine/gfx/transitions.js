// GfxTransitions: the "show styles" a freshly drawn picture is brought onto the screen with - rolls, wipes,
// blocks, pixelation, scrolling, palette fades - for SCI0 to SCI1.1.
// Port of ScummVM's engines/sci/graphics/transitions.cpp (GPL-3.0-or-later).
//
// A transition takes time, so doit() and everything below it are generators: where ScummVM presents a
// frame and sleeps, they `yield s.delay(ms)` (the screen is presented during a delay). Step sizes and
// delays are ScummVM's.

import { SciVersion } from '../sci-version.js';
import { Rect } from './helpers.js';

export const SCI_TRANSITIONS_VERTICALROLL_FROMCENTER = 0;
export const SCI_TRANSITIONS_HORIZONTALROLL_FROMCENTER = 1;
export const SCI_TRANSITIONS_STRAIGHT_FROM_RIGHT = 2;
export const SCI_TRANSITIONS_STRAIGHT_FROM_LEFT = 3;
export const SCI_TRANSITIONS_STRAIGHT_FROM_BOTTOM = 4;
export const SCI_TRANSITIONS_STRAIGHT_FROM_TOP = 5;
export const SCI_TRANSITIONS_DIAGONALROLL_TOCENTER = 6;
export const SCI_TRANSITIONS_DIAGONALROLL_FROMCENTER = 7;
export const SCI_TRANSITIONS_BLOCKS = 8;
export const SCI_TRANSITIONS_PIXELATION = 9;
export const SCI_TRANSITIONS_FADEPALETTE = 10;
export const SCI_TRANSITIONS_SCROLL_RIGHT = 11;
export const SCI_TRANSITIONS_SCROLL_LEFT = 12;
export const SCI_TRANSITIONS_SCROLL_UP = 13;
export const SCI_TRANSITIONS_SCROLL_DOWN = 14;
export const SCI_TRANSITIONS_NONE_LONGBOW = 15;
export const SCI_TRANSITIONS_NONE = 100;
export const SCI_TRANSITIONS_VERTICALROLL_TOCENTER = 300;
export const SCI_TRANSITIONS_HORIZONTALROLL_TOCENTER = 301;

// This table contains a mapping between oldIDs (prior SCI1LATE) and newIDs: [orgId, newId, blackoutFlag]
const oldTransitionIDs = [
  [0, SCI_TRANSITIONS_VERTICALROLL_FROMCENTER, false],
  [1, SCI_TRANSITIONS_HORIZONTALROLL_FROMCENTER, false],
  [2, SCI_TRANSITIONS_STRAIGHT_FROM_RIGHT, false],
  [3, SCI_TRANSITIONS_STRAIGHT_FROM_LEFT, false],
  [4, SCI_TRANSITIONS_STRAIGHT_FROM_BOTTOM, false],
  [5, SCI_TRANSITIONS_STRAIGHT_FROM_TOP, false],
  [6, SCI_TRANSITIONS_DIAGONALROLL_TOCENTER, false],
  [7, SCI_TRANSITIONS_DIAGONALROLL_FROMCENTER, false],
  [8, SCI_TRANSITIONS_BLOCKS, false],
  [9, SCI_TRANSITIONS_VERTICALROLL_TOCENTER, false],
  [10, SCI_TRANSITIONS_HORIZONTALROLL_TOCENTER, false],
  [11, SCI_TRANSITIONS_STRAIGHT_FROM_RIGHT, true],
  [12, SCI_TRANSITIONS_STRAIGHT_FROM_LEFT, true],
  [13, SCI_TRANSITIONS_STRAIGHT_FROM_BOTTOM, true],
  [14, SCI_TRANSITIONS_STRAIGHT_FROM_TOP, true],
  [15, SCI_TRANSITIONS_DIAGONALROLL_TOCENTER, true],
  [16, SCI_TRANSITIONS_DIAGONALROLL_FROMCENTER, true],
  [17, SCI_TRANSITIONS_BLOCKS, true],
  [18, SCI_TRANSITIONS_PIXELATION, false],
  [27, SCI_TRANSITIONS_PIXELATION, true],
  [30, SCI_TRANSITIONS_FADEPALETTE, false],
  [40, SCI_TRANSITIONS_SCROLL_RIGHT, false],
  [41, SCI_TRANSITIONS_SCROLL_LEFT, false],
  [42, SCI_TRANSITIONS_SCROLL_UP, false],
  [43, SCI_TRANSITIONS_SCROLL_DOWN, false],
  [100, SCI_TRANSITIONS_NONE, false],
].map(([orgId, newId, blackoutFlag]) => ({ orgId, newId, blackoutFlag }));

// this table defines the blackout-transition that needs to be done prior doing the actual transition
const blackoutTransitionIDs = [
  [SCI_TRANSITIONS_VERTICALROLL_FROMCENTER, SCI_TRANSITIONS_VERTICALROLL_TOCENTER],
  [SCI_TRANSITIONS_HORIZONTALROLL_FROMCENTER, SCI_TRANSITIONS_HORIZONTALROLL_TOCENTER],
  [SCI_TRANSITIONS_STRAIGHT_FROM_RIGHT, SCI_TRANSITIONS_STRAIGHT_FROM_LEFT],
  [SCI_TRANSITIONS_STRAIGHT_FROM_LEFT, SCI_TRANSITIONS_STRAIGHT_FROM_RIGHT],
  [SCI_TRANSITIONS_STRAIGHT_FROM_BOTTOM, SCI_TRANSITIONS_STRAIGHT_FROM_TOP],
  [SCI_TRANSITIONS_STRAIGHT_FROM_TOP, SCI_TRANSITIONS_STRAIGHT_FROM_BOTTOM],
  [SCI_TRANSITIONS_DIAGONALROLL_FROMCENTER, SCI_TRANSITIONS_DIAGONALROLL_TOCENTER],
  [SCI_TRANSITIONS_DIAGONALROLL_TOCENTER, SCI_TRANSITIONS_DIAGONALROLL_FROMCENTER],
  [SCI_TRANSITIONS_BLOCKS, SCI_TRANSITIONS_BLOCKS],
  [SCI_TRANSITIONS_PIXELATION, SCI_TRANSITIONS_PIXELATION],
  [SCI_TRANSITIONS_FADEPALETTE, SCI_TRANSITIONS_NONE],
  [SCI_TRANSITIONS_SCROLL_RIGHT, SCI_TRANSITIONS_NONE],
  [SCI_TRANSITIONS_SCROLL_LEFT, SCI_TRANSITIONS_NONE],
  [SCI_TRANSITIONS_SCROLL_UP, SCI_TRANSITIONS_NONE],
  [SCI_TRANSITIONS_SCROLL_DOWN, SCI_TRANSITIONS_NONE],
  [SCI_TRANSITIONS_NONE_LONGBOW, SCI_TRANSITIONS_NONE],
  [SCI_TRANSITIONS_NONE, SCI_TRANSITIONS_NONE],
  [SCI_TRANSITIONS_VERTICALROLL_TOCENTER, SCI_TRANSITIONS_NONE],
  [SCI_TRANSITIONS_HORIZONTALROLL_TOCENTER, SCI_TRANSITIONS_NONE],
].map(([orgId, newId]) => ({ orgId, newId, blackoutFlag: true }));

function makeRect(left, top, right, bottom) {
  const rect = new Rect();
  rect.left = left;
  rect.top = top;
  rect.right = right;
  rect.bottom = bottom;
  return rect;
}

export class GfxTransitions {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;
    this.init();
  }

  init() {
    if (this.gfx.s.sciVersion >= SciVersion.V1_LATE) this._translationTable = null;
    else this._translationTable = oldTransitionIDs;

    // setup default transition
    this._number = SCI_TRANSITIONS_HORIZONTALROLL_FROMCENTER;
    this._blackoutFlag = false;
    this._picRect = new Rect();
    this._transitionStartTime = 0; // when the current transition started in milliseconds
  }

  /**
   * Chooses the transition the next picture is shown with (kDrawPic).
   * @param {number} number show style in the game's numbering; -1 keeps the current one
   * @param {boolean} blackoutFlag black the old picture out first
   */
  setup(number, blackoutFlag) {
    if (number !== -1) {
      this._number = number;
      this._blackoutFlag = !!blackoutFlag;
    }
  }

  // Checks, if current time is lower than expected time of the current frame
  // If current time is higher, then we have to assume that the current system isn't capable
  // of either rendering frames that fast or has 60hz V'Sync enabled, which is why we drop frames
  // in those cases, so that transitions work as fast as expected.
  doCreateFrame(shouldBeAtMsec) {
    const msecPos = this.gfx.s.getMillis() - this._transitionStartTime;

    return shouldBeAtMsec > msecPos;
  }

  /** Presents the frame and waits until the transition is `shouldBeAtMsec` milliseconds old (generator). */
  *updateScreenAndWait(shouldBeAtMsec) {
    // if we have still some time left, delay accordingly
    const msecPos = this.gfx.s.getMillis() - this._transitionStartTime;
    if (shouldBeAtMsec > msecPos) yield this.gfx.s.delay(shouldBeAtMsec - msecPos);
  }

  // will translate a number and return corresponding translationEntry
  translateNumber(number, table) {
    for (const entry of table) {
      if (entry.orgId === number) return entry;
    }
    return null;
  }

  /**
   * Shows the picture window with the transition chosen by setup() (generator).
   * @param {Rect} picRect the picture window in screen coordinates
   */
  *doit(picRect) {
    const s = this.gfx.s;
    this._picRect = picRect.clone();

    // The show style stays what the game set it to (ScummVM overwrites it with the translated number, so
    // that showing the picture again - after kAddToPic for instance - translates a number that was already
    // translated; the original interpreter simply used its showStyle variable again).
    let number = this._number;
    let blackout = this._blackoutFlag;

    if (this._translationTable) {
      // We need to translate the ID
      const translationEntry = this.translateNumber(number, this._translationTable);
      if (translationEntry) {
        number = translationEntry.newId;
        blackout = translationEntry.blackoutFlag;
      } else {
        s.warn(`Transitions: old ID ${number} not supported`);
        number = SCI_TRANSITIONS_NONE;
        blackout = false;
      }
    }

    if (blackout) {
      // We need to find out what transition we are supposed to use for
      // blackout
      const translationEntry = this.translateNumber(number, blackoutTransitionIDs);
      if (translationEntry) {
        yield* this.doTransition(translationEntry.newId, true);
      } else {
        s.warn(`Transitions: ID ${number} not listed in blackoutTransitionIDs`);
      }
    }

    this.gfx.palette.palVaryPrepareForTransition();

    // Now we do the actual transition to the new screen
    yield* this.doTransition(number, false);

    this.gfx.screen._picNotValid = 0;
  }

  // This may get called twice, if blackoutFlag is set. It will get once called
  // with blackoutFlag set and another time with no blackoutFlag.
  *doTransition(number, blackoutFlag) {
    if (number !== SCI_TRANSITIONS_FADEPALETTE) {
      this.setNewPalette(blackoutFlag);
    }

    this._transitionStartTime = this.gfx.s.getMillis();
    switch (number) {
      case SCI_TRANSITIONS_VERTICALROLL_FROMCENTER:
        yield* this.verticalRollFromCenter(blackoutFlag);
        break;
      case SCI_TRANSITIONS_VERTICALROLL_TOCENTER:
        yield* this.verticalRollToCenter(blackoutFlag);
        break;
      case SCI_TRANSITIONS_HORIZONTALROLL_FROMCENTER:
        yield* this.horizontalRollFromCenter(blackoutFlag);
        break;
      case SCI_TRANSITIONS_HORIZONTALROLL_TOCENTER:
        yield* this.horizontalRollToCenter(blackoutFlag);
        break;
      case SCI_TRANSITIONS_DIAGONALROLL_TOCENTER:
        yield* this.diagonalRollToCenter(blackoutFlag);
        break;
      case SCI_TRANSITIONS_DIAGONALROLL_FROMCENTER:
        yield* this.diagonalRollFromCenter(blackoutFlag);
        break;

      case SCI_TRANSITIONS_STRAIGHT_FROM_RIGHT:
      case SCI_TRANSITIONS_STRAIGHT_FROM_LEFT:
      case SCI_TRANSITIONS_STRAIGHT_FROM_BOTTOM:
      case SCI_TRANSITIONS_STRAIGHT_FROM_TOP:
        yield* this.straight(number, blackoutFlag);
        break;

      case SCI_TRANSITIONS_PIXELATION:
        yield* this.pixelation(blackoutFlag);
        break;

      case SCI_TRANSITIONS_BLOCKS:
        yield* this.blocks(blackoutFlag);
        break;

      case SCI_TRANSITIONS_FADEPALETTE:
        if (!blackoutFlag) {
          yield* this.fadeOut();
          this.setNewScreen(blackoutFlag);
          yield* this.fadeIn();
        }
        break;

      case SCI_TRANSITIONS_SCROLL_RIGHT:
      case SCI_TRANSITIONS_SCROLL_LEFT:
      case SCI_TRANSITIONS_SCROLL_UP:
      case SCI_TRANSITIONS_SCROLL_DOWN:
        yield* this.scroll(number);
        break;

      case SCI_TRANSITIONS_NONE_LONGBOW:
      case SCI_TRANSITIONS_NONE:
        this.setNewScreen(blackoutFlag);
        break;

      default:
        this.gfx.s.warn(`Transitions: ID ${number} not implemented`);
        this.setNewScreen(blackoutFlag);
    }
  }

  setNewPalette(blackoutFlag) {
    if (!blackoutFlag) this.gfx.palette.setOnScreen(false);
  }

  setNewScreen(blackoutFlag) {
    if (!blackoutFlag) {
      this.gfx.screen.copyRectToScreen(this._picRect);
    }
  }

  /** Shows a part of the new picture; with `blackoutFlag` blacks that part of the screen out instead. */
  copyRectToScreen(rect, blackoutFlag) {
    const screen = this.gfx.screen;
    if (!blackoutFlag) {
      screen.copyRectToScreen(rect);
    } else {
      screen.gfxDriver().clearRect(rect);
    }
  }

  // Note: don't do too many steps in here, otherwise cpu will crap out because of
  // the load
  *fadeOut() {
    const s = this.gfx.s;
    const screen = this.gfx.screen;
    const oldPalette = new Uint8Array(3 * 256);
    const workPalette = new Uint8Array(3 * 256);
    // Sierra did not fade in/out color 255 for sci1.1, but they used it in
    //  several pictures (e.g. qfg3 demo/intro), so the fading looked weird
    const tillColorNr = s.sciVersion >= SciVersion.V1_1 ? 255 : 254;

    screen.grabPalette(oldPalette, 0, 256);

    for (let stepNr = 100; stepNr >= 0; stepNr -= 10) {
      for (let colorNr = 1; colorNr <= tillColorNr; colorNr++) {
        workPalette[colorNr * 3 + 0] = Math.trunc(oldPalette[colorNr * 3] * stepNr / 100);
        workPalette[colorNr * 3 + 1] = Math.trunc(oldPalette[colorNr * 3 + 1] * stepNr / 100);
        workPalette[colorNr * 3 + 2] = Math.trunc(oldPalette[colorNr * 3 + 2] * stepNr / 100);
      }
      screen.setPalette(workPalette.subarray(3), 1, tillColorNr);
      yield s.delay(33); // EngineState::sleep(2): 2 ticks
    }
  }

  // Note: don't do too many steps in here, otherwise cpu will crap out because of
  // the load
  *fadeIn() {
    const s = this.gfx.s;
    // Sierra did not fade in/out color 255 for sci1.1, but they used it in
    //  several pictures (e.g. qfg3 demo/intro), so the fading looked weird
    const tillColorNr = s.sciVersion >= SciVersion.V1_1 ? 255 : 254;

    for (let stepNr = 0; stepNr <= 100; stepNr += 10) {
      this.gfx.palette.kernelSetIntensity(1, tillColorNr + 1, stepNr, true);
      yield s.delay(33); // 2 ticks
    }
  }

  // Pixelates the new picture over the old one - works against the whole screen.
  // TODO: it seems this needs to get applied on _picRect only if possible
  *pixelation(blackoutFlag) {
    const screen = this.gfx.screen;
    const scriptWidth = screen.getScriptWidth();
    const scriptHeight = screen.getScriptHeight();
    let mask = 0x40, stepNr = 0;
    const pixelRect = new Rect();
    let msecCount = 0;

    do {
      mask = (mask & 1) ? (mask >> 1) ^ 0xb400 : mask >> 1;
      if (mask >= scriptWidth * scriptHeight) continue;
      pixelRect.left = mask % scriptWidth; pixelRect.right = pixelRect.left + 1;
      pixelRect.top = Math.trunc(mask / scriptWidth); pixelRect.bottom = pixelRect.top + 1;
      pixelRect.clip(this._picRect);
      if (!pixelRect.isEmpty()) this.copyRectToScreen(pixelRect, blackoutFlag);
      if ((stepNr & 0x3ff) === 0) {
        msecCount += 9;
        if (this.doCreateFrame(msecCount)) {
          yield* this.updateScreenAndWait(msecCount);
        }
      }
      stepNr = (stepNr + 1) & 0xffff;
    } while (mask !== 0x40);
  }

  // Like pixelation but uses 8x8 blocks - works against the whole screen.
  // TODO: it seems this needs to get applied on _picRect only if possible
  *blocks(blackoutFlag) {
    let mask = 0x40, stepNr = 0;
    const blockRect = new Rect();
    let msecCount = 0;

    do {
      mask = (mask & 1) ? (mask >> 1) ^ 0x240 : mask >> 1;
      if (mask >= 40 * 25) continue;
      blockRect.left = (mask % 40) << 3; blockRect.right = blockRect.left + 8;
      blockRect.top = Math.trunc(mask / 40) << 3; blockRect.bottom = blockRect.top + 8;
      blockRect.clip(this._picRect);
      if (!blockRect.isEmpty()) this.copyRectToScreen(blockRect, blackoutFlag);
      if ((stepNr & 7) === 0) {
        msecCount += 5;
        if (this.doCreateFrame(msecCount)) {
          yield* this.updateScreenAndWait(msecCount);
        }
      }
      stepNr = (stepNr + 1) & 0xffff;
    } while (mask !== 0x40);
  }

  // Directly shows new screen starting up/down/left/right and going to the
  // opposite direction - works on _picRect area only
  *straight(number, blackoutFlag) {
    const picRect = this._picRect;
    let stepNr = 0;
    const newScreenRect = picRect.clone();
    let msecCount = 0;

    switch (number) {
      case SCI_TRANSITIONS_STRAIGHT_FROM_RIGHT:
        newScreenRect.left = newScreenRect.right - 1;
        while (newScreenRect.left >= picRect.left) {
          this.copyRectToScreen(newScreenRect, blackoutFlag);
          if ((stepNr & 1) === 0) {
            msecCount += 2;
            if (this.doCreateFrame(msecCount)) {
              yield* this.updateScreenAndWait(msecCount);
            }
          }
          stepNr++;
          newScreenRect.translate(-1, 0);
        }
        break;

      case SCI_TRANSITIONS_STRAIGHT_FROM_LEFT:
        newScreenRect.right = newScreenRect.left + 1;
        while (newScreenRect.right <= picRect.right) {
          this.copyRectToScreen(newScreenRect, blackoutFlag);
          if ((stepNr & 1) === 0) {
            msecCount += 2;
            if (this.doCreateFrame(msecCount)) {
              yield* this.updateScreenAndWait(msecCount);
            }
          }
          stepNr++;
          newScreenRect.translate(1, 0);
        }
        break;

      case SCI_TRANSITIONS_STRAIGHT_FROM_BOTTOM:
        newScreenRect.top = newScreenRect.bottom - 1;
        while (newScreenRect.top >= picRect.top) {
          this.copyRectToScreen(newScreenRect, blackoutFlag);
          msecCount += 4;
          if (this.doCreateFrame(msecCount)) {
            yield* this.updateScreenAndWait(msecCount);
          }
          stepNr++;
          newScreenRect.translate(0, -1);
        }
        break;

      case SCI_TRANSITIONS_STRAIGHT_FROM_TOP:
        newScreenRect.bottom = newScreenRect.top + 1;
        while (newScreenRect.bottom <= picRect.bottom) {
          this.copyRectToScreen(newScreenRect, blackoutFlag);
          msecCount += 4;
          if (this.doCreateFrame(msecCount)) {
            yield* this.updateScreenAndWait(msecCount);
          }
          stepNr++;
          newScreenRect.translate(0, 1);
        }
        break;

      default:
        break;
    }
  }

  scrollCopyOldToScreen(screenRect, x, y) {
    this.gfx.screen.bakCopyRectToScreen(screenRect, x, y);
  }

  // Scroll old screen (up/down/left/right) and insert new screen that way - works
  // on _picRect area only.
  *scroll(number) {
    const screen = this.gfx.screen;
    const picRect = this._picRect;
    let stepNr = 0;
    const oldMoveRect = picRect.clone();
    const oldScreenRect = picRect.clone();
    const newMoveRect = picRect.clone();
    const newScreenRect = picRect.clone();
    let msecCount = 0;

    screen.bakCreateBackup();

    switch (number) {
      case SCI_TRANSITIONS_SCROLL_LEFT:
        newScreenRect.right = newScreenRect.left;
        newMoveRect.left = newMoveRect.right;
        while (oldMoveRect.left < oldMoveRect.right) {
          oldMoveRect.right--; oldScreenRect.left++;
          newScreenRect.right++; newMoveRect.left--;
          if ((stepNr & 1) === 0) {
            msecCount += 5;
            if (this.doCreateFrame(msecCount)) {
              if (oldMoveRect.right > oldMoveRect.left) this.scrollCopyOldToScreen(oldScreenRect, oldMoveRect.left, oldMoveRect.top);
              screen.copyRectToScreen(newScreenRect, newMoveRect.left, newMoveRect.top);
              yield* this.updateScreenAndWait(msecCount);
            }
          }
          stepNr++;
        }
        break;

      case SCI_TRANSITIONS_SCROLL_RIGHT:
        newScreenRect.left = newScreenRect.right;
        while (oldMoveRect.left < oldMoveRect.right) {
          oldMoveRect.left++; oldScreenRect.right--;
          newScreenRect.left--;
          if ((stepNr & 1) === 0) {
            msecCount += 5;
            if (this.doCreateFrame(msecCount)) {
              if (oldMoveRect.right > oldMoveRect.left) this.scrollCopyOldToScreen(oldScreenRect, oldMoveRect.left, oldMoveRect.top);
              screen.copyRectToScreen(newScreenRect, newMoveRect.left, newMoveRect.top);
              yield* this.updateScreenAndWait(msecCount);
            }
          }
          stepNr++;
        }
        break;

      case SCI_TRANSITIONS_SCROLL_UP:
        newScreenRect.bottom = newScreenRect.top;
        newMoveRect.top = newMoveRect.bottom;
        while (oldMoveRect.top < oldMoveRect.bottom) {
          oldMoveRect.top++; oldScreenRect.top++;
          newScreenRect.bottom++; newMoveRect.top--;

          msecCount += 5;
          if (this.doCreateFrame(msecCount)) {
            if (oldMoveRect.top < oldMoveRect.bottom) this.scrollCopyOldToScreen(oldScreenRect, picRect.left, picRect.top);
            screen.copyRectToScreen(newScreenRect, newMoveRect.left, newMoveRect.top);
            yield* this.updateScreenAndWait(msecCount);
          }
        }
        break;

      case SCI_TRANSITIONS_SCROLL_DOWN:
        newScreenRect.top = newScreenRect.bottom;
        while (oldMoveRect.top < oldMoveRect.bottom) {
          oldMoveRect.top++; oldScreenRect.bottom--;
          newScreenRect.top--;

          msecCount += 5;
          if (this.doCreateFrame(msecCount)) {
            if (oldMoveRect.top < oldMoveRect.bottom) this.scrollCopyOldToScreen(oldScreenRect, oldMoveRect.left, oldMoveRect.top);
            screen.copyRectToScreen(newScreenRect, picRect.left, picRect.top);
            yield* this.updateScreenAndWait(msecCount);
          }
        }
        break;

      default:
        break;
    }

    screen.bakDiscard();

    // Copy over final position just in case
    screen.copyRectToScreen(newScreenRect);
  }

  // Vertically displays new screen starting from center - works on _picRect area
  // only
  *verticalRollFromCenter(blackoutFlag) {
    const picRect = this._picRect;
    const half = Math.trunc(picRect.width() / 2);
    const leftRect = makeRect(picRect.left + half - 1, picRect.top, picRect.left + half, picRect.bottom);
    const rightRect = makeRect(leftRect.right, picRect.top, leftRect.right + 1, picRect.bottom);
    let msecCount = 0;

    while ((leftRect.left >= picRect.left) || (rightRect.right <= picRect.right)) {
      if (leftRect.left < picRect.left) leftRect.translate(1, 0);
      if (rightRect.right > picRect.right) rightRect.translate(-1, 0);
      this.copyRectToScreen(leftRect, blackoutFlag); leftRect.translate(-1, 0);
      this.copyRectToScreen(rightRect, blackoutFlag); rightRect.translate(1, 0);
      msecCount += 3;
      if (this.doCreateFrame(msecCount)) {
        yield* this.updateScreenAndWait(msecCount);
      }
    }
  }

  // Vertically displays new screen starting from edges - works on _picRect area
  // only
  *verticalRollToCenter(blackoutFlag) {
    const picRect = this._picRect;
    const leftRect = makeRect(picRect.left, picRect.top, picRect.left + 1, picRect.bottom);
    const rightRect = makeRect(picRect.right - 1, picRect.top, picRect.right, picRect.bottom);
    let msecCount = 0;

    while (leftRect.left < rightRect.right) {
      this.copyRectToScreen(leftRect, blackoutFlag); leftRect.translate(1, 0);
      this.copyRectToScreen(rightRect, blackoutFlag); rightRect.translate(-1, 0);
      msecCount += 3;
      if (this.doCreateFrame(msecCount)) {
        yield* this.updateScreenAndWait(msecCount);
      }
    }
  }

  // Horizontally displays new screen starting from center - works on _picRect
  // area only
  *horizontalRollFromCenter(blackoutFlag) {
    const picRect = this._picRect;
    const half = Math.trunc(picRect.height() / 2);
    const upperRect = makeRect(picRect.left, picRect.top + half - 1, picRect.right, picRect.top + half);
    const lowerRect = makeRect(upperRect.left, upperRect.bottom, upperRect.right, upperRect.bottom + 1);
    let msecCount = 0;

    while ((upperRect.top >= picRect.top) || (lowerRect.bottom <= picRect.bottom)) {
      if (upperRect.top < picRect.top) upperRect.translate(0, 1);
      if (lowerRect.bottom > picRect.bottom) lowerRect.translate(0, -1);
      this.copyRectToScreen(upperRect, blackoutFlag); upperRect.translate(0, -1);
      this.copyRectToScreen(lowerRect, blackoutFlag); lowerRect.translate(0, 1);
      msecCount += 4;
      if (this.doCreateFrame(msecCount)) {
        yield* this.updateScreenAndWait(msecCount);
      }
    }
  }

  // Horizontally displays new screen starting from upper and lower edge - works
  // on _picRect area only
  *horizontalRollToCenter(blackoutFlag) {
    const picRect = this._picRect;
    const upperRect = makeRect(picRect.left, picRect.top, picRect.right, picRect.top + 1);
    const lowerRect = makeRect(upperRect.left, picRect.bottom - 1, upperRect.right, picRect.bottom);
    let msecCount = 0;

    while (upperRect.top < lowerRect.bottom) {
      this.copyRectToScreen(upperRect, blackoutFlag); upperRect.translate(0, 1);
      this.copyRectToScreen(lowerRect, blackoutFlag); lowerRect.translate(0, -1);
      msecCount += 4;
      if (this.doCreateFrame(msecCount)) {
        yield* this.updateScreenAndWait(msecCount);
      }
    }
  }

  // Diagonally displays new screen starting from center - works on _picRect area
  // only. Assumes that height of rect is larger than width.
  *diagonalRollFromCenter(blackoutFlag) {
    const picRect = this._picRect;
    const halfHeight = Math.trunc(picRect.height() / 2);
    const upperRect = makeRect(picRect.left + halfHeight - 2, picRect.top + halfHeight, picRect.right - halfHeight + 1, picRect.top + halfHeight + 1);
    const lowerRect = makeRect(upperRect.left, upperRect.top, upperRect.right, upperRect.bottom);
    const leftRect = makeRect(upperRect.left, upperRect.top, upperRect.left + 1, lowerRect.bottom);
    const rightRect = makeRect(upperRect.right, upperRect.top, upperRect.right + 1, lowerRect.bottom);
    let msecCount = 0;

    while ((upperRect.top >= picRect.top) || (lowerRect.bottom <= picRect.bottom)) {
      if (upperRect.top < picRect.top) {
        upperRect.translate(0, 1); leftRect.top++; rightRect.top++;
      }
      if (lowerRect.bottom > picRect.bottom) {
        lowerRect.translate(0, -1); leftRect.bottom--; rightRect.bottom--;
      }
      if (leftRect.left < picRect.left) {
        leftRect.translate(1, 0); upperRect.left++; lowerRect.left++;
      }
      if (rightRect.right > picRect.right) {
        rightRect.translate(-1, 0); upperRect.right--; lowerRect.right--;
      }
      this.copyRectToScreen(upperRect, blackoutFlag); upperRect.translate(0, -1); upperRect.left--; upperRect.right++;
      this.copyRectToScreen(lowerRect, blackoutFlag); lowerRect.translate(0, 1); lowerRect.left--; lowerRect.right++;
      this.copyRectToScreen(leftRect, blackoutFlag); leftRect.translate(-1, 0); leftRect.top--; leftRect.bottom++;
      this.copyRectToScreen(rightRect, blackoutFlag); rightRect.translate(1, 0); rightRect.top--; rightRect.bottom++;
      msecCount += 4;
      if (this.doCreateFrame(msecCount)) {
        yield* this.updateScreenAndWait(msecCount);
      }
    }
  }

  // Diagonally displays new screen starting from edges - works on _picRect area
  // only. Assumes that height of rect is larger than width.
  *diagonalRollToCenter(blackoutFlag) {
    const picRect = this._picRect;
    const upperRect = makeRect(picRect.left, picRect.top, picRect.right, picRect.top + 1);
    const lowerRect = makeRect(picRect.left, picRect.bottom - 1, picRect.right, picRect.bottom);
    const leftRect = makeRect(picRect.left, picRect.top, picRect.left + 1, picRect.bottom);
    const rightRect = makeRect(picRect.right - 1, picRect.top, picRect.right, picRect.bottom);
    let msecCount = 0;

    while (upperRect.top < lowerRect.bottom) {
      this.copyRectToScreen(upperRect, blackoutFlag); upperRect.translate(0, 1); upperRect.left++; upperRect.right--;
      this.copyRectToScreen(lowerRect, blackoutFlag); lowerRect.translate(0, -1); lowerRect.left++; lowerRect.right--;
      this.copyRectToScreen(leftRect, blackoutFlag); leftRect.translate(1, 0);
      this.copyRectToScreen(rightRect, blackoutFlag); rightRect.translate(-1, 0);
      msecCount += 4;
      if (this.doCreateFrame(msecCount)) {
        yield* this.updateScreenAndWait(msecCount);
      }
    }
  }

  /** @returns a structured-cloneable snapshot (the transition waiting for the next kAnimate) */
  saveState() {
    return { number: this._number, blackoutFlag: this._blackoutFlag };
  }

  loadState(state) {
    this._number = state?.number ?? SCI_TRANSITIONS_HORIZONTALROLL_FROMCENTER;
    this._blackoutFlag = !!state?.blackoutFlag;
  }
}
