// Start screen: create a game from a template, open one from disk, or resume a stored one.

import { h, icon, button, clear, fill, formatBytes } from '../app/dom.js';
import { workspace, store } from '../app/workspace.js';
import { pickGameFolder, filesFromZip, supportsDirectoryPicker } from '../app/fs-access.js';
import { pickFiles } from '../app/dom.js';
import { formDialog, confirmDialog, toast } from '../app/dialogs.js';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export class Welcome extends HTMLElement {
  connectedCallback() {
    this.render();
  }

  async render() {
    this.recent = h('div', { class: 'recent-list' });
    this.templates = h('div', { class: 'template-list' });
    fill(this, 
      h('div', { class: 'welcome-inner' },
        h('section', { class: 'welcome-hero' },
          h('h1', null, 'SCI Companion'),
          h('p', { class: 'lede' }, 'Create and edit Sierra SCI0 – SCI1.1 adventure games: views, pics, scripts, sounds, text and vocabulary. Everything runs locally in your browser; nothing is uploaded.')),
        h('section', null,
          h('h3', null, 'Start a new game'),
          this.templates),
        h('section', null,
          h('h3', null, 'Open an existing game'),
          h('div', { class: 'open-actions' },
            button('Open folder…', { iconName: 'folder', variant: 'primary', onclick: () => this.run(this.openFolder()) }),
            button('Open zip…', { iconName: 'zip', onclick: () => this.run(this.openZip()) }),
            h('span', { class: 'hint' }, supportsDirectoryPicker
              ? 'Or drop a game folder or zip anywhere. Changes can be written straight back to the folder.'
              : 'Or drop a game folder or zip anywhere. This browser can\'t write to folders directly, so you export a zip when done.'))),
        h('section', null,
          h('h3', null, 'Recent games'),
          this.recent)));
    this.loadTemplates();
    this.loadRecent();
  }

  /** Runs an async action with a busy cursor and error toast. */
  async run(promise) {
    this.classList.add('busy');
    try {
      await promise;
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      this.classList.remove('busy');
    }
  }

  async loadTemplates() {
    try {
      const manifest = await workspace.fetchTemplateManifest();
      fill(this.templates, ...manifest.templates.map((t) => h('button', {
        type: 'button',
        class: 'template-card',
        onclick: () => this.run(this.newFromTemplate(t)),
      },
      h('span', { class: `template-art ${t.id}`, 'aria-hidden': 'true' }),
      h('span', { class: 'template-text' }, h('strong', null, t.title), h('span', null, t.description)))));
    } catch (e) {
      fill(this.templates, h('p', { class: 'hint' }, `Templates are unavailable: ${e.message}`));
    }
  }

  async loadRecent() {
    let games = [];
    try {
      games = await store.listGames();
    } catch (e) {
      fill(this.recent, h('p', { class: 'hint' }, `Browser storage is unavailable (${e.message}). You can still open a game, but it won't be remembered.`));
      return;
    }
    if (!games.length) {
      fill(this.recent, h('p', { class: 'hint' }, 'Games you open are kept in this browser\'s storage and listed here.'));
      return;
    }
    fill(this.recent, ...games.map((g) => h('div', { class: 'recent-row' },
      h('button', { type: 'button', class: 'recent-open', onclick: () => this.run(workspace.openStoredGame(g.id)) },
        icon('box'),
        h('span', { class: 'recent-name' }, g.name),
        h('span', { class: 'badge' }, g.versionLabel),
        h('span', { class: 'recent-meta' }, `${g.fileCount} files · ${formatBytes(g.size)} · ${dateFormat.format(g.modified)}`)),
      button('', {
        iconName: 'trash',
        variant: 'ghost',
        title: `Remove "${g.name}" from this browser`,
        onclick: async () => {
          if (await confirmDialog('Remove game?', `"${g.name}" will be deleted from this browser's storage. Files in a folder on your disk are not touched.`, { okLabel: 'Remove', danger: true })) {
            await store.deleteGame(g.id);
            this.loadRecent();
          }
        },
      }))));
  }

  async newFromTemplate(template) {
    const values = await formDialog(`New game: ${template.title}`, [
      { name: 'name', label: 'Game name', value: 'My Game', required: true },
    ], { okLabel: 'Create', intro: template.description, validate: (v) => (v.name.trim() ? null : 'Enter a name for the game') });
    if (!values) return;
    await workspace.createFromTemplate(template.id, values.name.trim());
  }

  async openFolder() {
    const source = await pickGameFolder();
    if (source) await workspace.importGame(source);
  }

  async openZip() {
    const [file] = await pickFiles({ accept: '.zip,application/zip' });
    if (file) await workspace.importGame(await filesFromZip(file));
  }
}

customElements.define('sc-welcome', Welcome);
