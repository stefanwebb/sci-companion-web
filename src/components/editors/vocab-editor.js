// Parser vocabulary editor (vocab.000 / vocab.900): word groups (synonyms) and their grammatical classes.

import { h, button, fill, debounce } from '../../app/dom.js';
import { showMenu, formDialog, toast } from '../../app/dialogs.js';
import { ResourceEditor } from './base.js';
import {
  readVocab000, writeVocab000, listGroups, wordClassInfo, addWordGroup, setGroupWords,
  toggleGroupClass, removeGroup, getWordClassString,
} from '../../lib/resources/vocab000.js';

const ROW_HEIGHT = 30;

export class VocabEditor extends ResourceEditor {
  decode(bytes, version) { return readVocab000(bytes, version); }
  encode(model, version) { return writeVocab000(model, version); }

  build() {
    this.filter = '';
    this.selectedGroup = null;
    this.count = h('span', { class: 'badge' });
    this.filterInput = h('input', {
      type: 'search',
      placeholder: 'Find a word…',
      'aria-label': 'Find a word',
      oninput: debounce(() => { this.filter = this.filterInput.value.trim().toLowerCase(); this.renderRows(true); }, 80),
    });
    this.deleteButton = button('Delete group', { iconName: 'trash', onclick: () => this.deleteGroup() });
    // The vocabulary can hold a couple of thousand groups, so rows are virtualized.
    this.rowsEl = h('div', { class: 'vocab-rows' });
    this.spacer = h('div', { class: 'vocab-spacer' }, this.rowsEl);
    this.scroller = h('div', { class: 'vocab-scroll', tabIndex: 0, onscroll: () => this.renderRows(false) }, this.spacer);
    this.replaceChildren(
      h('div', { class: 'toolbar' },
        this.historyButtons(),
        h('span', { class: 'sep' }),
        button('New word group', { iconName: 'plus', onclick: () => this.newGroup() }),
        this.deleteButton,
        h('span', { class: 'spacer' }),
        this.count,
        this.filterInput),
      h('div', { class: 'vocab-body' },
        h('div', { class: 'vocab-header' }, h('span', null, 'Group'), h('span', null, 'Words (synonyms separated by |)'), h('span', null, 'Word class')),
        this.scroller));
    this._resize = new ResizeObserver(() => this.renderRows(false));
    this._resize.observe(this.scroller);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._resize?.disconnect();
  }

  activate() { this.renderRows(false); }

  refresh() {
    this.groups = listGroups(this.model);
    this.renderRows(true);
  }

  renderRows(resetScroll) {
    if (!this.groups) return;
    const f = this.filter;
    const rows = f ? this.groups.filter((g) => g.words.some((w) => w.includes(f))) : this.groups;
    this.visibleRows = rows;
    this.count.textContent = f ? `${rows.length} of ${this.groups.length} groups` : `${this.groups.length} groups, ${this.model.words.length} words`;
    this.spacer.style.height = `${rows.length * ROW_HEIGHT}px`;
    if (resetScroll && f !== this._lastFilter) this.scroller.scrollTop = 0;
    this._lastFilter = f;
    // Don't yank the row out from under an active edit.
    if (!resetScroll && this.rowsEl.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    const first = Math.max(0, Math.floor(this.scroller.scrollTop / ROW_HEIGHT) - 5);
    const count = Math.ceil(this.scroller.clientHeight / ROW_HEIGHT) + 10;
    this.rowsEl.style.translate = `0 ${first * ROW_HEIGHT}px`;
    fill(this.rowsEl, rows.slice(first, first + count).map((g) => this.renderRow(g)));
    this.deleteButton.disabled = this.selectedGroup === null;
  }

  renderRow(g) {
    const input = h('input', {
      type: 'text',
      value: g.wordString,
      spellcheck: false,
      'aria-label': `Words in group ${g.group}`,
      onfocus: () => this.select(g.group),
      onchange: () => this.editWords(g, input),
      onkeydown: (e) => { if (e.key === 'Enter') input.blur(); },
    });
    return h('div', {
      class: 'vocab-row',
      dataset: { group: String(g.group) },
      'aria-selected': String(g.group === this.selectedGroup),
      onclick: () => this.select(g.group),
    },
    h('span', { class: 'vocab-group' }, String(g.group)),
    input,
    h('button', { type: 'button', class: 'vocab-class', title: 'Change word class', onclick: (e) => this.showClassMenu(e.currentTarget, g) }, g.className || '(none)'));
  }

  select(group) {
    this.selectedGroup = group;
    for (const row of this.rowsEl.children) row.setAttribute('aria-selected', String(Number(row.dataset.group) === group));
    this.deleteButton.disabled = false;
  }

  editWords(g, input) {
    if (input.value.trim() === g.wordString) return;
    let result;
    const ok = this.mutate((m) => {
      result = setGroupWords(m, g.group, input.value);
      if (!result.ok) throw new Error(result.error ?? result.errors?.join('; ') ?? 'Those words are not valid');
    });
    if (!ok) input.value = g.wordString;
  }

  showClassMenu(anchor, g) {
    showMenu(anchor, wordClassInfo.map((c) => ({
      label: `${g.classMask & c.bit ? '✓ ' : '   '}${c.name}`,
      onclick: () => this.mutate((m) => { toggleGroupClass(m, g.group, c.bit); }),
    })));
  }

  async newGroup() {
    const values = await formDialog('New word group', [
      { name: 'words', label: 'Words', placeholder: 'e.g. door | gate', hint: 'Synonyms separated by |. Letters and digits only.' },
      { name: 'cls', label: 'Word class', type: 'select', value: 0x100, options: wordClassInfo.map((c) => [c.bit, c.name]) },
    ], { okLabel: 'Add', validate: (v) => (v.words.trim() ? null : 'Enter at least one word') });
    if (!values) return;
    let result;
    const ok = this.mutate((m) => {
      result = addWordGroup(m, values.words, Number(values.cls));
      if (!result.ok) throw new Error(result.error ?? result.errors?.join('; ') ?? 'Could not add those words');
    });
    if (ok && result) {
      this.filterInput.value = '';
      this.filter = '';
      this.selectedGroup = result.group;
      this.refresh();
      const index = this.visibleRows.findIndex((r) => r.group === result.group);
      if (index >= 0) this.scroller.scrollTop = Math.max(0, index * ROW_HEIGHT - this.scroller.clientHeight / 2);
      this.renderRows(true);
      toast(`Added group ${result.group} (${getWordClassString(Number(values.cls))}).`, 'success');
    }
  }

  deleteGroup() {
    if (this.selectedGroup === null) return;
    const group = this.selectedGroup;
    this.selectedGroup = null;
    this.mutate((m) => { removeGroup(m, group); });
  }
}

customElements.define('sc-vocab-editor', VocabEditor);
