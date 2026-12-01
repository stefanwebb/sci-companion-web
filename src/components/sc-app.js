// Application shell: top bar, tab strip, tab panels, output pane and status bar.

import { h, icon, button, clear, fill, cmdKey, shortcutLabel, formatBytes, appUrl } from '../app/dom.js';
import { workspace, store } from '../app/workspace.js';
import { VERSION } from '../app/version.js';
import { showMenu, toast, confirmDialog, showDialog, alertDialog } from '../app/dialogs.js';
import { filesFromDrop, supportsDirectoryPicker } from '../app/fs-access.js';
import { createEditorElement } from '../app/editors.js';
import { runningGame } from '../app/running-game.js';
import { createSplitter } from '../app/splitter.js';
import '../app/register-editors.js';
import './sc-welcome.js';
import './sc-explorer.js';

const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });

export class App extends HTMLElement {
  connectedCallback() {
    this.build();
    workspace.addEventListener('game', () => this.onGameChanged());
    workspace.addEventListener('tabs', () => this.renderTabs());
    workspace.addEventListener('output', (e) => this.renderOutput(e.detail));
    workspace.addEventListener('saved', () => this.renderStatus());
    workspace.addEventListener('game-change', () => this.renderStatus());
    // The Run button says whether the game is running.
    runningGame.subscribe(() => { if (workspace.game) this.renderGameBar(); });
    window.addEventListener('keydown', (e) => this.onKeyDown(e));
    window.addEventListener('beforeunload', (e) => {
      if (workspace.hasDirtyTabs) e.preventDefault();
      workspace.persistNow();
    });
    document.addEventListener('visibilitychange', () => { if (document.hidden) workspace.persistNow(); });
    this.setupDrop();
    this.applyTheme(localStorage.getItem('sci-theme') ?? 'auto');
    this.onGameChanged();
    this.resumeLastGame();
  }

  async resumeLastGame() {
    const fromUrl = /^#game=([\w-]+)/.exec(location.hash)?.[1];
    const id = fromUrl ?? await store.getSetting('lastGameId', null);
    if (!id || workspace.game) return;
    try {
      await workspace.openStoredGame(id);
    } catch {
      // The stored game is gone or unreadable: stay on the welcome screen.
    }
  }

  build() {
    this.gameTitle = h('button', { type: 'button', class: 'game-title', title: 'Game properties', onclick: () => this.showGameProperties() });
    this.gameActions = h('div', { class: 'game-actions' });
    this.themeButton = button('', { iconName: 'moon', variant: 'ghost', title: 'Switch colour theme', onclick: () => this.cycleTheme() });
    const topbar = h('header', { class: 'topbar' },
      h('a', { class: 'brand', href: '/', onclick: (e) => { e.preventDefault(); } },
        h('img', { src: appUrl('/favicon.svg'), alt: '', width: 20, height: 20, class: 'pixel' }),
        h('span', null, 'SCI Companion'),
        h('span', { class: 'version', title: `Version ${VERSION}` }, `v${VERSION}`)),
      this.gameTitle,
      h('span', { class: 'spacer' }),
      this.gameActions,
      button('', { iconName: 'help', variant: 'ghost', title: 'Help & keyboard shortcuts', onclick: () => window.open(appUrl('/help/'), '_blank', 'noopener') }),
      this.themeButton);

    this.tabstrip = h('div', { class: 'tabstrip', role: 'tablist' });
    this.panels = h('div', { class: 'tabpanels' });
    this.outputList = h('div', { class: 'output-list', role: 'log' });
    this.outputPane = h('section', { class: 'output-pane', hidden: true },
      h('div', { class: 'output-header' },
        h('h3', null, 'Output'),
        h('span', { class: 'spacer' }),
        button('Clear', { variant: 'ghost', onclick: () => workspace.clearOutput() }),
        button('', { iconName: 'close', variant: 'ghost', title: 'Hide output', onclick: () => this.toggleOutput(false) })),
      this.outputList);
    this.workbench = h('div', { class: 'workbench' }, this.tabstrip, this.panels, this.outputPane);
    // The running game is docked beside the editors (see runGame()); the player is loaded when first used.
    this.player = null;
    this.playerWidth = Number(localStorage.getItem('sci-player-width')) || Math.round(Math.min(Math.max(innerWidth * 0.45, 420), 760));
    this.playerSlot = h('div', { class: 'player-slot', hidden: true });
    this.playerSplitter = createSplitter({
      label: 'Resize the game panel',
      getSize: () => this.playerSlot.offsetWidth,
      setSize: (width) => this.setPlayerWidth(width),
      onDone: () => localStorage.setItem('sci-player-width', String(this.playerWidth)),
    });
    this.playerSplitter.hidden = true;
    this.split = h('div', { class: 'workspace-split' }, this.workbench, this.playerSplitter, this.playerSlot);
    this.setPlayerWidth(this.playerWidth);
    this.welcome = h('sc-welcome');
    this.main = h('main', null);
    this.statusLeft = h('span', { class: 'status-left' });
    this.statusRight = h('span', { class: 'status-right' });
    this.outputToggle = h('button', { type: 'button', class: 'status-button', onclick: () => this.toggleOutput() }, 'Output');
    const status = h('footer', { class: 'statusbar' }, this.statusLeft, h('span', { class: 'spacer' }), this.statusRight, this.outputToggle);
    this.dropOverlay = h('div', { class: 'drop-overlay', hidden: true }, h('div', null, icon('upload'), h('strong', null, 'Drop a game folder or zip to open it')));
    this.replaceChildren(topbar, h('div', { class: 'ega-strip', 'aria-hidden': 'true' }), this.main, status, this.dropOverlay);
  }

  // ---- game lifecycle --------------------------------------------------------------------------

  onGameChanged() {
    const game = workspace.game;
    clear(this.panels);
    if (!game) {
      document.title = 'SCI Companion';
      this.main.replaceChildren(this.welcome);
      this.welcome.render?.();
      this.gameTitle.hidden = true;
      clear(this.gameActions);
      this.renderStatus();
      this.showPlayer(false);
      return;
    }
    // Another game was opened: the player stops the old one itself (it runs one Game object); a stopped
    // player has nothing to show.
    if (this.player && !runningGame.engineFor(game)) this.showPlayer(false);
    this.main.replaceChildren(this.split);
    this.gameTitle.hidden = false;
    this.renderGameBar();
    this.renderTabs();
    this.renderStatus();
    this.renderOutput({});
  }

  renderGameBar() {
    const game = workspace.game;
    document.title = `${game.name} – SCI Companion`;
    fill(this.gameTitle, h('strong', null, game.name), h('span', { class: 'badge' }, game.versionLabel));
    const running = Boolean(runningGame.engineFor(game));
    fill(this.gameActions,
      button(running ? 'Game' : 'Run', {
        iconName: 'play',
        variant: running ? '' : 'primary',
        pressed: running ? this.playerShown : undefined,
        title: running ? `The game is running: ${this.playerShown ? 'hide' : 'show'} it (F5 goes to it)` : 'Run the game here, beside the editors (F5)',
        onclick: () => (running && this.playerShown ? this.showPlayer(false) : this.runGame()),
      }),
      supportsDirectoryPicker && button(workspace.linkedFolderName ? 'Save to folder' : 'Save to folder…', {
        iconName: 'save',
        title: workspace.linkedFolderName ? `Write changes to "${workspace.linkedFolderName}"` : 'Choose a folder on disk to write the game to',
        onclick: () => this.guard(workspace.saveToFolder()),
      }),
      button('Export zip', { iconName: 'download', title: 'Download the whole game as a zip file', onclick: () => this.guard(workspace.exportZip()) }),
      button('', { iconName: 'menu', title: 'Game menu', onclick: (e) => this.showGameMenu(e.currentTarget) }));
  }

  async guard(promise) {
    try {
      return await promise;
    } catch (e) {
      toast(e.message, 'error');
      workspace.log(e.message, 'error');
      return undefined;
    }
  }

  showGameMenu(anchor) {
    const hasReadable = workspace.game.hasFile('src/readable-sources.json');
    const running = Boolean(runningGame.engineFor(workspace.game));
    showMenu(anchor, [
      { label: running ? 'Go to the running game' : 'Run game', icon: 'play', shortcut: 'F5', onclick: () => this.runGame() },
      running && { label: 'Restart game', icon: 'refresh', onclick: () => runningGame.restart() },
      running && { label: 'Stop game', icon: 'stop', onclick: () => this.player?.stop() },
      { label: 'Debugger', icon: 'bug', onclick: () => this.runGame({ debug: true }) },
      '-',
      { label: 'Game properties…', icon: 'info', onclick: () => this.showGameProperties() },
      supportsDirectoryPicker && { label: 'Save to a different folder…', icon: 'folder', onclick: () => this.guard(workspace.saveToFolder({ chooseNew: true })) },
      { label: 'Export zip', icon: 'download', onclick: () => this.guard(workspace.exportZip()) },
      '-',
      { label: 'Save all open editors', icon: 'save', shortcut: shortcutLabel('⇧S'), onclick: () => this.saveAll() },
      { label: 'Compile all scripts', icon: 'build', onclick: () => import('../app/build.js').then((m) => m.compileAllScripts(workspace)) },
      { label: 'Decompile scripts without source…', icon: 'code', onclick: () => import('../app/build.js').then((m) => m.decompileGame(workspace)) },
      // Annotated sources for real Sierra games, from github.com/sluicebox/sci-scripts.
      { label: hasReadable ? 'Readable scripts…' : 'Get readable scripts…', icon: 'book', onclick: () => import('../app/readable-sources.js').then((m) => m.getReadableScripts(workspace)) },
      hasReadable && { label: 'Remove readable sources…', icon: 'trash', onclick: () => import('../app/readable-sources.js').then((m) => m.removeReadableScripts(workspace)) },
      '-',
      { label: 'Find in files…', icon: 'search', shortcut: shortcutLabel('⇧F'), onclick: () => workspace.openTool('find', 'Find in files') },
      { label: 'Compact resource packages', icon: 'box', onclick: () => this.rebuildResources() },
      { label: 'Show output', onclick: () => this.toggleOutput(true) },
      '-',
      { label: 'Close game', icon: 'close', onclick: () => this.closeGame() },
    ]);
  }

  async showGameProperties() {
    const game = workspace.game;
    if (!game) return;
    const v = game.version;
    const rows = [
      ['Resources', String(game.resources.length)],
      ['Files', `${game.files.size} (${formatBytes([...game.files.values()].reduce((n, f) => n + f.length, 0))})`],
      ['Format', game.versionLabel],
      ['Linked folder', workspace.linkedFolderName ?? 'None (stored in this browser)'],
    ];
    const nameInput = h('input', { type: 'text', name: 'name', value: game.name, required: true, autocomplete: 'off' });
    const name = await showDialog({
      title: 'Game properties',
      okLabel: 'Save',
      body: [
        h('label', { class: 'form-row' }, h('span', null, 'Game name'), nameInput),
        h('dl', { class: 'props' }, rows.map(([k, val]) => [h('dt', null, k), h('dd', null, val)])),
        h('details', null,
          h('summary', null, 'Detected engine traits'),
          h('p', { class: 'hint' }, 'SCI has no single version number: the engine is described by these format traits, detected from the game\'s files.'),
          h('dl', { class: 'props traits' }, Object.entries(v).map(([k, val]) => [h('dt', null, k), h('dd', null, String(val))]))),
      ],
      getValue: () => {
        if (!nameInput.value.trim()) throw new Error('Enter a name');
        return nameInput.value.trim();
      },
    });
    if (name && name !== game.name) {
      game.name = name;
      this.renderGameBar();
    }
  }

  // ---- running the game -----------------------------------------------------------------------

  get playerShown() { return !this.playerSlot.hidden; }

  /**
   * "Run": shows the game panel beside the editors and starts the game there (or goes to it when it is
   * already running; a paused game continues).
   * @param {{debug?: boolean}} [options] debug: also open the debugger
   */
  async runGame({ debug = false } = {}) {
    if (!workspace.game) return;
    try {
      if (!this.player) {
        // The interpreter is a large module: it is only downloaded when a game is run.
        await import('./sc-game-player.js');
        if (!this.player) {
          this.player = document.createElement('sc-game-player');
          this.player.addEventListener('close', () => this.showPlayer(false));
          this.playerSlot.append(this.player);
        }
      }
      this.showPlayer(true);
      if (debug) await this.player.toggleDebugger(true);
      await this.player.run();
    } catch (e) {
      toast(`The game could not be run: ${e.message}`, 'error');
      workspace.log(`The game could not be run: ${e.message}`, 'error');
    }
  }

  /** Shows or hides the game panel. A hidden game stands still until it is shown again. */
  showPlayer(show) {
    this.playerSlot.hidden = !show;
    this.playerSplitter.hidden = !show;
    this.split.classList.toggle('with-player', show);
    this.player?.setShown(show);
    if (workspace.game) this.renderGameBar();
  }

  setPlayerWidth(width) {
    const max = Math.max(360, (this.split.clientWidth || innerWidth) - 420);
    this.playerWidth = Math.round(Math.max(360, Math.min(max, width)));
    this.split.style.setProperty('--player-width', `${this.playerWidth}px`);
  }

  /** Rewrites every package from scratch, dropping stale copies of resources (SCICompanion's "Rebuild resources"). */
  async rebuildResources() {
    const game = workspace.game;
    const before = [...game.files.entries()].filter(([p]) => /^resource\.\d{3}$/i.test(p)).reduce((n, [, f]) => n + f.length, 0);
    await this.guard((async () => {
      game.rebuild({ consolidate: false });
      await workspace.persistNow();
      const after = [...game.files.entries()].filter(([p]) => /^resource\.\d{3}$/i.test(p)).reduce((n, [, f]) => n + f.length, 0);
      workspace.log(`Rebuilt the resource packages: ${formatBytes(before)} before, ${formatBytes(after)} after.`, 'success');
      toast('Resource packages rebuilt.', 'success');
    })());
  }

  async closeGame() {
    if (workspace.hasDirtyTabs) {
      const ok = await confirmDialog('Close game?', 'Some editors have unsaved changes that will be lost.', { okLabel: 'Close anyway', danger: true });
      if (!ok) return;
    }
    await workspace.closeGame();
  }

  // ---- tabs --------------------------------------------------------------------------------------

  renderTabs() {
    if (!workspace.game) return;
    fill(this.tabstrip, ...workspace.tabs.map((tab) => {
      const active = tab.id === workspace.activeTabId;
      const el = h('div', {
        class: `tab${active ? ' active' : ''}${tab.dirty ? ' dirty' : ''}`,
        role: 'tab',
        tabIndex: active ? 0 : -1,
        'aria-selected': String(active),
        title: tab.path ?? tab.title,
        onclick: () => workspace.activateTab(tab.id),
        onauxclick: (e) => { if (e.button === 1) this.closeTab(tab.id); },
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') workspace.activateTab(tab.id); },
      }, h('span', { class: 'tab-title' }, tab.title));
      if (tab.kind !== 'explorer') {
        el.append(h('button', {
          type: 'button',
          class: 'tab-close',
          title: 'Close',
          'aria-label': `Close ${tab.title}`,
          onclick: (e) => { e.stopPropagation(); this.closeTab(tab.id); },
        }, tab.dirty ? h('span', { class: 'dirty-dot' }) : null, icon('close')));
      }
      if (active) queueMicrotask(() => el.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
      return el;
    }));
    this.syncPanels();
  }

  async syncPanels() {
    const game = workspace.game;
    for (const tab of workspace.tabs) {
      if (!tab.element && tab.id === workspace.activeTabId) {
        // Create lazily, the first time a tab is shown.
        const placeholder = h('div', { class: 'editor loading' }, 'Loading…');
        tab.element = placeholder;
        this.panels.append(placeholder);
        try {
          const element = tab.kind === 'explorer' ? document.createElement('sc-explorer') : await createEditorElement(tab, game);
          if (!workspace.tabs.includes(tab)) { placeholder.remove(); continue; }
          placeholder.replaceWith(element);
          tab.element = element;
          await element.open?.({ workspace, game, tab });
          // Editors can replace themselves (error -> hex fallback); track the live element.
        } catch (e) {
          placeholder.classList.remove('loading');
          placeholder.replaceChildren(h('div', { class: 'empty-state' }, h('h2', null, 'Could not open this tab'), h('p', null, e.message)));
        }
      }
    }
    for (const tab of workspace.tabs) {
      if (!tab.element) continue;
      const active = tab.id === workspace.activeTabId;
      const wasHidden = tab.element.hidden;
      tab.element.hidden = !active;
      if (active && wasHidden !== false) tab.element.activate?.();
      else if (active && !tab._activated) tab.element.activate?.();
      if (!active && !wasHidden) tab.element.deactivate?.();
      tab._activated = active;
      if (active && tab.pendingReveal && tab.element.reveal) {
        tab.element.reveal(tab.pendingReveal);
        tab.pendingReveal = null;
      }
    }
    this.renderStatus();
  }

  async closeTab(id) {
    const tab = workspace.tabs.find((t) => t.id === id);
    if (!tab || tab.kind === 'explorer') return;
    if (tab.dirty) {
      const choice = await showCloseDialog(tab.title);
      if (choice === 'cancel') return;
      if (choice === 'save' && !(await tab.element?.save?.())) return;
    }
    tab.element?.deactivate?.();
    workspace.removeTab(id);
  }

  async saveAll() {
    let count = 0;
    for (const tab of workspace.tabs) {
      if (tab.dirty && (await tab.element?.save?.())) count++;
    }
    await workspace.persistNow();
    toast(count ? `Saved ${count} editor${count === 1 ? '' : 's'}.` : 'Everything is already saved.', 'success');
  }

  // ---- output & status ---------------------------------------------------------------------------

  toggleOutput(show = this.outputPane.hidden) {
    this.outputPane.hidden = !show;
    this.outputToggle.classList.toggle('active', show);
    if (show) this.outputList.scrollTop = this.outputList.scrollHeight;
  }

  renderOutput(detail) {
    fill(this.outputList, ...workspace.output.map((line) => {
      const row = h('div', { class: `output-line ${line.level}` },
        h('time', null, timeFormat.format(line.time)),
        h('span', { class: 'output-text' }, line.text));
      if (line.link) {
        row.classList.add('linked');
        row.tabIndex = 0;
        row.addEventListener('click', line.link);
        row.addEventListener('keydown', (e) => { if (e.key === 'Enter') line.link(); });
      }
      return row;
    }));
    this.outputList.scrollTop = this.outputList.scrollHeight;
    const errors = workspace.output.filter((l) => l.level === 'error').length;
    this.outputToggle.textContent = errors ? `Output (${errors} error${errors === 1 ? '' : 's'})` : 'Output';
    this.outputToggle.classList.toggle('has-errors', errors > 0);
    if (detail?.level === 'error') this.toggleOutput(true);
  }

  renderStatus() {
    const game = workspace.game;
    if (!game) {
      this.statusLeft.textContent = 'No game open';
      this.statusRight.textContent = '';
      return;
    }
    const dirty = workspace.tabs.filter((t) => t.dirty).length;
    this.statusLeft.textContent = dirty ? `${dirty} unsaved editor${dirty === 1 ? '' : 's'}` : 'All changes saved to this browser';
    const folder = workspace.linkedFolderName;
    const pending = workspace.unsyncedPaths.size + workspace.unsyncedDeletes.size;
    this.statusRight.textContent = folder
      ? (pending ? `${pending} file${pending === 1 ? '' : 's'} not yet written to "${folder}"` : `In sync with "${folder}"`)
      : '';
  }

  // ---- keyboard, theme, drop -----------------------------------------------------------------------

  onKeyDown(event) {
    if (document.querySelector('dialog[open]')) return;
    const tab = workspace.activeTab;
    // F5 runs the game. With the game's screen focused the key never gets here: there it is the game's.
    if (event.key === 'F5' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && workspace.game) {
      event.preventDefault();
      this.runGame();
      return;
    }
    if (cmdKey(event) && event.shiftKey && event.key.toLowerCase() === 'f' && workspace.game) {
      event.preventDefault();
      workspace.openTool('find', 'Find in files');
      return;
    }
    if (cmdKey(event) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (event.shiftKey) this.saveAll();
      else if (tab?.element?.save) Promise.resolve(tab.element.save()).then(() => workspace.persistNow());
      return;
    }
    if (!tab?.element) return;
    // Keys typed in the game panel are not for the editor in the active tab.
    if (event.target instanceof Element && event.target.closest('sc-game-player')) return;
    const inText = event.target instanceof HTMLElement && event.target.matches('input, textarea, select, [contenteditable]');
    if (tab.element.handleKey?.(event, { inText })) {
      event.preventDefault();
      return;
    }
    if (inText) return;
    if (cmdKey(event) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) tab.element.redo?.();
      else tab.element.undo?.();
    } else if (cmdKey(event) && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      tab.element.redo?.();
    }
  }

  applyTheme(theme) {
    this.theme = theme;
    if (theme === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    const dark = theme === 'dark' || (theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
    this.themeButton.replaceChildren(icon(dark ? 'sun' : 'moon'));
    this.themeButton.title = `Theme: ${theme}. Click to switch.`;
  }

  cycleTheme() {
    const next = { auto: 'light', light: 'dark', dark: 'auto' }[this.theme] ?? 'auto';
    localStorage.setItem('sci-theme', next);
    this.applyTheme(next);
  }

  setupDrop() {
    let depth = 0;
    const isFileDrag = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
    // Editors that accept file drops themselves (image import) mark their drop targets with data-file-drop.
    const editorTarget = (e) => e.target instanceof Element && e.target.closest('[data-file-drop]');
    window.addEventListener('dragenter', (e) => {
      if (!isFileDrag(e) || editorTarget(e)) return;
      depth++;
      this.dropOverlay.hidden = false;
    });
    window.addEventListener('dragleave', (e) => {
      if (!isFileDrag(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) this.dropOverlay.hidden = true;
    });
    window.addEventListener('dragover', (e) => { if (isFileDrag(e)) e.preventDefault(); });
    window.addEventListener('drop', async (e) => {
      if (!isFileDrag(e) || editorTarget(e)) return;
      e.preventDefault();
      depth = 0;
      this.dropOverlay.hidden = true;
      try {
        const source = await filesFromDrop(e.dataTransfer);
        if (!source) return;
        const looksLikeGame = [...source.files.keys()].some((p) => p.toLowerCase() === 'resource.map');
        if (looksLikeGame) {
          if (workspace.game && workspace.hasDirtyTabs && !(await confirmDialog('Open another game?', 'Unsaved editor changes in the current game will be lost.', { okLabel: 'Open', danger: true }))) return;
          await workspace.importGame(source);
        } else if (workspace.game) {
          // Loose files dropped onto an open game: treat them as resources to import.
          const { importResources } = await import('../app/resource-actions.js');
          await importResources(null, [...e.dataTransfer.files]);
        } else {
          await alertDialog('Not an SCI game', 'That doesn\'t contain a resource.map file. Drop the folder (or a zip of the folder) that holds the game\'s resource.map and resource.000/001 files.');
        }
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }
}

/** @returns {Promise<'save'|'discard'|'cancel'>} */
function showCloseDialog(title) {
  return new Promise((resolve) => {
    const dialog = h('dialog', { class: 'dialog' },
      h('form', { method: 'dialog' },
        h('header', null, h('h2', null, 'Unsaved changes')),
        h('div', { class: 'dialog-body' }, h('p', null, `Save the changes to ${title} before closing?`)),
        h('footer', null,
          h('button', { class: 'btn', value: 'cancel' }, 'Cancel'),
          h('button', { class: 'btn danger', value: 'discard' }, 'Discard'),
          h('button', { class: 'btn primary', value: 'save', autofocus: true }, 'Save'))));
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue || 'cancel');
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

customElements.define('sc-app', App);
