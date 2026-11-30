// GfxPalette: the system palette of a 16-bit SCI game - merging view / picture palettes into it, colour
// matching, intensity, palette cycling and "palVary" (cross-fading towards another palette resource).
// Port of ScummVM's engines/sci/graphics/palette16.cpp (GPL-3.0-or-later). Amiga, Mac and SCI32 are left out.
//
// A palette is a plain object (ScummVM's `Palette`):
//
//   { mapping: Uint8Array(256), timestamp: number, colors: {used, r, g, b}[256], intensity: Uint8Array(256) }
//
// The colours the host has to show are the "screen palette": `getScreenRGB()` (256 * 3 bytes), with a
// `version` counter that goes up every time one of them may have changed.

import { SciVersion } from '../sci-version.js';
import { ResourceType } from '../../core/resource-types.js';

// Special flag implemented by ScummVM for optimization in palette merge
export const SCI_PALETTE_MATCH_PERFECT = 0x8000;
export const SCI_PALETTE_MATCH_COLORMASK = 0xff;

const SCI_PAL_FORMAT_CONSTANT = 1;
const SCI_PAL_FORMAT_VARIABLE = 0;

/**
 * A zeroed palette (what `memset(&palette, 0, sizeof(Palette))` leaves behind).
 * @returns {{mapping: Uint8Array, timestamp: number, colors: {used:number, r:number, g:number, b:number}[], intensity: Uint8Array}}
 */
export function createPalette() {
  const colors = new Array(256);
  for (let i = 0; i < 256; i++) colors[i] = { used: 0, r: 0, g: 0, b: 0 };
  return { mapping: new Uint8Array(256), timestamp: 0, colors, intensity: new Uint8Array(256) };
}

/** Copies every field of `src` into `dst` (ScummVM's `memcpy(&dst, &src, sizeof(Palette))`). */
export function copyPalette(dst, src) {
  dst.mapping.set(src.mapping);
  dst.timestamp = src.timestamp;
  for (let i = 0; i < 256; i++) {
    const d = dst.colors[i], c = src.colors[i];
    d.used = c.used; d.r = c.r; d.g = c.g; d.b = c.b;
  }
  dst.intensity.set(src.intensity);
  return dst;
}

/** @returns a deep copy of a palette */
export function clonePalette(src) {
  return copyPalette(createPalette(), src);
}

function blendColors(c1, c2) {
  // gamma 2.2
  const t = (Math.pow(c1 / 255.0, 2.2 / 1.0) * 255.0) + (Math.pow(c2 / 255.0, 2.2 / 1.0) * 255.0);
  return Math.trunc(0.5 + (Math.pow(0.5 * t / 255.0, 1.0 / 2.2) * 255.0)) & 0xff;
}

function clip(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

/** `(uint8)ABS<int8>(a - b)`: the 8-bit difference SCI1.1 computed (with its wrap-around bug). */
function absDiff8(a, b) {
  const d = ((a - b) << 24) >> 24;
  return (d < 0 ? -d : d) & 0xff;
}

export class GfxPalette {
  /** @param {object} gfx the graphics container (`gfx.s` is the engine state) */
  constructor(gfx) {
    this.gfx = gfx;
    const s = gfx.s;

    /** Goes up whenever the colours returned by getScreenRGB() may have changed. */
    this.version = 0;
    this._screenRGB = new Uint8Array(256 * 3);

    this._sysPalette = createPalette();
    for (let color = 0; color < 256; color++) {
      this._sysPalette.intensity[color] = 100;
      this._sysPalette.mapping[color] = color;
    }
    // Black and white are hardcoded
    this._sysPalette.colors[0].used = 1;
    this._sysPalette.colors[255].used = 1;
    this._sysPalette.colors[255].r = 255;
    this._sysPalette.colors[255].g = 255;
    this._sysPalette.colors[255].b = 255;

    this._sysPaletteChanged = false;

    // Quest for Glory 3 demo, Eco Quest 1 demo, Laura Bow 2 demo, Police Quest 1 vga and all Nick's Picks all
    // use the older palette format and thus are not using the SCI1.1 palette merging (copying over all the
    // colors) but the real merging done in earlier games.
    if (s.sciVersion < SciVersion.V1_1) {
      this._useMerging = true;
      this._use16bitColorMatch = true;
    } else {
      // there are some games that use inbetween SCI1.1 interpreter, so we have
      // to detect if the current game is merging or copying
      this._useMerging = this._detectPaletteMergingSci11();
      this._use16bitColorMatch = this._useMerging;
    }

    /** @type {{from: number, schedule: number}[]} palette cycling schedules */
    this._schedules = [];

    this._palVaryOriginPalette = createPalette();
    this._palVaryTargetPalette = createPalette();
    this.palVaryInit();

    // ScummVM asks the graphics driver; PC only: 16 colours (EGA) or 256 (VGA).
    this._totalScreenColors = s.resMan.isVGA ? 256 : 16;

    /** kPalette(save) handles -> Uint8Array(1024) */
    this._savedPalettes = new Map();
    this._nextSaveHandle = 1;
  }

  /** ResourceManager::detectPaletteMergingSci11: does this SCI1.1 game merge palettes or copy them? */
  _detectPaletteMergingSci11() {
    const s = this.gfx.s;
    // Load palette 999 (default palette)
    const res = s.resMan.find(ResourceType.Palette, 999);
    if (res && res.length > 30) {
      // Old palette format used in palette resource? -> it's merging
      if ((res[0] === 0 && res[1] === 1) || (res[0] === 0 && res[1] === 0 && (res[29] | (res[30] << 8)) === 0)) {
        return true;
      }
      // Hardcoded: Laura Bow 2 floppy uses new palette resource, but still palette merging + 16 bit color matching
      if (s.gameId === 'laurabow2' && !s.isCD && !s.isDemo) return true;
    }
    return false;
  }

  /** The system palette (ScummVM's public `_sysPalette`). */
  getSys() {
    return this._sysPalette;
  }

  isMerging() {
    return this._useMerging;
  }

  isUsing16bitColorMatch() {
    return this._use16bitColorMatch;
  }

  /** 16 for EGA games, 256 for VGA games (ScummVM's `gfxDriver()->numColors()`). */
  getTotalColorCount() {
    return this._totalScreenColors;
  }

  // ---- the screen palette ------------------------------------------------------------------------

  /**
   * The colours currently on screen: 256 * (r, g, b). The returned array is live; read `version` to
   * notice changes.
   * @returns {Uint8Array}
   */
  getScreenRGB() {
    return this._screenRGB;
  }

  /**
   * Puts raw colours on screen without touching the system palette (ScummVM's GfxScreen::setPalette; used
   * by the palette fade of the transitions).
   * @param {Uint8Array} buffer r, g, b of colour `start`, then of the next one...
   */
  setScreenRGB(buffer, start, num) {
    this._screenRGB.set(buffer.subarray(0, num * 3), start * 3);
    this.version++;
  }

  // meant to get called only once during init of engine
  setDefault() {
    if (this.gfx.s.resMan.viewType === 'ega') this.setEGA();
    else this.kernelSetFromResource(999, true);
  }

  /**
   * Reads a palette resource (or the palette embedded in a view / picture) of either format.
   * @param {Uint8Array} data starting at the palette header
   * @param {object} [paletteOut] palette to fill; a new one by default
   * @returns the palette
   */
  createFromData(data, paletteOut = createPalette()) {
    let palFormat = 0;
    let palOffset = 0;
    let palColorStart = 0;
    let palColorCount = 0;

    // memset(paletteOut, 0, sizeof(Palette)), except for the timestamp: ScummVM leaves it 0, which is
    // never the system palette's timestamp there (its clock does not start at 0, ours does). A palette
    // that has just been read must never look like one that was already merged.
    paletteOut.timestamp = -1;
    paletteOut.intensity.fill(0);
    for (let colorNo = 0; colorNo < 256; colorNo++) {
      const c = paletteOut.colors[colorNo];
      c.used = 0; c.r = 0; c.g = 0; c.b = 0;
      // Setup 1:1 mapping
      paletteOut.mapping[colorNo] = colorNo;
    }

    if (data.length < 37) {
      // This happens when loading palette of picture 0 in sq5 - the resource is broken and doesn't contain a
      // full palette
      return paletteOut;
    }

    // palette formats in here are not really version exclusive, we can not use sci-version to differentiate
    // between them; they were just called that way, because they started appearing in sci1.1 for example
    if ((data[0] === 0 && data[1] === 1) || (data[0] === 0 && data[1] === 0 && (data[29] | (data[30] << 8)) === 0)) {
      // SCI0/SCI1 palette
      palFormat = SCI_PAL_FORMAT_VARIABLE; // CONSTANT;
      palOffset = 260;
      palColorStart = 0;
      palColorCount = 256;
    } else {
      // SCI1.1 palette
      palFormat = data[32];
      palOffset = 37;
      palColorStart = data[25];
      palColorCount = data[29] | (data[30] << 8);
    }

    switch (palFormat) {
      case SCI_PAL_FORMAT_CONSTANT:
        // Check, if enough bytes left
        if (data.length < palOffset + (3 * palColorCount)) {
          this.gfx.s.warn('GfxPalette::createFromData() - not enough bytes in resource, expected palette colors');
          return paletteOut;
        }
        for (let colorNo = palColorStart; colorNo < palColorStart + palColorCount; colorNo++) {
          // (a start + count beyond 256 would write past the palette in the original)
          const c = paletteOut.colors[colorNo & 0xff];
          c.used = 1;
          c.r = data[palOffset++];
          c.g = data[palOffset++];
          c.b = data[palOffset++];
        }
        break;
      case SCI_PAL_FORMAT_VARIABLE:
        if (data.length < palOffset + (4 * palColorCount)) {
          this.gfx.s.warn('GfxPalette::createFromData() - not enough bytes in resource, expected palette colors');
          return paletteOut;
        }
        for (let colorNo = palColorStart; colorNo < palColorStart + palColorCount; colorNo++) {
          const c = paletteOut.colors[colorNo & 0xff];
          c.used = data[palOffset++];
          c.r = data[palOffset++];
          c.g = data[palOffset++];
          c.b = data[palOffset++];
        }
        break;
      default:
        break;
    }
    return paletteOut;
  }

  setEGA() {
    const colors = this._sysPalette.colors;
    const ega = [
      null,
      [0x00, 0x00, 0xaa], [0x00, 0xaa, 0x00], [0x00, 0xaa, 0xaa], [0xaa, 0x00, 0x00], [0xaa, 0x00, 0xaa],
      [0xaa, 0x55, 0x00], [0xaa, 0xaa, 0xaa], [0x55, 0x55, 0x55], [0x55, 0x55, 0xff], [0x55, 0xff, 0x55],
      [0x55, 0xff, 0xff], [0xff, 0x55, 0x55], [0xff, 0x55, 0xff], [0xff, 0xff, 0x55], [0xff, 0xff, 0xff],
    ];
    for (let curColor = 1; curColor <= 15; curColor++) {
      colors[curColor].r = ega[curColor][0];
      colors[curColor].g = ega[curColor][1];
      colors[curColor].b = ega[curColor][2];
    }
    for (let curColor = 0; curColor <= 15; curColor++) {
      colors[curColor].used = 1;
    }
    // Now setting colors 16-254 to the correct mix colors that occur when not doing a dithering run on
    //  finished pictures
    for (let curColor = 0x10; curColor <= 0xfe; curColor++) {
      colors[curColor].used = 1;
      const color1 = curColor & 0x0f;
      const color2 = curColor >> 4;

      colors[curColor].r = blendColors(colors[color1].r, colors[color2].r);
      colors[curColor].g = blendColors(colors[color1].g, colors[color2].g);
      colors[curColor].b = blendColors(colors[color1].b, colors[color2].b);
    }
    this._sysPalette.timestamp = 1;
    this.setOnScreen();
  }

  /**
   * Adds a palette to the system palette (merging or copying, as the game's interpreter did) and updates the
   * screen unless a picture is being prepared. `newPalette.mapping` tells afterwards where each colour ended up.
   */
  set(newPalette, force, forceRealMerge = false, includeFirstColor = true) {
    const systime = this._sysPalette.timestamp;

    if (force || newPalette.timestamp !== systime) {
      // SCI1.1+ doesn't do real merging anymore, but simply copying over the used colors from other palettes
      //  There are some games with inbetween SCI1.1 interpreters, use real merging for them (e.g. laura bow 2 demo)
      if (forceRealMerge || this._useMerging) {
        if (this.merge(newPalette, force, forceRealMerge)) this._sysPaletteChanged = true;
      } else {
        // SCI 1.1 has several functions which write to the system palette but
        //  some include the first color and others don't. The first color is
        //  always excluded when Pal-vary is active.
        includeFirstColor = includeFirstColor && (this._palVaryResourceId === -1);

        if (this.insert(newPalette, this._sysPalette, includeFirstColor)) this._sysPaletteChanged = true;
      }

      // Adjust timestamp on newPalette, so it won't get merged/inserted w/o need
      newPalette.timestamp = this._sysPalette.timestamp;

      const updatePalette = this._sysPaletteChanged && this.gfx.screen._picNotValid === 0;

      if (this._palVaryResourceId !== -1) {
        // Pal-vary currently active, we don't set at any time, but also insert into origin palette
        this.insert(newPalette, this._palVaryOriginPalette);
        this.palVaryProcess(0, updatePalette);
        return;
      }

      if (updatePalette) {
        this.setOnScreen();
        this._sysPaletteChanged = false;
      }
    }
  }

  /** SCI1.1: copies the used colours of `newPalette` over `destPalette`. @returns true if a colour changed */
  insert(newPalette, destPalette, includeFirstColor = false) {
    let paletteChanged = false;

    for (let i = (includeFirstColor ? 0 : 1); i < 255; i++) {
      const n = newPalette.colors[i];
      if (n.used) {
        const d = destPalette.colors[i];
        if ((n.r !== d.r) || (n.g !== d.g) || (n.b !== d.b)) {
          d.r = n.r;
          d.g = n.g;
          d.b = n.b;
          paletteChanged = true;
        }
        d.used = n.used;
        newPalette.mapping[i] = i;
      }
    }

    // We don't update the timestamp for SCI1.1, it's only updated on kDrawPic calls
    return paletteChanged;
  }

  /** SCI0 - SCI1: merges `newPalette` into the system palette. @returns true if a colour changed */
  merge(newPalette, force, forceRealMerge) {
    const sys = this._sysPalette.colors;
    let paletteChanged = false;

    for (let i = 1; i < 255; i++) {
      const n = newPalette.colors[i];
      // skip unused colors
      if (!n.used) continue;

      // forced palette merging or dest color is not used yet
      if (force || (!sys[i].used)) {
        sys[i].used = n.used;
        if ((n.r !== sys[i].r) || (n.g !== sys[i].g) || (n.b !== sys[i].b)) {
          sys[i].r = n.r;
          sys[i].g = n.g;
          sys[i].b = n.b;
          paletteChanged = true;
        }
        newPalette.mapping[i] = i;
        continue;
      }

      // is the same color already at the same position? -> match it directly w/o lookup
      //  this fixes games like lsl1demo/sq5 where the same rgb color exists multiple times and where we would
      //  otherwise match the wrong one (which would result into the pixels affected (or not) by palette changes)
      if ((sys[i].r === n.r) && (sys[i].g === n.g) && (sys[i].b === n.b)) {
        newPalette.mapping[i] = i;
        continue;
      }

      // check if exact color could be matched
      const res = this.matchColor(n.r, n.g, n.b);
      if (res & SCI_PALETTE_MATCH_PERFECT) { // exact match was found
        newPalette.mapping[i] = res & SCI_PALETTE_MATCH_COLORMASK;
        continue;
      }

      let j = 1;

      // no exact match - see if there is an unused color
      for (; j < 256; j++) {
        if (!sys[j].used) {
          sys[j].used = n.used;
          sys[j].r = n.r;
          sys[j].g = n.g;
          sys[j].b = n.b;
          newPalette.mapping[i] = j;
          paletteChanged = true;
          break;
        }
      }

      // if still no luck - set an approximate color
      if (j === 256) {
        newPalette.mapping[i] = res & SCI_PALETTE_MATCH_COLORMASK;
        sys[res & SCI_PALETTE_MATCH_COLORMASK].used |= 0x10;
      }
    }

    if (!forceRealMerge) this._sysPalette.timestamp = Math.floor(this.gfx.s.getMillis() * 60 / 1000);

    return paletteChanged;
  }

  // This is called for SCI1.1, when kDrawPic got done. We update sysPalette timestamp this way for SCI1.1 and
  //  also load target-palette, if palvary is active
  drewPicture(pictureId) {
    if (!this._useMerging) // Don't do this on inbetween SCI1.1 games
      this._sysPalette.timestamp++;

    if (this._palVaryResourceId !== -1) {
      if (!this.gfx.s.gameIsRestarting) // only if not restored nor restarted
        this.palVaryLoadTargetPalette(pictureId);
    }
  }

  /**
   * The used system colour closest to r, g, b.
   * @returns {number} the colour index, with SCI_PALETTE_MATCH_PERFECT set when it is an exact match
   */
  matchColor(matchRed, matchGreen, matchBlue, force16BitColorMatch = false) {
    const sys = this._sysPalette.colors;
    let bestDifference = 0x7fff;
    let bestColorNr = 255;

    if (this._use16bitColorMatch || force16BitColorMatch) {
      // used by SCI0 to SCI1, also by the first few SCI1.1 games
      for (let colorNr = 0; colorNr < 256; colorNr++) {
        const c = sys[colorNr];
        if (!c.used) continue;
        const differenceTotal = Math.abs(c.r - matchRed) + Math.abs(c.g - matchGreen) + Math.abs(c.b - matchBlue);
        if (differenceTotal <= bestDifference) {
          bestDifference = differenceTotal;
          bestColorNr = colorNr;
        }
      }
    } else {
      // SCI1.1, starting with QfG3 introduced a bug in the matching code
      // we have to implement it as well, otherwise some colors will be "wrong" in comparison to the original
      // interpreter. See Space Quest 5 bug #6455
      for (let colorNr = 0; colorNr < 256; colorNr++) {
        const c = sys[colorNr];
        if (!c.used) continue;
        const differenceTotal = absDiff8(c.r, matchRed) + absDiff8(c.g, matchGreen) + absDiff8(c.b, matchBlue);
        if (differenceTotal <= bestDifference) {
          bestDifference = differenceTotal;
          bestColorNr = colorNr;
        }
      }
    }
    // The original interpreter does not return a flag: when merging it first looks for an exact match and
    // only then for an approximate one. ScummVM sets this flag so that one call does both jobs. (ScummVM
    // tests the difference of the last used colour it looked at instead of the best difference, which only
    // reports an exact match for the colour of the highest used index; the original's rule is used here.)
    if (bestDifference === 0) return bestColorNr | SCI_PALETTE_MATCH_PERFECT;
    return bestColorNr;
  }

  // Set palette on screen. If update is false, try not to change the palette
  // on already painted areas, but this may be impossible.
  setOnScreen(update = true) {
    this.copySysPaletteToScreen(update);
  }

  copySysPaletteToScreen(update) {
    // just copy palette to system: get current palette, update it and put back
    const bpal = this._screenRGB.slice();
    const sys = this._sysPalette;

    for (let i = 0; i < 256; i++) {
      const c = sys.colors[i];
      if (c.used !== 0) {
        const intensity = sys.intensity[i];
        bpal[i * 3] = clip(Math.trunc(c.r * intensity / 100), 0, 255);
        bpal[i * 3 + 1] = clip(Math.trunc(c.g * intensity / 100), 0, 255);
        bpal[i * 3 + 2] = clip(Math.trunc(c.b * intensity / 100), 0, 255);
      }
    }

    // GfxScreen::setPalette hands the colours back to setScreenRGB() and marks the screen for presentation
    const screen = this.gfx.screen;
    const version = this.version;
    if (screen && typeof screen.setPalette === 'function') screen.setPalette(bpal, 0, 256, update);
    if (this.version === version) this.setScreenRGB(bpal, 0, 256);
  }

  /** @returns {boolean} false when there is no such palette resource */
  kernelSetFromResource(resourceId, force) {
    const palResource = this.gfx.s.resMan.find(ResourceType.Palette, resourceId);

    if (palResource) {
      const palette = this.createFromData(palResource);
      this.set(palette, force);
      return true;
    }
    return false;
  }

  kernelSetFlag(fromColor, toColor, flag) {
    for (let colorNr = fromColor; colorNr < toColor; colorNr++) {
      this._sysPalette.colors[colorNr].used = (this._sysPalette.colors[colorNr].used | flag) & 0xff;
    }
  }

  kernelUnsetFlag(fromColor, toColor, flag) {
    for (let colorNr = fromColor; colorNr < toColor; colorNr++) {
      this._sysPalette.colors[colorNr].used = (this._sysPalette.colors[colorNr].used & ~flag) & 0xff;
    }
  }

  kernelSetIntensity(fromColor, toColor, intensity, setPalette) {
    // (ScummVM asks its graphics driver `supportsPalIntensity()`; the default driver does, for EGA games too.
    // The kernel function is what does nothing in an EGA game.)
    if (toColor > fromColor) {
      this._sysPalette.intensity.fill(intensity & 0xff, fromColor, Math.min(toColor, 256));
    }
    if (setPalette) this.setOnScreen();
  }

  kernelFindColor(r, g, b, force16BitColorMatch = false) {
    return this.matchColor(r & 0xff, g & 0xff, b & 0xff, force16BitColorMatch) & SCI_PALETTE_MATCH_COLORMASK;
  }

  /**
   * Palette cycling: rotates the colours fromColor .. toColor - 1 by one position when the schedule of
   * `fromColor` is due (every |speed| ticks; forwards for a positive speed).
   * @returns {boolean} true, if palette got changed
   */
  kernelAnimate(fromColor, toColor, speed) {
    const s = this.gfx.s;
    const colors = this._sysPalette.colors;
    const now = s.getTicks();
    fromColor &= 0xff;
    toColor &= 0xff;

    // search for scheduled animations with the same 'from' value
    // schedule animation...
    let scheduleCount = this._schedules.length;
    let scheduleNr;
    for (scheduleNr = 0; scheduleNr < scheduleCount; scheduleNr++) {
      if (this._schedules[scheduleNr].from === fromColor) break;
    }
    if (scheduleNr === scheduleCount) {
      // adding a new schedule
      this._schedules.push({ from: fromColor, schedule: now + Math.abs(speed) });
      scheduleCount++;
    }

    s.throttleTrigger = true;

    for (scheduleNr = 0; scheduleNr < scheduleCount; scheduleNr++) {
      if (this._schedules[scheduleNr].from === fromColor) {
        if (this._schedules[scheduleNr].schedule <= now) {
          // (memmove of Color structs in the original: the values move, colour by colour)
          const move = (to, from) => { to.used = from.used; to.r = from.r; to.g = from.g; to.b = from.b; };
          if (speed > 0) {
            // TODO: Not really sure about this, sierra sci seems to do exactly this here
            const col = { ...colors[fromColor] };
            if (fromColor < toColor) {
              for (let i = fromColor; i < toColor - 1; i++) move(colors[i], colors[i + 1]);
            }
            if (toColor >= 1) move(colors[toColor - 1], col);
          } else {
            const col = toColor >= 1 ? { ...colors[toColor - 1] } : { used: 0, r: 0, g: 0, b: 0 };
            if (fromColor < toColor) {
              for (let i = toColor - 1; i > fromColor; i--) move(colors[i], colors[i - 1]);
            }
            move(colors[fromColor], col);
          }
          // removing schedule
          this._schedules[scheduleNr].schedule = now + Math.abs(speed);
          // TODO: Not sure when sierra actually removes a schedule
          return true;
        }
        return false;
      }
    }
    return false;
  }

  kernelAnimateSet() {
    this.setOnScreen();
  }

  /**
   * kPalette(save): remembers the system palette.
   * @returns {number} a handle for kernelRestore()
   */
  kernelSave() {
    const memory = new Uint8Array(1024);
    let p = 0;
    for (let colorNr = 0; colorNr < 256; colorNr++) {
      const c = this._sysPalette.colors[colorNr];
      memory[p++] = c.used;
      memory[p++] = c.r;
      memory[p++] = c.g;
      memory[p++] = c.b;
    }
    // (the original hands out a hunk handle; here handles are numbers of our own)
    let handle = this._nextSaveHandle;
    while (handle === 0 || this._savedPalettes.has(handle)) handle = (handle + 1) & 0xffff;
    this._nextSaveHandle = (handle + 1) & 0xffff;
    this._savedPalettes.set(handle, memory);
    // Nothing frees these (ScummVM leaves it to its garbage collector): forget the oldest ones
    while (this._savedPalettes.size > 64) this._savedPalettes.delete(this._savedPalettes.keys().next().value);
    return handle;
  }

  /** kPalette(restore): puts back the palette saved under `memoryHandle` (0 does nothing). */
  kernelRestore(memoryHandle) {
    if (memoryHandle !== 0) {
      const memory = this._savedPalettes.get(memoryHandle);
      if (!memory) throw new Error('Bad handle used for kPalette(restore)');

      const restoredPalette = createPalette();
      let p = 0;
      for (let colorNr = 0; colorNr < 256; colorNr++) {
        const c = restoredPalette.colors[colorNr];
        c.used = memory[p++];
        c.r = memory[p++];
        c.g = memory[p++];
        c.b = memory[p++];
      }

      // restoring excludes the first color, unlike most
      //  operations on the system palette.
      this.set(restoredPalette, true, false, false);
    }
  }

  /** Makes sure the palette embedded in a view is in the system palette. */
  kernelAssertPalette(resourceId) {
    const view = this.gfx.cache.getView(resourceId);
    const viewPalette = view.getPalette();
    if (viewPalette) {
      // merge/insert this palette
      this.set(viewPalette, true);
    }
  }

  kernelSyncScreenPalette() {
    // just copy palette to system
    const bpal = this._screenRGB;
    for (let i = 1; i < 255; i++) {
      this._sysPalette.colors[i].r = bpal[i * 3];
      this._sysPalette.colors[i].g = bpal[i * 3 + 1];
      this._sysPalette.colors[i].b = bpal[i * 3 + 2];
    }
  }

  // ---- palVary -----------------------------------------------------------------------------------
  //
  //  init - only does, if palVaryOn == false
  //         target, start, new palette allocation
  //         palVaryOn = true
  //         palDirection = 1
  //         palStop = 64
  //         palTime = from caller
  //         copy resource palette to target
  //         init target palette (used = 1 on all colors, color 0 = RGB 0, 0, 0 color 255 = RGB 0xFF, 0xFF, 0xFF
  //         copy sysPalette to startPalette
  //         init new palette like target palette
  //         palPercent = 1
  //         do various things
  //         return 1
  //  deinit - unloads target palette, kills timer hook, disables palVaryOn
  //  pause - counts up or down, if counter != 0 -> signal won't get counted up by timer
  //           will only count down to 0
  //
  // The timer of the original (a callback every `ticks` 60ths of a second) is worked out from the engine
  // clock: palVaryTick() counts the callbacks that are due. It is called from every place that looks at the
  // timer's results, so the engine does not have to call it (it may, as often as it likes).

  palVaryInit() {
    this._palVaryResourceId = -1;
    this._palVaryPaused = 0;
    this._palVarySignal = 0;
    this._palVaryStep = 0;
    this._palVaryStepStop = 0;
    this._palVaryDirection = 0;
    this._palVaryTicks = 0;
    this._palVaryZeroTick = false;
    this._palVaryTimerActive = false;
    this._palVaryTimerInterval = 1;
    this._palVaryTimerNext = 0;
  }

  palVaryLoadTargetPalette(resourceId) {
    this._palVaryResourceId = (resourceId !== 65535) ? resourceId : -1;
    const palResource = this.gfx.s.resMan.find(ResourceType.Palette, resourceId);
    if (palResource) {
      // Load and initialize destination palette
      this.createFromData(palResource, this._palVaryTargetPalette);
      return true;
    }
    return false;
  }

  palVaryInstallTimer() {
    // Remove any possible leftover palVary timer callbacks.
    // This happens for example in QFG1VGA, when sleeping at Erana's place
    // (bug #5900) - the nighttime to daytime effect clashes with the
    // scene transition effect, as we load scene images too quickly for
    // the SCI scripts in that case (also refer to kernelPalVaryInit).
    this.palVaryRemoveTimer();

    const ticks = this._palVaryTicks > 0 ? this._palVaryTicks : 1;
    // Call signal increase every [ticks]
    this._palVaryTimerActive = true;
    this._palVaryTimerInterval = ticks;
    this._palVaryTimerNext = this.gfx.s.getTicks() + ticks;
  }

  palVaryRemoveTimer() {
    this.palVaryTick();
    this._palVaryTimerActive = false;
  }

  /**
   * Runs the palVary timer callbacks that have become due on the engine clock (`s.getTicks()`).
   * Safe to call at any time and any number of times.
   */
  palVaryTick() {
    if (!this._palVaryTimerActive) return;
    const now = this.gfx.s.getTicks();
    if (now < this._palVaryTimerNext) return;
    const count = Math.floor((now - this._palVaryTimerNext) / this._palVaryTimerInterval) + 1;
    this._palVaryTimerNext += count * this._palVaryTimerInterval;
    // palVaryIncreaseSignal(), `count` times
    if (!this._palVaryPaused) this._palVarySignal += count;
    this._palVaryZeroTick = false;
  }

  kernelPalVaryInit(resourceId, ticks, stepStop, direction) {
    if (this._palVaryResourceId !== -1) // another palvary is taking place, return
      return false;

    if (this.palVaryLoadTargetPalette(resourceId)) {
      // Save current palette
      copyPalette(this._palVaryOriginPalette, this._sysPalette);

      this._palVarySignal = 0;
      this._palVaryTicks = ticks & 0xffff;
      this._palVaryStep = 1;
      this._palVaryStepStop = (stepStop << 16) >> 16;
      this._palVaryDirection = (direction << 16) >> 16;

      // if no ticks are given, jump directly to destination
      if (!this._palVaryTicks) this._palVaryDirection = (stepStop << 16) >> 16;
      this._palVaryZeroTick = (this._palVaryTicks === 0); // see delayForPalVaryWorkaround()

      this.palVaryInstallTimer();
      return true;
    }
    return false;
  }

  kernelPalVaryReverse(ticks, stepStop, direction) {
    if (this._palVaryResourceId === -1) return 0;
    this.palVaryTick();

    if (this._palVaryStep > 64) this._palVaryStep = 64;
    if (ticks !== -1) this._palVaryTicks = ticks & 0xffff;
    this._palVaryStepStop = (stepStop << 16) >> 16;
    this._palVaryDirection = direction !== -1 ? 0 - direction : 0 - this._palVaryDirection;

    // if no ticks are given, jump directly to destination
    if (!this._palVaryTicks) this._palVaryDirection = this._palVaryStepStop - this._palVaryStep;
    this._palVaryZeroTick = (this._palVaryTicks === 0); // see delayForPalVaryWorkaround()

    this.palVaryInstallTimer();

    return this.kernelPalVaryGetCurrentStep();
  }

  kernelPalVaryGetCurrentStep() {
    if (this._palVaryDirection >= 0) return this._palVaryStep;
    return 0 - this._palVaryStep;
  }

  kernelPalVaryChangeTarget(resourceId) {
    if (this._palVaryResourceId !== -1) {
      const palResource = this.gfx.s.resMan.find(ResourceType.Palette, resourceId);
      if (palResource) {
        const insertPalette = this.createFromData(palResource);
        // insert new palette into target
        this.insert(insertPalette, this._palVaryTargetPalette);
        // update palette and set on screen
        this.palVaryProcess(0, true);
      }
    }
    return this.kernelPalVaryGetCurrentStep();
  }

  kernelPalVaryChangeTicks(ticks) {
    this.palVaryTick();
    this._palVaryTicks = ticks & 0xffff;
    if (this._palVaryStep - this._palVaryStepStop) {
      this.palVaryRemoveTimer();
      this.palVaryInstallTimer();
    }
  }

  kernelPalVaryPause(pause) {
    if (this._palVaryResourceId === -1) return;
    this.palVaryTick();
    // this call is actually counting states, so calling this 3 times with true will require calling it later
    // 3 times with false to actually remove pause
    if (pause) {
      this._palVaryPaused++;
    } else {
      if (this._palVaryPaused) this._palVaryPaused--;
    }
  }

  kernelPalVaryDeinit() {
    this.palVaryRemoveTimer();

    this._palVaryResourceId = -1; // invalidate the target palette
  }

  palVaryIncreaseSignal() {
    if (!this._palVaryPaused) this._palVarySignal++;
    this._palVaryZeroTick = false;
  }

  // Actually do the pal vary processing
  palVaryUpdate() {
    this.palVaryTick();
    if (this._palVarySignal) {
      this.palVaryProcess(this._palVarySignal, true);
      this._palVarySignal = 0;
    }
  }

  /**
   * Called at the very beginning of kAnimate (generator: `yield*` it). If a zero-tick palVary is running,
   * waits briefly to give the palVary time to trigger: pictures are drawn much faster here than on original
   * hardware, where a tick always passed before the first kAnimate (Freddy Pharkas at night, ScummVM bug
   * #5298). Gives up after 4 ticks.
   */
  *delayForPalVaryWorkaround() {
    if (this._palVaryResourceId === -1) return;
    if (this._palVaryPaused) return;

    this.palVaryTick();
    if (this._palVaryZeroTick) {
      for (let i = 0; i < 4; ++i) {
        yield this.gfx.s.delay(17);
        this.palVaryTick();
        if (!this._palVaryZeroTick) break;
      }
      if (this._palVaryZeroTick) this.gfx.s.warn('Delayed kAnimate for kPalVary timed out');
    }
  }

  palVaryPrepareForTransition() {
    if (this._palVaryResourceId !== -1) {
      // Before doing transitions, we have to prepare palette
      this.palVaryProcess(0, false);
    }
  }

  // Processes pal vary updates
  palVaryProcess(signal, setPalette) {
    const stepChange = ((signal * this._palVaryDirection) << 16) >> 16;

    this._palVaryStep = ((this._palVaryStep + stepChange) << 16) >> 16;
    if (stepChange > 0) {
      if (this._palVaryStep > this._palVaryStepStop) this._palVaryStep = this._palVaryStepStop;
    } else {
      if (this._palVaryStep < this._palVaryStepStop) {
        if (signal) this._palVaryStep = this._palVaryStepStop;
      }
    }

    // We don't need updates anymore, if we reached end-position
    if (this._palVaryStep === this._palVaryStepStop) this.palVaryRemoveTimer();
    if (this._palVaryStep === 0) this._palVaryResourceId = -1;

    // Calculate inbetween palette
    const sys = this._sysPalette.colors;
    const target = this._palVaryTargetPalette.colors;
    const origin = this._palVaryOriginPalette.colors;
    const step = this._palVaryStep;
    for (let colorNr = 0; colorNr < 256; colorNr++) {
      const t = target[colorNr], o = origin[colorNr], c = sys[colorNr];
      const r = (Math.trunc(((t.r - o.r) * step) / 64) + o.r) & 0xff;
      const g = (Math.trunc(((t.g - o.g) * step) / 64) + o.g) & 0xff;
      const b = (Math.trunc(((t.b - o.b) * step) / 64) + o.b) & 0xff;

      if (r !== c.r || g !== c.g || b !== c.b) {
        c.r = r;
        c.g = g;
        c.b = b;
        this._sysPaletteChanged = true;
      }
    }

    if ((this._sysPaletteChanged) && (setPalette) && (this.gfx.screen._picNotValid === 0)) {
      this.setOnScreen();
      this._sysPaletteChanged = false;
    }
  }

  // ---- saved games -------------------------------------------------------------------------------

  /** @returns a structured-cloneable snapshot */
  saveState() {
    this.palVaryTick();
    const saved = [];
    for (const [handle, memory] of this._savedPalettes) saved.push([handle, memory.slice()]);
    return {
      sysPalette: clonePalette(this._sysPalette),
      sysPaletteChanged: this._sysPaletteChanged,
      screenRGB: this._screenRGB.slice(),
      palVaryResourceId: this._palVaryResourceId,
      palVaryOriginPalette: clonePalette(this._palVaryOriginPalette),
      palVaryTargetPalette: clonePalette(this._palVaryTargetPalette),
      palVaryStep: this._palVaryStep,
      palVaryStepStop: this._palVaryStepStop,
      palVaryDirection: this._palVaryDirection,
      palVaryTicks: this._palVaryTicks,
      palVaryPaused: this._palVaryPaused,
      palVarySignal: this._palVarySignal,
      palVaryTimerActive: this._palVaryTimerActive,
      savedPalettes: saved,
      nextSaveHandle: this._nextSaveHandle,
    };
  }

  loadState(state) {
    // Palette cycling schedules must be reset on load: they hold tick counts of the clock at save time.
    this._schedules = [];
    copyPalette(this._sysPalette, state.sysPalette);
    this._sysPaletteChanged = !!state.sysPaletteChanged;
    this._screenRGB.set(state.screenRGB);
    this._palVaryResourceId = state.palVaryResourceId;
    copyPalette(this._palVaryOriginPalette, state.palVaryOriginPalette);
    copyPalette(this._palVaryTargetPalette, state.palVaryTargetPalette);
    this._palVaryStep = state.palVaryStep;
    this._palVaryStepStop = state.palVaryStepStop;
    this._palVaryDirection = state.palVaryDirection;
    this._palVaryTicks = state.palVaryTicks;
    this._palVaryPaused = state.palVaryPaused;
    this._palVarySignal = state.palVarySignal;
    this._palVaryZeroTick = false;
    this._palVaryTimerActive = false;
    this._savedPalettes = new Map();
    for (const [handle, memory] of state.savedPalettes ?? []) this._savedPalettes.set(handle, memory.slice());
    this._nextSaveHandle = state.nextSaveHandle ?? 1;
    // (ScummVM reinstalls the timer whenever a palVary is active; one that had reached its end stays stopped)
    if (this._palVaryResourceId !== -1 && state.palVaryTimerActive !== false) {
      this._palVaryTimerActive = true;
      this._palVaryTimerInterval = this._palVaryTicks > 0 ? this._palVaryTicks : 1;
      this._palVaryTimerNext = this.gfx.s.getTicks() + this._palVaryTimerInterval;
    }
    this.version++;
  }
}
