// Palette resource editor (SCI1+): 256 colours, each with a "used" flag. Unused entries let the
// global palette (999) show through when a view or pic carries its own partial palette.

import { h, button, fill, downloadFile, pickFiles } from '../../app/dom.js';
import { toast } from '../../app/dialogs.js';
import { ResourceEditor } from './base.js';
import {
  readPalette, writePalette, setPaletteColor, setPaletteUsed, applyPaletteGradient, cyclePalette,
  importPalFile, exportPalFile, countUsedColors,
} from '../../lib/resources/palette.js';

const hex2 = (n) => n.toString(16).padStart(2, '0');
const toHex = (c) => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;

export class PaletteEditor extends ResourceEditor {
  decode(bytes) { return readPalette(bytes); }
  encode(model, version) { return writePalette(model, version); }

  // Palette ops return new palettes, so the model is replaced rather than mutated in place.
  apply(fn) {
    this.pushUndo();
    try {
      this.model = fn(this.model);
    } catch (e) {
      this.restore(this.undoStack.pop());
      toast(e.message, 'error');
    }
    this.markDirty();
    this.refresh();
  }

  build() {
    this.anchor = 0;
    this.focusIndex = 0;
    this.grid = h('div', { class: 'palette-grid', role: 'grid', tabIndex: 0, 'aria-label': 'Palette colours' });
    this.swatches = Array.from({ length: 256 }, (_, i) => h('div', { class: 'swatch', role: 'gridcell', dataset: { index: String(i) } }));
    this.grid.append(...this.swatches);
    this.grid.addEventListener('pointerdown', (e) => {
      const el = e.target.closest('[data-index]');
      if (!el) return;
      const index = Number(el.dataset.index);
      if (e.shiftKey) this.focusIndex = index;
      else this.anchor = this.focusIndex = index;
      this.grid.setPointerCapture(e.pointerId);
      this.syncSelection();
    });
    this.grid.addEventListener('pointermove', (e) => {
      if (!this.grid.hasPointerCapture(e.pointerId)) return;
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.palette-grid [data-index]');
      if (el && Number(el.dataset.index) !== this.focusIndex) {
        this.focusIndex = Number(el.dataset.index);
        this.syncSelection();
      }
    });
    this.grid.addEventListener('dblclick', () => this.colorInput.click());
    this.grid.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -16, ArrowDown: 16 }[e.key];
      if (step === undefined) return;
      e.preventDefault();
      const next = Math.max(0, Math.min(255, this.focusIndex + step));
      if (e.shiftKey) this.focusIndex = next;
      else this.anchor = this.focusIndex = next;
      this.syncSelection();
    });

    this.side = h('aside', { class: 'palette-side' });
    this.usedCount = h('span', { class: 'badge' });
    this.replaceChildren(
      h('div', { class: 'toolbar' },
        this.historyButtons(),
        h('span', { class: 'sep' }),
        button('Import .pal', { iconName: 'upload', title: 'Load colours from a Microsoft RIFF palette file, starting at the selection', onclick: () => this.importPal() }),
        button('Export .pal', { iconName: 'download', onclick: () => downloadFile(`palette.${this.number}.pal`, exportPalFile(this.model)) }),
        h('span', { class: 'spacer' }),
        this.usedCount),
      h('div', { class: 'palette-body' }, h('div', { class: 'palette-grid-wrap' }, this.grid), this.side));
  }

  get range() {
    return [Math.min(this.anchor, this.focusIndex), Math.max(this.anchor, this.focusIndex)];
  }

  refresh() {
    this.model.colors.forEach((c, i) => {
      const el = this.swatches[i];
      el.style.background = toHex(c);
      el.classList.toggle('unused', !c.used);
      el.title = `${i}: rgb(${c.r}, ${c.g}, ${c.b})${c.used ? '' : ' (unused)'}`;
    });
    this.usedCount.textContent = `${countUsedColors(this.model)} of 256 colours used`;
    this.syncSelection();
  }

  syncSelection() {
    const [a, b] = this.range;
    this.swatches.forEach((el, i) => {
      el.classList.toggle('selected', i >= a && i <= b);
      el.classList.toggle('focus', i === this.focusIndex);
    });
    this.renderSide();
  }

  renderSide() {
    const [a, b] = this.range;
    const index = this.focusIndex;
    const color = this.model.colors[index];
    const many = b > a;
    const indices = Array.from({ length: b - a + 1 }, (_, i) => a + i);
    const allUsed = indices.every((i) => this.model.colors[i].used);

    this.colorInput = h('input', {
      type: 'color',
      value: toHex(color),
      'aria-label': 'Colour',
      // "input" fires continuously while dragging in the picker: preview live, commit once on "change".
      oninput: () => { this.swatches[index].style.background = this.colorInput.value; },
      onchange: () => {
        const v = this.colorInput.value;
        this.apply((p) => setPaletteColor(p, index, parseInt(v.slice(1, 3), 16), parseInt(v.slice(3, 5), 16), parseInt(v.slice(5, 7), 16)));
      },
    });
    const channel = (label, key) => {
      const input = h('input', {
        type: 'number', min: 0, max: 255, value: color[key],
        onchange: () => {
          const n = Math.max(0, Math.min(255, Math.round(Number(input.value)) || 0));
          const next = { ...color, [key]: n };
          this.apply((p) => setPaletteColor(p, index, next.r, next.g, next.b));
        },
      });
      return h('label', { class: 'field' }, label, input);
    };
    const used = h('input', {
      type: 'checkbox',
      checked: allUsed,
      onchange: () => this.apply((p) => setPaletteUsed(p, indices, used.checked)),
    });

    fill(this.side,
      h('h3', null, many ? `Colours ${a} – ${b}` : `Colour ${index}`),
      h('div', { class: 'palette-current' }, this.colorInput, h('code', null, toHex(color))),
      h('div', { class: 'palette-rgb' }, channel('R', 'r'), channel('G', 'g'), channel('B', 'b')),
      h('label', { class: 'field' }, used, many ? 'Used (all selected)' : 'Used'),
      h('p', { class: 'hint' }, 'Unused entries are skipped when the palette is loaded, so whatever colour is already in that slot stays.'),
      h('h3', null, 'Selection'),
      h('p', { class: 'hint' }, 'Drag or Shift-click to select a range.'),
      h('div', { class: 'palette-actions' },
        button('Gradient', { disabled: !many, title: 'Blend from the first to the last selected colour', onclick: () => this.apply((p) => applyPaletteGradient(p, a, b, p.colors[a], p.colors[b], 'linear')) }),
        button('Cycle ←', { disabled: !many, title: 'Rotate the selected colours one step', onclick: () => this.apply((p) => cyclePalette(p, a, b, false)) }),
        button('Cycle →', { disabled: !many, onclick: () => this.apply((p) => cyclePalette(p, a, b, true)) })));
  }

  async importPal() {
    const [file] = await pickFiles({ accept: '.pal' });
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const start = this.range[0];
    this.apply((p) => importPalFile(bytes, p, start));
  }
}

customElements.define('sc-palette-editor', PaletteEditor);
