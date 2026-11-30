// Which engine is running the open game right now.
//
// The game player sets it; the resource editors read it to show their unsaved edits in the running game
// ("overrides", see src/lib/engine/live.js), and the script tools to say when a compiled script takes
// effect. This module knows nothing about the player component or the engine's code, so editors can
// import it without loading either.

/** @type {import('../lib/engine/engine.js').Engine|null} */
let engine = null;
let livePreview = true;
/** @type {(() => void)|null} */
let restartHandler = null;
const listeners = new Set();

function notify() {
  for (const fn of [...listeners]) fn();
}

export const runningGame = {
  /** The engine that is running (or paused, or stopped by an error), or null. */
  get engine() { return engine; },

  /** The engine if it runs this `Game` object, else null. */
  engineFor(game) { return engine && engine.game === game ? engine : null; },

  /**
   * Called by the player when a game starts or stops.
   * @param {import('../lib/engine/engine.js').Engine|null} next
   * @param {(() => void)|null} [restart] starts the game over (for "Restart" offers outside the player)
   */
  set(next, restart = null) {
    if (engine === next && restartHandler === restart) return;
    engine = next;
    restartHandler = next ? restart : null;
    notify();
  },

  /** Whether editors show their unsaved edits in the running game. */
  get livePreview() { return livePreview; },
  set livePreview(value) {
    if (livePreview === Boolean(value)) return;
    livePreview = Boolean(value);
    notify();
  },

  /** Starts the running game over. @returns {boolean} false when no game runs */
  restart() {
    if (!engine || !restartHandler) return false;
    restartHandler();
    return true;
  },

  /**
   * Has the running game use `bytes` for a resource (an editor's unsaved state), or stop doing so.
   * @param {object} game the Game the editor works on
   * @param {Uint8Array|null} bytes null removes the override
   */
  setOverride(game, type, number, bytes) {
    // After a restart the engine has a new state but keeps its resources: always go through `state`.
    this.engineFor(game)?.state.resMan.setOverride(type, number, bytes);
  },

  /**
   * @param {() => void} fn called when a game starts or stops and when live preview is switched
   * @returns {() => void} unsubscribe
   */
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};
