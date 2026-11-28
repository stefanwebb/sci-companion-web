// Colour swatch grid for palette-indexed editing (16 EGA colours or 256 VGA colours).
//   picker.setPalette(colors /* [{r,g,b,used?}] or [[r,g,b]] */, { transparentIndex, columns })
//   picker.primary / picker.secondary (indices); left click picks primary, right click secondary
//   events: 'pick' (detail: { primary, secondary, which }), 'swatch-dblclick' (detail: { index })

import { h } from '../app/dom.js';

export class PalettePicker extends HTMLElement {
  constructor() {
    super();
    this.colors = [];
    this._primary = 0;
    this._secondary = 0;
    this.transparentIndex = -1;
  }

  connectedCallback() {
    this.classList.add('palette-picker');
    this.setAttribute('role', 'listbox');
    this.setAttribute('aria-label', this.getAttribute('aria-label') ?? 'Colours');
    this.addEventListener('contextmenu', (e) => e.preventDefault());
    this.addEventListener('pointerdown', (e) => {
      const swatch = e.target.closest('[data-index]');
      if (!swatch || swatch.hasAttribute('aria-disabled')) return;
      const index = Number(swatch.dataset.index);
      const which = e.button === 2 || e.altKey ? 'secondary' : 'primary';
      if (which === 'secondary') this._secondary = index;
      else this._primary = index;
      this.sync();
      this.dispatchEvent(new CustomEvent('pick', { detail: { primary: this._primary, secondary: this._secondary, which } }));
    });
    this.addEventListener('dblclick', (e) => {
      const swatch = e.target.closest('[data-index]');
      if (swatch) this.dispatchEvent(new CustomEvent('swatch-dblclick', { detail: { index: Number(swatch.dataset.index) } }));
    });
    this.render();
  }

  /**
   * @param {Array<{r:number,g:number,b:number,used?:boolean}|number[]>} colors
   * @param {{transparentIndex?: number, columns?: number, showUnused?: boolean}} [options]
   */
  setPalette(colors, { transparentIndex = -1, columns, showUnused = true } = {}) {
    this.colors = colors.map((c) => (Array.isArray(c) ? { r: c[0], g: c[1], b: c[2], used: true } : c));
    this.transparentIndex = transparentIndex;
    this.columns = columns ?? (this.colors.length > 16 ? 16 : 8);
    this.showUnused = showUnused;
    if (this.isConnected) this.render();
  }

  get primary() { return this._primary; }
  set primary(index) { this._primary = index; this.sync(); }
  get secondary() { return this._secondary; }
  set secondary(index) { this._secondary = index; this.sync(); }

  render() {
    this.style.setProperty('--columns', String(this.columns ?? 8));
    this.classList.toggle('large', this.colors.length > 16);
    this.replaceChildren(...this.colors.map((c, i) => h('div', {
      class: `swatch${c.used === false ? ' unused' : ''}${i === this.transparentIndex ? ' transparent' : ''}`,
      role: 'option',
      dataset: { index: String(i) },
      title: `${i}: rgb(${c.r}, ${c.g}, ${c.b})${i === this.transparentIndex ? ' (transparent)' : ''}${c.used === false ? ' (unused)' : ''}`,
      style: { background: `rgb(${c.r} ${c.g} ${c.b})` },
    })));
    this.sync();
  }

  sync() {
    for (const el of this.children) {
      const i = Number(el.dataset.index);
      el.classList.toggle('primary', i === this._primary);
      el.classList.toggle('secondary', i === this._secondary);
      el.setAttribute('aria-selected', String(i === this._primary));
    }
  }
}

customElements.define('sc-palette-picker', PalettePicker);
