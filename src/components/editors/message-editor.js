// Message resource editor (SCI1.1): entries keyed by noun / verb / case / sequence, with a talker and text.
// Noun and case names live in msg/N.shm next to the game; verbs and talkers in src/Verbs.sh and src/Talkers.sh.

import { h, button, fill, downloadFile, pickFiles } from '../../app/dom.js';
import { showDialog, confirmDialog, toast } from '../../app/dialogs.js';
import { ResourceEditor } from './base.js';
import { resourceInfo } from '../../lib/core/resource-types.js';
import {
  readMessage, writeMessage, getMessageProperties, createMessageEntry, validateMessage,
  exportMessageToText, importMessageFromText,
} from '../../lib/resources/message.js';
import {
  loadMessageSources, saveNounsAndCases, getNouns, getCases, valueToName, addNewDefine, deleteDefine,
  setDefineName, setDefineValue, VERBS_FILE_PATH, TALKERS_FILE_PATH,
} from '../../lib/resources/message-source.js';

export class MessageEditor extends ResourceEditor {
  async load() {
    const blob = this.game.get(this.type, this.number);
    if (!blob) throw new Error(`${resourceInfo[this.type].title} ${this.number} no longer exists.`);
    const message = readMessage(blob.data, this.game.version);
    this.loadGlobalSources();
    return { message, header: this.sources.nounsAndCases };
  }

  loadGlobalSources() {
    this.sources = loadMessageSources(this.game, this.number);
  }

  activate() {
    // Verbs.sh / Talkers.sh may have been edited in another tab.
    if (!this._built) return;
    const header = this.model.header;
    this.loadGlobalSources();
    this.sources.nounsAndCases = header;
    this.refresh();
  }

  liveBytes() { return writeMessage(this.model.message, this.game.version); }

  save() {
    const { errors, warnings } = validateMessage(this.model.message);
    if (errors.length) {
      toast(errors[0].message, 'error');
      if (errors[0].entries?.length) this.select(errors[0].entries[errors[0].entries.length - 1]);
      return false;
    }
    try {
      this.game.put(this.type, this.number, writeMessage(this.model.message, this.game.version));
      saveNounsAndCases(this.game, this.number, this.model.header);
      this.markDirty(false);
      this.workspace.log(`Saved ${this.workspace.resourceTitle(this.type, this.number)}.`, 'success');
      if (warnings.length) this.workspace.log(`${this.workspace.resourceTitle(this.type, this.number)}: ${warnings[0].message}`, 'warning');
      return true;
    } catch (e) {
      toast(`Could not save: ${e.message}`, 'error');
      return false;
    }
  }

  build() {
    this.selected = 0;
    this.props = getMessageProperties(this.model.message.version);
    this.tbody = h('tbody');
    this.detail = h('aside', { class: 'message-detail' });
    this.count = h('span', { class: 'badge' });
    const cols = ['Noun', 'Verb', this.props.condition && 'Case', this.props.sequence && 'Seq', this.props.talker && 'Talker', 'Text'].filter(Boolean);
    this.replaceChildren(
      h('div', { class: 'toolbar' },
        this.historyButtons(),
        h('span', { class: 'sep' }),
        button('Add', { iconName: 'plus', title: 'Add a message', onclick: () => this.add(false) }),
        this.props.sequence && button('Add to sequence', { title: 'Add the next message in the selected sequence', onclick: () => this.add(true) }),
        button('Delete', { iconName: 'trash', onclick: () => this.remove() }),
        h('span', { class: 'sep' }),
        button('Nouns…', { onclick: () => this.editDefines('nouns') }),
        this.props.condition && button('Cases…', { onclick: () => this.editDefines('cases') }),
        button('Verbs', { title: `Open ${VERBS_FILE_PATH}`, onclick: () => this.openHeader(VERBS_FILE_PATH) }),
        this.props.talker && button('Talkers', { title: `Open ${TALKERS_FILE_PATH}`, onclick: () => this.openHeader(TALKERS_FILE_PATH) }),
        h('span', { class: 'sep' }),
        button('Export', { iconName: 'download', title: 'Export as tab-separated text', onclick: () => downloadFile(`${this.number}.msg.txt`, exportMessageToText(this.model.message, { eol: '\r\n' }), 'text/plain') }),
        button('Import', { iconName: 'upload', title: 'Replace the messages with those in a tab-separated text file', onclick: () => this.importText() }),
        h('span', { class: 'spacer' }),
        this.count,
        h('span', { class: 'badge' }, `format ${this.model.message.version}`)),
      h('div', { class: 'message-body' },
        h('div', { class: 'table-scroll' },
          h('table', { class: 'grid message-table' }, h('thead', null, h('tr', null, cols.map((c) => h('th', null, c)))), this.tbody)),
        this.detail));
  }

  get nouns() { return getNouns(this.model.header); }
  get cases() { return getCases(this.model.header); }

  nameOf(source, value) {
    if (!value) return '';
    return valueToName(source, value) || String(value);
  }

  refresh() {
    const { entries } = this.model.message;
    this.selected = Math.max(0, Math.min(this.selected, entries.length - 1));
    this.count.textContent = `${entries.length} message${entries.length === 1 ? '' : 's'}`;
    const p = this.props;
    fill(this.tbody, entries.map((e, i) => h('tr', { 'aria-selected': String(i === this.selected), onclick: () => this.select(i) },
      h('td', null, this.nameOf(this.nouns, e.noun)),
      h('td', null, this.nameOf(this.sources.verbs, e.verb)),
      p.condition && h('td', null, this.nameOf(this.cases, e.condition)),
      p.sequence && h('td', { class: 'num' }, String(e.sequence)),
      p.talker && h('td', null, this.nameOf(this.sources.talkers, e.talker)),
      h('td', { class: 'message-text' }, h('div', null, e.text)))));
    this.renderDetail();
  }

  select(index) {
    this.selected = index;
    [...this.tbody.children].forEach((row, i) => row.setAttribute('aria-selected', String(i === index)));
    this.tbody.children[index]?.scrollIntoView({ block: 'nearest' });
    this.renderDetail();
  }

  defineSelect(label, source, field, entry) {
    const value = entry[field];
    const known = source.defines.some((d) => d.value === value);
    const select = h('select', {
      onchange: () => this.mutate((m) => { m.message.entries[this.selected][field] = Number(select.value); }),
    },
    h('option', { value: '0', selected: value === 0 }, '0 (none)'),
    source.defines.map((d) => h('option', { value: String(d.value), selected: d.value === value }, `${d.name} (${d.value})`)),
    !known && value !== 0 && h('option', { value: String(value), selected: true }, `${value} (unnamed)`));
    return h('label', { class: 'form-row' }, h('span', null, label), select);
  }

  numberField(label, field, entry, min = 0) {
    const input = h('input', {
      type: 'number', min, max: 255, value: entry[field],
      onchange: () => {
        const n = Math.max(min, Math.min(255, Math.round(Number(input.value)) || 0));
        this.mutate((m) => { m.message.entries[this.selected][field] = n; });
      },
    });
    return h('label', { class: 'form-row' }, h('span', null, label), input);
  }

  renderDetail() {
    const entry = this.model.message.entries[this.selected];
    if (!entry) {
      fill(this.detail, h('div', { class: 'empty-state' }, h('p', null, 'No messages yet. Use Add to create one.')));
      return;
    }
    const p = this.props;
    const text = h('textarea', {
      rows: 8,
      value: entry.text,
      spellcheck: true,
      onchange: () => {
        if (text.value === this.model.message.entries[this.selected]?.text) return;
        this.mutate((m) => { m.message.entries[this.selected].text = text.value.replace(/\r\n?/g, '\n'); });
      },
    });
    fill(this.detail,
      h('h3', null, `Message ${this.selected + 1}`),
      this.defineSelect('Noun', this.nouns, 'noun', entry),
      this.defineSelect('Verb', this.sources.verbs, 'verb', entry),
      p.condition && this.defineSelect('Case', this.cases, 'condition', entry),
      p.sequence && this.numberField('Sequence', 'sequence', entry, 1),
      p.talker && this.defineSelect('Talker', this.sources.talkers, 'talker', entry),
      h('label', { class: 'form-row' }, h('span', null, 'Text'), text),
      p.refs && h('details', null,
        h('summary', null, 'Reference to another message'),
        h('p', { class: 'hint' }, 'When set, the game shows the referenced message instead of this text.'),
        this.numberField('Ref noun', 'refNoun', entry),
        this.numberField('Ref verb', 'refVerb', entry),
        this.numberField('Ref case', 'refCondition', entry),
        this.numberField('Ref sequence', 'refSequence', entry)));
  }

  add(nextInSequence) {
    const current = this.model.message.entries[this.selected];
    let entry;
    let at = this.model.message.entries.length;
    if (nextInSequence && current) {
      const same = (e) => e.noun === current.noun && e.verb === current.verb && e.condition === current.condition;
      const last = Math.max(...this.model.message.entries.filter(same).map((e) => e.sequence));
      entry = createMessageEntry({ noun: current.noun, verb: current.verb, condition: current.condition, talker: current.talker, sequence: last + 1 });
      at = this.model.message.entries.findLastIndex(same) + 1;
    } else {
      entry = createMessageEntry(current ? { noun: current.noun, talker: current.talker } : {});
    }
    this.selected = at;
    this.mutate((m) => { m.message.entries.splice(at, 0, entry); });
    this.select(at);
    this.detail.querySelector('textarea')?.focus();
  }

  remove() {
    if (!this.model.message.entries.length) return;
    const i = this.selected;
    this.mutate((m) => { m.message.entries.splice(i, 1); });
  }

  openHeader(path) {
    if (!this.game.hasFile(path)) this.game.writeTextFile(path, '');
    this.workspace.openFile(path);
  }

  async importText() {
    const [file] = await pickFiles({ accept: '.txt,text/plain' });
    if (!file) return;
    const entries = importMessageFromText(await file.text());
    if (!entries.length) {
      toast('No messages were found in that file.', 'error');
      return;
    }
    if (!(await confirmDialog('Import messages?', `Replace the ${this.model.message.entries.length} messages in this resource with ${entries.length} from ${file.name}?`, { okLabel: 'Replace' }))) return;
    this.mutate((m) => { m.message.entries = entries; });
  }

  /** Dialog for the noun or case names of this message resource. */
  async editDefines(which) {
    const draft = structuredClone(this.model.header);
    const source = which === 'nouns' ? getNouns(draft) : getCases(draft);
    const list = h('div', { class: 'define-list' });
    const error = h('div', { class: 'error' });
    const render = () => fill(list, source.defines.map((d, i) => {
      const name = h('input', { type: 'text', value: d.name, spellcheck: false, 'aria-label': 'Name', onchange: () => {
        const r = setDefineName(source, i, name.value.trim());
        error.textContent = r.ok ? '' : r.error;
        render();
      } });
      const value = h('input', { type: 'number', min: 1, max: 255, value: d.value, 'aria-label': 'Value', onchange: () => {
        const r = setDefineValue(source, i, Number(value.value));
        error.textContent = r.ok ? '' : r.error;
        render();
      } });
      return h('div', { class: 'define-row' }, name, value, button('', { iconName: 'trash', variant: 'ghost', title: 'Remove', onclick: () => { deleteDefine(source, i); render(); } }));
    }), !source.defines.length && h('p', { class: 'hint' }, `No ${which} defined yet.`));
    render();
    const ok = await showDialog({
      title: `${which === 'nouns' ? 'Nouns' : 'Cases'} for message ${this.number}`,
      body: [
        h('p', { class: 'hint' }, `Names get the ${source.mandatoryPrefix} prefix and are written to msg/${this.number}.shm so scripts can use them.`),
        list,
        button(`Add ${which === 'nouns' ? 'noun' : 'case'}`, { iconName: 'plus', onclick: () => {
          if (addNewDefine(source, `${source.mandatoryPrefix}NEW${source.defines.length + 1}`) < 0) error.textContent = 'All 255 values are in use.';
          render();
          list.lastElementChild?.querySelector('input')?.select();
        } }),
        error,
      ],
      okLabel: 'Apply',
    });
    if (ok) this.mutate((m) => { m.header = draft; });
  }
}

customElements.define('sc-message-editor', MessageEditor);
