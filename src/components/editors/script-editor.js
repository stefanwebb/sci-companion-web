// Source editor for script files (.sc), headers (.sh/.shm/.shp) and other text files in the project.
// For a script source it can also show the disassembly of the compiled resource alongside.

import { h, button, fill, icon, shortcutLabel } from '../../app/dom.js';
import { toast, confirmDialog } from '../../app/dialogs.js';
import { bytesToString, stringToBytes } from '../../lib/core/stream.js';
import { ResourceType } from '../../lib/core/resource-types.js';
import { tokenize, detectLanguage } from '../../lib/script/syntax/lexer.js';
import { disassembleScript } from '../../lib/script/disassembler.js';
import { getLookups, scriptNumberOfSource, tokenizeDisassembly } from '../../app/script-project.js';
import { buildHooks } from '../../app/build-hooks.js';
import { runningGame } from '../../app/running-game.js';
import { getScriptOutline } from '../../lib/script/compiler/outline.js';
import { readableSourceStatus, SOURCE_REPOSITORY } from '../../lib/script/readable-sources.js';
import '../sc-code-editor.js';

const REPOSITORY_HOST = SOURCE_REPOSITORY.url.replace(/^https:\/\//, '');
const getReadableScripts = (workspace) => import('../../app/readable-sources.js').then((m) => m.getReadableScripts(workspace));

/** Badge for a source installed from the readable-sources repository: where it is from and whether it was verified. */
function readableBadge(status) {
  const verified = status.status === 'verified';
  return h('span', {
    class: `badge verdict ${verified ? 'exact' : 'close'}`,
    title: verified
      ? `Readable source from ${REPOSITORY_HOST} (${status.folder}). It agrees with the game's compiled script.`
      : `Readable source from ${REPOSITORY_HOST} (${status.folder}). It DIFFERS from the game's compiled script: ${status.differences.join('; ')}`,
  }, verified ? `${status.folder} · verified` : `${status.folder} · differs from the game's script`);
}

const SCRIPT_FILE = /\.(sc|sh|shm|shp)$/i;

export class ScriptEditor extends HTMLElement {
  async open({ workspace, game, tab }) {
    this.workspace = workspace;
    this.game = game;
    this.tab = tab;
    this.path = tab.path;
    this.dirty = false;
    this.classList.add('editor', 'script-editor');
    this.isScript = SCRIPT_FILE.test(this.path);
    this.scriptNumber = scriptNumberOfSource(game, this.path);

    this.code = document.createElement('sc-code-editor');
    this.code.setAttribute('aria-label', `Source of ${this.path}`);
    if (this.isScript) this.code.tokenizer = (text) => tokenize(text, { language: detectLanguage(text) });
    this.savedText = bytesToString(game.readFile(this.path) ?? new Uint8Array(0));
    this.code.value = this.savedText;
    this.code.addEventListener('input', () => this.setDirty(this.code.value !== this.savedText));
    this.position = h('span', { class: 'badge' }, 'Ln 1, Col 1');
    this.code.addEventListener('cursor', (e) => { this.position.textContent = `Ln ${e.detail.line}, Col ${e.detail.col}`; });

    // "Go to" dropdown listing the classes, instances, methods and procedures of the file.
    this.outline = h('select', {
      class: 'script-outline',
      'aria-label': 'Go to definition in this file',
      hidden: !/\.sc$/i.test(this.path),
      onfocus: () => this.fillOutline(),
      onpointerdown: () => this.fillOutline(),
      onchange: () => {
        const line = Number(this.outline.value);
        if (line) this.code.goTo(line);
        this.outline.selectedIndex = 0;
      },
    }, h('option', { value: '' }, 'Go to…'));

    this.saveButton = button('Save', { iconName: 'save', title: `Save (${shortcutLabel('S')})`, disabled: true, onclick: () => this.save() });
    this.disasmButton = button('Disassembly', { iconName: 'code', title: 'Show the disassembly of the compiled script next to the source', pressed: false, onclick: () => this.toggleDisassembly() });
    this.disasm = null;
    this.split = h('div', { class: 'script-split' }, this.code);
    const canCompile = this.scriptNumber !== null;
    /** Set when this file was installed as a readable source for a real game's script. */
    this.readable = /\.sc$/i.test(this.path) ? readableSourceStatus(game, this.path) : null;
    // While the game runs: scripts are not picked up at once like other resources, so say when they are.
    this.liveNote = h('div', { class: 'live-note', hidden: true },
      icon('play'),
      h('span', null, canCompile
        ? 'The game is running. It uses this script as compiled: compile it, then enter the room again (the script is loaded then) or restart the game.'
        : 'The game is running. Scripts that use this file pick up changes when they are compiled again and next loaded, or after a restart.'),
      button('Restart game', { iconName: 'refresh', onclick: () => runningGame.restart() }));
    this._liveUnsubscribe = runningGame.subscribe(() => this.syncLiveNote());
    this.syncLiveNote();
    fill(this,
      h('div', { class: 'toolbar' },
        this.saveButton,
        // A readable source of a real game is for reading: compiling stays possible, but is not the main action.
        canCompile && buildHooks.compile && button('Compile', { iconName: 'build', variant: this.readable ? '' : 'primary', title: `Save and compile this script (${shortcutLabel('B')})`, onclick: () => this.compile() }),
        canCompile && buildHooks.compileAll && button('Compile all', { title: 'Compile every script in the game', onclick: () => buildHooks.compileAll(this.workspace) }),
        canCompile && h('span', { class: 'sep' }),
        canCompile && this.disasmButton,
        button('Find', { iconName: 'search', title: `Find and replace (${shortcutLabel('F')})`, onclick: () => this.code.openFind() }),
        this.outline,
        h('span', { class: 'spacer' }),
        this.readable && readableBadge(this.readable),
        canCompile && h('span', { class: 'badge' }, `script ${this.scriptNumber}`),
        this.position,
        this.liveNote),
      this.split);
    if (tab.options?.line) queueMicrotask(() => this.code.goTo(tab.options.line, tab.options.col ?? 1));
  }

  syncLiveNote() {
    if (this.liveNote) this.liveNote.hidden = !(this.isScript && runningGame.engineFor(this.game));
  }

  disconnectedCallback() {
    this._liveUnsubscribe?.();
    this._liveUnsubscribe = null;
  }

  fillOutline() {
    const text = this.code.value;
    if (text === this._outlineText) return;
    this._outlineText = text;
    let items = [];
    try {
      items = getScriptOutline(text, { language: detectLanguage(text), filename: this.path });
    } catch {
      // Leave the list empty if the file can't be outlined.
    }
    fill(this.outline, h('option', { value: '' }, 'Go to…'), items.map((item) => h('option', { value: String(item.line) },
      item.parent ? `\u00a0\u00a0\u00a0${item.name}` : `${item.kind === 'procedure' ? 'procedure ' : item.kind === 'instance' ? 'instance ' : item.kind === 'class' ? 'class ' : ''}${item.name}`)));
  }

  /** Called by the shell when a tab that's already open is asked to show a location (e.g. a compile error). */
  reveal(options) {
    if (options?.line) this.code.goTo(options.line, options.col ?? 1, options.length ?? 0);
  }

  setMarkers(markers) {
    this.code.markers = markers;
  }

  setDirty(dirty) {
    if (dirty === this.dirty) return;
    this.dirty = dirty;
    this.saveButton.disabled = !dirty;
    this.workspace.setTabState(this.tab.id, { dirty });
  }

  save() {
    const text = this.code.value;
    this.game.writeFile(this.path, stringToBytes(text));
    this.savedText = text;
    this.setDirty(false);
    this.scriptNumber = scriptNumberOfSource(this.game, this.path);
    return true;
  }

  async compile() {
    if (!buildHooks.compile) return;
    // A readable source is a reference for the game's original script: compiling it replaces that script.
    if (this.readable && !this.compileConfirmed) {
      const ok = await confirmDialog('Compile this script?',
        `${this.path} was installed from ${REPOSITORY_HOST} as a readable reference for the game's original script ${this.scriptNumber}. Compiling replaces the original script with newly compiled code.`,
        { okLabel: 'Compile anyway', danger: true });
      if (!ok) return;
      this.compileConfirmed = true;
    }
    this.save();
    await buildHooks.compile(this.workspace, this.path, this);
    if (this.disasm) this.renderDisassembly();
  }

  toggleDisassembly() {
    if (this.disasm) {
      this.disasm.remove();
      this.disasm = null;
    } else {
      this.disasm = document.createElement('sc-code-editor');
      this.disasm.readOnly = true;
      this.disasm.classList.add('disassembly');
      this.disasm.setAttribute('aria-label', 'Disassembly');
      this.disasm.tokenizer = tokenizeDisassembly;
      this.split.append(this.disasm);
      this.renderDisassembly();
    }
    this.disasmButton.setAttribute('aria-pressed', String(Boolean(this.disasm)));
    this.split.classList.toggle('two', Boolean(this.disasm));
  }

  renderDisassembly() {
    try {
      const lookups = getLookups(this.game);
      const script = lookups.getScript(this.scriptNumber);
      if (!script) throw new Error(`Script ${this.scriptNumber} has not been compiled yet.`);
      this.disasm.value = disassembleScript(script, lookups);
    } catch (e) {
      this.disasm.value = `// ${e.message}`;
    }
  }

  activate() {
    // Pick up changes made to the file elsewhere (e.g. regenerated headers) when there are no local edits.
    if (!this.code || this.dirty) return;
    const text = bytesToString(this.game.readFile(this.path) ?? new Uint8Array(0));
    if (text !== this.savedText) {
      this.savedText = text;
      this.code.value = text;
    }
  }

  deactivate() {}

  handleKey(event, { inText }) {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'b' && this.scriptNumber !== null && buildHooks.compile) {
      this.compile();
      return true;
    }
    if (mod && event.key.toLowerCase() === 'f' && !inText) {
      this.code.openFind();
      return true;
    }
    return false;
  }

  undo() { this.code.focus(); document.execCommand('undo'); }
  redo() { this.code.focus(); document.execCommand('redo'); }
}

customElements.define('sc-script-editor', ScriptEditor);

/** Read-only disassembly of a script resource that has no source file. */
export class DisassemblyViewer extends HTMLElement {
  async open({ workspace, game, tab }) {
    this.workspace = workspace;
    this.game = game;
    this.tab = tab;
    this.dirty = false;
    this.classList.add('editor', 'script-editor');
    this.code = document.createElement('sc-code-editor');
    this.code.readOnly = true;
    this.code.tokenizer = tokenizeDisassembly;
    // Readable sources were installed, but the one for this script did not match it: say so.
    const readable = readableSourceStatus(game, tab.number);
    const differs = readable && !readable.file && readable.status === 'different';
    fill(this,
      h('div', { class: 'toolbar' },
        h('strong', null, `Script ${tab.number}`),
        h('span', { class: 'badge' }, 'disassembly'),
        differs
          ? h('span', { class: 'hint', title: readable.differences.join('; ') }, `The readable source in ${readable.folder} differs from this script (${readable.differences[0] ?? 'see the output pane'}), so it was not installed.`)
          : h('span', { class: 'hint' }, 'This script has no source file in src/.'),
        h('span', { class: 'sep' }),
        buildHooks.decompile && button('Decompile to source…', { iconName: 'code', variant: 'primary', title: 'Reconstruct script source from the compiled code', onclick: () => buildHooks.decompile(this.workspace, tab.number) }),
        button(readable ? 'Readable scripts…' : 'Get readable scripts…', {
          iconName: 'book',
          title: readable
            ? `The readable sources installed from ${REPOSITORY_HOST}, and how well they match`
            : `Download annotated sources for this game from ${REPOSITORY_HOST}`,
          onclick: () => getReadableScripts(this.workspace),
        }),
        button('Find', { iconName: 'search', onclick: () => this.code.openFind() }),
        h('span', { class: 'spacer' })),
      h('div', { class: 'script-split' }, this.code));
    try {
      const lookups = getLookups(game);
      const script = lookups.getScript(tab.number);
      if (!script) throw lookups.scriptErrors.get(tab.number) ?? new Error('The script could not be read.');
      this.code.value = disassembleScript(script, lookups);
    } catch (e) {
      this.code.value = `// Could not disassemble script ${tab.number}: ${e.message}`;
      toast(e.message, 'error');
    }
  }

  save() { return true; }
  activate() {}
  deactivate() {}
  handleKey() { return false; }
}

customElements.define('sc-disassembly-viewer', DisassemblyViewer);

void ResourceType;
