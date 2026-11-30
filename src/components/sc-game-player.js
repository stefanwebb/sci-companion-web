// The game player: runs the open game with the built-in interpreter (src/lib/engine/) in a panel beside
// the editors. A toolbar (start, pause, stop, speed, save states, sound, debugger, settings, full screen),
// the game's screen, the debugger when it is switched on, and a status line.
//
// The screen takes the keyboard while it has focus and gives every key the game has a use for to the game;
// Ctrl+Alt+G (never a game key) moves the focus back to the toolbar. Pointer events over the screen are the
// game's mouse.
//
// The shell (sc-app.js) creates one player and shows or hides it; `run()` is its "Run" command. The engine
// itself, the frame loop, audio and storage are in src/app/game-host.js.

import { h, icon, button, fill } from '../app/dom.js';
import { showDialog, formDialog, toast } from '../app/dialogs.js';
import { workspace } from '../app/workspace.js';
import { runningGame } from '../app/running-game.js';
import { createSplitter } from '../app/splitter.js';
import { GameHost, ScreenPresenter, EngineStatus, MUSIC_DEVICES, SPEEDS, currentRoom } from '../app/game-host.js';

const SETTINGS_KEY = 'sci-player';
const defaults = {
  aspect: true, integer: true, speed: 1, muted: false, volume: 1, driver: 'adlib', livePreview: true,
  debuggerOpen: false, debuggerHeight: 320, debuggerWidth: 700,
};
/** The player is this wide before the debugger moves from under the screen to beside it. */
const BESIDE_WIDTH = 1040;
/** SCI's 320x200 screen filled a 4:3 monitor: its pixels were 1.2 times as tall as wide. */
const PIXEL_ASPECT = 1.2;
const STATUS_INTERVAL_MS = 250;

const stateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const statusNames = { idle: 'Starting', running: 'Running', paused: 'Paused', ended: 'Ended', error: 'Error' };
const breakReasons = { breakpoint: 'at a breakpoint', kernel: 'at a kernel call', selector: 'at a method', step: 'after a step' };

function loadSettings() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') };
  } catch {
    return { ...defaults };
  }
}

/**
 * What the game is told about a key press. With Alt held, browsers (macOS above all) report the character
 * the combination types ("å"), where the game expects the key itself (Alt+A).
 */
function gameKey(event) {
  let key = event.key;
  if (event.altKey && /^Key[A-Z]$/.test(event.code)) key = event.code.slice(3).toLowerCase();
  else if (event.altKey && /^Digit\d$/.test(event.code)) key = event.code.slice(5);
  return { key, code: event.code, altKey: event.altKey, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey };
}

const isLeaveKey = (event) => event.ctrlKey && event.altKey && event.code === 'KeyG';

export class GamePlayer extends HTMLElement {
  constructor() {
    super();
    this.host = new GameHost();
    this.settings = loadSettings();
    this._built = false;
    this._shown = false;
    this._statusAt = 0;
  }

  connectedCallback() {
    if (this._built) return;
    this._built = true;
    this.classList.add('game-player');
    const host = this.host;
    host.driver = this.settings.driver;
    host.speed = this.settings.speed;
    host.volume = this.settings.volume;
    host.muted = this.settings.muted;
    runningGame.livePreview = this.settings.livePreview;
    this.build();
    host.addEventListener('status', () => this.onStatus());
    host.addEventListener('break', (e) => this.onBreak(e.detail));
    host.addEventListener('restart', () => this.presenter.invalidate());
    host.onFrame = () => this.onFrame();
    // The engine holds on to the Game object it was started with: when the app opens another game (or
    // closes this one) the running game is over.
    workspace.addEventListener('game', () => {
      if (host.game && host.game !== workspace.game) this.stop();
    });
    document.addEventListener('fullscreenchange', () => this.onFullscreenChange());
    // While the game is paused with the debugger open, the debugger's keys (F8, F10, F11) work wherever the
    // focus is: a breakpoint is often hit while playing, with the focus on the game's screen.
    window.addEventListener('keydown', (e) => this.onDebugKey(e));
    this._resize = new ResizeObserver(() => this.layout());
    this._resize.observe(this.body);
    this._resize.observe(this.stage);
    this.onStatus();
  }

  saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    } catch {
      // Storage may be unavailable (private windows): the settings then last for this visit.
    }
  }

  // ---- DOM ---------------------------------------------------------------------------------------

  build() {
    const s = this.settings;
    this.startButton = button('Start', { iconName: 'play', variant: 'primary', onclick: () => this.guard(this.start()) });
    this.pauseButton = button('', { iconName: 'pause', title: 'Pause', onclick: () => this.togglePause() });
    this.stopButton = button('', { iconName: 'stop', title: 'Stop the game', onclick: () => this.stop() });
    this.speedSelect = h('select', {
      'aria-label': 'Game speed',
      title: 'Game speed',
      onchange: () => {
        s.speed = Number(this.speedSelect.value);
        this.host.speed = s.speed;
        this.saveSettings();
      },
    }, SPEEDS.map((v) => h('option', { value: String(v), selected: v === s.speed }, `${v}×`)));
    this.saveStateButton = button('Save state', { iconName: 'camera', title: 'Save the game exactly as it is now, in a named slot', onclick: () => this.saveState() });
    this.loadStateButton = button('Load state', { iconName: 'folder', title: 'Go back to a saved state', onclick: () => this.loadState() });
    this.muteButton = button('', { iconName: 'speaker', title: 'Mute', pressed: s.muted, onclick: () => this.setMuted(!this.settings.muted) });
    this.volumeInput = h('input', {
      type: 'range', min: '0', max: '1', step: '0.05', value: String(s.volume), class: 'volume', 'aria-label': 'Volume', title: 'Volume',
      oninput: () => {
        s.volume = Number(this.volumeInput.value);
        this.host.setVolume(s.volume);
        this.saveSettings();
      },
    });
    this.debuggerButton = button('', { iconName: 'bug', title: 'Debugger', pressed: false, onclick: () => this.toggleDebugger() });
    this.fullscreenButton = button('', { iconName: 'expand', title: 'Full screen', onclick: () => this.toggleFullscreen() });
    const toolbar = h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'Game' },
      h('span', { class: 'group' }, this.startButton, this.pauseButton, this.stopButton),
      this.speedSelect,
      h('span', { class: 'sep' }),
      h('span', { class: 'group' }, this.saveStateButton, this.loadStateButton),
      h('span', { class: 'sep' }),
      h('span', { class: 'group' }, this.muteButton, this.volumeInput),
      h('span', { class: 'spacer' }),
      h('span', { class: 'group' },
        this.debuggerButton,
        button('', { iconName: 'settings', title: 'Player settings', onclick: () => this.showSettings() }),
        this.fullscreenButton,
        button('', { iconName: 'close', variant: 'ghost', title: 'Hide the game (it waits until it is shown again)', onclick: () => this.dispatchEvent(new CustomEvent('close')) })));

    this.canvas = h('canvas', { class: 'pixel', width: 320, height: 200 });
    this.presenter = new ScreenPresenter(this.canvas);
    this.hint = h('p', { class: 'game-hint', id: 'game-hint' });
    this.screen = h('div', {
      class: 'game-screen',
      tabIndex: 0,
      role: 'application',
      'aria-label': 'Game screen',
      'aria-describedby': 'game-hint',
      onkeydown: (e) => this.onKeyDown(e),
      onkeyup: (e) => this.onKeyUp(e),
      onfocus: () => this.renderHint(),
      onblur: () => this.renderHint(),
      onpointerdown: (e) => this.onPointer(e, true),
      onpointermove: (e) => this.onPointerMove(e),
      onpointerup: (e) => this.onPointer(e, false),
      onpointercancel: (e) => this.onPointer(e, false),
      oncontextmenu: (e) => e.preventDefault(),
      // Middle-click autoscroll and text selection by dragging have no place over the game.
      onmousedown: (e) => e.preventDefault(),
    }, this.canvas);
    this.badge = h('div', { class: 'game-badge', hidden: true });
    this.overlay = h('div', { class: 'game-overlay', hidden: true });
    this.stage = h('div', { class: 'game-stage' }, this.screen, this.badge, this.overlay);
    this.stageColumn = h('div', { class: 'game-main' }, this.stage, this.hint);

    this.debuggerSplitter = createSplitter({
      label: 'Resize the debugger',
      isVertical: () => this.debuggerBeside,
      getSize: () => (this.debuggerBeside ? this.settings.debuggerWidth : this.settings.debuggerHeight),
      setSize: (size) => this.setDebuggerSize(size),
      onDone: () => this.saveSettings(),
    });
    this.debuggerSplitter.hidden = true;
    this.debuggerSlot = h('div', { class: 'game-debugger-slot', hidden: true });
    this.body = h('div', { class: 'game-body' }, this.stageColumn, this.debuggerSplitter, this.debuggerSlot);

    this.statusState = h('span', { class: 'badge state', 'aria-live': 'polite' });
    this.statusGame = h('span', { class: 'status-game' });
    this.statusRoom = h('span');
    this.statusHeap = h('span');
    this.statusFlash = h('span', { class: 'status-flash', role: 'status' });
    this.statusLine = h('div', { class: 'game-status' }, this.statusState, this.statusGame, this.statusRoom, this.statusHeap, h('span', { class: 'spacer' }), this.statusFlash);

    this.replaceChildren(toolbar, this.body, this.statusLine);
    this.renderHint();
    if (s.debuggerOpen) this.toggleDebugger(true);
  }

  /** Sizes the screen to its stage: the largest size that fits, at whole pixel multiples when asked. */
  layout() {
    const bodyWidth = this.body.clientWidth;
    const beside = this.debuggerOpen && bodyWidth >= BESIDE_WIDTH;
    if (beside !== this.debuggerBeside) {
      this.debuggerBeside = beside;
      this.body.classList.toggle('beside', beside);
      this.debuggerSplitter.setAttribute('aria-orientation', beside ? 'vertical' : 'horizontal');
    }
    if (this.debuggerOpen) this.setDebuggerSize(beside ? this.settings.debuggerWidth : this.settings.debuggerHeight);

    const pad = 10;
    const availW = this.stage.clientWidth - pad * 2;
    const availH = this.stage.clientHeight - pad * 2;
    if (availW <= 0 || availH <= 0) return;
    const w = this.canvas.width;
    const hgt = this.canvas.height * (this.settings.aspect ? PIXEL_ASPECT : 1);
    let scale = Math.min(availW / w, availH / hgt);
    if (this.settings.integer) {
      const dpr = window.devicePixelRatio || 1;
      const whole = Math.floor(scale * dpr);
      if (whole >= 1) scale = whole / dpr;
    }
    this.canvas.style.width = `${w * scale}px`;
    this.canvas.style.height = `${hgt * scale}px`;
  }

  setDebuggerSize(size) {
    const beside = this.debuggerBeside;
    const total = beside ? this.body.clientWidth : this.body.clientHeight;
    const min = beside ? 360 : 140;
    const max = Math.max(min, total - (beside ? 340 : 150));
    const clamped = Math.round(Math.max(min, Math.min(max, size)));
    // Only a size the user chose is remembered; one forced by a small window is not.
    if (size >= min && size <= max) this.settings[beside ? 'debuggerWidth' : 'debuggerHeight'] = clamped;
    this.body.style.setProperty('--debugger-size', `${clamped}px`);
  }

  renderHint() {
    const focused = document.activeElement === this.screen;
    this.screen.classList.toggle('focused', focused);
    if (focused) {
      fill(this.hint, 'The keyboard is the game\'s. Press ', h('kbd', null, 'Ctrl'), '+', h('kbd', null, 'Alt'), '+', h('kbd', null, 'G'), ' to leave the screen.');
    } else {
      fill(this.hint, 'Click the screen, or move to it with ', h('kbd', null, 'Tab'), ', to play with the keyboard.');
    }
  }

  // ---- commands ----------------------------------------------------------------------------------

  /** Shows a failed command's message instead of leaving a rejected promise. */
  async guard(promise) {
    try {
      return await promise;
    } catch (e) {
      this.notify(e.message, 'error');
      workspace.log(e.message, 'error');
      return undefined;
    }
  }

  /** A message for the user: a toast, or the status line in full screen (where toasts are not visible). */
  notify(message, kind = 'info') {
    if (document.fullscreenElement === this) {
      this.statusFlash.textContent = message;
      this.statusFlash.className = `status-flash ${kind}`;
      clearTimeout(this._flashTimer);
      this._flashTimer = setTimeout(() => { this.statusFlash.textContent = ''; }, 5000);
    } else {
      toast(message, kind);
    }
  }

  /** The shell's "Run": start the game if it is not started, continue it if it is paused, and go to the screen. */
  async run() {
    if (!this.host.engine) await this.guard(this.start());
    else if (this.host.status === EngineStatus.Paused) this.host.resume();
    this.screen.focus({ preventScroll: true });
  }

  /** Starts the open game from its beginning (again, when it is running). */
  async start() {
    const game = workspace.game;
    if (!game) throw new Error('Open a game first.');
    this.host.driver = this.settings.driver;
    this.presenter.invalidate();
    await this.host.start(game, workspace.record.id);
    this.screen.focus({ preventScroll: true });
  }

  stop() {
    this.host.stop();
  }

  togglePause() {
    if (this.host.status === EngineStatus.Paused) this.host.resume();
    else this.host.pause();
  }

  /** Called by the shell when the panel is shown or hidden: a hidden game stands still. */
  setShown(shown) {
    this._shown = shown;
    this.host.setActive(shown);
    if (shown) this.layout();
  }

  setMuted(muted) {
    this.settings.muted = muted;
    this.host.setMuted(muted);
    this.saveSettings();
    this.renderControls();
  }

  async showSettings() {
    const s = this.settings;
    this.host.hold();
    try {
      const values = await formDialog('Player settings', [
        { name: 'aspect', type: 'checkbox', label: '4:3 picture (pixels a little taller than wide, as on a CRT)', value: s.aspect },
        { name: 'integer', type: 'checkbox', label: 'Whole-number scaling when the screen fits', value: s.integer },
        { name: 'livePreview', type: 'checkbox', label: 'Show unsaved editor changes in the running game', value: s.livePreview },
        { name: 'driver', type: 'select', label: 'Music device', value: s.driver, options: MUSIC_DEVICES, hint: 'Used the next time the game is started.' },
      ], { okLabel: 'Apply' });
      if (!values) return;
      const driverChanged = values.driver !== s.driver;
      Object.assign(s, values);
      this.saveSettings();
      runningGame.livePreview = s.livePreview;
      this.host.driver = s.driver;
      this.layout();
      if (driverChanged && this.host.engine) this.notify('The music device changes when the game is restarted.');
    } finally {
      this.host.release();
    }
  }

  // ---- save states -------------------------------------------------------------------------------

  async saveState() {
    let captured;
    try {
      captured = await this.host.captureState();
    } catch (e) {
      this.notify(e.message, 'error');
      return;
    }
    this.host.hold();
    try {
      const states = await this.host.listStates();
      const taken = new Set(states.map((st) => st.name));
      let name = `Room ${captured.room}`;
      for (let n = 2; taken.has(name); n++) name = `Room ${captured.room} (${n})`;
      const input = h('input', { type: 'text', name: 'name', value: name, maxLength: 60, autocomplete: 'off', list: 'game-state-names' });
      const chosen = await showDialog({
        title: 'Save state',
        okLabel: 'Save',
        body: [
          h('img', { class: 'state-preview pixel', src: captured.thumbnail, alt: 'The screen that is being saved', width: 320, height: 200 }),
          h('label', { class: 'form-row' }, h('span', null, 'Name'), input,
            h('span', { class: 'hint' }, 'A name that is already in use replaces that state. States are kept in this browser, for this game.')),
          h('datalist', { id: 'game-state-names' }, states.map((st) => h('option', { value: st.name }))),
        ],
        getValue: () => {
          const value = input.value.trim();
          if (!value) throw new Error('Give the state a name');
          return value;
        },
      });
      if (!chosen) return;
      await this.host.storeState(chosen, captured);
      this.notify(`Saved the state "${chosen}".`, 'success');
    } catch (e) {
      this.notify(`Could not save the state: ${e.message}`, 'error');
    } finally {
      this.host.release();
    }
  }

  async loadState() {
    const gameId = workspace.record?.id;
    if (!gameId) return;
    this.host.hold();
    try {
      const states = await this.host.listStates(gameId);
      if (!states.length) {
        this.notify('This game has no save states yet. "Save state" keeps the game as it is at that moment.');
        return;
      }
      const list = h('div', { class: 'state-list', role: 'radiogroup', 'aria-label': 'Save states' });
      const row = (st, first) => {
        const remove = button('', { iconName: 'trash', variant: 'ghost danger', title: `Delete "${st.name}"` });
        const el = h('div', { class: 'state-row' },
          h('label', null,
            h('input', { type: 'radio', name: 'state', value: st.name, checked: first }),
            h('img', { class: 'pixel', src: st.thumbnail, alt: '', width: 96, height: 60 }),
            h('span', { class: 'state-text' },
              h('strong', null, st.name),
              h('span', { class: 'hint' }, `${stateTime.format(st.time)} · room ${st.room}`))),
          remove);
        // Deleting cannot be undone: the first click asks, the second deletes.
        remove.addEventListener('click', async () => {
          if (!remove.classList.contains('armed')) {
            remove.classList.add('armed');
            remove.append('Delete?');
            return;
          }
          await this.host.deleteState(st.name, gameId);
          el.remove();
          list.querySelector('input[type="radio"]')?.focus();
        });
        el.addEventListener('dblclick', (e) => {
          if (e.target instanceof Element && e.target.closest('button')) return;
          el.closest('form')?.requestSubmit();
        });
        return el;
      };
      fill(list, states.map((st, i) => row(st, i === 0)));
      const chosen = await showDialog({
        title: 'Load state',
        okLabel: 'Load',
        wide: true,
        body: [list],
        getValue: (form) => {
          const value = new FormData(form).get('state');
          if (!value) throw new Error('Choose a state');
          return value;
        },
      });
      if (!chosen) return;
      if (!this.host.engine) await this.start();
      await this.host.loadState(chosen);
      this.presenter.invalidate();
      this.screen.focus({ preventScroll: true });
    } catch (e) {
      this.notify(`Could not load the state: ${e.message}`, 'error');
    } finally {
      this.host.release();
    }
  }

  // ---- debugger ----------------------------------------------------------------------------------

  get debuggerOpen() { return !this.debuggerSlot.hidden; }

  /** Shows or hides the debugger pane. @returns {Promise<HTMLElement|null>} the debugger when shown */
  async toggleDebugger(open = !this.debuggerOpen) {
    this.settings.debuggerOpen = open;
    this.saveSettings();
    this.debuggerSlot.hidden = !open;
    this.debuggerSplitter.hidden = !open;
    this.debuggerButton.setAttribute('aria-pressed', String(open));
    this.body.classList.toggle('with-debugger', open);
    this.layout();
    if (!open) {
      this.debuggerElement?.setShown(false);
      return null;
    }
    if (!this.debuggerElement) {
      await import('./sc-game-debugger.js');
      if (!this.debuggerElement) {
        this.debuggerElement = document.createElement('sc-game-debugger');
        this.debuggerElement.host = this.host;
        this.debuggerSlot.append(this.debuggerElement);
      }
    }
    this.debuggerElement.setShown(this.debuggerOpen);
    return this.debuggerElement;
  }

  onDebugKey(event) {
    if (!['F8', 'F10', 'F11'].includes(event.key) || event.defaultPrevented) return;
    if (!this._shown || !this.debuggerOpen || !this.debuggerElement || this.host.status !== EngineStatus.Paused) return;
    if (document.querySelector('dialog[open]')) return;
    // Inside the debugger its own listener has dealt with the key already.
    if (event.target instanceof Element && this.debuggerElement.contains(event.target)) return;
    this.debuggerElement.onKeyDown(event);
  }

  onBreak({ reason }) {
    // A pause asked for with the Pause button needs no debugger; a breakpoint does.
    if (reason !== 'pause') this.toggleDebugger(true);
    this.renderOverlay();
  }

  // ---- state -------------------------------------------------------------------------------------

  onStatus() {
    const host = this.host;
    const status = host.status;
    if (status === EngineStatus.Error) this.toggleDebugger(true);
    this.renderControls();
    this.renderOverlay();
    this.renderStatus(true);
    if (host.engine) this.presenter.draw(host.engine, { cursor: status === EngineStatus.Running });
    this.dispatchEvent(new CustomEvent('statechange'));
  }

  renderControls() {
    const status = this.host.status;
    const started = status !== null;
    const paused = status === EngineStatus.Paused;
    fill(this.startButton, icon(started ? 'refresh' : 'play'), started ? 'Restart' : 'Start');
    this.startButton.classList.toggle('primary', !started);
    this.startButton.title = started ? 'Start the game over from the beginning' : 'Start the game';
    fill(this.pauseButton, icon(paused ? 'play' : 'pause'));
    this.pauseButton.title = paused ? 'Resume' : 'Pause';
    this.pauseButton.setAttribute('aria-label', this.pauseButton.title);
    this.pauseButton.disabled = !(paused || status === EngineStatus.Running);
    this.stopButton.disabled = !started;
    this.saveStateButton.disabled = !(paused || status === EngineStatus.Running);
    const muted = this.settings.muted;
    fill(this.muteButton, icon(muted ? 'speakerOff' : 'speaker'));
    this.muteButton.title = muted ? 'Unmute' : 'Mute';
    this.muteButton.setAttribute('aria-label', this.muteButton.title);
    this.muteButton.setAttribute('aria-pressed', String(muted));
    this.screen.classList.toggle('playing', status === EngineStatus.Running);
  }

  renderOverlay() {
    const host = this.host;
    const status = host.status;
    const restart = () => button('Restart', { iconName: 'refresh', onclick: () => this.guard(this.start()) });
    this.badge.hidden = status !== EngineStatus.Paused;
    if (status === EngineStatus.Paused) {
      const why = breakReasons[host.breakReason];
      this.badge.textContent = why ? `Paused ${why}` : 'Paused';
    }
    let content = null;
    if (status === null) {
      content = [
        h('h2', null, 'The game is not running'),
        h('p', null, 'It runs here with the built-in interpreter, using the game as it is saved in the editors.'),
        h('div', { class: 'overlay-actions' }, button('Start', { iconName: 'play', variant: 'primary', onclick: () => this.guard(this.start()) })),
      ];
    } else if (status === EngineStatus.Ended) {
      content = [h('h2', null, 'The game has ended'), h('div', { class: 'overlay-actions' }, restart())];
    } else if (status === EngineStatus.Error) {
      const info = host.errorInfo ?? { message: 'Unknown error', where: '' };
      content = [
        h('h2', null, 'The game stopped with an error'),
        h('p', { class: 'error-message' }, info.message),
        info.where && h('p', { class: 'error-where' }, h('span', null, 'Where: '), h('code', null, info.where)),
        h('div', { class: 'overlay-actions' },
          button('Open debugger', { iconName: 'bug', variant: 'primary', onclick: async () => (await this.toggleDebugger(true))?.focus() }),
          restart()),
      ];
    }
    this.overlay.hidden = !content;
    this.overlay.classList.toggle('error', status === EngineStatus.Error);
    this.screen.classList.toggle('stopped', status === null);
    fill(this.overlay, content);
  }

  renderStatus(force = false) {
    const now = performance.now();
    if (!force && now - this._statusAt < STATUS_INTERVAL_MS) return;
    this._statusAt = now;
    const engine = this.host.engine;
    const set = (el, text) => { if (el.textContent !== text) el.textContent = text; };
    if (!engine) {
      set(this.statusState, 'Stopped');
      this.statusState.dataset.state = 'stopped';
      set(this.statusGame, '');
      set(this.statusRoom, '');
      set(this.statusHeap, '');
      return;
    }
    set(this.statusState, statusNames[engine.status] ?? engine.status);
    this.statusState.dataset.state = engine.status;
    set(this.statusGame, `${engine.gameId} · ${engine.versionName}`);
    const state = engine.state;
    set(this.statusRoom, `Room ${currentRoom(engine)}`);
    set(this.statusHeap, `${state.heap.totalFree().toLocaleString()} bytes of heap free`);
  }

  onFrame() {
    const engine = this.host.engine;
    if (!engine) return;
    this.presenter.draw(engine, { cursor: engine.status === EngineStatus.Running });
    this.renderStatus();
  }

  // ---- input -------------------------------------------------------------------------------------

  /** The engine, when it is in a state to take input. */
  get inputEngine() {
    const engine = this.host.engine;
    return engine && engine.status === EngineStatus.Running ? engine : null;
  }

  onKeyDown(event) {
    if (isLeaveKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      this.startButton.focus();
      return;
    }
    const engine = this.inputEngine;
    // Cmd combinations belong to the browser and the app; a game never saw that key.
    if (!engine || event.metaKey || event.isComposing) return;
    this.host.resumeAudio();
    if (engine.input.keyDown(gameKey(event))) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  onKeyUp(event) {
    const engine = this.inputEngine;
    if (!engine || event.metaKey) return;
    engine.input.keyUp(gameKey(event));
  }

  /** Moves the game's mouse to where a pointer event is. */
  movePointer(engine, event) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    engine.input.mouseMove(
      Math.floor((event.clientX - rect.left) / rect.width * this.canvas.width),
      Math.floor((event.clientY - rect.top) / rect.height * this.canvas.height));
  }

  onPointerMove(event) {
    const engine = this.inputEngine;
    if (engine) this.movePointer(engine, event);
  }

  onPointer(event, down) {
    if (down) {
      this.screen.focus({ preventScroll: true });
      this.host.resumeAudio();
    }
    const engine = this.inputEngine;
    if (!engine) {
      this._button = null;
      return;
    }
    event.preventDefault();
    this.movePointer(engine, event);
    if (down) {
      if (event.button < 0 || event.button > 2) return;
      this.screen.setPointerCapture?.(event.pointerId);
      this._button = event.button;
      engine.input.mouseButton(event.button, true, event);
    } else if (this._button !== null && this._button !== undefined) {
      // Also for a cancelled pointer: the game must not be left with a button held down.
      engine.input.mouseButton(this._button, false, event);
      this._button = null;
    }
  }

  // ---- full screen -------------------------------------------------------------------------------

  async toggleFullscreen() {
    try {
      if (document.fullscreenElement === this) await document.exitFullscreen();
      else await this.requestFullscreen();
    } catch (e) {
      this.notify(`Full screen is not available: ${e.message}`, 'error');
    }
  }

  onFullscreenChange() {
    const full = document.fullscreenElement === this;
    fill(this.fullscreenButton, icon(full ? 'collapse' : 'expand'));
    this.fullscreenButton.title = full ? 'Leave full screen' : 'Full screen';
    this.fullscreenButton.setAttribute('aria-label', this.fullscreenButton.title);
    // Games use Escape: where the browser allows it, Escape goes to the game in full screen too (holding
    // it still leaves, as does the button).
    if (full) navigator.keyboard?.lock?.(['Escape']).catch(() => {});
    else navigator.keyboard?.unlock?.();
    this.layout();
    if (full) this.screen.focus({ preventScroll: true });
  }
}

customElements.define('sc-game-player', GamePlayer);
