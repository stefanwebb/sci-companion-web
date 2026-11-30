// The debugger of the game player: step through the running game's scripts and look inside it.
//
// Two panes. "Code": the call stack and, for the entry selected in it, the disassembly of its function
// (current instruction marked; click the gutter for a breakpoint) or the script's source when the game folder
// has one. "Inspect": tabs for the variables of the selected stack entry, an object inspector with search,
// the cast, the breakpoints, memory and the log.
//
// The player sets `host` (src/app/game-host.js) and calls `setShown()`. Everything shown comes from
// `host.debugger` (src/lib/engine/debugger.js), read again whenever the game stops; nothing is cached across
// a restart. Keys while the focus is inside: F8 continue, F10 step over, F11 step into, Shift+F11 step out.

import { h, button, fill, clear } from '../app/dom.js';
import { workspace } from '../app/workspace.js';
import { EngineStatus } from '../app/game-host.js';
import { tokenize, detectLanguage } from '../lib/script/syntax/lexer.js';
import './sc-code-editor.js';

const LIVE_INTERVAL_MS = 500;
/** From this width the code and the inspect tabs are side by side; below it the code is one of the tabs. */
const WIDE_WIDTH = 640;
/** From this width the listing also shows each instruction's bytes. */
const ROOMY_WIDTH = 900;
const MAX_RESULTS = 60;

const hex4 = (n) => n.toString(16).padStart(4, '0');
const logTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });

const TABS = [
  // Only when the debugger is too narrow to show the code beside the other tabs.
  ['code', 'Code'],
  ['variables', 'Variables'],
  ['objects', 'Objects'],
  ['cast', 'Cast'],
  ['breakpoints', 'Breakpoints'],
  ['memory', 'Memory'],
  ['log', 'Log'],
];

const BREAK_KINDS = {
  method: { label: 'Method', placeholder: 'Rm::init', hint: 'Object::method. Stops when that method starts.' },
  kernel: { label: 'Kernel function', placeholder: 'DrawPic', hint: 'Stops when the game calls this interpreter function.' },
  selector: { label: 'Selector', placeholder: 'changeState', hint: 'Stops when any object\'s method of this name starts.' },
};

const reasonText = {
  breakpoint: 'at a breakpoint', kernel: 'at a kernel call', selector: 'at a method breakpoint', step: 'after a step', pause: '',
};

/** A value typed by the user: decimal ("-5", "120") or hexadecimal ("$1f", "0x1f"), as 16 bits. */
function parseValue(text) {
  const t = text.trim();
  let n;
  const hex = /^(?:0x|\$)([0-9a-f]+)$/i.exec(t);
  if (/^-?\d+$/.test(t)) n = parseInt(t, 10);
  else if (hex) n = parseInt(hex[1], 16);
  else throw new Error('Enter a number: decimal (120, -5) or hexadecimal ($1f, 0x1f).');
  if (n < -32768 || n > 65535) throw new Error('A value has 16 bits: -32768 to 65535.');
  return n & 0xffff;
}

export class GameDebugger extends HTMLElement {
  constructor() {
    super();
    /** @type {import('../app/game-host.js').GameHost|null} */
    this._host = null;
    this._built = false;
    this._shown = false;
    this._pending = false;
    this.stack = [];
    this.selected = 0;
    this.tab = 'variables';
    /** The tab last shown other than the code. */
    this.inspectTab = 'variables';
    this.wide = null;
    this.codeView = 'asm';
    /** Address of the object in the inspector, or 0. */
    this.inspected = 0;
    this.search = '';
    this.breakKind = 'method';
    this.sectionsOpen = { params: true, temps: true, locals: true, globals: false };
    this._listingKey = '';
    this._sourcePath = '';
  }

  set host(host) {
    this._host = host;
    for (const type of ['status', 'break', 'restart']) host.addEventListener(type, () => this.invalidate(true));
    host.addEventListener('breakpoints', () => { this.markBreakpoints(); if (this.tab === 'breakpoints') this.renderTab(); if (this.tab === 'objects') this.renderTab(); });
    host.addEventListener('log', () => { if (this.tab === 'log') this.renderTab(); });
  }

  get host() { return this._host; }

  connectedCallback() {
    if (this._built) return;
    this._built = true;
    this.classList.add('game-debugger');
    this.tabIndex = -1;
    this.build();
    this.addEventListener('keydown', (e) => this.onKeyDown(e));
    this._resize = new ResizeObserver(() => this.applyLayout());
    this._resize.observe(this);
    this.applyLayout();
    this.invalidate(true);
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    this._timer = 0;
  }

  /** Side by side when there is room; otherwise the code pane becomes the first tab. */
  applyLayout() {
    if (!this.clientWidth) return; // hidden: nothing to measure
    this.classList.toggle('roomy', this.clientWidth >= ROOMY_WIDTH);
    const wide = this.clientWidth >= WIDE_WIDTH;
    if (wide === this.wide) return;
    this.wide = wide;
    this.classList.toggle('wide', wide);
    this.tabButtons.get('code').hidden = wide;
    this.setTab(wide ? (this.tab === 'code' ? this.inspectTab : this.tab) : 'code');
  }

  /** Called by the player when the pane is shown or hidden. */
  setShown(shown) {
    this._shown = shown;
    clearInterval(this._timer);
    this._timer = 0;
    if (!shown) return;
    // While the game runs, what can be watched (an object, the cast, memory) is read again twice a second.
    this._timer = setInterval(() => this.liveRefresh(), LIVE_INTERVAL_MS);
    this.invalidate(true);
  }

  focus() {
    (this.host?.status === EngineStatus.Paused ? this.continueButton : this.pauseButton)?.focus();
  }

  get status() { return this.host?.status ?? null; }
  get dbg() { return this.host?.debugger ?? null; }
  /** Whether the game stands still with a state worth looking at. */
  get stopped() { return this.status === EngineStatus.Paused || this.status === EngineStatus.Error; }

  // ---- DOM ---------------------------------------------------------------------------------------

  build() {
    this.continueButton = button('Continue', { iconName: 'play', title: 'Continue (F8)', onclick: () => this.host.resume() });
    this.pauseButton = button('', { iconName: 'pause', title: 'Pause', onclick: () => this.host.pause() });
    this.intoButton = button('', { iconName: 'stepInto', title: 'Step into: one instruction (F11)', onclick: () => this.step('into') });
    this.overButton = button('', { iconName: 'stepOver', title: 'Step over: one instruction, running calls to their end (F10)', onclick: () => this.step('over') });
    this.outButton = button('', { iconName: 'stepOut', title: 'Step out: run until this method returns (Shift+F11)', onclick: () => this.step('out') });
    this.where = h('span', { class: 'debug-where', role: 'status' });
    const toolbar = h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'Debugger' },
      h('span', { class: 'group' }, this.continueButton, this.pauseButton),
      h('span', { class: 'group' }, this.intoButton, this.overButton, this.outButton),
      this.where);

    this.stackList = h('div', { class: 'debug-stack', role: 'listbox', 'aria-label': 'Call stack' });
    this.asmButton = button('Disassembly', { pressed: true, onclick: () => this.setCodeView('asm') });
    this.sourceButton = button('Source', { pressed: false, onclick: () => this.setCodeView('source') });
    this.openButton = button('Open in editor', { iconName: 'pencil', title: 'Open this script in the script editor', onclick: () => this.openInEditor() });
    this.codeTitle = h('span', { class: 'debug-code-title' });
    this.listing = h('div', { class: 'debug-listing', tabIndex: 0, 'aria-label': 'Disassembly', onclick: (e) => this.onListingClick(e) });
    this.source = document.createElement('sc-code-editor');
    this.source.readOnly = true;
    this.source.setAttribute('aria-label', 'Script source');
    this.source.tokenizer = (text) => tokenize(text, { language: detectLanguage(text) });
    this.source.hidden = true;
    this.codeEmpty = h('div', { class: 'empty-state' });
    this.codePane = h('section', { class: 'debug-code', 'aria-label': 'Code' },
      h('h3', null, 'Call stack'),
      this.stackList,
      h('div', { class: 'debug-code-bar' }, h('span', { class: 'group' }, this.asmButton, this.sourceButton), this.codeTitle, h('span', { class: 'spacer' }), this.openButton),
      h('div', { class: 'debug-code-body' }, this.listing, this.source, this.codeEmpty));

    this.tabButtons = new Map();
    const tablist = h('div', { class: 'debug-tabs', role: 'tablist', 'aria-label': 'Inspect' }, TABS.map(([id, label]) => {
      const tab = h('button', { type: 'button', role: 'tab', id: `debug-tab-${id}`, 'aria-controls': 'debug-tabpanel', onclick: () => this.setTab(id) }, label);
      this.tabButtons.set(id, tab);
      return tab;
    }));
    tablist.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const ids = TABS.map(([id]) => id).filter((id) => !this.tabButtons.get(id).hidden);
      const next = ids[(ids.indexOf(this.tab) + (e.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
      this.setTab(next);
      this.tabButtons.get(next).focus();
      e.preventDefault();
    });
    this.panel = h('div', { class: 'debug-tabpanel', id: 'debug-tabpanel', role: 'tabpanel', tabIndex: 0 });
    this.panel.addEventListener('change', (e) => this.onValueChange(e));
    this.replaceChildren(toolbar, h('div', { class: 'debug-panes' }, this.codePane, tablist, this.panel));
    this.setTab(this.tab);
  }

  // ---- refreshing --------------------------------------------------------------------------------

  /**
   * Renders once after the current burst of engine events (a step reports "running" and "paused" in one go).
   * @param {boolean} [restack] read the call stack again (the game moved)
   */
  invalidate(restack = false) {
    if (restack) this._restack = true;
    if (this._pending) return;
    this._pending = true;
    queueMicrotask(() => {
      this._pending = false;
      if (this._built && this._shown) this.render();
    });
  }

  render() {
    if (this._restack) {
      this._restack = false;
      this.stack = [];
      this.selected = 0;
      if (this.stopped) {
        // Where it stopped is the first thing to see.
        if (!this.wide && this.tab !== 'code' && this.host.breakReason !== 'pause') this.setTab('code');
        try {
          this.stack = this.dbg.stack();
        } catch (e) {
          this.stack = [];
          this.host.report(`The call stack could not be read: ${e.message}`, 'warning');
        }
      }
    }
    this.renderToolbar();
    this.renderStack();
    this.renderCode();
    this.renderTab();
  }

  liveRefresh() {
    if (!this._shown || this.status !== EngineStatus.Running) return;
    if (!['objects', 'cast', 'memory'].includes(this.tab)) return;
    // Never rebuild a field the user is typing in.
    if (this.panel.contains(document.activeElement) && document.activeElement !== this.panel) return;
    this.renderTab();
  }

  renderToolbar() {
    const status = this.status;
    const paused = status === EngineStatus.Paused;
    this.continueButton.disabled = !paused;
    this.pauseButton.disabled = status !== EngineStatus.Running;
    for (const b of [this.intoButton, this.overButton, this.outButton]) b.disabled = !paused;
    const top = this.stack[0];
    let text = 'The game is not running';
    if (status === EngineStatus.Running) text = 'Running';
    else if (paused) text = `Paused ${reasonText[this.host.breakReason] ?? ''}${top ? ` in ${top.title}` : ''}`.replace(/\s+/g, ' ');
    else if (status === EngineStatus.Error) text = `Stopped with an error: ${this.host.errorInfo?.message ?? ''}`;
    else if (status === EngineStatus.Ended) text = 'The game has ended';
    this.where.textContent = text;
    this.where.title = text;
    this.where.classList.toggle('error', status === EngineStatus.Error);
  }

  step(mode) {
    if (this.status === EngineStatus.Paused) this.host.step(mode);
  }

  onKeyDown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    let handled = true;
    if (event.key === 'F8') { if (this.status === EngineStatus.Paused) this.host.resume(); }
    else if (event.key === 'F10') this.step('over');
    else if (event.key === 'F11') this.step(event.shiftKey ? 'out' : 'into');
    else handled = false;
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  // ---- call stack and code -----------------------------------------------------------------------

  get entry() { return this.stack[this.selected] ?? null; }

  renderStack() {
    if (!this.stack.length) {
      fill(this.stackList, h('div', { class: 'debug-note' }, this.stopped ? 'No script code is running.' : 'Shown when the game is paused.'));
      return;
    }
    fill(this.stackList, this.stack.map((f, i) => h('button', {
      type: 'button',
      role: 'option',
      class: f.kind === 'kernel' ? 'kernel' : '',
      'aria-selected': String(i === this.selected),
      onclick: () => this.selectFrame(i),
    }, h('span', { class: 'frame-title' }, f.title),
    f.kind !== 'kernel' && h('span', { class: 'frame-where' }, `script ${f.script} @${hex4(f.offset ?? 0)}`))));
  }

  selectFrame(index) {
    this.selected = index;
    for (const [i, el] of [...this.stackList.children].entries()) el.setAttribute('aria-selected', String(i === index));
    this.renderCode();
    if (this.tab === 'variables') this.renderTab();
  }

  setCodeView(view) {
    this.codeView = view;
    this.renderCode();
  }

  /** Where the selected stack entry is in its script's source, when the game folder has that source. */
  sourceLocation() {
    const entry = this.entry;
    if (!entry || entry.kind === 'kernel' || entry.script === undefined) return null;
    try {
      return this.dbg.sourceLocation(entry.script, entry.offset);
    } catch {
      return null;
    }
  }

  renderCode() {
    const entry = this.entry;
    const show = (el) => {
      for (const other of [this.listing, this.source, this.codeEmpty]) other.hidden = other !== el;
    };
    const location = this.stopped ? this.sourceLocation() : null;
    this._location = location;
    this.sourceButton.disabled = !location;
    this.sourceButton.title = location ? `Show ${location.path}` : 'The game folder has no source for this script';
    this.openButton.hidden = !location;
    const view = this.codeView === 'source' && location ? 'source' : 'asm';
    this.asmButton.setAttribute('aria-pressed', String(view === 'asm'));
    this.sourceButton.setAttribute('aria-pressed', String(view === 'source'));

    if (!this.stopped || !entry) {
      this.codeTitle.textContent = '';
      this._listingKey = '';
      const status = this.status;
      fill(this.codeEmpty,
        h('p', null, status === EngineStatus.Running ? 'The game is running. Pause it, or set a breakpoint, to see its code.'
          : status === null ? 'Start the game to debug it.'
            : status === EngineStatus.Ended ? 'The game has ended.' : 'No script code is running at this moment.'),
        status === EngineStatus.Running && button('Pause', { iconName: 'pause', onclick: () => this.host.pause() }));
      show(this.codeEmpty);
      return;
    }
    if (entry.kind === 'kernel') {
      this.codeTitle.textContent = entry.title;
      this._listingKey = '';
      fill(this.codeEmpty, h('p', null, `${entry.name} is a kernel function: part of the interpreter, not of the game's scripts. Select the entry below it to see the call.`));
      show(this.codeEmpty);
      return;
    }
    this.codeTitle.textContent = `${entry.function?.name ?? entry.title} · script ${entry.script}`;
    if (view === 'source') {
      this.renderSource(location);
      show(this.source);
    } else {
      this.renderListing(entry);
      show(this.listing);
    }
  }

  renderListing(entry) {
    let listing;
    try {
      listing = this.dbg.listing(entry.script, entry.offset);
    } catch (e) {
      listing = { function: null, lines: [], error: e.message };
    }
    const key = `${entry.script}:${listing.function?.begin ?? -1}:${listing.lines.length}`;
    if (key !== this._listingKey) {
      this._listingKey = key;
      this._listingScript = entry.script;
      if (!listing.lines.length) {
        fill(this.listing, h('div', { class: 'debug-note' }, listing.error ?? `No code was found at offset ${hex4(entry.offset ?? 0)} of script ${entry.script}.`));
      } else {
        fill(this.listing, listing.lines.map((line) => {
          // "3f 01             link 1 // (var $1)": the instruction's bytes, the instruction, a comment.
          const parts = /^(\S+(?: \S+)*?)\s{2,}(.*)$/.exec(line.text);
          const [code, ...comment] = (parts ? parts[2] : line.text).split(' // ');
          return h('div', { class: `asm-line${line.label ? ' label' : ''}`, dataset: { offset: String(line.offset) } },
            h('button', { type: 'button', class: 'asm-bp', title: 'Breakpoint', 'aria-label': `Breakpoint at ${hex4(line.offset)}`, 'aria-pressed': 'false' }),
            h('span', { class: 'asm-offset' }, hex4(line.offset)),
            h('span', { class: 'asm-bytes' }, parts ? parts[1] : ''),
            h('span', { class: 'asm-code' }, code),
            comment.length ? h('span', { class: 'asm-comment' }, `; ${comment.join(' // ')}`) : null);
        }));
      }
    }
    this.markBreakpoints();
    const top = this.selected === 0;
    let current = null;
    for (const row of this.listing.querySelectorAll('.asm-line')) {
      const here = Number(row.dataset.offset) === entry.offset;
      row.classList.toggle('current', here && top);
      row.classList.toggle('caller', here && !top);
      if (here) {
        row.setAttribute('aria-current', 'true');
        current = row;
      } else {
        row.removeAttribute('aria-current');
      }
    }
    current?.scrollIntoView({ block: 'nearest' });
  }

  /** Shows which instructions of the listing have a breakpoint. */
  markBreakpoints() {
    if (!this._built || !this._listingKey) return;
    for (const row of this.listing.querySelectorAll('.asm-line')) {
      const on = this.host.hasBreakpoint(this._listingScript, Number(row.dataset.offset));
      row.classList.toggle('breakpoint', on);
      row.firstElementChild.setAttribute('aria-pressed', String(on));
    }
  }

  onListingClick(event) {
    const gutter = event.target instanceof Element && event.target.closest('.asm-bp');
    if (!gutter) return;
    try {
      this.host.toggleBreakpoint(this._listingScript, Number(gutter.parentElement.dataset.offset));
    } catch (e) {
      this.showError(e);
    }
  }

  renderSource(location) {
    if (this._sourcePath !== location.path || this._sourceGame !== this.host.game) {
      this._sourcePath = location.path;
      this._sourceGame = this.host.game;
      this.source.value = this.host.game.readTextFile(location.path) ?? '';
    }
    this.source.highlightLines(location.line, location.endLine);
    // After the pane is laid out, or the scroll position has nothing to measure against.
    requestAnimationFrame(() => this.source.revealLine(location.line));
  }

  openInEditor() {
    const location = this._location;
    if (!location) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    workspace.openFile(location.path, { line: location.line });
  }

  showError(error) {
    this.host.report(error.message, 'error');
    this.where.textContent = error.message;
    this.where.classList.add('error');
  }

  // ---- inspect tabs ------------------------------------------------------------------------------

  setTab(id) {
    this.tab = id;
    if (id !== 'code') this.inspectTab = id;
    for (const [tabId, el] of this.tabButtons) {
      el.setAttribute('aria-selected', String(tabId === id));
      el.tabIndex = tabId === id ? 0 : -1;
    }
    this.panel.setAttribute('aria-labelledby', `debug-tab-${id}`);
    // Narrow: the code pane takes the place of the tab panel while its tab is selected.
    this.codePane.hidden = !this.wide && id !== 'code';
    this.panel.hidden = id === 'code';
    this.renderTab();
  }

  renderTab() {
    if (!this._built || this.tab === 'code') return;
    const scroll = this.panel.scrollTop;
    try {
      if (!this.dbg && this.tab !== 'log') {
        fill(this.panel, h('div', { class: 'debug-note' }, 'Start the game to look inside it.'));
        return;
      }
      this[`render_${this.tab}`]();
    } catch (e) {
      fill(this.panel, h('div', { class: 'debug-note error' }, `This could not be read from the game: ${e.message}`));
    }
    this.panel.scrollTop = scroll;
  }

  /**
   * One row of a value table: name, value (editable while the game stands still), hex, what it points at.
   * @param {string} [unnamed] what to call a value that has no name, before its index ("global" -> global12)
   */
  valueRow(v, unnamed = 'value') {
    const name = v.name || `${unnamed}${v.index}`;
    const editable = this.status !== EngineStatus.Running && this.status !== null;
    const input = h('input', {
      type: 'text', value: String(v.signed), disabled: !editable, 'aria-label': `Value of ${name}`,
      title: editable ? 'Type a new value and press Enter' : 'Pause the game to change a value',
      dataset: { address: String(v.address), was: String(v.signed) },
    });
    let target = '';
    if (v.object !== undefined) target = h('button', { type: 'button', class: 'debug-link', title: 'Inspect this object', onclick: () => this.inspect(v.value) }, v.object);
    else if (v.string !== undefined) target = h('span', { class: 'debug-string' }, JSON.stringify(v.string));
    return h('tr', null,
      h('td', { class: 'var-name' }, name),
      h('td', { class: 'var-value' }, input),
      h('td', { class: 'var-hex' }, `$${hex4(v.value)}`),
      h('td', { class: 'var-target' }, target));
  }

  valueTable(values, unnamed) {
    return h('table', { class: 'grid debug-values' },
      h('thead', null, h('tr', null, h('th', null, 'Name'), h('th', null, 'Value'), h('th', null, 'Hex'), h('th', null, 'Points at'))),
      h('tbody', null, values.map((v) => this.valueRow(v, unnamed))));
  }

  onValueChange(event) {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.dataset.address === undefined) return;
    try {
      this.dbg.poke(Number(input.dataset.address), parseValue(input.value));
      input.setCustomValidity('');
    } catch (e) {
      input.value = input.dataset.was;
      this.showError(e);
      return;
    }
    // Everything on show may depend on the value: the object a variable points at, the cast, the screen.
    this.renderToolbar();
    this.renderTab();
  }

  render_variables() {
    const entry = this.entry;
    if (!this.stopped) {
      fill(this.panel, h('div', { class: 'debug-note' }, 'Variables are shown when the game is paused.'));
      return;
    }
    if (!entry || entry.kind === 'kernel') {
      fill(this.panel, h('div', { class: 'debug-note' }, 'Select a script entry of the call stack to see its variables.'));
      return;
    }
    const vars = this.dbg.variables(entry);
    const section = (id, title, values, unnamed) => {
      const details = h('details', { class: 'debug-section', open: this.sectionsOpen[id] },
        h('summary', null, title, h('span', { class: 'badge' }, String(values.length))));
      // Hundreds of globals are only built when someone looks at them.
      const build = () => { if (details.open && details.childElementCount === 1 && values.length) details.append(this.valueTable(values, unnamed)); };
      details.addEventListener('toggle', () => {
        this.sectionsOpen[id] = details.open;
        build();
      });
      build();
      return details;
    };
    fill(this.panel,
      entry.object ? h('p', { class: 'debug-self' }, 'self: ',
        h('button', { type: 'button', class: 'debug-link', onclick: () => this.inspect(entry.object) }, entry.objectName || `$${hex4(entry.object)}`)) : null,
      section('params', 'Parameters', vars.params, 'param'),
      section('temps', 'Temporaries', vars.temps, 'temp'),
      section('locals', `Script ${entry.script} variables`, vars.locals, 'local'),
      section('globals', 'Globals', vars.globals, 'global'));
  }

  /** Shows an object in the inspector. */
  inspect(address) {
    this.inspected = address;
    if (this.tab !== 'objects') this.setTab('objects');
    else this.renderTab();
  }

  render_objects() {
    const dbg = this.dbg;
    // The search field is kept across refreshes so typing is not interrupted.
    if (!this.searchInput) {
      this.searchInput = h('input', { type: 'search', placeholder: 'Find an object by name (ego, Rm…)', 'aria-label': 'Find an object by name', value: this.search });
      this.searchInput.addEventListener('input', () => {
        this.search = this.searchInput.value.trim();
        this.renderResults();
      });
      this.results = h('div', { class: 'debug-results' });
      this.objectView = h('div', { class: 'debug-object' });
      this.objectsRoot = h('div', { class: 'debug-objects' }, this.searchInput, this.results, this.objectView);
    }
    if (this.panel.firstElementChild !== this.objectsRoot) fill(this.panel, this.objectsRoot);
    this.renderResults();
    const view = this.objectView;
    if (!this.inspected) {
      // Something to start from: the player's character is global 0 of every SCI game.
      const ego = this.host.engine.state.global(0);
      const egoName = ego ? dbg.object(ego)?.name : null;
      fill(view, h('p', { class: 'debug-note' }, 'Search above, or click an object in the variables or the cast.',
        egoName ? [' ', h('button', { type: 'button', class: 'debug-link', onclick: () => this.inspect(ego) }, `Inspect ${egoName}`)] : null));
      return;
    }
    const object = dbg.object(this.inspected);
    if (!object) {
      fill(view, h('p', { class: 'debug-note' }, `There is no object at $${hex4(this.inspected)} any more (it was disposed, or its script was unloaded).`));
      return;
    }
    const name = object.name || '(unnamed)';
    const hasBreak = (method) => this.host.breakpoints.some((bp) => bp.kind === 'code' && !bp.missing && bp.method?.object === object.name && bp.method?.selector === method);
    fill(view,
      h('h4', null, name,
        h('span', { class: 'badge' }, object.isClass ? 'class' : object.isClone ? 'clone' : 'instance'),
        h('span', { class: 'badge' }, `$${hex4(object.address)}`),
        object.script !== undefined && h('span', { class: 'badge' }, `script ${object.script}`)),
      object.superChain.length ? h('p', { class: 'debug-chain' }, 'of ', object.superChain.map((c, i) => [
        i ? ' › ' : null,
        h('button', { type: 'button', class: 'debug-link', title: 'Inspect this class', onclick: () => this.inspect(c.address) }, c.name || `$${hex4(c.address)}`),
      ])) : null,
      this.valueTable(object.properties, 'property '),
      h('h5', null, 'Methods of its own'),
      object.methods.length
        ? h('div', { class: 'debug-methods' }, object.methods.map((method) => h('button', {
          type: 'button', class: 'btn', 'aria-pressed': String(hasBreak(method)), title: `Break when ${name}::${method} starts`,
          onclick: () => this.toggleMethodBreak(object, method),
        }, method)))
        : h('p', { class: 'debug-note' }, 'None: everything it does is inherited from its classes.'));
  }

  renderResults() {
    if (!this.results) return;
    if (!this.search || !this.dbg) {
      clear(this.results);
      return;
    }
    const found = this.dbg.findObjects(this.search);
    fill(this.results,
      found.slice(0, MAX_RESULTS).map((o) => h('button', {
        type: 'button', class: 'debug-link', 'aria-pressed': String(o.address === this.inspected), onclick: () => this.inspect(o.address),
      }, o.name || '(unnamed)', h('span', { class: 'hint' }, ` $${hex4(o.address)}${o.isClass ? ' class' : o.isClone ? ' clone' : ''}`))),
      !found.length && h('span', { class: 'debug-note' }, 'No object in memory has that name.'),
      found.length > MAX_RESULTS && h('span', { class: 'debug-note' }, `…and ${found.length - MAX_RESULTS} more.`));
  }

  toggleMethodBreak(object, method) {
    try {
      const found = this.dbg.findMethod(object.name, method);
      if (!found) throw new Error(`The code of ${object.name}::${method} was not found in the game's scripts.`);
      this.host.toggleBreakpoint(found.script, found.offset);
    } catch (e) {
      this.showError(e);
    }
  }

  render_cast() {
    const cast = this.dbg.cast();
    if (!cast.length) {
      fill(this.panel, h('div', { class: 'debug-note' }, 'The cast is empty: no actors or props are on screen.'));
      return;
    }
    fill(this.panel, h('table', { class: 'grid debug-cast' },
      h('thead', null, h('tr', null, ['Name', 'x', 'y', 'z', 'View', 'Loop', 'Cel', 'Priority', 'Signal'].map((t, i) => h('th', { class: i ? 'num' : '' }, t)))),
      h('tbody', null, cast.map((o) => h('tr', null,
        h('td', null, h('button', { type: 'button', class: 'debug-link', onclick: () => this.inspect(o.address) }, o.name || `$${hex4(o.address)}`)),
        [o.x, o.y, o.z, o.view, o.loop, o.cel, o.priority].map((n) => h('td', { class: 'num' }, String(n))),
        h('td', { class: 'num' }, `$${hex4(o.signal)}`))))));
  }

  render_breakpoints() {
    const host = this.host;
    if (!this.breakForm) {
      this.breakKindSelect = h('select', { 'aria-label': 'Kind of breakpoint', onchange: () => { this.breakKind = this.breakKindSelect.value; this.syncBreakForm(); } },
        Object.entries(BREAK_KINDS).map(([id, k]) => h('option', { value: id }, k.label)));
      this.breakInput = h('input', { type: 'text', 'aria-label': 'Name', autocomplete: 'off', list: 'debug-break-names' });
      this.breakNames = h('datalist', { id: 'debug-break-names' });
      this.breakHint = h('p', { class: 'hint' });
      this.breakError = h('p', { class: 'error', role: 'alert' });
      this.breakForm = h('form', { class: 'debug-break-form', onsubmit: (e) => { e.preventDefault(); this.addBreakpoint(); } },
        this.breakKindSelect, this.breakInput, this.breakNames, h('button', { type: 'submit', class: 'btn' }, 'Add'));
      this.breakList = h('div', { class: 'debug-break-list' });
      this.breakRoot = h('div', { class: 'debug-breakpoints' }, this.breakForm, this.breakHint, this.breakError, this.breakList);
      this.syncBreakForm();
    }
    if (this.panel.firstElementChild !== this.breakRoot) fill(this.panel, this.breakRoot);
    const label = (bp) => (bp.kind === 'code' ? bp.label : bp.kind === 'kernel' ? `kernel ${bp.name}` : `any ::${bp.name}`);
    fill(this.breakList,
      host.breakpoints.length
        ? h('ul', null, host.breakpoints.map((bp) => h('li', { class: bp.missing ? 'missing' : '' },
          h('span', { class: 'badge' }, bp.kind === 'code' ? 'code' : bp.kind),
          h('span', { class: 'break-label' }, label(bp),
            bp.kind === 'code' && h('span', { class: 'hint' }, ` script ${bp.script} @${hex4(bp.offset)}`),
            bp.missing && h('span', { class: 'hint' }, ' (not in the game as it is now)')),
          // The button goes with its row: keep the focus in the debugger, so its keys carry on working.
          button('', { iconName: 'trash', variant: 'ghost', title: `Remove the breakpoint on ${label(bp)}`, onclick: () => { host.removeBreakpoint(bp); this.panel.focus(); } }))))
        : h('p', { class: 'debug-note' }, 'No breakpoints. Add one by name here, or click in the gutter of the disassembly.'),
      host.breakpoints.length > 1 && button('Remove all', { onclick: () => { host.clearBreakpoints(); this.panel.focus(); } }));
  }

  syncBreakForm() {
    const kind = BREAK_KINDS[this.breakKind];
    this.breakInput.placeholder = kind.placeholder;
    this.breakHint.textContent = `${kind.hint} Breakpoints are kept for this game.`;
    const names = this.breakKind === 'kernel' ? (this.host.engine?.state.kernelNames ?? []).filter(Boolean)
      : this.breakKind === 'selector' ? ['init', 'doit', 'dispose', 'handleEvent', 'changeState', 'cue', 'newRoom', 'doVerb'] : [];
    fill(this.breakNames, [...new Set(names)].sort().map((name) => h('option', { value: name })));
  }

  addBreakpoint() {
    const text = this.breakInput.value;
    this.breakError.textContent = '';
    if (!text.trim()) return;
    try {
      if (this.breakKind === 'method') this.host.addMethodBreakpoint(text);
      else if (this.breakKind === 'kernel') this.host.addKernelBreakpoint(text);
      else this.host.addSelectorBreakpoint(text);
      this.breakInput.value = '';
    } catch (e) {
      this.breakError.textContent = e.message;
    }
  }

  render_memory() {
    const memory = this.dbg.memory();
    const scripts = memory.scripts.slice().sort((a, b) => a.number - b.number);
    fill(this.panel,
      h('dl', { class: 'props debug-memory' },
        h('dt', null, 'Heap free'), h('dd', null, `${memory.free.toLocaleString()} bytes of 65,536`),
        h('dt', null, 'Largest free block'), h('dd', null, `${memory.largest.toLocaleString()} bytes`),
        h('dt', null, 'Scripts loaded'), h('dd', null, String(scripts.length))),
      h('table', { class: 'grid' },
        h('thead', null, h('tr', null, h('th', { class: 'num' }, 'Script'), h('th', null, 'Name'), h('th', { class: 'num' }, 'Bytes'), h('th', { class: 'num' }, 'Objects'))),
        h('tbody', null, scripts.map((s) => h('tr', null,
          h('td', { class: 'num' }, String(s.number)), h('td', null, s.name), h('td', { class: 'num' }, s.size.toLocaleString()), h('td', { class: 'num' }, String(s.objects)))))));
  }

  render_log() {
    const log = this.host.log;
    const atEnd = this.panel.scrollTop + this.panel.clientHeight >= this.panel.scrollHeight - 4;
    fill(this.panel,
      h('div', { class: 'debug-log-bar' },
        h('span', { class: 'hint' }, 'Warnings of the interpreter and what the debugger did.'),
        h('span', { class: 'spacer' }),
        button('Clear', { variant: 'ghost', disabled: !log.length, onclick: () => this.host.clearLog() })),
      log.length
        ? h('div', { class: 'debug-log', role: 'log' }, log.map((line) => h('div', { class: `output-line ${line.level}` },
          h('time', null, logTime.format(line.time)), h('span', { class: 'output-text' }, line.text))))
        : h('p', { class: 'debug-note' }, 'Nothing so far.'));
    if (atEnd) queueMicrotask(() => { this.panel.scrollTop = this.panel.scrollHeight; });
  }
}

customElements.define('sc-game-debugger', GameDebugger);
