// GfxAnimate: kAnimate and its relatives for SCI0 - SCI1.1 - calling the cast's doit methods, sorting the
// cast, drawing the cels with their signal state machine, showing the changed parts of the screen and
// kAddToPic.
// Port of ScummVM's engines/sci/graphics/animate.cpp (GPL-3.0-or-later).
//
// Everything that runs script code or lets time pass is a generator (see the engine contract).

import { SciVersion, toSigned } from '../sci-version.js';
import { ResourceType } from '../../core/resource-types.js';
import {
  Rect, GFX_SCREEN_MASK_VISUAL, GFX_SCREEN_MASK_PRIORITY, GFX_SCREEN_MASK_CONTROL, GFX_SCREEN_MASK_ALL,
} from './helpers.js';

// Flags for the signal selector
export const kSignalStopUpdate = 0x0001;
export const kSignalViewUpdated = 0x0002;
export const kSignalNoUpdate = 0x0004;
export const kSignalHidden = 0x0008;
export const kSignalFixedPriority = 0x0010;
export const kSignalAlwaysUpdate = 0x0020;
export const kSignalForceUpdate = 0x0040;
export const kSignalRemoveView = 0x0080;
export const kSignalFrozen = 0x0100; // I got frozen today!!
// kSignalExtraActor = 0x0200, unused: defines all actors that may be included into the background if speed is too slow
export const kSignalHitObstacle = 0x0400; // used in the actor movement code by kDoBresen()
export const kSignalDoesntTurn = 0x0800; // used by _k_dirloop() to determine if an actor can turn or not
// kSignalNoCycler = 0x1000, unused
// kSignalIgnoreHorizon = 0x2000, unused: defines actor that can ignore horizon
export const kSignalIgnoreActor = 0x4000;
export const kSignalDisposeMe = 0x8000;

// Flags for the scaleSignal selector (SCI1.1)
export const kScaleSignalDoScaling = 0x0001; // enables scaling when drawing that cel (involves scaleX and scaleY)
export const kScaleSignalGlobalScaling = 0x0002; // means that global scaling shall get applied on that cel (sets scaleX/scaleY)
export const kScaleSignalHoyle4SpecialHandling = 0x0004; // HOYLE4-exclusive (not supported)

// Global variables of the game the kernel looks at
const kGlobalVarCurrentRoom = 2;
const kGlobalVarFastCast = 84;

// Signature for fastCast detection: ldi 00, sag global[84]
const fastCastSignature = [0x35, 0x00, 0xa1, 84];

function clip(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

/**
 * @typedef {object} AnimateEntry
 * @property {number} givenOrderNo
 * @property {number} object
 * @property {number} viewId
 * @property {number} loopNo
 * @property {number} celNo
 * @property {number} paletteNo
 * @property {number} x
 * @property {number} y
 * @property {number} z
 * @property {number} priority
 * @property {number} signal
 * @property {number} scaleSignal
 * @property {number} scaleX
 * @property {number} scaleY
 * @property {Rect} celRect
 * @property {boolean} showBitsFlag
 * @property {number} castHandle
 */

export class GfxAnimate {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;
    /** @type {AnimateEntry[]} */
    this._list = [];
    /** @type {AnimateEntry[]} */
    this._lastCastData = [];
    this._fastCastEnabled = false;
    this._initialized = false;
  }

  /**
   * Works out whether the game uses "fast cast". ScummVM does this in the constructor; here it happens on
   * first use, because it needs the game's scripts to be loaded.
   */
  init() {
    const s = this.gfx.s;
    this._initialized = true;
    this._lastCastData = [];

    this._fastCastEnabled = false;
    if (s.sciVersion === SciVersion.V1_1) {
      // Seems to have been available for all SCI1.1 games
      this._fastCastEnabled = true;
    } else if (s.sciVersion >= SciVersion.V1_EARLY) {
      // fastCast only exists for some games between SCI1 early and SCI1 late
      // Try to detect it by code signature
      // It's extremely important, that we only enable it for games that actually need it
      if (this.detectFastCast()) {
        this._fastCastEnabled = true;
      }
    }
  }

  isFastCastEnabled() {
    if (!this._initialized) this.init();
    return this._fastCastEnabled;
  }

  // Fast cast in games:
  //
  // SCI1 Early:
  // KQ5 - no fastcast, LSL1 (demo) - no fastcast, Mixed Up Fairy Tales - *has fastcast*, XMas Card 1990 - no fastcast,
  // SQ4Floppy - no fastcast, Mixed Up Mother Goose - no fastcast
  //
  // SCI1 Middle:
  // LSL5 demo - no fastfast, Conquest of the Longbow demo - no fastcast, LSL1 - no fastcast,
  // Astro Chicken II - no fastcast
  //
  // SCI1 Late:
  // Castle of Dr. Brain demo - has fastcast, Castle of Dr. Brain - has fastcast,
  // Conquests of the Longbow - has fastcast, Space Quest 1 EGA - has fastcast,
  // King's Quest 5 multilingual - *NO* fastcast, Police Quest 3 demo - *NO* fastcast,
  // LSL5 multilingual - has fastcast, Police Quest 3 - has fastcast,
  // EcoQuest 1 - has fastcast, Mixed Up Fairy Tales demo - has fastcast,
  // Space Quest 4 multilingual - *NO* fastcast
  /**
   * Looks for the code that clears the fast cast global (`ldi 0; sag 84`) in the script that holds the
   * superclass of the game object (the Game class).
   *
   * Hook: `s.getGameSuperClassScript()` returning the bytes of that script (or of the game object's own
   * script when it has no superclass). Without the hook, script resource 994 - where the Game class of the
   * SCI1 system scripts lives - is searched.
   * @returns {boolean}
   */
  detectFastCast() {
    const s = this.gfx.s;
    let scriptData = null;
    if (typeof s.getGameSuperClassScript === 'function') scriptData = s.getGameSuperClassScript();
    if (!scriptData) scriptData = s.resMan.find(ResourceType.Script, 994);
    if (!scriptData) return false;

    // Signature is found for multilingual King's Quest 5 too, but it looks as if the fast cast global is never
    // set within that game. Which means even though we detect it as having the capability, it's never
    // actually used.
    const [b0, b1, b2, b3] = fastCastSignature;
    for (let i = 0, end = scriptData.length - 3; i < end; i++) {
      if (scriptData[i] === b0 && scriptData[i + 1] === b1 && scriptData[i + 2] === b2 && scriptData[i + 3] === b3) {
        // Signature found, game seems to use fast cast for kAnimate
        return true;
      }
    }
    return false;
  }

  disposeLastCast() {
    this._lastCastData = [];
  }

  /**
   * Calls the doit method of every member of the cast that is not frozen.
   * @param {number} list address of the cast list
   * @returns {Generator<any, boolean>} false when the game's fast cast took over and kAnimate has to stop
   */
  *invoke(list) {
    const s = this.gfx.s;
    const lists = s.lists;
    if (!this._initialized) this.init();
    let curAddress = lists.lookupList(list).first;
    let curNode = lists.lookupNode(curAddress);

    while (curNode) {
      const curObject = curNode.value;

      if (this._fastCastEnabled) {
        // Check if the game has a fastCast object set
        //  if we don't abort kAnimate processing, at least in kq5 there will be animation cels drawn into speech boxes.
        if (s.global(kGlobalVarFastCast) !== 0) {
          // This normally points to an object called "fastCast",
          // but for example in Eco Quest 1 it may also point to an object called "EventHandler" (see bug #5170)
          // Original SCI only checked, if this global was not 0.
          return false;
        }
      }

      const signal = s.readSelector(curObject, s.sel.signal);
      if (!(signal & kSignalFrozen)) {
        // Call .doit method of that object
        yield s.invoke(curObject, s.sel.doit, []);

        // If a game is being loaded, stop processing
        if (s.abortScriptProcessing || s.vm?.abort) return true; // Stop processing

        // Lookup node again, since the cast may have changed.
        // The node might have been deallocated at this point (e.g. LSL2, room 42),
        // in which case the node reference will be null and the loop will stop below.
        // If the node is deleted from kDeleteKey, it won't have a successor node, thus
        // list processing will stop here (which is what SSCI does).
        curNode = lists.lookupNode(curAddress);
      }

      if (curNode) {
        curAddress = curNode.succ;
        curNode = lists.lookupNode(curAddress);
      }
    }
    return true;
  }

  /** Reads the cast into the animate list, sorted by y, then z, then the order of the cast. */
  makeSortedList(list) {
    const s = this.gfx.s;
    const sel = s.sel;
    const lists = s.lists;
    let curAddress = lists.lookupList(list).first;
    let curNode = lists.lookupNode(curAddress);

    // Clear lists
    this._list = [];
    this._lastCastData = [];

    // Fill the list
    for (let listNr = 0; curNode; listNr++) {
      const curObject = curNode.value;
      /** @type {AnimateEntry} */
      const listEntry = {
        object: curObject,
        castHandle: 0,

        // Get data from current object
        givenOrderNo: listNr,
        viewId: s.readSelector(curObject, sel.view),
        loopNo: s.readSelectorSigned(curObject, sel.loop),
        celNo: s.readSelectorSigned(curObject, sel.cel),
        paletteNo: sel.palette > -1 ? s.readSelectorSigned(curObject, sel.palette) : 0,
        x: s.readSelectorSigned(curObject, sel.x),
        y: s.readSelectorSigned(curObject, sel.y),
        z: sel.z > -1 ? s.readSelectorSigned(curObject, sel.z) : 0,
        priority: s.readSelectorSigned(curObject, sel.priority),
        signal: s.readSelector(curObject, sel.signal),
        scaleSignal: 0,
        scaleX: 128,
        scaleY: 128,
        // celRect is filled in fill()
        celRect: new Rect(),
        showBitsFlag: false,
      };
      if (s.sciVersion >= SciVersion.V1_1) {
        // Cel scaling
        listEntry.scaleSignal = s.readSelector(curObject, sel.scaleSignal);
        if (listEntry.scaleSignal & kScaleSignalDoScaling) {
          listEntry.scaleX = s.readSelectorSigned(curObject, sel.scaleX);
          listEntry.scaleY = s.readSelectorSigned(curObject, sel.scaleY);
        }
      }

      this._list.push(listEntry);

      curAddress = curNode.succ;
      curNode = lists.lookupNode(curAddress);
    }

    // Now sort the list according y and z (descending). If both y and z are the same, the order we were
    // given originally is used; this is needed for special cases like iceman room 35.
    this._list.sort((entry1, entry2) => {
      if (entry1.y === entry2.y) {
        if (entry1.z === entry2.z) return entry1.givenOrderNo - entry2.givenOrderNo;
        return entry1.z - entry2.z;
      }
      return entry1.y - entry2.y;
    });
  }

  /**
   * Fixes loop / cel numbers, works out every entry's rectangle and priority, and counts the entries that
   * force a redraw of the stopped cels.
   * @param {number} old_picNotValid
   * @returns {number} the new value of old_picNotValid (a reference parameter in the original)
   */
  fill(old_picNotValid) {
    const s = this.gfx.s;

    for (const it of this._list) {
      // Get the corresponding view
      const view = this.gfx.cache.getView(it.viewId);

      this.adjustInvalidCels(view, it);
      this.processViewScaling(view, it);
      this.setNsRect(view, it);

      // Calculate current priority according to y-coordinate
      if (!(it.signal & kSignalFixedPriority)) {
        it.priority = this.gfx.ports.kernelCoordinateToPriority(it.y);
        s.writeSelector(it.object, s.sel.priority, it.priority & 0xffff);
      }

      if (it.signal & kSignalNoUpdate) {
        if ((it.signal & (kSignalForceUpdate | kSignalViewUpdated))
          || (it.signal & kSignalHidden && !(it.signal & kSignalRemoveView))
          || (!(it.signal & kSignalHidden) && it.signal & kSignalRemoveView)
          || (it.signal & kSignalAlwaysUpdate)) {
          old_picNotValid = (old_picNotValid + 1) & 0xff;
        }
        it.signal &= ~kSignalStopUpdate;
      } else {
        if ((it.signal & kSignalStopUpdate) || (it.signal & kSignalAlwaysUpdate)) {
          old_picNotValid = (old_picNotValid + 1) & 0xff;
        }
        it.signal &= ~kSignalForceUpdate;
      }
    }
    return old_picNotValid;
  }

  adjustInvalidCels(view, it) {
    const s = this.gfx.s;
    // adjust loop and cel, if any of those is invalid
    //  this seems to be completely crazy code
    //  sierra sci checked signed int16 to be above or equal the counts and reseted to 0 in those cases
    //  later during view processing those are compared unsigned again and then set to maximum count - 1
    //  Games rely on this behavior. For example laura bow 1 has a knight standing around in room 37
    //   which has cel set to 3. This cel does not exist and the actual knight is 0
    //   In kq5 on the other hand during the intro, when the trunk is opened, cel is set to some real
    //   high number, which is negative when considered signed. This actually requires to get fixed to
    //   maximum cel, otherwise the trunk would be closed.
    const viewLoopCount = view.getLoopCount();
    if (it.loopNo >= viewLoopCount) {
      it.loopNo = 0;
      s.writeSelector(it.object, s.sel.loop, it.loopNo);
    } else if (it.loopNo < 0) {
      it.loopNo = viewLoopCount - 1;
      // not setting selector is right, sierra sci didn't do it during view processing as well
    }
    const viewCelCount = view.getCelCount(it.loopNo);
    if (it.celNo >= viewCelCount) {
      it.celNo = 0;
      s.writeSelector(it.object, s.sel.cel, it.celNo);
    } else if (it.celNo < 0) {
      it.celNo = viewCelCount - 1;
    }
  }

  processViewScaling(view, it) {
    if (!view.isScaleable()) {
      // Laura Bow 2 (especially floppy) depends on this, some views are not supposed to be scalable
      //  this "feature" was removed in later versions of SCI1.1
      it.scaleSignal = 0;
      it.scaleY = it.scaleX = 128;
    } else {
      // Process global scaling, if needed
      if (it.scaleSignal & kScaleSignalDoScaling) {
        if (it.scaleSignal & kScaleSignalGlobalScaling) {
          this.applyGlobalScaling(it, view);
        }
      }
    }
  }

  applyGlobalScaling(entry, view) {
    const s = this.gfx.s;
    // Global scaling uses global var 2 and some other stuff to calculate scaleX/scaleY
    const maxScale = s.readSelectorSigned(entry.object, s.sel.maxScale);
    const celHeight = view.getHeight(entry.loopNo, entry.celNo);
    const maxCelHeight = toSigned((maxScale * celHeight) >> 7);
    const globalVar2 = s.global(kGlobalVarCurrentRoom); // current room object
    const vanishingY = s.readSelectorSigned(globalVar2, s.sel.vanishingY);

    const fixedPortY = toSigned(this.gfx.ports.getPort().rect.bottom - vanishingY);
    let fixedEntryY = toSigned(entry.y - vanishingY);
    if (!fixedEntryY) fixedEntryY = 1;

    if ((celHeight === 0) || (fixedPortY === 0)) throw new Error('global scaling panic');

    entry.scaleY = toSigned(Math.trunc((maxCelHeight * fixedEntryY) / fixedPortY));
    entry.scaleY = toSigned(Math.trunc((entry.scaleY * 128) / celHeight));

    entry.scaleX = entry.scaleY;

    // and set objects scale selectors
    s.writeSelector(entry.object, s.sel.scaleX, entry.scaleX & 0xffff);
    s.writeSelector(entry.object, s.sel.scaleY, entry.scaleY & 0xffff);
  }

  setNsRect(view, it) {
    let shouldSetNsRect = true;

    // Create rect according to coordinates and given cel
    if (it.scaleSignal & kScaleSignalDoScaling) {
      view.getCelScaledRect(it.loopNo, it.celNo, it.x, it.y, it.z, it.scaleX, it.scaleY, it.celRect);
      // when being scaled, only set nsRect, if object will get drawn
      if ((it.signal & kSignalHidden) && !(it.signal & kSignalAlwaysUpdate)) shouldSetNsRect = false;
    } else {
      // (Hoyle 4's special handling of scaleSignal 4 is not included)
      view.getCelRect(it.loopNo, it.celNo, it.x, it.y, it.z, it.celRect);
    }

    if (shouldSetNsRect) {
      this.gfx.compare.setNSRect(it.object, it.celRect);
    }
  }

  /** The first part of a full redraw: stopped ("no update") and always-updating cels. */
  update() {
    const s = this.gfx.s;
    const sel = s.sel;
    const paint16 = this.gfx.paint16;
    const ports = this.gfx.ports;
    const list = this._list;

    // Remove all no-update cels, if requested
    for (let i = list.length - 1; i >= 0; i--) {
      const it = list[i];
      if (it.signal & kSignalNoUpdate) {
        if (!(it.signal & kSignalRemoveView)) {
          const bitsHandle = s.readSelector(it.object, sel.underBits);
          if (this.gfx.screen._picNotValid !== 1) {
            paint16.bitsRestore(bitsHandle);
            it.showBitsFlag = true;
          } else {
            paint16.bitsFree(bitsHandle);
          }
          s.writeSelector(it.object, sel.underBits, 0);
        }
        it.signal &= ~kSignalForceUpdate;
        if (it.signal & kSignalViewUpdated) it.signal &= ~(kSignalViewUpdated | kSignalNoUpdate);
      } else if (it.signal & kSignalStopUpdate) {
        it.signal &= ~kSignalStopUpdate;
        it.signal |= kSignalNoUpdate;
      }
    }

    // Draw always-update cels
    for (const it of list) {
      if (it.signal & kSignalAlwaysUpdate) {
        // draw corresponding cel
        paint16.drawCel(it.viewId, it.loopNo, it.celNo, it.celRect, it.priority, it.paletteNo, it.scaleX, it.scaleY);
        it.showBitsFlag = true;

        it.signal &= ~(kSignalStopUpdate | kSignalViewUpdated | kSignalNoUpdate | kSignalForceUpdate);
        if (!(it.signal & kSignalIgnoreActor)) {
          const rect = it.celRect.clone();
          rect.top = clip(ports.kernelPriorityToCoordinate(it.priority & 0xff) - 1, rect.top, rect.bottom - 1);
          paint16.fillRect(rect, GFX_SCREEN_MASK_CONTROL, 0, 0, 15);
        }
      }
    }

    // Saving background for all NoUpdate-cels
    for (const it of list) {
      if (it.signal & kSignalNoUpdate) {
        if (it.signal & kSignalHidden) {
          it.signal |= kSignalRemoveView;
        } else {
          it.signal &= ~kSignalRemoveView;
          let bitsHandle;
          if (it.signal & kSignalIgnoreActor) {
            bitsHandle = paint16.bitsSave(it.celRect, GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_PRIORITY);
          } else {
            bitsHandle = paint16.bitsSave(it.celRect, GFX_SCREEN_MASK_ALL);
          }
          s.writeSelector(it.object, sel.underBits, bitsHandle);
        }
      }
    }

    // Draw NoUpdate cels
    for (const it of list) {
      if (it.signal & kSignalNoUpdate && !(it.signal & kSignalHidden)) {
        // draw corresponding cel
        paint16.drawCel(it.viewId, it.loopNo, it.celNo, it.celRect, it.priority, it.paletteNo, it.scaleX, it.scaleY);
        it.showBitsFlag = true;

        if (!(it.signal & kSignalIgnoreActor)) {
          const rect = it.celRect.clone();
          rect.top = clip(ports.kernelPriorityToCoordinate(it.priority & 0xff) - 1, rect.top, rect.bottom - 1);
          paint16.fillRect(rect, GFX_SCREEN_MASK_CONTROL, 0, 0, 15);
        }
      }
    }
  }

  /** Draws every cel that updates normally, after saving what is underneath it. */
  drawCels() {
    const s = this.gfx.s;
    const paint16 = this.gfx.paint16;
    this._lastCastData = [];

    for (const it of this._list) {
      if (!(it.signal & (kSignalNoUpdate | kSignalHidden | kSignalAlwaysUpdate))) {
        // Save background
        const bitsHandle = paint16.bitsSave(it.celRect, GFX_SCREEN_MASK_ALL);
        s.writeSelector(it.object, s.sel.underBits, bitsHandle);

        // draw corresponding cel
        paint16.drawCel(it.viewId, it.loopNo, it.celNo, it.celRect, it.priority, it.paletteNo, it.scaleX, it.scaleY, it.scaleSignal);
        it.showBitsFlag = true;

        if (it.signal & kSignalRemoveView) it.signal &= ~kSignalRemoveView;

        // Remember that entry in lastCast
        this._lastCastData.push({ ...it, celRect: it.celRect.clone() });
      }
    }
  }

  /** Shows the parts of the screen the cast changed (old and new rectangle of every drawn cel). */
  updateScreen(oldPicNotValid) {
    const s = this.gfx.s;
    const sel = s.sel;
    const paint16 = this.gfx.paint16;

    for (const it of this._list) {
      if (it.showBitsFlag || !(it.signal & (kSignalRemoveView | kSignalNoUpdate)
        || (!(it.signal & kSignalRemoveView) && (it.signal & kSignalNoUpdate) && oldPicNotValid))) {
        const lsRect = new Rect();
        lsRect.left = s.readSelectorSigned(it.object, sel.lsLeft);
        lsRect.top = s.readSelectorSigned(it.object, sel.lsTop);
        lsRect.right = s.readSelectorSigned(it.object, sel.lsRight);
        lsRect.bottom = s.readSelectorSigned(it.object, sel.lsBottom);

        let workerRect = lsRect.clone();
        workerRect.clip(it.celRect);

        if (!workerRect.isEmpty()) {
          workerRect = lsRect.clone();
          workerRect.extend(it.celRect);
        } else {
          paint16.bitsShow(lsRect);
          workerRect = it.celRect.clone();
        }
        s.writeSelector(it.object, sel.lsLeft, it.celRect.left & 0xffff);
        s.writeSelector(it.object, sel.lsTop, it.celRect.top & 0xffff);
        s.writeSelector(it.object, sel.lsRight, it.celRect.right & 0xffff);
        s.writeSelector(it.object, sel.lsBottom, it.celRect.bottom & 0xffff);
        paint16.bitsShow(workerRect);

        if (it.signal & kSignalHidden) it.signal |= kSignalRemoveView;
      }
    }
  }

  /**
   * Writes the signals back, restores the background under the cels that keep updating and calls the
   * delete method of the members that asked to be disposed (generator).
   */
  *restoreAndDelete() {
    const s = this.gfx.s;
    const sel = s.sel;
    const list = this._list;
    const deleteSelector = sel.delete !== undefined ? sel.delete : sel.delete_;

    // This has to be done in a separate loop. At least in sq1 some .dispose
    // modifies FIXEDLOOP flag in signal for another object. In that case we
    // would overwrite the new signal with our version of the old signal.
    for (const it of list) {
      // Finally update signal
      s.writeSelector(it.object, sel.signal, it.signal & 0xffff);
    }

    for (let i = list.length - 1; i >= 0; i--) {
      const it = list[i];
      // We read out signal here again, this is not by accident but to ensure
      // that we got an up-to-date signal
      it.signal = s.readSelector(it.object, sel.signal);

      if ((it.signal & (kSignalNoUpdate | kSignalRemoveView)) === 0) {
        this.gfx.paint16.bitsRestore(s.readSelector(it.object, sel.underBits));
        s.writeSelector(it.object, sel.underBits, 0);
      }

      if (it.signal & kSignalDisposeMe) {
        // Call .delete_ method of that object
        if (deleteSelector >= 0) yield s.invoke(it.object, deleteSelector, []);
      }
    }
  }

  /**
   * Shows a part of the screen with the cast of the last kAnimate drawn on top (used when something was
   * painted behind the cast, a window being removed for instance).
   * @param {Rect} rect
   */
  reAnimate(rect) {
    const paint16 = this.gfx.paint16;
    const lastCast = this._lastCastData;
    if (lastCast.length) {
      for (const it of lastCast) {
        it.castHandle = paint16.bitsSave(it.celRect, GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_PRIORITY);
        paint16.drawCel(it.viewId, it.loopNo, it.celNo, it.celRect, it.priority, it.paletteNo, it.scaleX, it.scaleY);
      }
      paint16.bitsShow(rect);
      // restoring
      for (let i = lastCast.length - 1; i >= 0; i--) {
        paint16.bitsRestore(lastCast[i].castHandle);
      }
    } else {
      paint16.bitsShow(rect);
    }
  }

  addToPicDrawCels() {
    const paint16 = this.gfx.paint16;
    const ports = this.gfx.ports;

    for (const it of this._list) {
      const curObject = it.object;

      // Get the corresponding view
      const view = this.gfx.cache.getView(it.viewId);

      // kAddToPic does not do loop/cel-number fixups

      if (it.priority === -1) it.priority = ports.kernelCoordinateToPriority(it.y);

      if (!view.isScaleable()) {
        // Laura Bow 2 specific - Check fill() below
        it.scaleSignal = 0;
        it.scaleY = it.scaleX = 128;
      }

      // Create rect according to coordinates and given cel
      if (it.scaleSignal & kScaleSignalDoScaling) {
        if (it.scaleSignal & kScaleSignalGlobalScaling) {
          this.applyGlobalScaling(it, view);
        }
        view.getCelScaledRect(it.loopNo, it.celNo, it.x, it.y, it.z, it.scaleX, it.scaleY, it.celRect);
        this.gfx.compare.setNSRect(curObject, it.celRect);
      } else {
        view.getCelRect(it.loopNo, it.celNo, it.x, it.y, it.z, it.celRect);
      }

      // draw corresponding cel
      paint16.drawCel(it.viewId, it.loopNo, it.celNo, it.celRect, it.priority, it.paletteNo, it.scaleX, it.scaleY);
      if (!(it.signal & kSignalIgnoreActor)) {
        it.celRect.top = clip(ports.kernelPriorityToCoordinate(it.priority & 0xff) - 1, it.celRect.top, it.celRect.bottom - 1);
        paint16.fillRect(it.celRect, GFX_SCREEN_MASK_CONTROL, 0, 0, 15);
      }
    }
  }

  addToPicDrawView(viewId, loopNo, celNo, x, y, priority, control) {
    const paint16 = this.gfx.paint16;
    const ports = this.gfx.ports;
    const view = this.gfx.cache.getView(viewId);
    const celRect = new Rect();

    if (priority === -1) priority = ports.kernelCoordinateToPriority(y);

    // Create rect according to coordinates and given cel
    view.getCelRect(loopNo, celNo, x, y, 0, celRect);
    paint16.drawCel(viewId, loopNo, celNo, celRect, priority, 0);

    if (control !== -1) {
      celRect.top = clip(ports.kernelPriorityToCoordinate(priority & 0xff) - 1, celRect.top, celRect.bottom - 1);
      paint16.fillRect(celRect, GFX_SCREEN_MASK_CONTROL, 0, 0, control & 0xff);
    }
  }

  /** Shows the freshly drawn picture with the transition set up by kDrawPic (generator). */
  *animateShowPic() {
    const ports = this.gfx.ports;
    const cursor = this.gfx.cursor;
    const picPort = ports._picWind;
    const picRect = picPort.rect.clone();
    const previousCursorState = cursor.isVisible();

    if (previousCursorState) cursor.kernelHide();
    // Adjust picRect to become relative to screen
    picRect.translate(picPort.left, picPort.top);
    yield* this.gfx.transitions.doit(picRect);
    if (previousCursorState) cursor.kernelShow();
  }

  /**
   * kAnimate (generator).
   * @param {number} listReference address of the cast list; 0 only shows a pending picture
   * @param {boolean} cycle call the cast's doit methods first
   */
  *kernelAnimate(listReference, cycle) {
    const s = this.gfx.s;
    const screen = this.gfx.screen;
    const ports = this.gfx.ports;
    const palette = this.gfx.palette;

    // If necessary, delay this kAnimate for a running PalVary.
    // See delayForPalVaryWorkaround() for details.
    if (screen._picNotValid) yield* palette.delayForPalVaryWorkaround();

    let old_picNotValid = screen._picNotValid & 0xff;

    if (s.sciVersion >= SciVersion.V1_1) palette.palVaryUpdate();

    if (!listReference) {
      this.disposeLastCast();
      if (screen._picNotValid) yield* this.animateShowPic();
      return;
    }

    if (!s.lists.lookupList(listReference)) throw new Error('kAnimate called with non-list as parameter');

    if (cycle) {
      if (!(yield* this.invoke(listReference))) return;
    }

    const oldPort = ports.setPort(ports._picWind);
    this.disposeLastCast();

    this.makeSortedList(listReference);
    old_picNotValid = this.fill(old_picNotValid);

    if (old_picNotValid) {
      // beginUpdate()/endUpdate() were introduced SCI1.
      // Calling those for SCI0 will work most of the time but breaks minor
      // stuff like percentage bar of qfg1ega at the character skill screen.
      if (s.sciVersion >= SciVersion.V1_EGA_ONLY) ports.beginUpdate(ports._picWind);
      this.update();
      if (s.sciVersion >= SciVersion.V1_EGA_ONLY) ports.endUpdate(ports._picWind);
    }

    this.drawCels();

    if (screen._picNotValid) yield* this.animateShowPic();

    this.updateScreen(old_picNotValid);
    yield* this.restoreAndDelete();

    // (ScummVM presents its window here; the host shows the screen whenever it is marked dirty)

    ports.setPort(oldPort);

    // Now trigger speed throttler
    s.throttleTrigger = true;
  }

  addToPicSetPicNotValid() {
    if (this.gfx.s.sciVersion <= SciVersion.V1_EARLY) this.gfx.screen._picNotValid = 1;
    else this.gfx.screen._picNotValid = 2;
  }

  /** kAddToPic with a list: draws the list's views into the picture for good. */
  kernelAddToPicList(listReference) {
    const s = this.gfx.s;
    const ports = this.gfx.ports;

    ports.setPort(ports._picWind);

    if (!s.lists.lookupList(listReference)) throw new Error('kAddToPic called with non-list as parameter');

    this.makeSortedList(listReference);
    this.addToPicDrawCels();

    this.addToPicSetPicNotValid();
  }

  /** kAddToPic with a view: draws one cel into the picture for good. */
  kernelAddToPicView(viewId, loopNo, celNo, x, y, priority, control) {
    const ports = this.gfx.ports;
    ports.setPort(ports._picWind);
    this.addToPicDrawView(viewId, loopNo, celNo, x, y, priority, control);
    this.addToPicSetPicNotValid();
  }

  /** @returns a structured-cloneable snapshot (the cast of the last kAnimate, for reAnimate) */
  saveState() {
    return {
      lastCastData: this._lastCastData.map((it) => ({
        ...it,
        celRect: { left: it.celRect.left, top: it.celRect.top, right: it.celRect.right, bottom: it.celRect.bottom },
      })),
    };
  }

  loadState(state) {
    this._list = [];
    this._lastCastData = (state?.lastCastData ?? []).map((it) => {
      const celRect = new Rect();
      celRect.left = it.celRect.left;
      celRect.top = it.celRect.top;
      celRect.right = it.celRect.right;
      celRect.bottom = it.celRect.bottom;
      return { ...it, celRect };
    });
  }
}
