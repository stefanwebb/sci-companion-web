// The application's single source of truth: which game is open, which tabs are open,
// and persistence of the game's files (IndexedDB always; the real folder when one is linked).

import { Game } from '../lib/core/game.js';
import { resourceInfo } from '../lib/core/resource-types.js';
import { unzip } from '../lib/core/zip.js';
import * as store from './store.js';
import { writeToDirectory, downloadGameZip, pickSaveDirectory } from './fs-access.js';
import { debounce } from './dom.js';

const TEMPLATE_BASE = '/assets/templates/';

class Workspace extends EventTarget {
  constructor() {
    super();
    /** @type {Game|null} */
    this.game = null;
    /** The IndexedDB record of the open game. */
    this.record = null;
    /** @type {Array<{id:string, kind:'explorer'|'resource'|'file'|'tool', title:string, type?:number, number?:number, path?:string, tool?:string, dirty:boolean, element:HTMLElement|null}>} */
    this.tabs = [];
    this.activeTabId = null;
    /** Output pane lines: { time, level: 'info'|'error'|'warning'|'success', text, link? } */
    this.output = [];
    /** Files changed since the linked folder was last written. */
    this.unsyncedPaths = new Set();
    this.unsyncedDeletes = new Set();
    this._persist = debounce(() => this.persistNow(), 400);
    this._onGameChange = (event) => {
      this._persist();
      this._emit('game-change', event.detail);
    };
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  // ---- output ------------------------------------------------------------------------------

  log(text, level = 'info', link = null) {
    this.output.push({ time: Date.now(), level, text, link });
    if (this.output.length > 2000) this.output.splice(0, this.output.length - 2000);
    this._emit('output', { level });
  }

  clearOutput() {
    this.output = [];
    this._emit('output', {});
  }

  // ---- opening / closing games ---------------------------------------------------------------

  async fetchTemplateManifest() {
    this._manifest ??= fetch(`${TEMPLATE_BASE}manifest.json`).then((r) => {
      if (!r.ok) throw new Error('Could not load the template list');
      return r.json();
    });
    return this._manifest;
  }

  /** Downloads one of the asset packs (a zip wrapped in JSON as base64) and returns its files. */
  async fetchTemplateZip(file) {
    const response = await fetch(TEMPLATE_BASE + file);
    if (!response.ok) throw new Error(`Could not download ${file}`);
    const binary = atob((await response.json()).zip);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return unzip(bytes);
  }

  async createFromTemplate(templateId, name) {
    const manifest = await this.fetchTemplateManifest();
    const template = manifest.templates.find((t) => t.id === templateId);
    if (!template) throw new Error(`Unknown template ${templateId}`);
    const files = await this.fetchTemplateZip(template.file);
    const game = new Game(files);
    game.name = name;
    // New games use Sierra script syntax (the templates are stored in the older SCI Studio syntax).
    try {
      const { convertNewGame } = await import('./build.js');
      const { errors } = await convertNewGame(this, game);
      for (const e of errors ?? []) this.log(`Syntax conversion: ${e.file ?? ''} ${e.message ?? e}`, 'warning');
    } catch (e) {
      this.log(`The template's scripts could not be converted to Sierra syntax: ${e.message}`, 'warning');
    }
    game.takePendingChanges();
    const record = await store.createGame({ name, versionLabel: game.versionLabel, template: templateId }, game.files);
    this._setGame(game, record);
    this.log(`Created "${name}" from the ${template.title}.`, 'success');
  }

  /**
   * Imports a game from a file map (folder, zip or drop).
   * @param {{name:string, files:Map<string,Uint8Array>, handle?:FileSystemDirectoryHandle}} source
   */
  async importGame(source) {
    const game = new Game(source.files); // throws a descriptive error if this isn't an SCI game
    const iniName = game.ini.get('Game', 'Name');
    const name = iniName && iniName !== 'New Game' ? iniName : source.name;
    // Like SCICompanion, keep the project's name (and resource names) in a game.ini next to the game.
    if (name !== iniName) {
      game.name = name;
      game.takePendingChanges();
    }
    const record = await store.createGame({ name, versionLabel: game.versionLabel, handle: source.handle }, source.files);
    this._setGame(game, record);
    this.log(`Opened "${name}" (${game.versionLabel}): ${game.resources.length} resources, ${source.files.size} files.`, 'success');
    for (const warning of game.warnings.slice(0, 50)) this.log(warning, 'warning');
  }

  async openStoredGame(id) {
    const record = await store.getGameRecord(id);
    if (!record) throw new Error('That game is no longer in this browser\'s storage.');
    const files = await store.loadGameFiles(id);
    const game = new Game(files);
    this._setGame(game, record);
    this.log(`Opened "${record.name}" (${game.versionLabel}).`);
    for (const warning of game.warnings.slice(0, 50)) this.log(warning, 'warning');
  }

  _setGame(game, record) {
    this._detachGame();
    this.game = game;
    this.record = record;
    this.tabs = [{ id: 'explorer', kind: 'explorer', title: 'Game explorer', dirty: false, element: null }];
    this.activeTabId = 'explorer';
    this.unsyncedPaths.clear();
    this.unsyncedDeletes.clear();
    this.output = [];
    game.addEventListener('change', this._onGameChange);
    store.setSetting('lastGameId', record.id).catch(() => {});
    // Keep the game in the URL so a reload (or a second tab) comes back to the same one.
    history.replaceState(null, '', `#game=${record.id}`);
    this._emit('game', {});
  }

  _detachGame() {
    if (this.game) {
      this._persist.cancel();
      this.game.removeEventListener('change', this._onGameChange);
    }
  }

  async closeGame() {
    if (!this.game) return;
    await this.persistNow();
    this._detachGame();
    this.game = null;
    this.record = null;
    this.tabs = [];
    this.activeTabId = null;
    store.setSetting('lastGameId', null).catch(() => {});
    history.replaceState(null, '', location.pathname);
    this._emit('game', {});
  }

  get hasDirtyTabs() {
    return this.tabs.some((t) => t.dirty);
  }

  // ---- persistence -----------------------------------------------------------------------------

  /** Writes pending file changes to IndexedDB. Safe to call at any time. */
  async persistNow() {
    const game = this.game;
    if (!game || !game.hasPendingChanges) return;
    const { changed, deleted } = game.takePendingChanges();
    for (const p of changed) { this.unsyncedPaths.add(p); this.unsyncedDeletes.delete(p); }
    for (const p of deleted) { this.unsyncedDeletes.add(p); this.unsyncedPaths.delete(p); }
    try {
      await store.saveGameChanges(this.record.id, game.files, changed, deleted, { name: game.name, versionLabel: game.versionLabel });
      this.record = { ...this.record, name: game.name, modified: Date.now() };
      this._emit('saved', { changed, deleted });
    } catch (e) {
      this.log(`Could not save to browser storage: ${e.message}`, 'error');
      this._emit('save-error', { error: e });
    }
  }

  get linkedFolderName() {
    return this.record?.handle?.name ?? null;
  }

  /** Writes changed files (or everything, the first time) to the linked folder; prompts for one if needed. */
  async saveToFolder({ chooseNew = false } = {}) {
    if (!this.game) return false;
    await this.persistNow();
    let handle = this.record.handle;
    let all = false;
    if (!handle || chooseNew) {
      handle = await pickSaveDirectory();
      if (!handle) return false;
      all = true;
      this.record = { ...this.record, handle };
      await store.putGameRecord(this.record);
    }
    const count = await writeToDirectory(handle, this.game.files, all ? undefined : [...this.unsyncedPaths], all ? [] : [...this.unsyncedDeletes]);
    this.unsyncedPaths.clear();
    this.unsyncedDeletes.clear();
    this.log(`Wrote ${count} file${count === 1 ? '' : 's'} to folder "${handle.name}".`, 'success');
    this._emit('saved', {});
    return true;
  }

  async exportZip() {
    if (!this.game) return;
    await this.persistNow();
    await downloadGameZip(this.game.name, this.game.files);
    this.log(`Exported "${this.game.name}" as a zip file.`, 'success');
  }

  // ---- tabs ----------------------------------------------------------------------------------

  get activeTab() {
    return this.tabs.find((t) => t.id === this.activeTabId) ?? null;
  }

  _openTab(tab) {
    const existing = this.tabs.find((t) => t.id === tab.id);
    if (!existing) this.tabs.push({ dirty: false, element: null, ...tab });
    // An already-open tab can be asked to show a location (e.g. a compile error).
    else if (tab.options && Object.keys(tab.options).length) existing.pendingReveal = tab.options;
    this.activeTabId = tab.id;
    this._emit('tabs', { opened: tab.id });
    return existing ?? this.tabs[this.tabs.length - 1];
  }

  /** @param {object} [options] passed to the editor (e.g. { line } for scripts) */
  openResource(type, number, options = {}) {
    const info = resourceInfo[type];
    return this._openTab({
      id: `res:${info.id}:${number}`,
      kind: 'resource',
      type,
      number,
      title: this.resourceTitle(type, number),
      options,
    });
  }

  openFile(path, options = {}) {
    const key = this.game.findFile(path) ?? path;
    return this._openTab({ id: `file:${key.toLowerCase()}`, kind: 'file', path: key, title: key.split('/').pop(), options });
  }

  openTool(tool, title, options = {}) {
    return this._openTab({ id: `tool:${tool}`, kind: 'tool', tool, title, options });
  }

  resourceTitle(type, number) {
    const info = resourceInfo[type];
    const name = this.game?.getResourceName(type, number);
    return name ? `${name} (${info.id} ${number})` : `${info.title} ${number}`;
  }

  activateTab(id) {
    if (this.activeTabId === id || !this.tabs.some((t) => t.id === id)) return;
    this.activeTabId = id;
    this._emit('tabs', {});
  }

  /** Removes a tab without asking; the shell is responsible for confirming unsaved changes. */
  removeTab(id) {
    const index = this.tabs.findIndex((t) => t.id === id);
    if (index < 0 || this.tabs[index].kind === 'explorer') return;
    const [tab] = this.tabs.splice(index, 1);
    tab.element?.remove();
    if (this.activeTabId === id) this.activeTabId = this.tabs[Math.min(index, this.tabs.length - 1)]?.id ?? null;
    this._emit('tabs', { closed: id });
  }

  setTabState(id, patch) {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    Object.assign(tab, patch);
    this._emit('tabs', {});
  }

  /** Closes any tab showing a resource that was deleted or renumbered. */
  closeResourceTabs(type, number) {
    this.removeTab(`res:${resourceInfo[type].id}:${number}`);
  }
}

export const workspace = new Workspace();
export { store };
