// The running game's view of its resources.
//
// Resources are read from the open Game (core/game.js) every time they are asked for, so an edit saved in a
// resource editor is what the game gets next. On top of that sit "overrides": bytes an editor supplies for a
// resource it is still editing, so the running game follows the editor before anything is saved. Listeners
// (the graphics caches, the picture on screen) are told which resource changed.

import { ResourceType } from '../core/resource-types.js';
import { ViewFormat, PicFormat } from '../core/version.js';

export class EngineResources {
  /** @param {import('../core/game.js').Game} game */
  constructor(game) {
    this.game = game;
    this.version = game.version;
    /** @type {Map<string, Uint8Array>} "type:number" -> bytes supplied by an editor */
    this._overrides = new Map();
    this._listeners = new Set();
    this._onGameChange = (event) => {
      const d = event.detail ?? {};
      if (typeof d.type === 'number' && typeof d.number === 'number') this._notify(d.type, d.number);
      else this._notify(-1, -1);
    };
    game.addEventListener?.('change', this._onGameChange);
  }

  /** Stops following the game (call when the engine is thrown away). */
  dispose() {
    this.game.removeEventListener?.('change', this._onGameChange);
    this._listeners.clear();
  }

  get isVGA() { return this.version.ViewFormat !== ViewFormat.EGA || this.version.PicFormat !== PicFormat.EGA; }

  /** 'ega' | 'vga' | 'vga11' (ScummVM's ViewType). */
  get viewType() {
    switch (this.version.ViewFormat) {
      case ViewFormat.EGA: return 'ega';
      case ViewFormat.VGA1: return 'vga';
      default: return 'vga11';
    }
  }

  /**
   * Decompressed data of a resource.
   * @returns {Uint8Array|null}
   */
  find(type, number) {
    const override = this._overrides.get(`${type}:${number}`);
    if (override) return override;
    const blob = this.game.get(type, number);
    if (!blob) return null;
    try {
      return blob.data;
    } catch {
      return null;
    }
  }

  has(type, number) { return this._overrides.has(`${type}:${number}`) || this.game.has(type, number); }

  /** Numbers of every resource of a type, ascending. */
  list(type) {
    const numbers = new Set(this.game.list(type).map((r) => r.number));
    for (const key of this._overrides.keys()) {
      const [t, n] = key.split(':').map(Number);
      if (t === type) numbers.add(n);
    }
    return [...numbers].sort((a, b) => a - b);
  }

  /**
   * Makes the game use `bytes` for a resource from now on (an editor's unsaved state), or stop doing so.
   * @param {Uint8Array|null} bytes null removes the override
   */
  setOverride(type, number, bytes) {
    const key = `${type}:${number}`;
    if (bytes) this._overrides.set(key, bytes);
    else if (!this._overrides.delete(key)) return;
    this._notify(type, number);
  }

  clearOverrides() {
    const keys = [...this._overrides.keys()];
    this._overrides.clear();
    for (const key of keys) {
      const [t, n] = key.split(':').map(Number);
      this._notify(t, n);
    }
  }

  /**
   * @param {(change: {type:number, number:number}) => void} fn called when a resource changed while the game
   *   runs; type -1 means "anything may have changed"
   * @returns {() => void} unsubscribe
   */
  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _notify(type, number) {
    for (const fn of [...this._listeners]) fn({ type, number });
  }
}

export { ResourceType };
