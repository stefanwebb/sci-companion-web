// The engine: runs a game, driven by a host.
//
// The host owns real time and the devices. It calls `advance(ms)` (from animation frames in a browser, in a
// loop for tests and the CLI), forwards input to `engine.input`, and shows `engine.frame()` when it changed.
// Nothing here touches the DOM, timers or the network.
//
//   const engine = new Engine(game, { files, audio });
//   engine.start();
//   engine.advance(16.7);                 // every frame
//   engine.input.keyDown({ key: 'a' });   // any time
//
// The same object is the debugger's back end (pause, step, breakpoints, inspection) and makes save states.

import { EngineState } from './state.js';
import { RunResult, StepMode, VmError } from './vm.js';
import { GameFiles } from './files.js';
import { createModules, kernelFunctions } from './modules.js';
import { sciVersionName, SciVersion } from './sci-version.js';
import { LiveScene } from './live.js';

export const EngineStatus = Object.freeze({
  /** Created, start() not called yet. */
  Idle: 'idle',
  Running: 'running',
  /** Stopped by the debugger. */
  Paused: 'paused',
  /** The game quit. */
  Ended: 'ended',
  /** A script error stopped the game; `engine.error` says why. The state can still be inspected. */
  Error: 'error',
});

const TICK_MS = 1000 / 60;
const SNAPSHOT_FORMAT = 1;

export class Engine {
  /**
   * @param {import('../core/game.js').Game} game
   * @param {object} [options]
   * @param {Map<string, Uint8Array>} [options.savedFiles] files the game wrote in earlier sessions
   * @param {(name: string, bytes: Uint8Array|null) => void} [options.onFileChange] persist a written/removed file
   * @param {object} [options.audio] { driver: 'adlib'|'pcjr'|'pcspeaker'|'none', output }
   * @param {Date} [options.startDate] the date and time the game sees when it starts (default: noon, 1 Jan 1990)
   * @param {() => Date} [options.wallClock]
   * @param {number} [options.seed]
   * @param {number} [options.instructionsPerAdvance] cap of script instructions per advance() call
   * @param {(message: string) => void} [options.onWarn]
   */
  constructor(game, options = {}) {
    this.game = game;
    this.options = options;
    this.files = new GameFiles(game, options.savedFiles);
    this.files.onChange = options.onFileChange ?? null;
    this.status = EngineStatus.Idle;
    /** @type {Error|null} */
    this.error = null;
    /** @type {EngineState} */
    this.state = null;
    /** Breakpoints as "script:offset" keys. */
    this.breakpoints = new Set();
    this.instructionsPerAdvance = options.instructionsPerAdvance ?? 400000;
    this._wakeAt = null;
    this._wakeOnInput = false;
    this._listeners = new Map();
    this._snapshotWaiters = [];
    this._lastTick = 0;
    this._createState(0);
  }

  // ---- events for the host ----------------------------------------------------------------------

  /**
   * Subscribes to 'status' (status changed), 'break' (the debugger stopped the game), 'warn', 'restart'.
   * @returns {() => void} unsubscribe
   */
  on(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
    return () => this._listeners.get(type)?.delete(fn);
  }

  _emit(type, detail) {
    for (const fn of [...(this._listeners.get(type) ?? [])]) fn(detail);
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this._emit('status', status);
  }

  // ---- life cycle -------------------------------------------------------------------------------

  _createState(gameIsRestarting) {
    const previous = this.state;
    const s = new EngineState(this.game, {
      files: this.files,
      wallClock: this.options.wallClock,
      startDate: this.options.startDate,
      splitScripts: this.options.splitScripts,
      seed: this.options.seed,
      resMan: previous?.resMan,
      onWarn: (message) => { this.options.onWarn?.(message); this._emit('warn', message); },
    });
    s.engine = this;
    s.millis = previous?.millis ?? 0;
    s.lastWaitTime = s.throttleLastTime = s.millis;
    s.gameIsRestarting = gameIsRestarting;
    s.takeSnapshot = (opts) => this._snapshot(opts);
    s.onSetDebug = () => this.pause();
    s.loadGame();
    createModules(s, { audio: this.options.audio, previous });
    s.setKernelFunctions(kernelFunctions(s));
    previous?.live?.dispose();
    s.live = new LiveScene(s);
    s.scripts.onLoad = (script) => this._applyBreakpoints(script);
    s.scripts.onDispose = (script) => this._clearBreakpoints(script);
    for (const script of s.scripts.scripts.values()) this._applyBreakpoints(script);
    s.events.onInput = () => { if (this._wakeOnInput) this._wakeAt = null; };
    if (previous) {
      s.events.mousePos = previous.events.mousePos;
      previous.sound?.dispose?.();
    }
    this.state = s;
    this._lastTick = s.getTicks();
    this._wakeAt = null;
    return s;
  }

  /** Starts the game from its beginning. */
  start() {
    const s = this.state;
    s.vm.startSend(s.gameObject, s.sel.play);
    this.error = null;
    this._setStatus(EngineStatus.Running);
  }

  /** Starts the game over, as the game's own Restart does. */
  restart() {
    this._createState(1);
    this._emit('restart');
    this.start();
  }

  /** Stops for good and lets go of the audio device and the game's change events. */
  dispose() {
    this.state.live?.dispose();
    this.state.closeFiles?.();
    this.state.sound?.dispose?.();
    this.state.resMan.dispose();
    this._setStatus(EngineStatus.Ended);
  }

  get input() { return this.state.events; }
  get gameId() { return this.state.gameId; }
  get versionName() { return sciVersionName(this.state.sciVersion); }

  // ---- running ----------------------------------------------------------------------------------

  _setClock(millis) {
    const s = this.state;
    if (millis <= s.millis) return;
    s.millis = millis;
    const tick = s.getTicks();
    let n = tick - this._lastTick;
    this._lastTick = tick;
    // After a long stall (a hidden tab) do not replay every missed tick.
    if (n > 30) n = 30;
    for (; n > 0; n--) {
      s.sound?.onTick?.();
      s.gfx?.palette?.palVaryTick?.();
    }
  }

  /**
   * Lets `ms` milliseconds of game time pass, running the game as far as that allows.
   * @returns {string} the status afterwards
   */
  advance(ms) {
    if (this.status !== EngineStatus.Running) return this.status;
    const s = this.state;
    const target = s.millis + ms;
    let budget = this.instructionsPerAdvance;
    try {
      s.live.refresh();
      while (this.status === EngineStatus.Running) {
        if (this._wakeAt !== null) {
          if (this._wakeAt > target) break;
          this._setClock(this._wakeAt);
          this._wakeAt = null;
        }
        const before = s.vm.instructions;
        const result = this.state.vm.run(Math.min(budget, 100000));
        budget -= this.state.vm.instructions - before;
        if (this.state !== s) break;
        this._resolveSnapshotWaiters();
        if (result === RunResult.Yield) {
          const wake = s.vm.wake;
          this._wakeAt = wake.until !== undefined ? wake.until : s.millis + (wake.ms ?? TICK_MS);
          this._wakeOnInput = !!wake.input;
        } else if (result === RunResult.Budget) {
          if (budget <= 0) break;
        } else if (result === RunResult.Break) {
          this._setStatus(EngineStatus.Paused);
          this._emit('break', { reason: s.vm.breakReason });
        } else if (result === RunResult.Done) {
          this._setStatus(EngineStatus.Ended);
        } else if (result === RunResult.Abort) {
          this._handleAbort();
          if (this.state !== s) return this.status;
        }
      }
    } catch (e) {
      this.error = e;
      if (!(e instanceof VmError) && !this.options.quietErrors) this.state.warn(`Interpreter error: ${e.message}`);
      this._setStatus(EngineStatus.Error);
      return this.status;
    }
    if (this.state === s) this._setClock(target);
    return this.status;
  }

  _handleAbort() {
    const s = this.state;
    const kind = s.vm.abort;
    s.vm.abort = null;
    if (kind === 'quit') {
      this._setStatus(EngineStatus.Ended);
    } else if (kind === 'restart') {
      this.restart();
    } else if (kind === 'restore') {
      const snapshot = s.pendingRestore;
      s.pendingRestore = null;
      this._restore(snapshot, { replay: true });
    }
  }

  // ---- video ------------------------------------------------------------------------------------

  /** The picture on the game's monitor: palette indices and the palette. */
  frame() {
    const gfx = this.state.gfx;
    return {
      width: gfx.screen.width,
      height: gfx.screen.height,
      pixels: gfx.screen.displayScreen,
      palette: gfx.palette.getScreenRGB(),
    };
  }

  /** The picture as RGBA bytes (width * height * 4), into `out` if given. */
  frameRGBA(out) {
    const { width, height, pixels, palette } = this.frame();
    const rgba = out ?? new Uint8ClampedArray(width * height * 4);
    for (let i = 0, o = 0; i < width * height; i++, o += 4) {
      const c = pixels[i] * 3;
      rgba[o] = palette[c];
      rgba[o + 1] = palette[c + 1];
      rgba[o + 2] = palette[c + 2];
      rgba[o + 3] = 255;
    }
    return rgba;
  }

  /** A number that changes whenever frame() would give a different picture. */
  get frameVersion() {
    const gfx = this.state.gfx;
    if (gfx.screen.dirty) {
      gfx.screen.dirty = false;
      this._frameCounter = (this._frameCounter ?? 0) + 1;
    }
    return (this._frameCounter ?? 0) * 65536 + (gfx.palette.version ?? 0);
  }

  // ---- save states ------------------------------------------------------------------------------

  /** Whether a save state can be taken right now (not while a kernel call is calling back into scripts). */
  get canSnapshot() { return this.state.vm.canSnapshot; }

  _snapshot({ frames = true } = {}) {
    const s = this.state;
    const vm = s.vm;
    let vmState;
    if (frames && vm.canSnapshot) vmState = vm.saveState();
    else vmState = { ...vmStateWithoutFrames(vm) };
    return {
      format: SNAPSHOT_FORMAT,
      gameId: s.gameId,
      sciVersion: s.sciVersion,
      resumable: !!(frames && vm.canSnapshot),
      millis: s.millis,
      lastWaitTime: s.lastWaitTime,
      gameIsRestarting: s.gameIsRestarting,
      rng: { ...s.rng },
      memorySegment: s.memorySegment.slice(),
      memoryBlocks: [...(s.memoryBlocks ?? [])],
      parserStringAddr: s.parserStringAddr,
      saveDirAddr: s.saveDirAddr,
      gameObject: s.gameObject,
      wakeAt: this._wakeAt,
      timing: {
        throttleTrigger: s.throttleTrigger, throttleLastTime: s.throttleLastTime, eventCounter: s.eventCounter,
        eventThrottleUntil: s.eventThrottleUntil, paletteSetIntensityCounter: s.paletteSetIntensityCounter,
        getTimeCounter: s.getTimeCounter ?? 0,
      },
      heap: s.heap.saveState(),
      scripts: s.scripts.saveState(),
      vm: vmState,
      events: s.events.saveState(),
      gfx: s.gfx?.saveState?.() ?? null,
      sound: s.sound?.saveState?.() ?? null,
      vocabulary: s.vocabulary?.saveState?.() ?? null,
      modules: s.saveModuleStates?.() ?? null,
      live: s.live.saveState(),
    };
  }

  /**
   * A save state: everything needed to continue from this exact moment.
   * @throws when one cannot be taken right now (see canSnapshot); use requestSnapshot() to wait for a moment
   */
  snapshot() {
    if (!this.canSnapshot) throw new Error('The game is inside a kernel call and cannot be captured right now');
    return this._snapshot();
  }

  /** Resolves with a save state at the next moment one can be taken (at once, if possible). */
  requestSnapshot() {
    if (this.canSnapshot) return Promise.resolve(this._snapshot());
    return new Promise((resolve) => { this._snapshotWaiters.push(resolve); });
  }

  _resolveSnapshotWaiters() {
    if (!this._snapshotWaiters.length || !this.canSnapshot) return;
    const state = this._snapshot();
    for (const resolve of this._snapshotWaiters.splice(0)) resolve(state);
  }

  /** Continues from a save state made by snapshot(). */
  loadSnapshot(snapshot) {
    this._restore(snapshot, { replay: !snapshot.resumable });
  }

  _restore(snapshot, { replay }) {
    if (snapshot.format !== SNAPSHOT_FORMAT) throw new Error('This save state was made by a different version of the interpreter');
    const s = this.state;
    if (snapshot.gameId !== s.gameId || snapshot.sciVersion !== s.sciVersion) throw new Error('This save state belongs to a different game');
    s.heap.loadState(snapshot.heap);
    s.scripts.loadState(snapshot.scripts);
    s.vm.loadState(snapshot.vm);
    s.gameObject = snapshot.gameObject;
    s.parserStringAddr = snapshot.parserStringAddr;
    s.saveDirAddr = snapshot.saveDirAddr;
    s.rng = { ...snapshot.rng };
    s.memorySegment = snapshot.memorySegment.slice();
    s.memoryBlocks = new Set(snapshot.memoryBlocks ?? []);
    s.events.loadState(snapshot.events);
    if (snapshot.gfx) s.gfx?.loadState?.(snapshot.gfx);
    if (snapshot.sound) s.sound?.loadState?.(snapshot.sound);
    if (snapshot.vocabulary) s.vocabulary?.loadState?.(snapshot.vocabulary);
    if (snapshot.modules) s.loadModuleStates?.(snapshot.modules);
    s.live.loadState(snapshot.live);
    s.eventCounter = 0;
    s.eventThrottleUntil = 0;
    s.throttleTrigger = false;
    this.error = null;
    if (replay) {
      // The way a game's own Restore works: the saved script stack is dropped and the game redraws itself.
      s.lastWaitTime = s.throttleLastTime = s.millis;
      s.gameIsRestarting = 2;
      s.vm.frames = [];
      s.vm.sp = s.vm.stackBase - 2;
      s.vm.restArgs = 0;
      this._wakeAt = null;
      s.vm.startSend(s.gameObject, s.sel.replay);
    } else {
      // Exact continuation: game time jumps back to the moment of the snapshot.
      s.millis = snapshot.millis;
      s.lastWaitTime = snapshot.lastWaitTime;
      s.throttleLastTime = s.millis;
      if (snapshot.timing) Object.assign(s, snapshot.timing);
      s.gameIsRestarting = snapshot.gameIsRestarting;
      this._lastTick = s.getTicks();
      this._wakeAt = snapshot.wakeAt;
    }
    for (const script of s.scripts.scripts.values()) this._applyBreakpoints(script);
    s.vm.updateDebugging();
    if (s.gfx?.screen) s.gfx.screen.dirty = true;
    if (this.status !== EngineStatus.Paused) this._setStatus(EngineStatus.Running);
  }

  // ---- debugger ---------------------------------------------------------------------------------

  /** Stops the game before its next instruction. */
  pause() {
    if (this.status !== EngineStatus.Running) return;
    const vm = this.state.vm;
    if (this._wakeAt !== null || !vm.active) {
      // Idle between instructions already (waiting for time or input).
      vm.breakReason = 'pause';
      this._setStatus(EngineStatus.Paused);
      this._emit('break', { reason: 'pause' });
      return;
    }
    vm.pauseRequested = true;
    vm.updateDebugging();
  }

  /** Continues after a pause, a breakpoint or a step. */
  resume() {
    if (this.status !== EngineStatus.Paused) return;
    const vm = this.state.vm;
    vm.stepMode = StepMode.None;
    vm._skipBreak = true;
    vm.updateDebugging();
    this._setStatus(EngineStatus.Running);
  }

  /**
   * Runs one step and stops again.
   * @param {'into'|'over'|'out'} mode one instruction; one instruction, running calls to their end; until the
   *   current method or procedure returns
   */
  step(mode = 'into') {
    if (this.status !== EngineStatus.Paused) return;
    const vm = this.state.vm;
    vm.stepMode = mode === 'over' ? StepMode.Over : mode === 'out' ? StepMode.Out : StepMode.Into;
    vm.stepDepth = vm.frames.length;
    vm._skipBreak = true;
    vm.updateDebugging();
    this._wakeAt = null;
    this._setStatus(EngineStatus.Running);
    // A step is carried out at once, without game time passing.
    this.advance(0);
  }

  /** Sets or clears a breakpoint at a byte offset of a script resource. */
  setBreakpoint(scriptNumber, offset, on = true) {
    const key = `${scriptNumber}:${offset}`;
    if (on) this.breakpoints.add(key);
    else this.breakpoints.delete(key);
    const script = this.state.scripts.scripts.get(scriptNumber);
    if (script) {
      this._clearBreakpoints(script);
      this._applyBreakpoints(script);
    }
    this.state.vm.updateDebugging();
  }

  clearBreakpoints() {
    this.breakpoints.clear();
    const s = this.state;
    for (const script of s.scripts.scripts.values()) this._clearBreakpoints(script);
    s.vm.heapBreakpoints = null;
    s.vm.updateDebugging();
  }

  /** Stop when a kernel function is called (by name), or when a method with a selector name is entered. */
  setKernelBreak(name, on = true) {
    const vm = this.state.vm;
    const set = vm.kernelBreaks ?? new Set();
    if (on) set.add(name); else set.delete(name);
    vm.kernelBreaks = set.size ? set : null;
    vm.updateDebugging();
  }

  setSelectorBreak(name, on = true) {
    const s = this.state;
    const selector = s.sel[name];
    if (selector < 0) throw new Error(`The game has no selector named "${name}"`);
    const set = s.vm.selectorBreaks ?? new Set();
    if (on) set.add(selector); else set.delete(selector);
    s.vm.selectorBreaks = set.size ? set : null;
    s.vm.updateDebugging();
  }

  _applyBreakpoints(script) {
    if (!this.breakpoints.size) return;
    const vm = this.state?.vm;
    if (!vm) return;
    const prefix = `${script.number}:`;
    for (const key of this.breakpoints) {
      if (!key.startsWith(prefix)) continue;
      const offset = Number(key.slice(prefix.length));
      if (script.code === this.state.heap.bytes) {
        if (!vm.heapBreakpoints) vm.heapBreakpoints = new Uint8Array(0x10000);
        vm.heapBreakpoints[(script.base + offset) & 0xffff] = 1;
      } else {
        if (!script.breakpoints) script.breakpoints = new Uint8Array(script.code.length);
        if (offset < script.breakpoints.length) script.breakpoints[offset] = 1;
      }
    }
    vm.updateDebugging();
  }

  _clearBreakpoints(script) {
    const vm = this.state?.vm;
    if (!vm) return;
    if (script.code === this.state.heap.bytes) vm.heapBreakpoints?.fill(0, script.base, script.base + script.size);
    else script.breakpoints = null;
  }
}

function vmStateWithoutFrames(vm) {
  return {
    acc: vm.acc, prev: vm.prev, sp: vm.stackBase - 2, pc: 0, code: -1, object: 0,
    globalVar: vm.globalVar, localVar: 0, tempVar: 0, parmVar: 0, restArgs: 0, stackBase: vm.stackBase, frames: [],
  };
}

export { SciVersion };
