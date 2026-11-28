// Base class for every resource editor tab. Subclasses implement decode/encode/build/refresh;
// this class provides loading, undo/redo (snapshots of the plain-data model), dirty tracking and saving.

import { h, button } from '../../app/dom.js';
import { toast } from '../../app/dialogs.js';
import { resourceInfo } from '../../lib/core/resource-types.js';

const MAX_UNDO = 200;

export class ResourceEditor extends HTMLElement {
  constructor() {
    super();
    this.undoStack = [];
    this.redoStack = [];
    this.dirty = false;
    this.model = null;
    this._built = false;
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
    } catch (e) {
      this.showError(e);
    }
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
