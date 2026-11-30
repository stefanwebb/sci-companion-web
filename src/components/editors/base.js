// Base class for every resource editor tab. Subclasses implement decode/encode/build/refresh;
// this class provides loading, undo/redo (snapshots of the plain-data model), dirty tracking and saving.

import { h, button, debounce } from '../../app/dom.js';
import { toast } from '../../app/dialogs.js';
import { runningGame } from '../../app/running-game.js';
import { resourceInfo } from '../../lib/core/resource-types.js';

const MAX_UNDO = 200;
/** How long after an edit the running game is given the editor's unsaved state. */
const LIVE_DELAY_MS = 150;

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class ResourceEditor extends HTMLElement {
  constructor() {
    super();
    this.undoStack = [];
    this.redoStack = [];
    this.dirty = false;
    this.model = null;
    this._built = false;
    this._queueLive = debounce(() => this.syncLive(), LIVE_DELAY_MS);
  }

  /**
   * Called once by the shell after the element is created.
   * @param {{workspace: object, game: import('../../lib/core/game.js').Game, tab: object}} context
   */
  async open({ workspace, game, tab }) {
    this.workspace = workspace;
    this.game = game;
    this.tab = tab;
    this.type = tab.type;
    this.number = tab.number;
    this.options = tab.options ?? {};
    this.classList.add('editor');
    try {
      this.model = await this.load();
      this.build();
      this._built = true;
      this.refresh();
      // A game started (or live preview switched on) while this editor has unsaved edits: show them in it.
      this._liveUnsubscribe = runningGame.subscribe(() => this.syncLive());
      this.syncLive();
    } catch (e) {
      this.showError(e);
    }
  }

  /** Closing the tab: the running game goes back to the saved resource. Subclasses must call super. */
  disconnectedCallback() {
    this._queueLive.cancel();
    this._liveUnsubscribe?.();
    this._liveUnsubscribe = null;
    if (this._built && this.game) runningGame.setOverride(this.game, this.type, this.number, null);
  }

  /** Default loader: decode the resource's bytes. Override for editors that aren't backed by one resource. */
  async load() {
    const blob = this.game.get(this.type, this.number);
    if (!blob) throw new Error(`${resourceInfo[this.type].title} ${this.number} no longer exists.`);
    return this.decode(blob.data, this.game.version);
  }

  // ---- for subclasses ------------------------------------------------------------------------
  /** @returns {any} the editable model */
  decode(_bytes, _version) { throw new Error('decode() not implemented'); }
  /** @returns {Uint8Array} */
  encode(_model, _version) { throw new Error('encode() not implemented'); }
  /** Create the editor's DOM (once). */
  build() {}
  /** Bring the DOM in sync with `this.model`. Called after load, undo/redo and mutate(). */
  refresh() {}
  /** Called when the tab becomes visible / hidden. */
  activate() {}
  deactivate() {}
  /** Return true if the key event was handled. Called for keydown events while this tab is active. */
  handleKey(_event) { return false; }

  // ---- undo ------------------------------------------------------------------------------------
  snapshot() { return structuredClone(this.model); }
  restore(snapshot) { this.model = snapshot; }

  pushUndo() {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  /**
   * Runs a mutation of the model as one undoable step.
   * @param {(model: any) => void} fn
   */
  mutate(fn, { refresh = true } = {}) {
    this.pushUndo();
    try {
      fn(this.model);
    } catch (e) {
      this.restore(this.undoStack.pop());
      toast(e.message, 'error');
      if (refresh) this.refresh();
      return false;
    }
    this.markDirty();
    if (refresh) this.refresh();
    return true;
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }

  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(this.snapshot());
    this.restore(this.undoStack.pop());
    this.markDirty();
    this.refresh();
  }

  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(this.snapshot());
    this.restore(this.redoStack.pop());
    this.markDirty();
    this.refresh();
  }

  markDirty(dirty = true) {
    if (this.dirty !== dirty) {
      this.dirty = dirty;
      this.workspace?.setTabState(this.tab.id, { dirty });
    }
    this.dispatchEvent(new CustomEvent('editor-change'));
    if (runningGame.engine) this._queueLive();
  }

  // ---- live preview in the running game -----------------------------------------------------------
  /**
   * The resource as the running game should see it while this editor has unsaved edits. Override when the
   * editor does not save with encode().
   * @returns {Uint8Array}
   */
  liveBytes() { return this.encode(this.model, this.game.version); }

  /**
   * Gives the running game this editor's unsaved state (an "override" of the resource), or takes it away
   * again when there is nothing unsaved: after a save, an undo back to the saved state, or with live preview
   * switched off. Called a moment after every change; safe to call at any time.
   */
  syncLive() {
    if (!this._built || !this.isConnected || typeof this.type !== 'number') return;
    if (!runningGame.engineFor(this.game)) {
      this._cleanBytes = null;
      return;
    }
    let bytes = null;
    try {
      if (!this.dirty) {
        // What the saved state encodes to, to recognise it again after an undo. (The bytes in the game can
        // differ from it: an original resource is not always encoded the way this editor writes it.)
        this._cleanBytes = this.liveBytes();
      } else if (runningGame.livePreview) {
        bytes = this.liveBytes();
        const saved = this._cleanBytes ?? this.game.get(this.type, this.number)?.data;
        if (saved && sameBytes(saved, bytes)) bytes = null;
      }
    } catch {
      // Half-way through an edit the model may not encode: the game keeps what it has until it does.
      return;
    }
    try {
      runningGame.setOverride(this.game, this.type, this.number, bytes);
    } catch (e) {
      this.workspace?.log(`Live preview of ${this.workspace.resourceTitle(this.type, this.number)} failed: ${e.message}`, 'warning');
    }
  }

  // ---- saving ----------------------------------------------------------------------------------
  /** Encodes the model and stores it in the game. @returns {boolean} success */
  save() {
    if (!this._built) return false;
    try {
      const bytes = this.encode(this.model, this.game.version);
      this.game.put(this.type, this.number, bytes);
      this.markDirty(false);
      this.workspace.log(`Saved ${this.workspace.resourceTitle(this.type, this.number)} (${bytes.length} bytes).`, 'success');
      return true;
    } catch (e) {
      toast(`Could not save: ${e.message}`, 'error');
      this.workspace.log(`Could not save ${this.workspace.resourceTitle(this.type, this.number)}: ${e.message}`, 'error');
      return false;
    }
  }

  /** Standard undo / redo / save buttons for an editor toolbar. */
  historyButtons() {
    const undo = button('', { iconName: 'undo', title: 'Undo', onclick: () => this.undo() });
    const redo = button('', { iconName: 'redo', title: 'Redo', onclick: () => this.redo() });
    const save = button('Save', { iconName: 'save', title: 'Save resource', onclick: () => this.save() });
    const sync = () => {
      undo.disabled = !this.canUndo;
      redo.disabled = !this.canRedo;
      save.disabled = !this.dirty;
    };
    this.addEventListener('editor-change', sync);
    sync();
    return h('span', { class: 'group' }, save, undo, redo);
  }

  showError(error) {
    this.replaceChildren(h('div', { class: 'empty-state' },
      h('h2', null, 'This resource could not be opened'),
      h('p', null, error.message),
      button('View raw bytes', {
        onclick: async () => {
          await import('./hex-viewer.js');
          const hex = document.createElement('sc-hex-viewer');
          this.replaceWith(hex);
          this.tab.element = hex;
          hex.open({ workspace: this.workspace, game: this.game, tab: this.tab });
        },
      })));
  }
}
