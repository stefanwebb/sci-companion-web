// Read-only hex dump: the fallback "editor" for resource types without a dedicated editor.

import { h, button, downloadFile, formatBytes } from '../../app/dom.js';
import { getPatchFileName, resourceInfo } from '../../lib/core/resource-types.js';
import { makePatchFile } from '../../lib/core/game.js';

const ROW = 16;
const ROW_HEIGHT = 18;

export class HexViewer extends HTMLElement {
  async open({ workspace, game, tab }) {
    this.classList.add('editor', 'hex-viewer');
    this.dirty = false;
    let bytes;
    let note = '';
    try {
      if (tab.kind === 'file') bytes = game.readFile(tab.path) ?? new Uint8Array(0);
      else bytes = game.get(tab.type, tab.number).data;
    } catch (e) {
      const blob = game.get(tab.type, tab.number);
      bytes = blob.raw;
      note = `Showing the stored (still compressed) bytes: ${e.message}.`;
    }
    this.bytes = bytes;

    const toolbar = h('div', { class: 'toolbar' },
      h('strong', null, tab.kind === 'file' ? tab.path : `${resourceInfo[tab.type].title} ${tab.number}`),
      h('span', { class: 'badge' }, formatBytes(bytes.length)),
      note && h('span', { style: { color: 'var(--warning)' } }, note),
      h('span', { class: 'spacer' }),
      button('Export', {
        iconName: 'download',
        title: 'Download the raw data',
        onclick: () => {
          if (tab.kind === 'file') downloadFile(tab.path.split('/').pop(), bytes);
          else downloadFile(getPatchFileName(tab.type, tab.number, game.version), makePatchFile(tab.type, bytes, game.version));
        },
      }));

    // Virtualized rows: only the visible slice of the dump is in the DOM.
    this.scroller = h('div', { class: 'hex-scroll', tabIndex: 0 });
    this.spacer = h('div', { class: 'hex-spacer', style: { height: `${Math.ceil(bytes.length / ROW) * ROW_HEIGHT}px` } });
    this.rows = h('pre', { class: 'hex-rows' });
    this.spacer.append(this.rows);
    this.scroller.append(this.spacer);
    this.scroller.addEventListener('scroll', () => this.renderRows(), { passive: true });
    this.replaceChildren(toolbar, this.scroller);
    this._resize = new ResizeObserver(() => this.renderRows());
    this._resize.observe(this.scroller);
  }

  disconnectedCallback() {
    this._resize?.disconnect();
  }

  renderRows() {
    const bytes = this.bytes;
    const first = Math.max(0, Math.floor(this.scroller.scrollTop / ROW_HEIGHT) - 4);
    const count = Math.ceil(this.scroller.clientHeight / ROW_HEIGHT) + 8;
    const lines = [];
    for (let row = first; row < first + count && row * ROW < bytes.length; row++) {
      const offset = row * ROW;
      let hex = '';
      let ascii = '';
      for (let i = 0; i < ROW; i++) {
        if (offset + i < bytes.length) {
          const b = bytes[offset + i];
          hex += b.toString(16).padStart(2, '0') + (i === 7 ? '  ' : ' ');
          ascii += b >= 32 && b < 127 ? String.fromCharCode(b) : '·';
        } else hex += i === 7 ? '    ' : '   ';
      }
      lines.push(`${offset.toString(16).padStart(6, '0')}  ${hex} ${ascii}`);
    }
    this.rows.style.translate = `0 ${first * ROW_HEIGHT}px`;
    this.rows.textContent = lines.join('\n');
  }

  save() { return true; }
  activate() { this.renderRows(); }
  deactivate() {}
  handleKey() { return false; }
}

customElements.define('sc-hex-viewer', HexViewer);
