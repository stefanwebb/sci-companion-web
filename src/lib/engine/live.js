// Live editing: a resource changed while the game runs, and the scene on screen should show it.
//
// Views of moving actors, fonts, text, messages, vocabulary and sounds are read again the next time the game
// uses them. The background is different: a game draws its picture once, adds static views to it, and never
// looks at those resources again. So the engine remembers how the current background was put together (the
// picture, overlays, the views added to it, cels drawn on it) and, when a picture or view changes, builds it
// again the same way and has the next animation cycle redraw every actor on top.

import { ResourceType } from '../core/resource-types.js';
import { Rect, GFX_SCREEN_MASK_CONTROL } from './gfx/helpers.js';
import { kSignalIgnoreActor, kScaleSignalDoScaling } from './gfx/animate.js';

const MAX_OPS = 400;

function clip(v, min, max) { return v < min ? min : v > max ? max : v; }

export class LiveScene {
  /** @param {object} s engine state with `gfx` created */
  constructor(s) {
    this.s = s;
    /** How the background on screen was drawn, in order. */
    this.ops = [];
    this.pending = false;
    this._replaying = false;
    this._plainOnce = false;
    const { paint16, animate } = s.gfx;
    const self = this;

    const drawPicture = paint16.kernelDrawPicture.bind(paint16);
    paint16.kernelDrawPicture = function kernelDrawPicture(pictureId, animationNr, blackout, mirrored, addTo, paletteNo) {
      if (!self._replaying) {
        if (!addTo) self.ops = [];
        self._push({ op: 'pic', args: [pictureId, mirrored, addTo, paletteNo] });
      }
      return drawPicture(pictureId, animationNr, blackout, mirrored, addTo, paletteNo);
    };

    const addList = animate.kernelAddToPicList.bind(animate);
    animate.kernelAddToPicList = function kernelAddToPicList(list) {
      const result = addList(list);
      if (!self._replaying) {
        self._push({
          op: 'list',
          entries: animate._list.map((it) => ({
            viewId: it.viewId, loopNo: it.loopNo, celNo: it.celNo, x: it.x, y: it.y, z: it.z, priority: it.priority,
            paletteNo: it.paletteNo, scaleX: it.scaleX, scaleY: it.scaleY, scaleSignal: it.scaleSignal, signal: it.signal,
          })),
        });
      }
      return result;
    };

    const addView = animate.kernelAddToPicView.bind(animate);
    animate.kernelAddToPicView = function kernelAddToPicView(...args) {
      if (!self._replaying) self._push({ op: 'view', args });
      return addView(...args);
    };

    const drawCel = paint16.kernelDrawCel.bind(paint16);
    paint16.kernelDrawCel = function kernelDrawCel(...args) {
      if (!self._replaying) self._push({ op: 'cel', args });
      return drawCel(...args);
    };

    // The rebuilt background is shown at once, not with the room's transition.
    const { transitions } = s.gfx;
    const doit = transitions.doit.bind(transitions);
    transitions.doit = function* liveDoit(...args) {
      if (!self._plainOnce) return yield* doit(...args);
      self._plainOnce = false;
      const saved = [transitions._number, transitions._blackoutFlag];
      transitions._number = 100; // "no transition" in both the old and the new numbering
      transitions._blackoutFlag = false;
      try {
        return yield* doit(...args);
      } finally {
        [transitions._number, transitions._blackoutFlag] = saved;
      }
    };

    this._unsubscribe = s.resMan.onChange(({ type }) => {
      if (type === ResourceType.View || type === ResourceType.Pic || type === ResourceType.Palette || type === -1) this.pending = true;
    });
  }

  dispose() { this._unsubscribe?.(); }

  _push(op) {
    if (this.ops.length < MAX_OPS) this.ops.push(op);
  }

  /**
   * Rebuilds the background if a change is waiting. Called by the engine between runs of the game. While a
   * window is open nothing is done yet: the window saved the background under it and would put the old one back.
   * @returns {boolean} whether the background was redrawn
   */
  refresh() {
    if (!this.pending || !this.ops.length) {
      this.pending = false;
      return false;
    }
    const { ports, paint16, animate, cache, screen } = this.s.gfx;
    if (!ports.isFrontWindow(ports._picWind)) return false;
    this.pending = false;
    this._replaying = true;
    const oldPort = ports.setPort(ports._picWind);
    try {
      for (const op of this.ops) {
        if (op.op === 'pic') {
          paint16.drawPicture(...op.args);
        } else if (op.op === 'view') {
          animate.addToPicDrawView(...op.args);
        } else if (op.op === 'cel') {
          paint16.drawCel(op.args[0], op.args[1], op.args[2], this._celRect(op.args), op.args[5], op.args[6], op.args[7] ?? 128, op.args[8] ?? 128);
        } else {
          for (const it of op.entries) {
            const view = cache.getView(it.viewId);
            const rect = new Rect();
            const scaled = (it.scaleSignal & kScaleSignalDoScaling) && view.isScaleable();
            if (scaled) view.getCelScaledRect(it.loopNo, it.celNo, it.x, it.y, it.z, it.scaleX, it.scaleY, rect);
            else view.getCelRect(it.loopNo, it.celNo, it.x, it.y, it.z, rect);
            paint16.drawCel(it.viewId, it.loopNo, it.celNo, rect, it.priority, it.paletteNo, scaled ? it.scaleX : 128, scaled ? it.scaleY : 128);
            if (!(it.signal & kSignalIgnoreActor)) {
              rect.top = clip(ports.kernelPriorityToCoordinate(it.priority & 0xff) - 1, rect.top, rect.bottom - 1);
              paint16.fillRect(rect, GFX_SCREEN_MASK_CONTROL, 0, 0, 15);
            }
          }
        }
      }
    } catch (e) {
      // A half-edited resource may not draw: keep the game running and try again on the next change.
      this.s.warn(`Could not redraw the scene after an edit: ${e.message}`);
    } finally {
      ports.setPort(oldPort);
      this._replaying = false;
    }
    // The next kAnimate draws every actor again and shows the picture, without a transition.
    screen._picNotValid = 1;
    this._plainOnce = true;
    return true;
  }

  _celRect([viewId, loopNo, celNo, x, y]) {
    const view = this.s.gfx.cache.getView(viewId);
    const rect = new Rect();
    rect.left = x;
    rect.top = y;
    rect.right = x + view.getWidth(loopNo, celNo);
    rect.bottom = y + view.getHeight(loopNo, celNo);
    return rect;
  }

  saveState() { return { ops: JSON.parse(JSON.stringify(this.ops)) }; }

  loadState(state) {
    this.ops = JSON.parse(JSON.stringify(state?.ops ?? []));
    this.pending = false;
  }
}
