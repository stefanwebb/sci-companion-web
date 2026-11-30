// Kernel functions of the "picture half" of the graphics: pictures, animation, views, collision tests and
// palettes. Port of the corresponding functions of ScummVM's engines/sci/engine/kgraphics.cpp
// (GPL-3.0-or-later).
//
// Each function gets the engine state and its arguments (uint16 values); see the engine contract for the
// conventions (return a number to set the accumulator, generators for anything that runs script code or
// lets time pass).

import { SciVersion, toSigned } from '../sci-version.js';
import { Rect, GFX_SCREEN_MASK_CONTROL } from '../gfx/helpers.js';
import { kSignalDoesntTurn } from '../gfx/animate.js';

const K_DRAWPIC_FLAGS_MIRRORED = 1 << 14;
const K_DRAWPIC_FLAGS_ANIMATIONBLACKOUT = 1 << 15;

const SIGNAL_REG = 0xffff;

function clip(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

/** Runs something that may or may not be a generator (`yield* maybe(...)`). */
function* maybe(result) {
  if (result && typeof result.next === 'function') return yield* result;
  return result;
}

/**
 * EngineState::speedThrottler: when something asked for throttling (s.throttleTrigger), makes sure at least
 * `neededSleep` milliseconds have passed since the last throttled moment (generator).
 */
function* speedThrottler(s, neededSleep) {
  if (typeof s.speedThrottler === 'function') {
    yield* maybe(s.speedThrottler(neededSleep));
    return;
  }
  if (s.throttleTrigger) {
    const curTime = s.getMillis();
    const duration = curTime - (s.throttleLastTime || 0);

    if (duration < neededSleep) {
      yield s.delay(neededSleep - duration);
      s.throttleLastTime = s.getMillis();
    } else {
      s.throttleLastTime = curTime;
    }
    s.throttleTrigger = false;
  }
}

/** 16 for EGA games, 256 for VGA games (ScummVM's `gfxDriver()->numColors()`). */
function numColors(s) {
  return s.resMan.isVGA ? 256 : 16;
}

/**
 * Sets the loop of an actor from the direction it is heading (kDirLoop; also used by the movement code).
 * @param {object} s @param {number} object @param {number} angle heading in degrees
 */
export function kDirLoopWorker(s, object, angle) {
  const viewId = s.readSelector(object, s.sel.view);
  const signal = s.readSelector(object, s.sel.signal);

  if (signal & kSignalDoesntTurn) return;

  let useLoop = -1;
  if (s.sciVersion > SciVersion.V0_EARLY) {
    if ((angle > 315) || (angle < 45)) {
      useLoop = 3;
    } else if ((angle > 135) && (angle < 225)) {
      useLoop = 2;
    }
  } else {
    // SCI0EARLY
    if ((angle > 330) || (angle < 30)) {
      useLoop = 3;
    } else if ((angle > 150) && (angle < 210)) {
      useLoop = 2;
    }
  }

  if (useLoop === -1) {
    if (angle >= 180) {
      useLoop = 1;
    } else {
      useLoop = 0;
    }
  } else {
    const loopCount = s.gfx.cache.kernelViewGetLoopCount(viewId);
    if (loopCount < 4) return;
  }

  s.writeSelector(object, s.sel.loop, useLoop);
}

// ---- kPalette ------------------------------------------------------------------------------------

const paletteSubops = {
  // kPaletteSetFromResource
  1(s, args) {
    const resourceId = args[0];
    let force = false;

    if (args.length === 2) force = args[1] === 2;

    // Non-VGA games don't use palette resources.
    // This has been changed to 64 colors because Longbow Amiga does have
    // one palette (palette 999).
    if (numColors(s) < 64) return undefined;

    s.gfx.palette.kernelSetFromResource(resourceId, force);
    return undefined;
  },

  // kPaletteSetFlag
  2(s, args) {
    const fromColor = clip(args[0], 1, 255);
    const toColor = clip(args[1], 1, 255);
    const flags = args[2];
    s.gfx.palette.kernelSetFlag(fromColor, toColor, flags);
    return undefined;
  },

  // kPaletteUnsetFlag
  3(s, args) {
    const fromColor = clip(args[0], 1, 255);
    const toColor = clip(args[1], 1, 255);
    const flags = args[2];
    s.gfx.palette.kernelUnsetFlag(fromColor, toColor, flags);
    return undefined;
  },

  // kPaletteSetIntensity
  * 4(s, args) {
    const fromColor = clip(args[0], 1, 255);
    const toColor = clip(args[1], 1, 255);
    const intensity = args[2];
    const setPalette = (args.length < 4) ? true : args[3] === 0;

    // Palette intensity in non-VGA SCI1 games has been removed
    if (numColors(s) < 256) return undefined;

    if (setPalette) {
      // Detect if we're being called from an unthrottled script loop.
      // Throttled loops that call kWait on each iteration are okay.
      if (s.paletteSetIntensityCounter > 0) {
        // Call speed throttler, otherwise the palette fade from this
        // unthrottled script loop won't have any visible effect.
        // Examples: KQ6 intro text/credits and SQ4CD intro credits
        yield* speedThrottler(s, 30);
      }
      s.paletteSetIntensityCounter = (s.paletteSetIntensityCounter || 0) + 1;

      // Enable normal throttling in case this is being called from a script that
      // doesn't animate anything with kAnimate, such as the LB2 title screen.
      s.throttleTrigger = true;
    }

    s.gfx.palette.kernelSetIntensity(fromColor, toColor, intensity, setPalette);
    return undefined;
  },

  // kPaletteFindColor
  5(s, args) {
    const r = args[0];
    const g = args[1];
    const b = args[2];
    return s.gfx.palette.kernelFindColor(r, g, b);
  },

  // kPaletteAnimate
  * 6(s, args) {
    let paletteChanged = false;

    // Palette animation in non-VGA SCI1 games has been removed
    if (numColors(s) === 256) {
      for (let argNr = 0; argNr + 2 < args.length; argNr += 3) {
        const fromColor = args[argNr];
        const toColor = args[argNr + 1];
        const speed = toSigned(args[argNr + 2]);
        if (s.gfx.palette.kernelAnimate(fromColor, toColor, speed)) paletteChanged = true;
      }
      if (paletteChanged) s.gfx.palette.kernelAnimateSet();
    }

    // WORKAROUND: The game scripts in SQ4 floppy count the number of elapsed
    // cycles in the intro from the number of successive kAnimate calls during
    // the palette cycling effect, while showing the SQ4 logo. This worked in
    // older computers because each animate call took awhile to complete.
    // Thus, we add a small delay between each animate call to make the whole
    // palette animation effect slower and visible, and not have the logo screen
    // get skipped because the scripts don't wait between animation steps. This
    // workaround is applied to non-VGA versions as well because even though they
    // don't use palette animation they still call this function and use it for
    // timing. (Also the time pod, room 531, and the ending cutscene, room 21.)
    if (s.gameId === 'sq4' && !s.isCD) yield s.delay(10);

    return undefined;
  },

  // kPaletteSave
  7(s) {
    return s.gfx.palette.kernelSave();
  },

  // kPaletteRestore
  8(s, args) {
    s.gfx.palette.kernelRestore(args[0] ?? 0);
    return args[0] ?? 0;
  },
};

// ---- kPalVary ------------------------------------------------------------------------------------

const palVarySubops = {
  // kPalVaryInit
  0(s, args) {
    const paletteId = args[0];
    const ticks = args[1];
    const stepStop = args.length >= 3 ? args[2] : 64;
    const direction = args.length >= 4 ? args[3] : 1;
    if (s.gfx.palette.kernelPalVaryInit(paletteId, ticks, stepStop, direction)) return SIGNAL_REG;
    return 0;
  },

  // kPalVaryReverse
  1(s, args) {
    const ticks = args.length >= 1 ? toSigned(args[0]) : -1;
    const stepStop = args.length >= 2 ? args[1] : 0;
    const direction = args.length >= 3 ? toSigned(args[2]) : -1;

    return s.gfx.palette.kernelPalVaryReverse(ticks, stepStop, direction) & 0xffff;
  },

  // kPalVaryGetCurrentStep
  2(s) {
    return s.gfx.palette.kernelPalVaryGetCurrentStep() & 0xffff;
  },

  // kPalVaryDeinit
  3(s) {
    s.gfx.palette.kernelPalVaryDeinit();
    return 0;
  },

  // kPalVaryChangeTarget
  4(s, args) {
    const paletteId = args[0];
    const currentStep = s.gfx.palette.kernelPalVaryChangeTarget(paletteId);
    return currentStep & 0xffff;
  },

  // kPalVaryChangeTicks
  5(s, args) {
    const ticks = args[0];
    s.gfx.palette.kernelPalVaryChangeTicks(ticks);
    return 0;
  },

  // kPalVaryPauseResume
  6(s, args) {
    const pauseState = args[0] !== 0;
    s.gfx.palette.kernelPalVaryPause(pauseState);
    return 0;
  },
};

export const animKernels = {
  /** DrawPic(pic [showStyle [clear|addTo [EGApalette]]]) */
  DrawPic(s, args) {
    const pictureId = args[0];
    let animationNr = -1;
    let animationBlackoutFlag = false;
    let mirroredFlag = false;
    let addToFlag = false;
    let EGApaletteNo = 0; // default needs to be 0

    if (args.length >= 2) {
      const flags = args[1];
      if (flags & K_DRAWPIC_FLAGS_ANIMATIONBLACKOUT) animationBlackoutFlag = true;
      animationNr = flags & 0xff;
      if (flags & K_DRAWPIC_FLAGS_MIRRORED) mirroredFlag = true;
    }
    if (args.length >= 3) {
      if (args[2] !== 0) addToFlag = true;
      if (!s.features.usesOldGfxFunctions()) addToFlag = !addToFlag;
    }
    if (args.length >= 4) EGApaletteNo = args[3];

    s.gfx.paint16.kernelDrawPicture(pictureId, animationNr, animationBlackoutFlag, mirroredFlag, addToFlag, EGApaletteNo);

    return undefined;
  },

  /** Show(map): debug command of the SCI builtin debugger; shows the visual, priority or control screen. */
  Show(s, args) {
    const map = args[0];
    const screen = s.gfx.screen;

    switch (map) {
      case 1: // Visual, substituted by display for us
        screen.debugShowMap?.(3);
        break;
      case 2: // Priority
        screen.debugShowMap?.(1);
        break;
      case 3: // Control
      case 4: // Control
        screen.debugShowMap?.(2);
        break;
      default:
        s.warn(`Map ${map} is not available`);
    }

    return undefined;
  },

  /** Animate([cast [doit]]) */
  * Animate(s, args) {
    const castListReference = (args.length > 0) ? args[0] : 0;
    const cycle = (args.length > 1) ? args[1] !== 0 : false;

    yield* s.gfx.animate.kernelAnimate(castListReference, cycle);

    return undefined;
  },

  /** AddToPic(list) or AddToPic(view loop cel x y priority control) */
  AddToPic(s, args) {
    switch (args.length) {
      case 1:
        if (args[0] === 0) return undefined;
        s.gfx.animate.kernelAddToPicList(args[0]);
        break;
      case 7: {
        const viewId = args[0];
        const loopNo = toSigned(args[1]);
        const celNo = toSigned(args[2]);
        const leftPos = toSigned(args[3]);
        const topPos = toSigned(args[4]);
        const priority = toSigned(args[5]);
        const control = toSigned(args[6]);
        s.gfx.animate.kernelAddToPicView(viewId, loopNo, celNo, leftPos, topPos, priority, control);
        break;
      }
      default:
        throw new Error(`kAddToPic with unsupported parameter count ${args.length}`);
    }
    return undefined;
  },

  /** CanBeHere(actor [cast]) -> 1 when the actor may stand where it is */
  CanBeHere(s, args) {
    const curObject = args[0];
    const listReference = (args.length > 1) ? args[1] : 0;

    const canBeHere = s.gfx.compare.kernelCanBeHere(curObject, listReference);
    return canBeHere === 0 ? 1 : 0;
  },

  /** CantBeHere(actor [cast]) -> 0 when the actor may stand where it is, else what is in its way */
  CantBeHere(s, args) {
    const curObject = args[0];
    const listReference = (args.length > 1) ? args[1] : 0;

    return s.gfx.compare.kernelCanBeHere(curObject, listReference);
  },

  /** OnControl([map] x y [x2 y2]) -> the control (or priority) values there, one bit each */
  OnControl(s, args) {
    const argc = args.length;
    const rect = new Rect();
    let screenMask;
    let argBase = 0;

    if ((argc === 2) || (argc === 4)) {
      screenMask = GFX_SCREEN_MASK_CONTROL;
    } else {
      screenMask = args[0] & 0xff;
      argBase = 1;
    }
    rect.left = toSigned(args[argBase]);
    rect.top = toSigned(args[argBase + 1]);
    if (argc > 3) {
      rect.right = toSigned(args[argBase + 2]);
      rect.bottom = toSigned(args[argBase + 3]);
    } else {
      rect.right = rect.left + 1;
      rect.bottom = rect.top + 1;
    }
    return s.gfx.compare.kernelOnControl(screenMask, rect);
  },

  /** IsItSkip(view loop cel y x) -> 1 when that pixel of the cel is transparent */
  IsItSkip(s, args) {
    const viewId = toSigned(args[0]);
    const loopNo = toSigned(args[1]);
    const celNo = toSigned(args[2]);
    const position = { x: toSigned(args[4]), y: toSigned(args[3]) };

    const result = s.gfx.compare.kernelIsItSkip(viewId, loopNo, celNo, position);
    return result ? 1 : 0;
  },

  /** BaseSetter(actor): sets the actor's brRect */
  BaseSetter(s, args) {
    s.gfx.compare.kernelBaseSetter(args[0]);
    return undefined;
  },

  /** SetNowSeen(object): sets the object's nsRect */
  SetNowSeen(s, args) {
    s.gfx.compare.kernelSetNowSeen(args[0]);
    return undefined;
  },

  /** NumLoops(object) */
  NumLoops(s, args) {
    const object = args[0];
    const viewId = s.readSelector(object, s.sel.view);

    return s.gfx.cache.kernelViewGetLoopCount(viewId);
  },

  /** NumCels(object) */
  NumCels(s, args) {
    const object = args[0];
    const viewId = s.readSelector(object, s.sel.view);
    const loopNo = s.readSelectorSigned(object, s.sel.loop);

    return s.gfx.cache.kernelViewGetCelCount(viewId, loopNo);
  },

  /** CelWide(view loop [cel]) */
  CelWide(s, args) {
    const viewId = toSigned(args[0]);
    if (viewId === -1) return 0; // Happens in SCI32
    const loopNo = toSigned(args[1]);
    const celNo = (args.length >= 3) ? toSigned(args[2]) : 0;

    return s.gfx.cache.kernelViewGetCelWidth(viewId, loopNo, celNo) & 0xffff;
  },

  /** CelHigh(view loop [cel]) */
  CelHigh(s, args) {
    const viewId = toSigned(args[0]);
    if (viewId === -1) return 0; // Happens in SCI32
    const loopNo = toSigned(args[1]);
    const celNo = (args.length >= 3) ? toSigned(args[2]) : 0;

    return s.gfx.cache.kernelViewGetCelHeight(viewId, loopNo, celNo) & 0xffff;
  },

  /** DrawCel(view loop cel x y [priority [palette | scaleX scaleY]]) */
  DrawCel(s, args) {
    const argc = args.length;
    const viewId = toSigned(args[0]);
    const loopNo = toSigned(args[1]);
    const celNo = toSigned(args[2]);
    const x = args[3];
    const y = args[4];
    const priority = (argc > 5) ? toSigned(args[5]) : -1;
    let paletteNo = (argc > 6) ? args[6] : 0;
    let scaleX = 128;
    let scaleY = 128;

    if (argc > 7) {
      // this is either kq6 hires or scaling
      if (paletteNo > 0) {
        // it's scaling
        scaleX = args[6];
        scaleY = args[7];
        paletteNo = 0;
      }
      // (otherwise a hires cel of KQ6 for Windows: drawn like any other cel)
    }

    s.gfx.paint16.kernelDrawCel(viewId, loopNo, celNo, x, y, priority, paletteNo, scaleX, scaleY, false, 0);

    return undefined;
  },

  /** DirLoop(actor angle): sets the actor's loop from its heading */
  DirLoop(s, args) {
    kDirLoopWorker(s, args[0], args[1]);
    return undefined;
  },

  /** CoordPri(y) -> priority; CoordPri(1 priority) -> y */
  CoordPri(s, args) {
    const y = toSigned(args[0]);

    if ((args.length < 2) || (y !== 1)) {
      return s.gfx.ports.kernelCoordinateToPriority(y);
    }
    const priority = toSigned(args[1]);
    return s.gfx.ports.kernelPriorityToCoordinate(priority & 0xff) & 0xffff;
  },

  /** PriCoord(priority) -> the first y of that priority band */
  PriCoord(s, args) {
    const priority = toSigned(args[0]);
    return s.gfx.ports.kernelPriorityToCoordinate(priority & 0xff) & 0xffff;
  },

  /** Palette(subfunction ...) */
  * Palette(s, args) {
    const subop = paletteSubops[args[0]];
    if (!subop) throw new Error(`kPalette: subfunction ${args[0]} does not exist`);
    return yield* maybe(subop(s, args.slice(1)));
  },

  /** PalVary(subfunction ...) */
  PalVary(s, args) {
    const subop = palVarySubops[args[0]];
    if (!subop) throw new Error(`kPalVary: subfunction ${args[0]} does not exist`);
    return subop(s, args.slice(1));
  },

  /** AssertPalette(view): makes sure the palette of a view is in the system palette */
  AssertPalette(s, args) {
    const paletteId = args[0];

    s.gfx.palette.kernelAssertPalette(paletteId);
    return undefined;
  },

  /** ShakeScreen([count [directions]]) */
  * ShakeScreen(s, args) {
    const shakeCount = (args.length > 0) ? args[0] : 1;
    const directions = (args.length > 1) ? args[1] : 1;

    yield* maybe(s.gfx.screen.kernelShakeScreen(shakeCount, directions));
    return undefined;
  },
};
