// "Find in files" tool: searches every source file in the project and lists the matches.

import { h, fill, button } from '../app/dom.js';
import { bytesToString } from '../lib/core/stream.js';

const SEARCHABLE = /\.(sc|sh|shm|shp|txt|ini|cfg)$/i;
const MAX_RESULTS = 2000;

export class FindInFiles extends HTMLElement {
  async open({ workspace, game, tab }) {
    this.workspace = workspace;
    this.game = game;
    this.dirty = false;
    this.classList.add('editor', 'find-in-files');
    this.input = h('input', { type: 'search', placeholder: 'Search all source files…', 'aria-label': 'Search text', value: tab.options?.query ?? '', onkeydown: (e) => { if (e.key === 'Enter') this.run(); } });
    this.matchCase = h('input', { type: 'checkbox' });
    this.wholeWord = h('input', { type: 'checkbox' });
    this.summary = h('span', { class: 'badge' });
    this.results = h('div', { class: 'find-results', role: 'list' });
    fill(this,
      h('div', { class: 'toolbar' },
        this.input,
        button('Find', { iconName: 'search', variant: 'primary', onclick: () => this.run() }),
        h('label', { class: 'field' }, this.matchCase, 'Match case'),
        h('label', { class: 'field' }, this.wholeWord, 'Whole word'),
        h('span', { class: 'spacer' }), this.summary),
      this.results);
    if (this.input.value) this.run();
  }

  reveal(options) {
    if (options?.query) {
      this.input.value = options.query;
      this.run();
    }
  }

  activate() { this.input?.focus(); }
  deactivate() {}
  save() { return true; }
  handleKey() { return false; }

  run() {
    const query = this.input.value;
    if (!query) return;
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(this.wholeWord.checked ? `(?<![\\w-])${escaped}(?![\\w-])` : escaped, this.matchCase.checked ? 'g' : 'gi');
    const groups = [];
    let total = 0;
    const paths = [...this.game.files.keys()].filter((p) => SEARCHABLE.test(p)).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    for (const path of paths) {
      if (total >= MAX_RESULTS) break;
      const lines = bytesToString(this.game.files.get(path)).split(/\r?\n/);
      const hits = [];
      for (let i = 0; i < lines.length && total < MAX_RESULTS; i++) {
        re.lastIndex = 0;
        const m = re.exec(lines[i]);
        if (m) {
          hits.push({ line: i + 1, col: m.index + 1, length: m[0].length, text: lines[i] });
          total++;
        }
      }
      if (hits.length) groups.push({ path, hits });
    }
    this.summary.textContent = `${total}${total >= MAX_RESULTS ? '+' : ''} match${total === 1 ? '' : 'es'} in ${groups.length} file${groups.length === 1 ? '' : 's'}`;
    if (!groups.length) {
      fill(this.results, h('div', { class: 'empty-state' }, h('p', null, `Nothing found for "${query}".`)));
      return;
    }
    fill(this.results, groups.map((g) => h('section', { role: 'listitem' },
      h('h4', null, g.path, h('span', { class: 'badge' }, String(g.hits.length))),
      g.hits.map((hit) => {
        const before = hit.text.slice(0, hit.col - 1).trimStart().slice(-60);
        const match = hit.text.substr(hit.col - 1, hit.length);
        const after = hit.text.slice(hit.col - 1 + hit.length, hit.col - 1 + hit.length + 120);
        return h('button', { type: 'button', class: 'find-hit', onclick: () => this.workspace.openFile(g.path, { line: hit.line, col: hit.col, length: hit.length }) },
          h('span', { class: 'find-line' }, String(hit.line)),
          h('code', null, before, h('mark', null, match), after));
      }))));
  }
}

customElements.define('sc-find-in-files', FindInFiles);
