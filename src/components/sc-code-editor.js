// A dependency-free code editor: a native <textarea> (so IME, undo, selection and accessibility
// are the browser's) laid over a <pre> holding the same text in a single text node. Syntax colours,
// bracket matching, find results and error squiggles are painted with the CSS Custom Highlight API
// on that text node, so there's no per-token DOM.

import { h, icon, button, cmdKey } from '../app/dom.js';

const LINE_HEIGHT = 18;
const supportsHighlights = typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined';

// Highlights are document-global, so every visible editor contributes its ranges to shared, named ones.
const registry = new Map(); // editor -> Map<name, StaticRange[]>
let registryDirty = false;

function flushRegistry() {
  registryDirty = false;
  if (!supportsHighlights) return;
  const merged = new Map();
  for (const [editor, groups] of registry) {
    if (!editor.isConnected) {
      registry.delete(editor);
      continue;
    }
    for (const [name, ranges] of groups) {
      let list = merged.get(name);
      if (!list) merged.set(name, (list = []));
      for (const r of ranges) list.push(r);
    }
  }
  for (const name of [...CSS.highlights.keys()]) if (name.startsWith('ce-') && !merged.has(name)) CSS.highlights.delete(name);
  for (const [name, ranges] of merged) {
    const highlight = new Highlight(...ranges);
    // Marks sit above syntax colours.
    highlight.priority = name.startsWith('ce-tok-') ? 0 : 1;
    CSS.highlights.set(name, highlight);
  }
}

function scheduleRegistry() {
  if (registryDirty) return;
  registryDirty = true;
  queueMicrotask(flushRegistry);
}

const OPEN = '([{';
const CLOSE = ')]}';

export class CodeEditor extends HTMLElement {
  constructor() {
    super();
    /** @type {(text: string) => Array<{type: string, start: number, end: number}>} */
    this.tokenizer = null;
    /** @type {Array<{line: number, col?: number, length?: number, message: string, severity?: 'error'|'warning'}>} */
    this._markers = [];
    this._tokens = [];
    this._built = false;
    this._pendingValue = '';
    this._readOnly = false;
    this._findMatches = [];
  }

  connectedCallback() {
    if (this._built) {
      this.update();
      return;
    }
    this._built = true;
    this.classList.add('code-editor');
    this.textNode = document.createTextNode('');
    this.pre = h('pre', { class: 'ce-text', 'aria-hidden': 'true' });
    this.pre.append(this.textNode);
    this.input = h('textarea', {
      class: 'ce-input',
      spellcheck: false,
      wrap: 'off',
      autocapitalize: 'off',
      autocomplete: 'off',
      'aria-label': this.getAttribute('aria-label') ?? 'Code editor',
    });
    this.input.readOnly = this._readOnly;
    this.gutter = h('pre', { class: 'ce-gutter', 'aria-hidden': 'true' });
    this.lineMark = h('div', { class: 'ce-current-line' });
    this.rangeMark = h('div', { class: 'ce-line-range', hidden: true });
    this.content = h('div', { class: 'ce-content' }, this.rangeMark, this.lineMark, this.pre, this.input);
    this.scroller = h('div', { class: 'ce-scroller' }, this.gutter, this.content);
    this.findBar = this.buildFindBar();
    this.append(this.scroller, this.findBar);

    this.input.value = this._pendingValue;
    this.input.setSelectionRange(0, 0);
    this.input.addEventListener('input', () => this.update());
    this.input.addEventListener('keydown', (e) => this.onKeyDown(e));
    document.addEventListener('selectionchange', this._onSelection = () => {
      if (document.activeElement === this.input) this.onCursorMoved();
    });
    this.update();
    this.paintRange();
  }

  disconnectedCallback() {
    registry.delete(this);
    scheduleRegistry();
    // Re-registered by connectedCallback -> update() if the element is moved rather than removed.
  }

  // ---- public API --------------------------------------------------------------------------------

  get value() { return this._built ? this.input.value : this._pendingValue; }
  set value(text) { this.setValue(text); }

  /** Replaces the whole text (clears the native undo history). */
  setValue(text) {
    this._pendingValue = text;
    if (!this._built) return;
    this.input.value = text;
    this.input.setSelectionRange(0, 0);
    this.update();
  }

  get readOnly() { return this._readOnly; }
  set readOnly(value) {
    this._readOnly = Boolean(value);
    if (this._built) this.input.readOnly = this._readOnly;
  }

  get markers() { return this._markers; }
  set markers(list) {
    this._markers = list ?? [];
    if (this._built) this.paint();
  }

  focus() { this.input?.focus(); }

  /** Moves the caret to a 1-based line (and optional 1-based column) and scrolls it into view. */
  goTo(line, col = 1, length = 0) {
    const offset = this.offsetOf(line, col);
    this.input.focus();
    this.input.setSelectionRange(offset, offset + length);
    this.revealOffset(offset);
    this.onCursorMoved();
  }

  /**
   * Marks a block of lines (1-based, inclusive) with a background, e.g. the method a debugger is in.
   * Call without arguments to clear it. The caret and the focus stay where they are.
   */
  highlightLines(from = 0, to = from) {
    this._range = from > 0 ? [from, Math.max(from, to)] : null;
    if (this._built) this.paintRange();
  }

  paintRange() {
    const range = this._range;
    this.rangeMark.hidden = !range;
    if (!range) return;
    this.rangeMark.style.translate = `0 ${(range[0] - 1) * LINE_HEIGHT}px`;
    this.rangeMark.style.height = `${(range[1] - range[0] + 1) * LINE_HEIGHT}px`;
  }

  /** Scrolls a 1-based line into view without moving the caret or taking the focus. */
  revealLine(line) {
    if (this._built) this.revealOffset(this.offsetOf(line));
  }

  /** @returns {{line: number, col: number, offset: number}} 1-based */
  get cursor() {
    const offset = this.input.selectionStart;
    const before = this.input.value.slice(0, offset);
    const line = before.split('\n').length;
    return { line, col: offset - before.lastIndexOf('\n'), offset };
  }

  offsetOf(line, col = 1) {
    const text = this.input.value;
    let offset = 0;
    for (let i = 1; i < line; i++) {
      const next = text.indexOf('\n', offset);
      if (next < 0) return text.length;
      offset = next + 1;
    }
    const end = text.indexOf('\n', offset);
    return Math.min(offset + col - 1, end < 0 ? text.length : end);
  }

  revealOffset(offset) {
    const line = this.input.value.slice(0, offset).split('\n').length - 1;
    const top = line * LINE_HEIGHT;
    const view = this.scroller;
    if (top < view.scrollTop + LINE_HEIGHT * 2 || top > view.scrollTop + view.clientHeight - LINE_HEIGHT * 3) {
      view.scrollTop = Math.max(0, top - view.clientHeight / 3);
    }
  }

  /** Inserts text at the selection through the browser's editing pipeline so native undo keeps working. */
  insertText(text) {
    this.input.focus();
    if (!document.execCommand('insertText', false, text)) {
      this.input.setRangeText(text, this.input.selectionStart, this.input.selectionEnd, 'end');
      this.input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  // ---- rendering ---------------------------------------------------------------------------------

  update() {
    const text = this.input.value;
    // A trailing newline needs a following character for the <pre> to give that last line height.
    this.textNode.data = text.endsWith('\n') || text === '' ? `${text} ` : text;
    const lines = text.split('\n').length;
    if (lines !== this._lineCount) {
      this._lineCount = lines;
      let numbers = '';
      for (let i = 1; i <= lines; i++) numbers += `${i}\n`;
      this.gutter.textContent = numbers;
    }
    try {
      this._tokens = this.tokenizer ? this.tokenizer(text) : [];
    } catch {
      this._tokens = [];
    }
    if (!this.findBar.hidden) this.runFind(false);
    this.paint();
    this.onCursorMoved();
  }

  paint() {
    if (!supportsHighlights) return;
    const node = this.textNode;
    const max = node.length;
    const range = (start, end) => new StaticRange({ startContainer: node, startOffset: Math.min(start, max), endContainer: node, endOffset: Math.min(end, max) });
    const groups = new Map();
    const add = (name, start, end) => {
      if (end <= start) return;
      let list = groups.get(name);
      if (!list) groups.set(name, (list = []));
      list.push(range(start, end));
    };
    for (const t of this._tokens) add(`ce-tok-${t.type}`, t.start, t.end);
    for (const m of this._markers) {
      const start = this.offsetOf(m.line, m.col ?? 1);
      let length = m.length ?? 0;
      if (!length) {
        // No extent given: underline the rest of the word, or at least one character.
        const rest = /^[^\s()]+/.exec(this.input.value.slice(start));
        length = rest ? rest[0].length : 1;
      }
      add(m.severity === 'warning' ? 'ce-warning' : 'ce-error', start, start + length);
    }
    for (const [start, end] of this._findMatches) add('ce-find', start, end);
    if (this._bracketPair) for (const offset of this._bracketPair) add('ce-bracket', offset, offset + 1);
    registry.set(this, groups);
    scheduleRegistry();
    // Gutter markers.
    const errorLines = new Map();
    for (const m of this._markers) if (!errorLines.has(m.line)) errorLines.set(m.line, m);
    for (const el of this.content.querySelectorAll('.ce-line-marker')) el.remove();
    for (const [line, m] of errorLines) {
      this.content.append(h('div', {
        class: `ce-line-marker ${m.severity === 'warning' ? 'warning' : 'error'}`,
        title: m.message,
        style: { top: `${(line - 1) * LINE_HEIGHT}px` },
      }));
    }
  }

  onCursorMoved() {
    if (!this._built) return;
    const { line, col, offset } = this.cursor;
    this.lineMark.style.translate = `0 ${(line - 1) * LINE_HEIGHT}px`;
    const pair = this.findBracketPair(offset);
    const changed = String(pair) !== String(this._bracketPair);
    this._bracketPair = pair;
    if (changed) this.paint();
    if (line !== this._lastLine || col !== this._lastCol) {
      this._lastLine = line;
      this._lastCol = col;
      this.dispatchEvent(new CustomEvent('cursor', { detail: { line, col, offset } }));
    }
  }

  /** Finds the bracket at/before the caret and its partner, ignoring brackets inside strings and comments. */
  findBracketPair(offset) {
    const text = this.input.value;
    if (text.length > 400_000) return null;
    const inert = (pos) => {
      // Binary search the token list for a string/comment covering pos.
      let lo = 0;
      let hi = this._tokens.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const t = this._tokens[mid];
        if (pos < t.start) hi = mid - 1;
        else if (pos >= t.end) lo = mid + 1;
        else return t.type === 'string' || t.type === 'comment' || t.type === 'said';
      }
      return false;
    };
    for (const pos of [offset, offset - 1]) {
      const ch = text[pos];
      if (ch === undefined || inert(pos)) continue;
      const open = OPEN.indexOf(ch);
      const close = CLOSE.indexOf(ch);
      if (open >= 0) {
        let depth = 0;
        for (let i = pos; i < text.length; i++) {
          if (text[i] === ch && !inert(i)) depth++;
          else if (text[i] === CLOSE[open] && !inert(i) && --depth === 0) return [pos, i];
        }
        return [pos];
      }
      if (close >= 0) {
        let depth = 0;
        for (let i = pos; i >= 0; i--) {
          if (text[i] === ch && !inert(i)) depth++;
          else if (text[i] === OPEN[close] && !inert(i) && --depth === 0) return [i, pos];
        }
        return [pos];
      }
    }
    return null;
  }

  // ---- editing keys ------------------------------------------------------------------------------

  onKeyDown(event) {
    if (cmdKey(event) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      event.stopPropagation();
      this.openFind();
      return;
    }
    if (cmdKey(event) && event.key.toLowerCase() === 'g') {
      event.preventDefault();
      this.promptGoToLine();
      return;
    }
    if (event.key === 'Escape' && !this.findBar.hidden) {
      this.closeFind();
      return;
    }
    if (this._readOnly) return;
    const input = this.input;
    if (event.key === 'Tab' && !cmdKey(event) && !event.altKey) {
      event.preventDefault();
      const { selectionStart: start, selectionEnd: end, value } = input;
      if (start === end && !event.shiftKey) {
        this.insertText('\t');
        return;
      }
      // Indent / outdent every line touched by the selection.
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const lineEnd = end > start && value[end - 1] === '\n' ? end - 1 : end;
      const block = value.slice(lineStart, lineEnd);
      const changed = event.shiftKey
        ? block.replace(/^(\t| {1,4})/gm, '')
        : block.replace(/^(?=.)/gm, '\t');
      input.setSelectionRange(lineStart, lineEnd);
      this.insertText(changed);
      input.setSelectionRange(lineStart, lineStart + changed.length);
      return;
    }
    if (event.key === 'Enter' && !cmdKey(event) && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      const { selectionStart: start, value } = input;
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const indent = /^[ \t]*/.exec(value.slice(lineStart, start))[0];
      this.insertText(`\n${indent}`);
      return;
    }
    if (cmdKey(event) && event.key === '/') {
      // Toggle line comments (;;) on the selected lines.
      event.preventDefault();
      const { selectionStart: start, selectionEnd: end, value } = input;
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      let lineEnd = value.indexOf('\n', Math.max(end - 1, start));
      if (lineEnd < 0) lineEnd = value.length;
      const block = value.slice(lineStart, lineEnd);
      const lines = block.split('\n');
      const all = lines.every((l) => /^\s*;/.test(l) || !l.trim());
      const changed = lines.map((l) => (all ? l.replace(/^(\s*);+ ?/, '$1') : l.trim() ? l.replace(/^(\s*)/, '$1;;; ') : l)).join('\n');
      input.setSelectionRange(lineStart, lineEnd);
      this.insertText(changed);
      input.setSelectionRange(lineStart, lineStart + changed.length);
    }
  }

  promptGoToLine() {
    const bar = this.findBar;
    this.openFind();
    this.findInput.value = ':';
    this.findInput.setSelectionRange(1, 1);
    void bar;
  }

  // ---- find / replace ----------------------------------------------------------------------------

  buildFindBar() {
    this.findInput = h('input', { type: 'text', placeholder: 'Find  (or :line)', 'aria-label': 'Find', spellcheck: false });
    this.replaceInput = h('input', { type: 'text', placeholder: 'Replace with', 'aria-label': 'Replace with', spellcheck: false });
    this.findCount = h('span', { class: 'ce-find-count' });
    this.caseToggle = h('button', { type: 'button', class: 'btn icon', title: 'Match case', 'aria-pressed': 'false', onclick: () => {
      this.caseToggle.setAttribute('aria-pressed', String(this.caseToggle.getAttribute('aria-pressed') !== 'true'));
      this.runFind(true);
    } }, 'Aa');
    this.findInput.addEventListener('input', () => this.runFind(true));
    this.findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const goLine = /^:(\d+)$/.exec(this.findInput.value);
        if (goLine) {
          this.closeFind();
          this.goTo(Number(goLine[1]));
        } else this.findNext(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') this.closeFind();
    });
    this.replaceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this.replaceOne(); }
      else if (e.key === 'Escape') this.closeFind();
    });
    return h('div', { class: 'ce-find', hidden: true, role: 'search' },
      this.findInput, this.caseToggle, this.findCount,
      button('', { iconName: 'up', title: 'Previous match (Shift+Enter)', onclick: () => this.findNext(-1) }),
      button('', { iconName: 'down', title: 'Next match (Enter)', onclick: () => this.findNext(1) }),
      this.replaceInput,
      button('Replace', { onclick: () => this.replaceOne() }),
      button('All', { title: 'Replace all', onclick: () => this.replaceAll() }),
      button('', { iconName: 'close', variant: 'ghost', title: 'Close (Esc)', onclick: () => this.closeFind() }));
  }

  openFind() {
    this.findBar.hidden = false;
    const selected = this.input.value.slice(this.input.selectionStart, this.input.selectionEnd);
    if (selected && !selected.includes('\n')) this.findInput.value = selected;
    this.findInput.focus();
    this.findInput.select();
    this.runFind(false);
  }

  closeFind() {
    this.findBar.hidden = true;
    this._findMatches = [];
    this.paint();
    this.input.focus();
  }

  runFind(jump) {
    const needle = this.findInput.value;
    this._findMatches = [];
    if (needle && !needle.startsWith(':')) {
      const matchCase = this.caseToggle.getAttribute('aria-pressed') === 'true';
      const hay = matchCase ? this.input.value : this.input.value.toLowerCase();
      const n = matchCase ? needle : needle.toLowerCase();
      for (let i = hay.indexOf(n); i >= 0 && this._findMatches.length < 5000; i = hay.indexOf(n, i + n.length)) {
        this._findMatches.push([i, i + n.length]);
      }
    }
    this.findCount.textContent = needle && !needle.startsWith(':') ? `${this._findMatches.length} found` : '';
    this.paint();
    if (jump && this._findMatches.length) {
      const from = this.input.selectionStart;
      const match = this._findMatches.find(([s]) => s >= from) ?? this._findMatches[0];
      this.revealOffset(match[0]);
    }
  }

  findNext(direction) {
    if (!this._findMatches.length) return;
    const { selectionStart: start, selectionEnd: end } = this.input;
    let index;
    if (direction > 0) {
      index = this._findMatches.findIndex(([s]) => s >= end);
      if (index < 0) index = 0;
    } else {
      index = this._findMatches.findLastIndex(([, e]) => e <= start);
      if (index < 0) index = this._findMatches.length - 1;
    }
    const [s, e] = this._findMatches[index];
    this.input.setSelectionRange(s, e);
    this.revealOffset(s);
    this.findCount.textContent = `${index + 1} of ${this._findMatches.length}`;
    this.onCursorMoved();
  }

  replaceOne() {
    if (this._readOnly || !this._findMatches.length) return;
    const { selectionStart: start, selectionEnd: end } = this.input;
    const current = this._findMatches.find(([s, e]) => s === start && e === end);
    if (!current) {
      this.findNext(1);
      return;
    }
    this.insertText(this.replaceInput.value);
    this.findInput.focus();
    this.findNext(1);
  }

  replaceAll() {
    if (this._readOnly || !this._findMatches.length) return;
    const text = this.input.value;
    let out = '';
    let last = 0;
    for (const [s, e] of this._findMatches) {
      out += text.slice(last, s) + this.replaceInput.value;
      last = e;
    }
    out += text.slice(last);
    this.input.focus();
    this.input.select();
    this.insertText(out);
    this.findInput.focus();
  }
}

customElements.define('sc-code-editor', CodeEditor);
