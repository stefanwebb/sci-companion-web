// Game explorer: resource types on the left; thumbnails or a details table of the selected type on the right.

import { h, icon, button, clear, fill, formatBytes, cmdKey, debounce } from '../app/dom.js';
import { workspace } from '../app/workspace.js';
import { showMenu, toast, formDialog, confirmDialog } from '../app/dialogs.js';
import { ResourceType, resourceInfo } from '../lib/core/resource-types.js';
import { compressionMethodName } from '../lib/core/codecs.js';
import { hasThumbnail, requestThumbnail } from '../app/thumbnails.js';
import * as actions from '../app/resource-actions.js';
import { stringToBytes } from '../lib/core/stream.js';
import { openScript, findScriptSource } from '../app/script-project.js';

const TYPE_ICONS = {
  [ResourceType.View]: 'image',
  [ResourceType.Pic]: 'layers',
  [ResourceType.Script]: 'code',
  [ResourceType.Text]: 'text',
  [ResourceType.Sound]: 'music',
  [ResourceType.Vocab]: 'book',
  [ResourceType.Font]: 'font',
  [ResourceType.Cursor]: 'cursor',
  [ResourceType.Palette]: 'palette',
  [ResourceType.Audio]: 'speaker',
  [ResourceType.Message]: 'chat',
};

// The order SCICompanion presents resource types in.
const TYPE_ORDER = [
  ResourceType.View, ResourceType.Pic, ResourceType.Script, ResourceType.Text, ResourceType.Message,
  ResourceType.Sound, ResourceType.Audio, ResourceType.Vocab, ResourceType.Font, ResourceType.Cursor,
  ResourceType.Palette, ResourceType.Patch, ResourceType.Heap, ResourceType.AudioMap, ResourceType.Sync,
  ResourceType.Memory, ResourceType.Bitmap, ResourceType.CDAudio,
];

const FILES = 'files';

export class Explorer extends HTMLElement {
  constructor() {
    super();
    this.selectedType = ResourceType.View;
    /** Numbers (or paths, in files mode) of the selected rows. */
    this.selection = new Set();
    this.anchor = null;
    this.filter = '';
    this.viewMode = {}; // per type: 'grid' | 'list'
    this._onGameChange = debounce(() => this.refresh(), 30);
  }

  connectedCallback() {
    this.classList.add('explorer');
    this.typeList = h('nav', { class: 'type-list', 'aria-label': 'Resource types' });
    this.toolbar = h('div', { class: 'toolbar' });
    this.content = h('div', { class: 'explorer-content', tabIndex: 0 });
    this.replaceChildren(this.typeList, h('section', { class: 'explorer-main' }, this.toolbar, this.content));
    workspace.addEventListener('game-change', this._onGameChange);
    this.content.addEventListener('keydown', (e) => this.onKey(e));
    this.content.addEventListener('click', (e) => { if (e.target === this.content || e.target.classList.contains('card-grid')) this.select([]); });
    this.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.observer.unobserve(entry.target);
        const blob = workspace.game?.get(this.selectedType, Number(entry.target.dataset.number));
        if (blob) requestThumbnail(workspace.game, blob, entry.target);
      }
    }, { root: this.content, rootMargin: '200px' });
    const game = workspace.game;
    if (game && !game.list(this.selectedType).length) this.selectedType = this.visibleTypes()[0] ?? ResourceType.View;
    this.refresh();
  }

  disconnectedCallback() {
    workspace.removeEventListener('game-change', this._onGameChange);
    this.observer?.disconnect();
  }

  activate() {}
  deactivate() {}
  save() { return true; }
  handleKey() { return false; }

  visibleTypes() {
    const game = workspace.game;
    const present = new Set(game.presentTypes());
    // Always offer the types a new game would want to add to, even when empty.
    const standard = [ResourceType.View, ResourceType.Pic, ResourceType.Script, ResourceType.Text, ResourceType.Sound, ResourceType.Vocab, ResourceType.Font, ResourceType.Cursor];
    if (game.version.HasPalette) standard.push(ResourceType.Palette);
    if (game.version.SupportsMessages) standard.push(ResourceType.Message);
    for (const t of standard) present.add(t);
    return TYPE_ORDER.filter((t) => present.has(t));
  }

  sourceFiles() {
    const game = workspace.game;
    return [...game.files.keys()]
      .filter((p) => /\.(sc|sh|shm|shp|txt|ini|cfg|conf)$/i.test(p) && !/\.sco$/i.test(p))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  }

  refresh() {
    const game = workspace.game;
    if (!game || !this.isConnected) return;
    this.renderTypeList();
    this.renderToolbar();
    this.renderContent();
  }

  renderTypeList() {
    const game = workspace.game;
    const item = (key, iconName, label, count) => h('button', {
      type: 'button',
      class: 'type-item',
      'aria-current': this.selectedType === key ? 'true' : undefined,
      onclick: () => {
        this.selectedType = key;
        this.selection.clear();
        this.filter = '';
        this.refresh();
      },
    }, icon(iconName), h('span', null, label), h('span', { class: 'badge' }, String(count)));
    fill(this.typeList, 
      h('h3', null, 'Resources'),
      ...this.visibleTypes().map((t) => item(t, TYPE_ICONS[t] ?? 'file', resourceInfo[t].plural, game.list(t).length)),
      (game.hasFile('resource.aud') || game.hasFile('resource.sfx')) && h('button', {
        type: 'button',
        class: 'type-item',
        title: 'Digital audio clips stored in resource.aud / resource.sfx',
        onclick: () => workspace.openTool('audio', 'Audio clips'),
      }, icon('speaker'), h('span', null, 'Audio clips')),
      h('h3', null, 'Project'),
      item(FILES, 'file', 'Source files', this.sourceFiles().length));
  }

  get mode() {
    if (this.selectedType === FILES) return 'files';
    return this.viewMode[this.selectedType] ?? (hasThumbnail(this.selectedType) ? 'grid' : 'list');
  }

  currentItems() {
    const game = workspace.game;
    const f = this.filter.trim().toLowerCase();
    if (this.selectedType === FILES) {
      return this.sourceFiles().filter((p) => !f || p.toLowerCase().includes(f)).map((path) => ({ key: path, path }));
    }
    return game.list(this.selectedType)
      .filter((b) => !f || String(b.number).includes(f) || (game.getResourceName(b.type, b.number) ?? '').toLowerCase().includes(f))
      .map((blob) => ({ key: blob.number, blob }));
  }

  selectedBlobs() {
    if (this.selectedType === FILES) return [];
    return [...this.selection].map((n) => workspace.game.get(this.selectedType, n)).filter(Boolean);
  }

  renderToolbar() {
    const type = this.selectedType;
    const isFiles = type === FILES;
    const sel = this.selectedBlobs();
    const one = sel.length === 1 ? sel[0] : null;
    const filter = h('input', {
      type: 'search',
      placeholder: 'Filter…',
      value: this.filter,
      'aria-label': 'Filter resources',
      oninput: (e) => {
        this.filter = e.target.value;
        this.renderContent();
      },
    });
    if (isFiles) {
      fill(this.toolbar, 
        h('h2', null, 'Source files'),
        h('span', { class: 'sep' }),
        button('New file', { iconName: 'plus', onclick: () => this.newFile() }),
        button('Open', { disabled: this.selection.size !== 1, onclick: () => this.openSelected() }),
        button('Delete', { iconName: 'trash', disabled: !this.selection.size, onclick: () => this.deleteFiles() }),
        h('span', { class: 'spacer' }),
        filter);
      return;
    }
    const info = resourceInfo[type];
    const gridable = hasThumbnail(type);
    fill(this.toolbar, 
      h('h2', null, info.plural),
      h('span', { class: 'sep' }),
      button('New', { iconName: 'plus', title: `New ${info.title.toLowerCase()}`, disabled: !actions.canCreate(type), onclick: () => actions.newResource(type) }),
      button('Import', { iconName: 'upload', title: 'Import resource files (e.g. view.012 or 12.v56)', onclick: () => actions.importResources(type) }),
      h('span', { class: 'sep' }),
      button('Open', { disabled: !sel.length, onclick: () => this.openSelected() }),
      button('Export', { iconName: 'download', disabled: !sel.length, onclick: () => actions.exportResources(sel) }),
      button('', { iconName: 'more', title: 'More actions', disabled: !sel.length, onclick: (e) => this.showItemMenu(e.currentTarget) }),
      type === ResourceType.Script && this.readableScriptsButton(),
      h('span', { class: 'spacer' }),
      filter,
      gridable && h('span', { class: 'group' },
        button('', { iconName: 'grid', title: 'Thumbnails', pressed: this.mode === 'grid', onclick: () => { this.viewMode[type] = 'grid'; this.refresh(); } }),
        button('', { iconName: 'menu', title: 'Details', pressed: this.mode === 'list', onclick: () => { this.viewMode[type] = 'list'; this.refresh(); } })));
    void one;
  }

  /** For the Scripts list of a game whose scripts lack sources: annotated sources from sluicebox/sci-scripts. */
  readableScriptsButton() {
    const game = workspace.game;
    const installed = game.hasFile('src/readable-sources.json');
    if (!installed && !game.list(ResourceType.Script).some((s) => !findScriptSource(game, s.number))) return null;
    return [
      h('span', { class: 'sep' }),
      button(installed ? 'Readable scripts…' : 'Get readable scripts…', {
        iconName: 'book',
        title: installed
          ? 'The readable sources installed from github.com/sluicebox/sci-scripts, and how well they match'
          : 'Download annotated sources for this game from github.com/sluicebox/sci-scripts',
        onclick: () => import('../app/readable-sources.js').then((m) => m.getReadableScripts(workspace)),
      }),
    ];
  }

  showItemMenu(anchor) {
    const sel = this.selectedBlobs();
    if (!sel.length) return;
    const one = sel.length === 1 ? sel[0] : null;
    showMenu(anchor, [
      { label: 'Open', onclick: () => this.openSelected() },
      one && { label: 'Open as raw bytes', onclick: () => workspace._openTab({ id: `raw:${one.id}`, kind: 'resource', type: one.type, number: one.number, title: `${one.id} (raw)`, options: { raw: true } }) },
      '-',
      one && { label: 'Name…', icon: 'pencil', onclick: () => actions.renameResource(one) },
      one && { label: 'Renumber…', onclick: () => actions.renumberResource(one) },
      one && { label: 'Duplicate…', icon: 'copy', onclick: () => actions.duplicateResource(one) },
      { label: sel.length > 1 ? `Export ${sel.length} as zip` : 'Export…', icon: 'download', onclick: () => actions.exportResources(sel) },
      '-',
      { label: 'Delete', icon: 'trash', onclick: () => this.deleteSelected() },
    ]);
  }

  renderContent() {
    const game = workspace.game;
    const items = this.currentItems();
    this.items = items;
    this.observer.disconnect();
    // Drop selections that no longer exist.
    const keys = new Set(items.map((i) => i.key));
    for (const k of [...this.selection]) if (!keys.has(k)) this.selection.delete(k);

    if (!items.length) {
      const info = this.selectedType === FILES ? null : resourceInfo[this.selectedType];
      fill(this.content, h('div', { class: 'empty-state' },
        h('h2', null, this.filter ? 'Nothing matches the filter' : info ? `No ${info.plural.toLowerCase()} yet` : 'No source files'),
        !this.filter && info && h('p', null, actions.canCreate(this.selectedType) ? 'Use New or Import to add one.' : 'Use Import to add one.')));
      return;
    }

    const rowProps = (item) => ({
      dataset: { key: String(item.key) },
      'aria-selected': String(this.selection.has(item.key)),
      onclick: (e) => this.onItemClick(e, item),
      ondblclick: () => this.openItem(item),
      oncontextmenu: (e) => {
        if (this.selectedType === FILES) return;
        e.preventDefault();
        if (!this.selection.has(item.key)) this.select([item.key]);
        this.showItemMenu({ x: e.clientX, y: e.clientY });
      },
    });

    if (this.mode === 'files') {
      fill(this.content, h('table', { class: 'grid' },
        h('thead', null, h('tr', null, h('th', null, 'File'), h('th', { class: 'num' }, 'Size'))),
        h('tbody', null, items.map((item) => h('tr', rowProps(item),
          h('td', null, item.path),
          h('td', { class: 'num' }, formatBytes(game.files.get(item.path)?.length ?? 0)))))));
    } else if (this.mode === 'grid') {
      const grid = h('div', { class: `card-grid type-${resourceInfo[this.selectedType].id}` }, items.map((item) => {
        const canvas = h('canvas', { class: 'pixel thumb', width: 1, height: 1, dataset: { number: String(item.blob.number) } });
        this.observer.observe(canvas);
        const name = game.getResourceName(item.blob.type, item.blob.number);
        return h('button', { type: 'button', class: 'card', ...rowProps(item) },
          h('span', { class: 'card-art checker' }, canvas),
          h('span', { class: 'card-label' }, h('span', { class: 'card-number' }, String(item.blob.number)), name && h('span', { class: 'card-name' }, name)));
      }));
      fill(this.content, grid);
    } else {
      fill(this.content, h('table', { class: 'grid' },
        h('thead', null, h('tr', null,
          h('th', { class: 'num' }, 'Number'), h('th', null, 'Name'), h('th', { class: 'num' }, 'Size'),
          h('th', { class: 'num' }, 'Stored'), h('th', null, 'Compression'), h('th', null, 'Source'))),
        h('tbody', null, items.map((item) => {
          const b = item.blob;
          return h('tr', rowProps(item),
            h('td', { class: 'num' }, String(b.number)),
            h('td', null, game.getResourceName(b.type, b.number) ?? ''),
            h('td', { class: 'num' }, formatBytes(b.decompressedSize)),
            h('td', { class: 'num' }, formatBytes(b.compressedSize)),
            h('td', null, compressionMethodName(b.method, game.version)),
            h('td', null, b.isPatch ? `Patch file ${b.file}` : b.file));
        }))));
    }
  }

  select(keys) {
    this.selection = new Set(keys);
    for (const el of this.content.querySelectorAll('[data-key]')) {
      const key = this.selectedType === FILES ? el.dataset.key : Number(el.dataset.key);
      el.setAttribute('aria-selected', String(this.selection.has(key)));
    }
    this.renderToolbar();
  }

  onItemClick(event, item) {
    const keys = this.items.map((i) => i.key);
    if (event.shiftKey && this.anchor !== null && keys.includes(this.anchor)) {
      const a = keys.indexOf(this.anchor);
      const b = keys.indexOf(item.key);
      this.select(keys.slice(Math.min(a, b), Math.max(a, b) + 1));
    } else if (cmdKey(event)) {
      const next = new Set(this.selection);
      if (next.has(item.key)) next.delete(item.key);
      else next.add(item.key);
      this.anchor = item.key;
      this.select(next);
    } else {
      this.anchor = item.key;
      this.select([item.key]);
    }
  }

  openItem(item) {
    if (item.path) workspace.openFile(item.path);
    else if (item.blob.type === ResourceType.Script) openScript(workspace, item.blob.number);
    else workspace.openResource(item.blob.type, item.blob.number);
  }

  openSelected() {
    for (const item of this.items.filter((i) => this.selection.has(i.key)).slice(0, 12)) this.openItem(item);
  }

  async deleteSelected() {
    await actions.deleteResources(this.selectedBlobs());
  }

  onKey(event) {
    if (event.target.closest('input')) return;
    if (event.key === 'Enter') {
      this.openSelected();
      event.preventDefault();
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      if (this.selectedType === FILES) this.deleteFiles();
      else this.deleteSelected();
      event.preventDefault();
    } else if (event.key === 'a' && cmdKey(event)) {
      this.select(this.items.map((i) => i.key));
      event.preventDefault();
    } else if (event.key.startsWith('Arrow') && this.items.length) {
      const keys = this.items.map((i) => i.key);
      const current = keys.indexOf([...this.selection].pop() ?? keys[0]);
      let step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
      if (this.mode === 'grid' && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        const grid = this.content.querySelector('.card-grid');
        const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
        step *= columns;
      }
      const next = Math.max(0, Math.min(keys.length - 1, current + step));
      this.anchor = keys[next];
      this.select([keys[next]]);
      this.content.querySelector(`[data-key="${CSS.escape(String(keys[next]))}"]`)?.scrollIntoView({ block: 'nearest' });
      event.preventDefault();
    }
  }

  async newFile() {
    const game = workspace.game;
    const values = await formDialog('New source file', [
      { name: 'path', label: 'File name', value: 'src/NewHeader.sh', hint: 'Script source lives in src/. New scripts are best created from the Scripts list so they get a number.' },
    ], { okLabel: 'Create', validate: (v) => (game.hasFile(v.path.trim()) ? 'A file with that name already exists' : /^[\w.\- /]+$/.test(v.path.trim()) ? null : 'Use letters, digits, dots, dashes and slashes only') });
    if (!values) return;
    const path = values.path.trim();
    game.writeFile(path, stringToBytes(''));
    workspace.openFile(path);
  }

  async deleteFiles() {
    const paths = [...this.selection];
    if (!paths.length) return;
    if (!(await confirmDialog('Delete file?', `Delete ${paths.length === 1 ? paths[0] : `${paths.length} files`} from the project?`, { okLabel: 'Delete', danger: true }))) return;
    for (const path of paths) {
      workspace.removeTab(`file:${path.toLowerCase()}`);
      workspace.game.deleteFile(path);
    }
    toast(`Deleted ${paths.length} file${paths.length === 1 ? '' : 's'}.`);
  }
}

customElements.define('sc-explorer', Explorer);
