// Text resource editor: an ordered list of strings addressed by index from scripts.

import { h, button, fill } from '../../app/dom.js';
import { ResourceEditor } from './base.js';
import { readText, writeText, moveStringUp, moveStringDown, deleteString } from '../../lib/resources/text.js';

export class TextEditor extends ResourceEditor {
  decode(bytes, version) { return readText(bytes, version); }
  encode(model, version) { return writeText(model, version); }

  build() {
    this.selected = 0;
    this.tbody = h('tbody');
    this.count = h('span', { class: 'badge' });
    this.moveUp = button('', { iconName: 'up', title: 'Move up', onclick: () => this.move(-1) });
    this.moveDown = button('', { iconName: 'down', title: 'Move down', onclick: () => this.move(1) });
    this.del = button('Delete', { iconName: 'trash', onclick: () => this.remove() });
    this.replaceChildren(
      h('div', { class: 'toolbar' },
        this.historyButtons(),
        h('span', { class: 'sep' }),
        button('Add string', { iconName: 'plus', onclick: () => this.add() }),
        this.moveUp, this.moveDown, this.del,
        h('span', { class: 'spacer' }),
        this.count,
        h('span', { class: 'hint' }, 'Scripts refer to these strings by index, so reordering changes what they display.')),
      h('div', { class: 'table-scroll' },
        h('table', { class: 'grid text-table' },
          h('thead', null, h('tr', null, h('th', { class: 'num' }, '#'), h('th', null, 'Text'))),
          this.tbody)));
  }

  refresh() {
    const strings = this.model.strings;
    this.selected = Math.max(0, Math.min(this.selected, strings.length - 1));
    this.count.textContent = `${strings.length} string${strings.length === 1 ? '' : 's'}`;
    fill(this.tbody, strings.map((text, i) => {
      const area = h('textarea', {
        rows: 1,
        value: text,
        spellcheck: true,
        'aria-label': `String ${i}`,
        onfocus: () => this.select(i),
        onchange: () => {
          if (area.value === this.model.strings[i]) return;
          // Keep focus where it is: the row already shows the new text.
          this.mutate((m) => { m.strings[i] = area.value.replace(/\r\n?/g, '\n'); }, { refresh: false });
        },
      });
      return h('tr', { 'aria-selected': String(i === this.selected), onclick: () => this.select(i) },
        h('td', { class: 'num' }, String(i)),
        h('td', null, area));
    }));
    this.syncButtons();
  }

  select(index) {
    this.selected = index;
    [...this.tbody.children].forEach((row, i) => row.setAttribute('aria-selected', String(i === index)));
    this.syncButtons();
  }

  syncButtons() {
    const n = this.model.strings.length;
    this.moveUp.disabled = this.selected <= 0;
    this.moveDown.disabled = this.selected >= n - 1;
    this.del.disabled = n === 0;
  }

  add() {
    this.mutate((m) => { m.strings.push(''); });
    this.select(this.model.strings.length - 1);
    this.tbody.lastElementChild?.querySelector('textarea')?.focus();
  }

  move(direction) {
    const i = this.selected;
    this.mutate((m) => { if (direction < 0) moveStringUp(m, i); else moveStringDown(m, i); });
    this.select(i + direction);
  }

  remove() {
    const i = this.selected;
    this.mutate((m) => { deleteString(m, i); });
  }
}

customElements.define('sc-text-editor', TextEditor);
