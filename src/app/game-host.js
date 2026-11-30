// Runs a game for the player and the debugger: everything the interpreter (src/lib/engine/) leaves to its
// host. It owns the Engine and its Debugger, real time (the animation-frame loop), the audio device, what
// playing leaves behind in the browser (the files the game writes, save states, breakpoints) and the drawing
// of the game's screen with its mouse cursor. The components (sc-game-player, sc-game-debugger) are the
// controls on top of this.
//
//   const host = new GameHost();
//   await host.start(game, gameId);       // from a click: the audio device needs a user gesture
//   host.setActive(true);                 // the screen is visible: let time pass
//   host.onFrame = () => presenter.draw(host.engine);
//
// Events (plain Event objects; read the state from the host): 'status' (started, stopped, or the engine's
// status changed), 'break' (detail: { reason }), 'restart' (the game started over: `engine.state` is a new
// object), 'breakpoints', 'log', 'files' (the game wrote or removed a file).

import { Engine, EngineStatus } from '../lib/engine/engine.js';
import { Debugger } from '../lib/engine/debugger.js';
import { AudioOutput } from '../lib/engine/sound/output.js';
import { encodeSnapshot, decodeSnapshot } from '../lib/engine/snapshot-codec.js';
import * as store from './store.js';
import { runningGame } from './running-game.js';

export { EngineStatus };

/** Music devices a game can be started with: [id, label]. */
export const MUSIC_DEVICES = [
  ['adlib', 'AdLib / Sound Blaster (FM)'],
  ['pcjr', 'PCjr / Tandy (3 voices)'],
  ['pcspeaker', 'PC speaker'],
  ['none', 'No music'],
];

export const SPEEDS = [0.5, 1, 2, 4];

/** The longest stretch of real time one animation frame may stand for (a stalled tab must not fast-forward). */
const MAX_STEP_MS = 100;
const MAX_LOG = 500;
const SNAPSHOT_TIMEOUT_MS = 3000;

const hex4 = (n) => n.toString(16).padStart(4, '0');

/**
 * The number of the room the game is in. Read from the room object itself (global 2, in Sierra's class
 * system and in SCI Studio's alike): the "new room" global that `state.currentRoomNumber()` reads is at
 * another index in games built on the SCI0 template.
 * @param {Engine} engine
 */
export function currentRoom(engine) {
  const s = engine.state;
  try {
    const room = s.global(2);
    if (room && s.scripts.isObject(room) && s.sel.number >= 0) return s.readSelector(room, s.sel.number);
  } catch {
    // Before the first room exists: fall through.
  }
  return s.currentRoomNumber();
}

export class GameHost extends EventTarget {
  constructor() {
    super();
    /** @type {Engine|null} */
    this.engine = null;
    /** @type {Debugger|null} the inspection API for `engine` */
    this.debugger = null;
    /** The Game the engine was started with, and the id its browser records are kept under. */
    this.game = null;
    this.gameId = null;
    /** Music device for the next start. */
    this.driver = 'adlib';
    this.speed = 1;
    this.volume = 1;
    this.muted = false;
    /** Called after every animation frame while the game is shown. */
    this.onFrame = null;
    /**
     * Breakpoints of the game, kept between runs:
     * { kind: 'code', script, offset, label, method?: { object, selector }, missing?: boolean }
     * | { kind: 'kernel', name } | { kind: 'selector', name }
     */
    this.breakpoints = [];
    /** @type {{time: number, level: string, text: string}[]} warnings of the engine and what the debugger did */
    this.log = [];
    /** Why the game stopped, when it did with an error: { message, where }. */
    this.errorInfo = null;
    /** Why the game is paused: 'breakpoint' | 'kernel' | 'selector' | 'step' | 'pause' | null. */
    this.breakReason = null;
    /** Files the game wrote (name -> bytes), as stored in the browser. */
    this.savedFiles = new Map();
    this.audioContext = null;
    this.analyser = null;
    this.output = null;
    this._active = false;
    this._holds = 0;
    this._raf = 0;
    this._last = 0;
    this._loadedFor = null;
    this._starting = 0;
    this._unsubscribe = [];
    this._tick = this._tick.bind(this);
    this._onVisibility = () => this._schedule();
    document.addEventListener('visibilitychange', this._onVisibility);
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  /** The engine's status, or null when no game is started. */
  get status() { return this.engine?.status ?? null; }

  // ---- starting and stopping --------------------------------------------------------------------

  /**
   * Starts `game` from its beginning (stopping the one that runs). Call from a user gesture the first time,
   * so the audio device may open.
   * @param {import('../lib/core/game.js').Game} game
   * @param {string} gameId the id the game's records are stored under
   */
  async start(game, gameId) {
    this.stop();
    const attempt = ++this._starting;
    this._openAudio();
    if (this._loadedFor !== gameId) {
      // What earlier sessions left: the game's own files (saved games) and the breakpoints.
      const [files, breakpoints] = await Promise.all([
        store.listPlayRecords(gameId, 'file').catch(() => new Map()),
        store.getPlayRecord(gameId, 'meta', 'breakpoints', []),
      ]);
      if (attempt !== this._starting) return;
      this.savedFiles = files;
      this.breakpoints = Array.isArray(breakpoints) ? breakpoints : [];
      this.log = [];
      this._loadedFor = gameId;
    }
    this.game = game;
    this.gameId = gameId;
    this.errorInfo = null;
    this.breakReason = null;

    if (this.audioContext) {
      this.output = new AudioOutput(this.audioContext, { destination: this.analyser });
      this.output.setMasterVolume(this.volume);
      this.output.setMuted(this.muted);
    }
    const engine = new Engine(game, {
      savedFiles: this.savedFiles,
      onFileChange: (name, bytes) => this._onFileChange(gameId, name, bytes),
      audio: { driver: this.driver, output: this.output },
      startDate: new Date(),
    });
    this.engine = engine;
    this.debugger = new Debugger(engine);
    this._unsubscribe = [
      engine.on('status', (status) => this._onStatus(status)),
      engine.on('break', (detail) => this._onBreak(detail)),
      engine.on('warn', (message) => this.report(message, 'warning')),
      engine.on('restart', () => {
        // The game started over by itself: kernel and selector breaks live in the state that was replaced.
        this._applyNamedBreaks();
        this._emit('restart');
      }),
    ];
    try {
      this._applyBreakpoints();
      engine.start();
    } catch (e) {
      this.stop();
      throw e;
    }
    runningGame.set(engine, () => { this.restart(); });
    this._emit('breakpoints');
    this._emit('status');
    this._schedule();
  }

  /** Starts the running game over from its beginning (a fresh interpreter, with the chosen music device). */
  restart() {
    if (!this.game) return Promise.resolve();
    return this.start(this.game, this.gameId);
  }

  /** Stops the game and lets go of it. */
  stop() {
    this._starting++;
    const engine = this.engine;
    if (!engine) return;
    for (const off of this._unsubscribe) off();
    this._unsubscribe = [];
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this.engine = null;
    runningGame.set(null);
    try {
      this.debugger?.dispose();
      engine.dispose();
    } catch {
      // A game that died half-way may not shut down cleanly; it is gone either way.
    }
    this.debugger = null;
    this.output?.dispose();
    this.output = null;
    this.errorInfo = null;
    this.breakReason = null;
    this._emit('status');
  }

  /** Stops the game and releases the audio device and the listeners (the player was removed). */
  dispose() {
    this.stop();
    document.removeEventListener('visibilitychange', this._onVisibility);
    this.audioContext?.close?.().catch(() => {});
    this.audioContext = null;
  }

  // ---- real time ----------------------------------------------------------------------------------

  /** Whether the game is shown: time passes only then. */
  setActive(active) {
    this._active = Boolean(active);
    this._schedule();
  }

  get active() { return this._active; }

  /** Stops time while a dialog of the app is open; pair with release(). */
  hold() {
    this._holds++;
    this._schedule();
  }

  release() {
    this._holds = Math.max(0, this._holds - 1);
    this._schedule();
  }

  _shouldRun() {
    return Boolean(this.engine) && this._active && this._holds === 0 && !document.hidden;
  }

  _schedule() {
    if (!this._shouldRun()) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      return;
    }
    if (this._raf) return;
    this._last = performance.now();
    this._raf = requestAnimationFrame(this._tick);
  }

  _tick(now) {
    this._raf = 0;
    if (!this._shouldRun()) return;
    const elapsed = Math.min(Math.max(now - this._last, 0), MAX_STEP_MS);
    this._last = now;
    const engine = this.engine;
    if (engine.status === EngineStatus.Running) engine.advance(elapsed * this.speed);
    this.onFrame?.();
    if (this._shouldRun() && !this._raf) this._raf = requestAnimationFrame(this._tick);
  }

  // ---- debugger controls ----------------------------------------------------------------------

  pause() { this.engine?.pause(); }

  resume() {
    this.breakReason = null;
    this.engine?.resume();
  }

  /** @param {'into'|'over'|'out'} mode */
  step(mode) {
    this.engine?.step(mode);
  }

  _onStatus(status) {
    const engine = this.engine;
    if (status === EngineStatus.Error) {
      let where = '';
      try {
        where = this.debugger.where();
      } catch {
        where = '';
      }
      this.errorInfo = { message: engine.error?.message ?? 'The interpreter stopped with an unknown error.', where };
      this.report(`The game stopped with an error: ${this.errorInfo.message}${where ? `\n  at ${where}` : ''}`, 'error');
    } else {
      this.errorInfo = null;
    }
    if (status !== EngineStatus.Paused) this.breakReason = null;
    this._emit('status');
  }

  _onBreak({ reason }) {
    this.breakReason = reason ?? 'pause';
    if (reason && reason !== 'pause' && reason !== 'step') {
      let top = null;
      try {
        top = this.debugger.stack()[0];
      } catch {
        top = null;
      }
      this.report(`Stopped (${reason}) in ${top?.title ?? 'the interpreter'}.`, 'info');
    }
    this._emit('break', { reason: this.breakReason });
  }

  /** Adds a line to the log shown in the debugger. */
  report(text, level = 'info') {
    this.log.push({ time: Date.now(), level, text });
    if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG);
    this._emit('log');
  }

  clearLog() {
    this.log = [];
    this._emit('log');
  }

  // ---- breakpoints --------------------------------------------------------------------------------

  _saveBreakpoints() {
    if (this.gameId) store.putPlayRecord(this.gameId, 'meta', 'breakpoints', this.breakpoints).catch(() => {});
    this._emit('breakpoints');
  }

  /** Finds a method breakpoint again by its names: recompiling a script moves its code. */
  _resolve(bp) {
    if (bp.kind !== 'code' || !bp.method) return true;
    const dbg = this.debugger;
    const isIt = (f) => f.kind === 'method' && f.begin === bp.offset && f.objectName === bp.method.object && f.selectorName === bp.method.selector;
    try {
      if (dbg.functions(bp.script).some(isIt)) return true;
      const found = dbg.findMethod(bp.method.object, bp.method.selector);
      if (!found) return false;
      bp.script = found.script;
      bp.offset = found.offset;
      return true;
    } catch {
      return false;
    }
  }

  _applyBreakpoints() {
    const engine = this.engine;
    for (const bp of this.breakpoints) {
      if (bp.kind !== 'code') continue;
      bp.missing = !this._resolve(bp);
      if (!bp.missing) engine.setBreakpoint(bp.script, bp.offset, true);
    }
    this._applyNamedBreaks();
  }

  _applyNamedBreaks() {
    const engine = this.engine;
    for (const bp of this.breakpoints) {
      try {
        if (bp.kind === 'kernel') engine.setKernelBreak(bp.name, true);
        else if (bp.kind === 'selector') engine.setSelectorBreak(bp.name, true);
        if (bp.kind !== 'code') bp.missing = false;
      } catch {
        bp.missing = true;
      }
    }
  }

  _requireEngine() {
    if (!this.engine) throw new Error('Start the game first.');
    return this.engine;
  }

  /** Whether a code breakpoint is set at an offset of a script. */
  hasBreakpoint(script, offset) {
    return this.breakpoints.some((bp) => bp.kind === 'code' && bp.script === script && bp.offset === offset && !bp.missing);
  }

  /**
   * Sets or removes the breakpoint at an instruction.
   * @returns {boolean} whether there is one now
   */
  toggleBreakpoint(script, offset) {
    const engine = this._requireEngine();
    const index = this.breakpoints.findIndex((bp) => bp.kind === 'code' && bp.script === script && bp.offset === offset);
    if (index >= 0) {
      this.breakpoints.splice(index, 1);
      engine.setBreakpoint(script, offset, false);
      this._saveBreakpoints();
      return false;
    }
    const fn = this.debugger.functions(script).find((f) => offset >= f.begin && offset < f.end) ?? null;
    const bp = { kind: 'code', script, offset, label: `script ${script} @${hex4(offset)}` };
    if (fn) {
      bp.label = offset === fn.begin ? fn.name : `${fn.name} @${hex4(offset)}`;
      if (fn.kind === 'method' && offset === fn.begin) bp.method = { object: fn.objectName, selector: fn.selectorName };
    }
    this.breakpoints.push(bp);
    engine.setBreakpoint(script, offset, true);
    this._saveBreakpoints();
    return true;
  }

  /**
   * Adds a breakpoint at the start of a method, by name.
   * @param {string} text "Object::method" (also "Object.method" or "Object method")
   */
  addMethodBreakpoint(text) {
    this._requireEngine();
    const match = /^\s*([^\s:.]+)\s*(?:::|\.|\s)\s*([^\s:.]+)\s*$/.exec(text);
    if (!match) throw new Error('Write it as Object::method, for example Rm::init.');
    const [, object, selector] = match;
    const found = this.debugger.findMethod(object, selector);
    if (!found) throw new Error(`No object or class named "${object}" has its own method "${selector}". Names are case-sensitive, and a method an object inherits belongs to its class.`);
    if (!this.hasBreakpoint(found.script, found.offset)) this.toggleBreakpoint(found.script, found.offset);
  }

  /** Stops when the game calls a kernel function ("Animate", "DrawPic"…). */
  addKernelBreakpoint(name) {
    const engine = this._requireEngine();
    const wanted = name.trim().replace(/^k(?=[A-Z])/, '');
    const known = engine.state.kernelNames ?? [];
    const exact = known.find((k) => k === wanted) ?? known.find((k) => k.toLowerCase() === wanted.toLowerCase());
    if (!exact) throw new Error(`This interpreter version has no kernel function named "${name.trim()}".`);
    if (this.breakpoints.some((bp) => bp.kind === 'kernel' && bp.name === exact)) return;
    engine.setKernelBreak(exact, true);
    this.breakpoints.push({ kind: 'kernel', name: exact });
    this._saveBreakpoints();
  }

  /** Stops when any object's method with this selector name is entered ("init", "changeState"…). */
  addSelectorBreakpoint(name) {
    const engine = this._requireEngine();
    const selector = name.trim();
    if (!selector) throw new Error('Enter a selector name.');
    if (this.breakpoints.some((bp) => bp.kind === 'selector' && bp.name === selector)) return;
    if (!(engine.state.sel[selector] >= 0)) throw new Error(`The game has no selector named "${selector}".`);
    engine.setSelectorBreak(selector, true);
    this.breakpoints.push({ kind: 'selector', name: selector });
    this._saveBreakpoints();
  }

  removeBreakpoint(bp) {
    const index = this.breakpoints.indexOf(bp);
    if (index < 0) return;
    this.breakpoints.splice(index, 1);
    const engine = this.engine;
    if (engine) {
      try {
        if (bp.kind === 'code') engine.setBreakpoint(bp.script, bp.offset, false);
        else if (bp.kind === 'kernel') engine.setKernelBreak(bp.name, false);
        else engine.setSelectorBreak(bp.name, false);
      } catch {
        // It was never set in this run (a name the game does not have).
      }
    }
    this._saveBreakpoints();
  }

  clearBreakpoints() {
    for (const bp of [...this.breakpoints]) this.removeBreakpoint(bp);
  }

  // ---- the files the game writes ----------------------------------------------------------------

  _onFileChange(gameId, name, bytes) {
    // The next start reads this map again (the engine copies it), so keep it current.
    if (bytes) this.savedFiles.set(name, bytes);
    else this.savedFiles.delete(name);
    store.putPlayRecord(gameId, 'file', name, bytes).catch((e) => {
      this.report(`Could not keep the game's file ${name} in the browser: ${e.message}`, 'error');
    });
    this._emit('files');
  }

  // ---- save states --------------------------------------------------------------------------------

  /** The screen as a PNG data URL (without the mouse cursor). */
  screenshot() {
    const engine = this._requireEngine();
    const { width, height } = engine.frame();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').putImageData(new ImageData(engine.frameRGBA(), width, height), 0, 0);
    return canvas.toDataURL('image/png');
  }

  /**
   * Captures the game at this moment (or the next moment it can be captured).
   * @returns {Promise<{bytes: Uint8Array, thumbnail: string, room: number, time: number}>}
   */
  async captureState() {
    const engine = this._requireEngine();
    if (engine.status === EngineStatus.Error || engine.status === EngineStatus.Ended) throw new Error('The game is not running any more: there is nothing to capture.');
    if (!engine.canSnapshot && (engine.status !== EngineStatus.Running || !this._shouldRun())) {
      throw new Error('The game is stopped in the middle of a kernel call, where its state cannot be captured. Resume it and save again.');
    }
    let timer = 0;
    const snapshot = await Promise.race([
      engine.requestSnapshot(),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('The game did not reach a moment where its state can be captured. Try again.')), SNAPSHOT_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (this.engine !== engine) throw new Error('The game was stopped.');
    return { bytes: encodeSnapshot(snapshot), thumbnail: this.screenshot(), room: currentRoom(engine), time: Date.now() };
  }

  /** Stores a captured state in a named slot of this game (replacing a slot of that name). */
  async storeState(name, captured) {
    const { bytes, ...meta } = captured;
    await store.putPlayRecord(this.gameId, 'statedata', name, bytes);
    await store.putPlayRecord(this.gameId, 'state', name, { ...meta, name, size: bytes.length });
  }

  /** @returns {Promise<{name: string, time: number, room: number, thumbnail: string, size: number}[]>} newest first */
  async listStates(gameId = this.gameId) {
    if (!gameId) return [];
    const records = await store.listPlayRecords(gameId, 'state');
    return [...records.values()].sort((a, b) => b.time - a.time);
  }

  async deleteState(name, gameId = this.gameId) {
    await store.putPlayRecord(gameId, 'state', name, null);
    await store.putPlayRecord(gameId, 'statedata', name, null);
  }

  /** Continues the running game from a stored state. */
  async loadState(name) {
    const engine = this._requireEngine();
    const bytes = await store.getPlayRecord(this.gameId, 'statedata', name, null);
    if (!bytes) throw new Error(`The save state "${name}" is no longer in this browser's storage.`);
    if (this.engine !== engine) return;
    engine.loadSnapshot(decodeSnapshot(bytes));
    this._last = performance.now();
    this.report(`Loaded the save state "${name}".`);
    this._emit('status');
  }

  // ---- sound --------------------------------------------------------------------------------------

  _openAudio() {
    if (this.audioContext) {
      if (this.audioContext.state !== 'running') this.audioContext.resume?.().catch(() => {});
      return;
    }
    const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Context) return;
    try {
      this.audioContext = new Context({ latencyHint: 'interactive' });
      // Everything the game plays passes through here, so the level can be measured (see peakLevel()).
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.connect(this.audioContext.destination);
    } catch {
      this.audioContext = null;
      this.analyser = null;
    }
  }

  /** Browsers keep the audio device closed until the user has interacted: call from input handlers. */
  resumeAudio() {
    if (this.audioContext && this.audioContext.state === 'suspended') this.audioContext.resume().catch(() => {});
  }

  /** @param {number} volume 0..1 */
  setVolume(volume) {
    this.volume = Math.max(0, Math.min(1, Number(volume) || 0));
    this.output?.setMasterVolume(this.volume);
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.output?.setMuted(this.muted);
  }

  /** The loudest sample (0..1) in the last few milliseconds of what the game plays, after volume and mute. */
  peakLevel() {
    if (!this.analyser) return 0;
    const data = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(data);
    let peak = 0;
    for (const v of data) peak = Math.max(peak, Math.abs(v));
    return peak;
  }
}

/**
 * Draws the engine's picture into a canvas at 1:1, with the game's own mouse cursor on top and the screen
 * shake applied. Only redraws when something changed.
 */
export class ScreenPresenter {
  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this._key = '';
    this._state = null;
    this._frameVersion = -1;
    this._base = null;
    this._image = null;
  }

  /** Forgets what was drawn (the next draw() paints again). */
  invalidate() {
    this._key = '';
    this._state = null;
  }

  /**
   * @param {Engine} engine
   * @param {{cursor?: boolean}} [options] cursor: draw the game's mouse cursor
   * @returns {boolean} whether the canvas was repainted
   */
  draw(engine, { cursor: withCursor = true } = {}) {
    const state = engine.state;
    const { screen, cursor } = state.gfx;
    const version = engine.frameVersion;
    const { width, height } = screen;
    const pos = state.events.mousePos;
    const showCursor = withCursor && cursor.isVisible() && Boolean(cursor.getCursorImage());
    const key = `${version}/${showCursor ? `${cursor.version}@${pos.x},${pos.y}` : '-'}/${screen.shakeXOffset},${screen.shakeYOffset}`;
    if (state === this._state && key === this._key) return false;

    if (this.canvas.width !== width || this.canvas.height !== height || !this._image) {
      this.canvas.width = width;
      this.canvas.height = height;
      this._image = this.context.createImageData(width, height);
      this._base = new Uint8ClampedArray(width * height * 4);
      this._frameVersion = -1;
    }
    if (state !== this._state || version !== this._frameVersion) {
      engine.frameRGBA(this._base);
      this._frameVersion = version;
    }
    this._state = state;
    this._key = key;

    const out = this._image.data;
    out.set(this._base);
    if (showCursor) {
      const image = cursor.getCursorImage();
      const { palette } = engine.frame();
      const left = pos.x - image.hotspotX;
      const top = pos.y - image.hotspotY;
      for (let y = 0; y < image.height; y++) {
        const sy = top + y;
        if (sy < 0 || sy >= height) continue;
        for (let x = 0; x < image.width; x++) {
          const sx = left + x;
          if (sx < 0 || sx >= width) continue;
          const p = image.pixels[y * image.width + x];
          if (p === image.transparent) continue;
          const o = (sy * width + sx) * 4;
          out[o] = palette[p * 3];
          out[o + 1] = palette[p * 3 + 1];
          out[o + 2] = palette[p * 3 + 2];
        }
      }
    }
    const dx = screen.shakeXOffset | 0;
    const dy = screen.shakeYOffset | 0;
    if (dx || dy) {
      this.context.fillStyle = '#000';
      this.context.fillRect(0, 0, width, height);
    }
    this.context.putImageData(this._image, dx, dy);
    return true;
  }
}
