// The engine state: everything a running game consists of, and what kernel functions get as `s`.

import { ResourceType } from '../core/resource-types.js';
import { readSelectorTable } from '../script/vocab99x.js';
import { Heap } from './heap.js';
import { EngineResources } from './resources.js';
import { ScriptManager, SelectorType } from './scripts.js';
import { VM, Request } from './vm.js';
import { GameFeatures } from './features.js';
import { EventManager } from './events.js';
import { SciVersion, toSigned } from './sci-version.js';
import { detectSciVersion, detectGameId } from './detect.js';
import { Lists } from './kernel/lists.js';

// ScummVM's default kernel table for SCI0 - SCI1.1 (the numbering of SCI1).
const defaultKernelNames = [
  'Load', 'UnLoad', 'ScriptID', 'DisposeScript', 'Clone', 'DisposeClone', 'IsObject', 'RespondsTo',
  'DrawPic', 'Show', 'PicNotValid', 'Animate', 'SetNowSeen', 'NumLoops', 'NumCels', 'CelWide',
  'CelHigh', 'DrawCel', 'AddToPic', 'NewWindow', 'GetPort', 'SetPort', 'DisposeWindow', 'DrawControl',
  'HiliteControl', 'EditControl', 'TextSize', 'Display', 'GetEvent', 'GlobalToLocal', 'LocalToGlobal', 'MapKeyToDir',
  'DrawMenuBar', 'MenuSelect', 'AddMenu', 'DrawStatus', 'Parse', 'Said', 'SetSynonyms', 'HaveMouse',
  'SetCursor', 'SaveGame', 'RestoreGame', 'RestartGame', 'GameIsRestarting', 'DoSound', 'NewList', 'DisposeList',
  'NewNode', 'FirstNode', 'LastNode', 'EmptyList', 'NextNode', 'PrevNode', 'NodeValue', 'AddAfter',
  'AddToFront', 'AddToEnd', 'FindKey', 'DeleteKey', 'Random', 'Abs', 'Sqrt', 'GetAngle',
  'GetDistance', 'Wait', 'GetTime', 'StrEnd', 'StrCat', 'StrCmp', 'StrLen', 'StrCpy',
  'Format', 'GetFarText', 'ReadNumber', 'BaseSetter', 'DirLoop', 'CanBeHere', 'OnControl', 'InitBresen',
  'DoBresen', 'Platform', 'SetJump', 'SetDebug', 'InspectObj', 'ShowSends', 'ShowObjs', 'ShowFree',
  'MemoryInfo', 'StackUsage', 'Profiler', 'GetMenu', 'SetMenu', 'GetSaveFiles', 'GetCWD', 'CheckFreeSpace',
  'ValidPath', 'CoordPri', 'StrAt', 'DeviceInfo', 'GetSaveDir', 'CheckSaveGame', 'ShakeScreen', 'FlushResources',
  'SinMult', 'CosMult', 'SinDiv', 'CosDiv', 'Graph', 'Joystick', 'ShiftScreen', 'Palette',
  'MemorySegment', 'Intersections', 'Memory', 'ListOps', 'FileIO', 'DoAudio', 'DoSync', 'AvoidPath',
  'Sort', 'ATan', 'Lock', 'StrSplit', 'GetMessage', 'IsItSkip', 'MergePoly', 'ResCheck',
  'AssertPalette', 'TextColors', 'TextFonts', 'Record', 'PlayBack', 'ShowMovie', 'SetVideoMode', 'SetQuitStr',
  'DbugStr', 'Empty', 'Empty',
];

/** The kernel function names of a game, by kernel number (ScummVM's Kernel::loadKernelNames). */
export function kernelNamesFor(sciVersion, { hasCantBeHere, messageFunctionType, gameId }) {
  const names = defaultKernelNames.slice();
  // Later interpreters replaced CanBeHere by CantBeHere.
  if (hasCantBeHere) names[0x4d] = 'CantBeHere';
  switch (sciVersion) {
    case SciVersion.V0_EARLY:
    case SciVersion.V0_LATE:
      names.splice(0x29, 0, 'FOpen', 'FPuts', 'FGets', 'FClose');
      names[0x55] = 'DoAvoider';
      names.length = 0x72;
      break;
    case SciVersion.V01:
      names[0x78] = 'StrSplit';
      names.length = 0x79;
      break;
    case SciVersion.V1_LATE:
      names[0x71] = 'MoveCursor';
      break;
    case SciVersion.V1_1:
      names[0x26] = 'Empty'; // SetSynonyms does nothing any more
      if (gameId === 'qfg4demo') names[0x7b] = 'RemapColors';
      if (messageFunctionType === SciVersion.V1_1) {
        names[0x71] = 'PalVary';
        names[0x7c] = 'Message';
      } else {
        names[0x71] = 'MoveCursor';
      }
      break;
    default:
      break;
  }
  return names;
}

const GLOBAL_NEW_ROOM = 13;

export class EngineState {
  /**
   * @param {import('../core/game.js').Game} game
   * @param {object} [options]
   * @param {object} [options.files] the game's writable files (see files.js)
   * @param {Date} [options.startDate] the date and time at game time 0 (it then runs with game time)
   * @param {() => Date} [options.wallClock] or: the date and time the game sees, whenever asked
   * @param {number} [options.seed] random number seed
   * @param {(message: string) => void} [options.onWarn]
   * @param {EngineResources} [options.resMan] share the resource view (and editor overrides) of an earlier state
   */
  constructor(game, options = {}) {
    this.game = game;
    this.options = options;
    this.version = game.version;
    this.resMan = options.resMan ?? new EngineResources(game);
    this.sciVersion = detectSciVersion(game, this.resMan);
    this.warnings = [];
    this._warned = new Set();

    // Selectors.
    const table = readSelectorTable(this.resMan.find(ResourceType.Vocab, 997), this.version);
    this.selectorNames = table.names;
    const byName = Object.create(null);
    table.names.forEach((name, i) => { if (name !== null && !(name in byName)) byName[name] = i; });
    // Names ScummVM's code uses for selectors that are not identifiers.
    const aliases = { _info_: '-info-', b_movCnt: 'b-moveCnt', b_i1: 'b-i1', b_i2: 'b-i2', b_di: 'b-di', b_xAxis: 'b-xAxis', b_incr: 'b-incr', delete_: 'delete', new_: 'new' };
    for (const [alias, name] of Object.entries(aliases)) if (name in byName) byName[alias] = byName[name];
    /** Selector numbers by name; -1 for names the game does not have. */
    this.sel = new Proxy(byName, { get: (target, key) => (key in target ? target[key] : -1) });

    this.heap = new Heap();
    this.scripts = new ScriptManager(this);
    this.scripts.wideExports = !!this.version.IsExportWide && this.sciVersion < SciVersion.V1_1;
    // (For tests: run an SCI0 game with the SCI1 arrangement of scripts, code outside the heap.)
    if (options.splitScripts !== undefined && !this.scripts.sci11) this.scripts.split = !!options.splitScripts;
    this.vm = new VM(this);
    this.features = new GameFeatures(this);
    this.vm.lofsType = this.features.detectLofsType();
    this.lists = new Lists(this);
    this.events = new EventManager(this);

    this.gameId = 'sci-fanmade';
    this.gameObject = 0;
    this.acc_ = 0;

    // Clock (advanced by the host).
    this.millis = 0;
    // The date and time the game sees move with game time, from a start the host chooses.
    const startDate = (options.startDate ?? new Date(1990, 0, 1, 12, 0, 0)).getTime();
    this.wallClock = options.wallClock ?? (() => new Date(startDate + this.millis));
    this.lastWaitTime = 0;
    this.throttleTrigger = false;
    this.throttleLastTime = 0;
    this.eventCounter = 0;
    this.eventThrottleUntil = 0;
    this.paletteSetIntensityCounter = 0;
    this.gameIsRestarting = 0;
    this.memorySegment = new Uint8Array(0);
    this.rng = { seed: (options.seed ?? 0x2f6e2b1) >>> 0 };
    this.files = options.files ?? null;
    this.fileHandles = null;

    // A buffer for the parser's "word not understood" and one for the save directory name.
    this.parserStringAddr = this.heap.alloc(64);
    this.saveDirAddr = this.heap.alloc(64);

    // Filled in by the engine: the big modules.
    this.gfx = null;
    this.sound = null;
    this.vocabulary = null;
    this.msgState = null;

    this.kernelNames = [];
    this.isCD = false;
    this.isDemo = false;
  }

  /**
   * Builds the kernel table from the kernel modules' functions.
   * @param {Record<string, Function>} functions by ScummVM kernel name
   */
  setKernelFunctions(functions) {
    this.kernelNames = kernelNamesFor(this.sciVersion, {
      hasCantBeHere: this.sel.cantBeHere !== -1,
      messageFunctionType: this.features.detectMessageFunctionType(),
      gameId: this.gameId,
    });
    this.vm.kernelTable = this.kernelNames.map((name) => {
      const fn = functions[name] ?? null;
      return { name, fn, generator: fn !== null && fn.constructor.name === 'GeneratorFunction' };
    });
  }

  /** Loads script 0 and finds the game object. Returns its name. */
  loadGame() {
    const script0 = this.scripts.load(0);
    this.vm.globalVar = script0.locals;
    this.gameObject = this.scripts.exportAddress(script0, 0);
    if (!this.scripts.isObject(this.gameObject)) throw new Error('Script 0 does not export a game object');
    const name = this.scripts.getObjectName(this.gameObject);
    this.gameId = detectGameId(name, this.sciVersion, this.resMan);
    this.vm.oddPushSelf = this.gameId === 'sci-fanmade';
    return name;
  }

  // ---- time -------------------------------------------------------------------------------------

  getMillis() { return this.millis; }
  getTicks() { return Math.floor((this.millis * 60) / 1000); }

  // ---- requests of generator kernel functions ---------------------------------------------------

  /** `yield s.invoke(obj, selector, args)`: call a method; the yield gives the accumulator afterwards. */
  invoke(obj, selector, args = []) { return { op: Request.Invoke, obj, selector, args }; }

  /** `yield s.delay(ms)`: let engine time pass. */
  delay(ms) { return { op: Request.Delay, ms }; }

  // ---- objects ----------------------------------------------------------------------------------

  get acc() { return this.vm.acc; }
  set acc(value) { this.vm.acc = value & 0xffff; }

  readSelector(obj, selector) {
    if (selector < 0 || !this.scripts.isObject(obj)) return 0;
    return this.scripts.lookupSelector(obj, selector) === SelectorType.Variable ? this.heap.r16(this.scripts.lkAddr) : 0;
  }

  readSelectorSigned(obj, selector) { return toSigned(this.readSelector(obj, selector)); }

  writeSelector(obj, selector, value) {
    if (selector < 0 || !this.scripts.isObject(obj)) return;
    if (this.scripts.lookupSelector(obj, selector) === SelectorType.Variable) this.heap.w16(this.scripts.lkAddr, value);
  }

  lookupSelector(obj, selector) {
    if (selector < 0 || !this.scripts.isObject(obj)) return SelectorType.None;
    return this.scripts.lookupSelector(obj, selector);
  }

  isObject(addr) { return this.scripts.isObject(addr); }
  getObjectName(addr) { return this.scripts.getObjectName(addr); }

  selectorName(selector) { return this.selectorNames[selector] ?? `selector ${selector}`; }

  describeObject(addr) {
    const name = this.scripts.getObjectName(addr);
    return name ? `${name} ($${addr.toString(16)})` : `$${addr.toString(16)}`;
  }

  // ---- text -------------------------------------------------------------------------------------

  /**
   * The kernel's "far text": a heap string when `addr` is a pointer (1000 or above), otherwise string
   * `index` of text resource `addr`.
   */
  lookupText(addr, index = 0) {
    if (addr >= 1000) return this.heap.getString(addr);
    const res = this.resMan.find(ResourceType.Text, addr);
    if (!res) {
      this.warn(`Text resource ${addr} is not in the game`);
      return '';
    }
    let p = 0;
    for (let i = index; i > 0 && p < res.length; i--) {
      while (p < res.length && res[p] !== 0) p++;
      p++;
    }
    if (p >= res.length) {
      this.warn(`Text resource ${addr} has no string ${index}`);
      return '';
    }
    let end = p;
    while (end < res.length && res[end] !== 0) end++;
    let text = '';
    for (let i = p; i < end; i++) text += String.fromCharCode(res[i]);
    return text;
  }

  getString(addr) { return this.heap.getString(addr); }

  // ---- scripts ----------------------------------------------------------------------------------

  /** The synonym block of a loaded script (4 bytes per entry), or null. */
  getScriptSynonyms(number) {
    const script = this.scripts.scripts.get(number);
    if (!script || !script.synonyms || !script.synonyms.count) return null;
    return this.heap.bytes.subarray(script.synonyms.addr, script.synonyms.addr + script.synonyms.count * 4);
  }

  ensureScript(number) { return this.scripts.load(number); }

  /** The script resource that holds the class the game object is an instance of (for behaviour detection). */
  getGameSuperClassScript() {
    const superClass = this.scripts.getSuper(this.gameObject);
    const script = superClass ? this.scripts.scriptOfObject(superClass) : undefined;
    return script ? this.resMan.find(ResourceType.Script, script.number) : null;
  }

  /**
   * The number of the room the game is in. Sierra's games keep it in global variable 13 (which is what the
   * special cases for individual games are written against); games made from other templates need not, so
   * for those it is the `number` of the room object in global 2.
   */
  currentRoomNumber() {
    if (this.gameId === 'sci-fanmade') {
      const room = this.global(2);
      if (this.scripts.isObject(room) && this.sel.number !== -1) return this.readSelector(room, this.sel.number);
    }
    return this.heap.r16(this.vm.globalVar + GLOBAL_NEW_ROOM * 2);
  }

  /** Global variable `n` of the game. */
  global(n) { return this.heap.r16(this.vm.globalVar + n * 2); }

  // ---- diagnostics ------------------------------------------------------------------------------

  /** Reports something odd without stopping the game. Each distinct message is kept once. */
  warn(message) {
    if (this._warned.has(message)) return;
    this._warned.add(message);
    if (this.warnings.length < 500) this.warnings.push(message);
    this.options.onWarn?.(message);
  }
}

export { SelectorType };
