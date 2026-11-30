// GfxCache: keeps the views and fonts the game is using loaded.
// Port of ScummVM's engines/sci/graphics/cache.cpp (GPL-3.0-or-later).
//
// On top of the original, a view or font that is edited while the game runs is dropped from the cache, so
// the next frame is drawn from the new resource.

import { ResourceType } from '../../core/resource-types.js';
import { MAX_CACHED_FONTS, MAX_CACHED_VIEWS } from './helpers.js';
import { GfxView } from './view.js';
import { GfxFont } from './scifont.js';

export class GfxCache {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;
    /** @type {Map<number, GfxFont>} */
    this._cachedFonts = new Map();
    /** @type {Map<number, GfxView>} */
    this._cachedViews = new Map();

    this._unsubscribe = gfx.s.resMan.onChange?.(({ type, number }) => {
      if (type === ResourceType.View) this._cachedViews.delete(number);
      else if (type === ResourceType.Font) this._cachedFonts.delete(number);
      else if (type === -1) this.purgeCache(); // "anything may have changed"
    });
  }

  purgeFontCache() {
    this._cachedFonts.clear();
  }

  purgeViewCache() {
    this._cachedViews.clear();
  }

  /** Forgets every cached view and font. */
  purgeCache() {
    this.purgeFontCache();
    this.purgeViewCache();
  }

  /** @returns {GfxFont} */
  getFont(fontId) {
    if (this._cachedFonts.size >= MAX_CACHED_FONTS) this.purgeFontCache();

    let font = this._cachedFonts.get(fontId);
    if (!font) {
      font = new GfxFont(this.gfx, fontId);
      this._cachedFonts.set(fontId, font);
    }
    return font;
  }

  /** @returns {GfxView} */
  getView(viewId) {
    if (this._cachedViews.size >= MAX_CACHED_VIEWS) this.purgeViewCache();

    let view = this._cachedViews.get(viewId);
    if (!view) {
      view = new GfxView(this.gfx, viewId);
      this._cachedViews.set(viewId, view);
    }
    return view;
  }

  kernelViewGetCelWidth(viewId, loopNo, celNo) {
    return this.getView(viewId).getCelInfo(loopNo, celNo).scriptWidth;
  }

  kernelViewGetCelHeight(viewId, loopNo, celNo) {
    return this.getView(viewId).getCelInfo(loopNo, celNo).scriptHeight;
  }

  kernelViewGetLoopCount(viewId) {
    return this.getView(viewId).getLoopCount();
  }

  kernelViewGetCelCount(viewId, loopNo) {
    return this.getView(viewId).getCelCount(loopNo);
  }
}
