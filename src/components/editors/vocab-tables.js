// Read-only viewers for the "system" vocab resources: selector names (997), kernel names (999)
// and the class table (996). These are maintained by the compiler rather than edited by hand.

import { h, fill, debounce } from '../../app/dom.js';
import { getLookups, openScript } from '../../app/script-project.js';
import { ResourceType } from '../../lib/core/resource-types.js';

export const VOCAB_CLASS_TABLE = 996;
export const VOCAB_SELECTORS = 997;
export const VOCAB_KERNELS = 999;

export class VocabTableViewer extends HTMLElement {
  async open({ workspace, game, tab }) {
    this.workspace = workspace;
    this.game = game;
    this.dirty = false;
    this.classList.add('editor');
    const lookups = getLookups(game);
    let title;
    let columns;
    let rows;
    try {
      if (tab.number === VOCAB_SELECTORS) {
        title = 'Selector names';
        columns = ['Selector', 'Name'];
        rows = lookups.selectors.names.map((name, i) => (name === null ? null : [i, name])).filter(Boolean);
      } else if (tab.number === VOCAB_KERNELS) {
        title = 'Kernel functions';
        columns = ['Number', 'Name'];
        rows = lookups.kernels.names.map((name, i) => [i, name]);
      } else {
        title = 'Class table';
        columns = ['Species', 'Class', 'Script'];
        const classes = new Map(lookups.getClasses().map((c) => [c.species, c]));
        rows = lookups.classTable.scripts.map((script, species) => {
          const cls = classes.get(species);
          return [species, cls?.name ?? '', { script }];
        });
      }
    } catch (e) {
      fill(this, h('div', { class: 'toolbar' }), h('div', { class: 'empty-state' }, h('h2', null, 'Could not read this vocab resource'), h('p', null, e.message)));
      return;
    }
    const tbody = h('tbody');
    const count = h('span', { class: 'badge' });
    const render = (filter) => {
      const f = filter.trim().toLowerCase();
      const shown = f ? rows.filter((r) => r.some((c) => String(typeof c === 'object' ? c.script : c).toLowerCase().includes(f))) : rows;
      count.textContent = `${shown.length} of ${rows.length}`;
      fill(tbody, shown.slice(0, 3000).map((r) => h('tr', null, r.map((cell, i) => {
        if (typeof cell === 'object') {
          const name = game.getResourceName(ResourceType.Script, cell.script);
          return h('td', null, cell.script === 0xffff ? '' : h('a', { href: '#', onclick: (e) => { e.preventDefault(); openScript(workspace, cell.script); } }, name ? `${name} (${cell.script})` : String(cell.script)));
        }
        return h('td', { class: i === 0 ? 'num' : '' }, typeof cell === 'number' ? String(cell) : h('code', null, cell));
      }))));
    };
    const search = h('input', { type: 'search', placeholder: 'Filter…', 'aria-label': 'Filter', oninput: debounce(() => render(search.value), 80) });
    fill(this,
      h('div', { class: 'toolbar' },
        h('strong', null, title),
        h('span', { class: 'badge' }, `vocab ${tab.number}`),
        h('span', { class: 'hint' }, 'Maintained automatically when scripts are compiled.'),
        h('span', { class: 'spacer' }), count, search),
      h('div', { class: 'table-scroll' }, h('table', { class: 'grid vocab-table' },
        h('thead', null, h('tr', null, columns.map((c, i) => h('th', { class: i === 0 ? 'num' : '' }, c)))), tbody)));
    render('');
  }

  save() { return true; }
  activate() {}
  deactivate() {}
  handleKey() { return false; }
}

customElements.define('sc-vocab-table-viewer', VocabTableViewer);
