// Kernel functions for scripts and objects, resources, memory, time, events and other odds and ends
// (ScummVM's kscripts.cpp, kmisc.cpp and kevent.cpp; memory management as in Sierra's interpreter, because
// here memory really is one 64K heap).

import { SciVersion } from '../sci-version.js';
import { SciEventType, SciKeyModifiers, SciKey } from '../events.js';
import { SelectorType } from '../scripts.js';
import { ResourceType } from '../../core/resource-types.js';

const SPEED_THROTTLE_MS = 30;

const keyToDir = [
  [SciKey.Home, 8], [SciKey.Up, 1], [SciKey.PageUp, 2],
  [SciKey.Left, 7], [SciKey.Center, 0], [SciKey.Right, 3],
  [SciKey.End, 6], [SciKey.Down, 5], [SciKey.PageDown, 4],
];

function requireObject(s, addr, what) {
  if (!s.scripts.isObject(addr)) throw new Error(`${what}: $${addr.toString(16)} is not an object`);
}

const nop = () => undefined;

export const miscKernels = {
  // ---- resources --------------------------------------------------------------------------------

  Load(s, args) {
    const type = args[0] & 0x7f;
    const number = args[1] ?? 0;
    // "Memory" is a request for a block of that many bytes.
    if (type === ResourceType.Memory) {
      const addr = s.heap.tryAlloc(number);
      if (addr) (s.memoryBlocks ??= new Set()).add(addr);
      return addr;
    }
    return ((type << 11) | number) & 0xffff;
  },

  UnLoad(s, args) {
    if ((args[0] & 0x7f) !== ResourceType.Memory || args.length < 2) return undefined;
    // Memory to unload is either a block Load gave out, or (the usual case: a view letting go of the
    // background it saved) the handle of saved screen bits.
    if (s.memoryBlocks?.delete(args[1])) s.heap.free(args[1]);
    else s.gfx?.paint16?.bitsFree(args[1]);
    return undefined;
  },

  Lock: nop,

  ResCheck(s, args) {
    const type = args[0] & 0x7f;
    // Audio36 / Sync36 are addressed by module, noun, verb, condition, sequence: not looked up here.
    if (args.length > 2) return s.sound?.audioResCheck?.(type, args.slice(1)) ? 1 : 0;
    // Audio clips may live only in the audio volumes.
    if (type === ResourceType.Audio && s.sound?.audioResCheck) return s.sound.audioResCheck(type, [args[1]]) ? 1 : 0;
    return s.resMan.has(type, args[1]) ? 1 : 0;
  },

  FlushResources: nop,

  // ---- scripts and objects ----------------------------------------------------------------------

  ScriptID(s, args) {
    const script = s.scripts.load(args[0]);
    const index = args.length > 1 ? args[1] : 0;
    if (!script.exportCount) {
      if (args.length === 2) throw new Error(`Script ${args[0]} has no exports, and export ${index} was asked for`);
      return 0;
    }
    return s.scripts.exportAddress(script, index);
  },

  DisposeScript(s, args) {
    s.scripts.dispose(args[0], (script) => s.vm.isRunning(script));
    return args.length === 2 ? args[1] : undefined;
  },

  Clone(s, args) {
    requireObject(s, args[0], 'Clone');
    return s.scripts.clone(args[0]);
  },

  DisposeClone(s, args) {
    requireObject(s, args[0], 'DisposeClone');
    s.scripts.disposeClone(args[0]);
    return undefined;
  },

  IsObject(s, args) { return s.scripts.isObject(args[0]) ? 1 : 0; },

  RespondsTo(s, args) {
    return s.scripts.isObject(args[0]) && s.scripts.lookupSelector(args[0], args[1]) !== SelectorType.None ? 1 : 0;
  },

  // ---- memory -----------------------------------------------------------------------------------

  MemoryInfo(s, args) {
    switch (args[0]) {
      case 0: return s.heap.largestFree();
      case 1: return s.heap.totalFree();
      // Hunk space (resources, saved screen areas) is not limited here: report plenty.
      case 2: return 0xffff;
      case 3: return 0x7fea;
      case 4: return 0x7fea;
      default: throw new Error(`MemoryInfo: unknown request ${args[0]}`);
    }
  },

  Memory(s, args) {
    const heap = s.heap;
    switch (args[0]) {
      case 1: // allocate, or die
        return heap.alloc(args[1]);
      case 2: // allocate, or return 0
        return heap.tryAlloc(args[1]);
      case 3: // free
        heap.free(args[1]);
        return undefined;
      case 4: // copy (destination, source, count)
        heap.bytes.copyWithin(args[1], args[2], Math.min(0x10000, args[2] + args[3]));
        return undefined;
      case 5: // peek
        return heap.r16(args[1]);
      case 6: // poke
        heap.w16(args[1], args[2]);
        return undefined;
      default:
        return undefined;
    }
  },

  MemorySegment(s, args) {
    const heap = s.heap;
    if (args[0] === 0) {
      let size = args[2] ?? 0;
      if (!size) size = heap.getString(args[1]).length + 1;
      if (size > 256) throw new Error(`MemorySegment: asked to save ${size} bytes (the limit is 256)`);
      s.memorySegment = heap.bytes.slice(args[1], args[1] + size);
    } else if (args[0] === 1) {
      heap.bytes.set(s.memorySegment, args[1]);
    } else {
      throw new Error(`MemorySegment: unknown request ${args[0]}`);
    }
    return args[1];
  },

  // ---- time -------------------------------------------------------------------------------------

  /** Waits until `ticks` have passed since the last Wait returned; returns the ticks that did pass. */
  Wait(s, args) {
    const now = s.getMillis();
    const ms = Math.floor(((args[0] ?? 0) * 1000) / 60);
    if (ms > now - s.lastWaitTime) return s.vm.retry({ until: s.lastWaitTime + ms });
    const delta = Math.floor(((now - s.lastWaitTime) * 60) / 1000) & 0xffff;
    s.lastWaitTime = now;
    s.eventCounter = 0;
    s.paletteSetIntensityCounter = 0;
    return delta;
  },

  GetTime(s, args) {
    const mode = args.length > 0 ? args[0] : 0;
    if (mode === 0) return s.getTicks() & 0xffff;
    const d = s.wallClock();
    switch (mode) {
      case 1: return (((d.getHours() % 12) || 12) << 12) | (d.getMinutes() << 6) | d.getSeconds();
      case 2: return (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
      case 3: {
        const baseYear = s.sciVersion === SciVersion.V0_LATE ? 20 : 80;
        return d.getDate() | ((d.getMonth() + 1) << 5) | (((d.getFullYear() - 1900 - baseYear) & 0x7f) << 9);
      }
      default: throw new Error(`GetTime: unknown mode ${mode}`);
    }
  },

  // ---- game state -------------------------------------------------------------------------------

  RestartGame(s) {
    s.vm.abort = 'restart';
    return 0;
  },

  /**
   * Returns the "game is restarting" flag; GameIsRestarting(0) also clears it. Games call that form once per
   * game cycle, which makes it the place to hold games that do not pace themselves to a playable speed.
   */
  GameIsRestarting(s, args) {
    const previous = s.gameIsRestarting;
    if (!(args.length > 0 && args[0] === 0)) return previous;
    let needed = SPEED_THROTTLE_MS;
    if (s.gameId === 'iceman' && s.currentRoomNumber() === 27) { s.throttleTrigger = true; needed = 60; }
    if (s.gameId === 'castlebrain' && s.currentRoomNumber() === 100) { s.throttleTrigger = true; needed = 60; }
    // The SCI1.1 speed test rooms measure the machine: let them run.
    if (s.gameId === 'qfg1vga' && s.currentRoomNumber() === 299) s.throttleTrigger = false;
    if ((s.gameId === 'kq5' || s.gameId === 'kq6' || s.gameId === 'lsl6') && s.currentRoomNumber() === 99) s.throttleTrigger = false;
    if (s.throttleTrigger) {
      const now = s.getMillis();
      if (now - s.throttleLastTime < needed) return s.vm.retry({ until: s.throttleLastTime + needed });
      s.throttleLastTime = now;
      s.throttleTrigger = false;
    }
    s.gameIsRestarting = 0;
    s.eventCounter = 0;
    s.paletteSetIntensityCounter = 0;
    return previous;
  },

  HaveMouse() { return 0xffff; },

  Platform(s, args) {
    switch (args.length > 0 ? args[0] : 0) {
      case 4: return 1; // which platform: DOS
      case 5: return 0;
      case 6: return 0; // high resolution?
      case 7: return 0; // Windows?
      default: return 0;
    }
  },

  // ---- events -----------------------------------------------------------------------------------

  GetEvent(s, args) {
    // A game that keeps polling without waiting (a dialog's loop) is given a pause between polls.
    if (s.eventThrottleUntil) {
      const until = s.eventThrottleUntil;
      if (s.getMillis() < until && s.events.queue.length === 0) return s.vm.retry({ until, input: true });
      s.eventThrottleUntil = 0;
    }
    const mask = args[0];
    const obj = args[1];
    const event = s.events.getSciEvent(mask);
    s.gfx?.cursor?.refreshPosition?.();
    if (s.vocabulary) s.vocabulary.parser_event = 0;
    const sel = s.sel;
    s.writeSelector(obj, sel.x, event.mousePos.x);
    s.writeSelector(obj, sel.y, event.mousePos.y);
    let modifiers = event.modifiers & (s.sciVersion <= SciVersion.V01 ? SciKeyModifiers.All : SciKeyModifiers.NonSticky);
    // The DOS keyboard driver of the oldest interpreters always set this bit.
    if (s.sciVersion <= SciVersion.V01) modifiers |= 0x0200;
    let result = 0;
    switch (event.type) {
      case SciEventType.Quit:
        s.vm.abort = 'quit';
        break;
      case SciEventType.KeyDown:
      case SciEventType.KeyUp:
        s.writeSelector(obj, sel.type, event.type);
        s.writeSelector(obj, sel.message, event.character);
        s.writeSelector(obj, sel.modifiers, modifiers);
        result = 1;
        break;
      case SciEventType.MousePress:
      case SciEventType.MouseRelease:
        if (mask & event.type) {
          s.writeSelector(obj, sel.type, event.type);
          s.writeSelector(obj, sel.message, 0);
          s.writeSelector(obj, sel.modifiers, modifiers);
          result = 1;
        }
        break;
      default:
        s.writeSelector(obj, sel.type, SciEventType.None);
        s.writeSelector(obj, sel.message, 0);
        s.writeSelector(obj, sel.modifiers, modifiers);
        break;
    }
    if (s.features.detectDoSoundType() <= SciVersion.V0_LATE) s.sound?.updateSci0Cues?.();
    if (++s.eventCounter > 2) s.eventThrottleUntil = s.getMillis() + 10;
    return result;
  },

  MapKeyToDir(s, args) {
    const obj = args[0];
    if (s.readSelector(obj, s.sel.type) !== SciEventType.KeyDown) return undefined;
    const message = s.readSelector(obj, s.sel.message);
    for (const [key, direction] of keyToDir) {
      if (key === message) {
        s.writeSelector(obj, s.sel.type, SciEventType.Direction);
        s.writeSelector(obj, s.sel.message, direction);
        return 1;
      }
    }
    return 0;
  },

  Joystick() { return 0; },

  // ---- debugging aids of the original and functions with nothing to do here ---------------------

  SetDebug(s) {
    s.onSetDebug?.();
    return undefined;
  },
  InspectObj: nop,
  ShowSends: nop,
  ShowObjs: nop,
  ShowFree: nop,
  StackUsage() { return 0; },
  Profiler: nop,
  Record: nop,
  PlayBack: nop,
  DbugStr: nop,
  ShowMovie: nop,
  SetVideoMode: nop,
  ShiftScreen: nop,
  ListOps: nop,
  Empty: nop,
  Dummy: nop,
};
