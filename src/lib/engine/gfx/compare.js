// GfxCompare: the graphics side of collision tests - control / priority screen lookups, "can this actor be
// here", transparent pixel tests and the nsRect / brRect setters.
// Port of ScummVM's engines/sci/graphics/compare.cpp (GPL-3.0-or-later).

import { SciVersion, toSigned } from '../sci-version.js';
import { Rect, GFX_SCREEN_MASK_PRIORITY, GFX_SCREEN_MASK_CONTROL } from './helpers.js';
import { kSignalIgnoreActor, kSignalRemoveView, kSignalNoUpdate, kScaleSignalDoScaling } from './animate.js';

// What s.lookupSelector() answers for a property (ScummVM's SelectorType: kSelectorNone = 0,
// kSelectorVariable = 1, kSelectorMethod = 2)
const kSelectorVariable = 1;

function clip(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export class GfxCompare {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;
  }

  /**
   * @param {number} screenMask GFX_SCREEN_MASK_PRIORITY looks at the priority screen, anything else at control
   * @param {Rect} rect in screen coordinates
   * @returns {number} a bit for every priority / control value found inside the rect
   */
  isOnControl(screenMask, rect) {
    const screen = this.gfx.screen;
    let result = 0;

    if (rect.isEmpty()) return 0;

    if (screenMask & GFX_SCREEN_MASK_PRIORITY) {
      for (let y = rect.top; y < rect.bottom; y++) {
        for (let x = rect.left; x < rect.right; x++) {
          result |= 1 << screen.getPriority(x, y);
        }
      }
    } else {
      for (let y = rect.top; y < rect.bottom; y++) {
        for (let x = rect.left; x < rect.right; x++) {
          result |= 1 << screen.getControl(x, y);
        }
      }
    }
    return result & 0xffff;
  }

  /**
   * Checks whether any of the objects in the given list, *different* from checkObject, has a brRect which
   * overlaps checkRect.
   * @param {number} list address of the list
   * @returns {number} the first such object, or 0
   */
  canBeHereCheckRectList(checkObject, checkRect, list, signalFlags) {
    const s = this.gfx.s;
    const sel = s.sel;
    let curAddress = s.lists.lookupList(list).first;
    let curNode = s.lists.lookupNode(curAddress);

    while (curNode) {
      const curObject = curNode.value;
      if (curObject !== checkObject) {
        const signal = s.readSelector(curObject, sel.signal);
        if (!(signal & signalFlags)) {
          const left = s.readSelectorSigned(curObject, sel.brLeft);
          const top = s.readSelectorSigned(curObject, sel.brTop);
          const right = s.readSelectorSigned(curObject, sel.brRight);
          const bottom = s.readSelectorSigned(curObject, sel.brBottom);
          // Check if curRect is within checkRect
          // This behavior is slightly odd, but it's how the original SCI
          // engine did it: a rect cannot be contained within itself
          // (there is no equality). Do NOT change this to contains(), as
          // it breaks KQ4 early (bug #5755).
          if (right > checkRect.left && left < checkRect.right && bottom > checkRect.top && top < checkRect.bottom) {
            return curObject;
          }
        }
      }
      curAddress = curNode.succ;
      curNode = s.lists.lookupNode(curAddress);
    }
    return 0;
  }

  /**
   * @param {number} screenMask @param {Rect} rect in picture coordinates
   * @returns {number} the control (or priority) values under the rect, one bit each
   */
  kernelOnControl(screenMask, rect) {
    const adjustedRect = this.gfx.ports.onControl(rect);

    return this.isOnControl(screenMask, adjustedRect);
  }

  /** Sets the nsRect of an object from its view, loop, cel and position (SCI0 form and SCI1.1 form alike). */
  kernelSetNowSeen(objectReference) {
    const s = this.gfx.s;
    const sel = s.sel;
    const celRect = new Rect();
    const viewId = s.readSelector(objectReference, sel.view);
    const loopNo = s.readSelectorSigned(objectReference, sel.loop);
    const celNo = s.readSelectorSigned(objectReference, sel.cel);
    const x = s.readSelectorSigned(objectReference, sel.x);
    const y = s.readSelectorSigned(objectReference, sel.y);
    let z = 0;
    if (sel.z > -1) z = s.readSelectorSigned(objectReference, sel.z);

    const view = this.gfx.cache.getView(viewId);
    view.getCelRect(loopNo, celNo, x, y, z, celRect);

    if (s.lookupSelector(objectReference, sel.nsTop) === kSelectorVariable) {
      this.setNSRect(objectReference, celRect);
    }
  }

  /**
   * @param {number} curObject @param {number} listReference address of the cast list (0: none)
   * @returns {number} 0 when the object can be where its brRect is; otherwise the control bits it touches
   *   (masked with its illegalBits) or the object it bumps into
   */
  kernelCanBeHere(curObject, listReference) {
    const s = this.gfx.s;
    const sel = s.sel;
    const checkRect = new Rect();

    checkRect.left = s.readSelectorSigned(curObject, sel.brLeft);
    checkRect.top = s.readSelectorSigned(curObject, sel.brTop);
    checkRect.right = s.readSelectorSigned(curObject, sel.brRight);
    checkRect.bottom = s.readSelectorSigned(curObject, sel.brBottom);
    const signal = s.readSelector(curObject, sel.signal);

    if (!checkRect.isValidRect()) { // can occur in Iceman and Mother Goose
      s.warn(`kCan(t)BeHere - invalid rect ${checkRect.left}, ${checkRect.top} -> ${checkRect.right}, ${checkRect.bottom}`);
      return 0; // this means "can be here"
    }

    const adjustedRect = this.gfx.ports.onControl(checkRect);
    const controlMask = s.readSelector(curObject, sel.illegalBits);
    const result = this.isOnControl(GFX_SCREEN_MASK_CONTROL, adjustedRect) & controlMask;
    if ((!result) && (signal & (kSignalIgnoreActor | kSignalRemoveView)) === 0) {
      // (ScummVM stops with an error when no list was given; here that means there are no other actors)
      if (!listReference) return 0;
      if (!s.lists.lookupList(listReference)) throw new Error('kCanBeHere called with non-list as parameter');

      return this.canBeHereCheckRectList(curObject, checkRect, listReference, kSignalIgnoreActor | kSignalRemoveView | kSignalNoUpdate);
    }

    return result;
  }

  /**
   * @param {{x: number, y: number}} position inside the cel
   * @returns {boolean} true when that pixel of the cel is transparent
   */
  kernelIsItSkip(viewId, loopNo, celNo, position) {
    const tmpView = this.gfx.cache.getView(viewId);
    const celInfo = tmpView.getCelInfo(loopNo, celNo);
    const x = clip(position.x, 0, celInfo.width - 1);
    const y = clip(position.y, 0, celInfo.height - 1);
    const celData = tmpView.getBitmap(loopNo, celNo);
    return celData[y * celInfo.width + x] === celInfo.clearKey;
  }

  /** Sets the brRect (base rectangle: the object's "feet") of an object. */
  kernelBaseSetter(object) {
    const s = this.gfx.s;
    const sel = s.sel;
    if (s.lookupSelector(object, sel.brLeft) === kSelectorVariable) {
      const x = s.readSelectorSigned(object, sel.x);
      const y = s.readSelectorSigned(object, sel.y);
      const z = (sel.z > -1) ? s.readSelectorSigned(object, sel.z) : 0;
      const yStep = s.readSelectorSigned(object, sel.yStep);
      const viewId = s.readSelector(object, sel.view);
      const loopNo = s.readSelectorSigned(object, sel.loop);
      const celNo = s.readSelectorSigned(object, sel.cel);
      let scaleSignal = 0;
      if (s.sciVersion >= SciVersion.V1_1) scaleSignal = s.readSelector(object, sel.scaleSignal);

      let celRect = new Rect();

      const tmpView = this.gfx.cache.getView(viewId);
      if (!tmpView.isScaleable()) scaleSignal = 0;

      if (scaleSignal & kScaleSignalDoScaling) {
        celRect = this.getNSRect(object);
      } else {
        tmpView.getCelRect(loopNo, celNo, x, y, z, celRect);
      }

      celRect.bottom = toSigned(y + 1);
      celRect.top = toSigned(celRect.bottom - yStep);

      s.writeSelector(object, sel.brLeft, celRect.left & 0xffff);
      s.writeSelector(object, sel.brRight, celRect.right & 0xffff);
      s.writeSelector(object, sel.brTop, celRect.top & 0xffff);
      s.writeSelector(object, sel.brBottom, celRect.bottom & 0xffff);
    }
  }

  /** @returns {Rect} the object's nsRect ("now seen": where it was last drawn) */
  getNSRect(object) {
    const s = this.gfx.s;
    const sel = s.sel;
    const nsRect = new Rect();
    nsRect.top = s.readSelectorSigned(object, sel.nsTop);
    nsRect.left = s.readSelectorSigned(object, sel.nsLeft);
    nsRect.bottom = s.readSelectorSigned(object, sel.nsBottom);
    nsRect.right = s.readSelectorSigned(object, sel.nsRight);

    return nsRect;
  }

  setNSRect(object, nsRect) {
    const s = this.gfx.s;
    const sel = s.sel;
    s.writeSelector(object, sel.nsLeft, nsRect.left & 0xffff);
    s.writeSelector(object, sel.nsTop, nsRect.top & 0xffff);
    s.writeSelector(object, sel.nsRight, nsRect.right & 0xffff);
    s.writeSelector(object, sel.nsBottom, nsRect.bottom & 0xffff);
  }
}
