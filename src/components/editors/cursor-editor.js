// Cursor resource editor: a 16x16 image of black / white / transparent (/ grey) pixels and a hot spot.
// Reimplements SCICompanion's raster editor for cursors.
//
// The model (Cursor from lib/resources/cursor.js) is replaced, never mutated, by commands; drawing
// gestures work on a private copy made in beginEdit. Undo snapshots are plain references.

import { h, button, cmdKey } from '../../app/dom.js';
import { toast } from '../../app/dialogs.js';
import { ResourceEditor } from './base.js';
import '../sc-pixel-canvas.js';
import {
  readCursor, writeCursor, cloneCursor, constrainCursorHotspot, cursorRGBA32, cursorBuffer, CursorPixel, CURSOR_SIZE,
} from '../../lib/resources/cursor.js';
import * as ops from '../../lib/resources/raster-ops.js';
import { celToRGBA } from '../../lib/resources/image-convert.js';
import { RasterTools, buildZoomControls, fitZoom } from './raster-tools.js';

const CURSOR_TOOLS = ['select', 'pen', 'line', 'fill', 'replace', 'eyedropper', 'rect', 'rectFill', 'ellipse', 'ellipseFill', 'placement', 'zoom'];
const NAMES = ['Black', 'White', 'Transparent', 'Grey'];

function panel(title, ...children) {
  return h('section', { class: 'raster-panel' }, title && h('h3', null, title), children);
}

export class CursorEditor extends ResourceEditor {
  decode(bytes, version) { return readCursor(bytes, version); }
  encode(model, version) { return writeCursor(model, version); }

  snapshot() { return this.model; }
  restore(snapshot) { this.model = snapshot; }

  apply(fn) {
    let next;
    try {
      next = fn(this.model);
    } catch (e) {
      toast(e.message, 'error');
      return false;
    }
    if (!next || next === this.model) return false;
    this.pushUndo();
    this.model = next;
    this.markDirty();
    this.refresh();
    return true;
  }

  build() {
    const version = this.game.version;
    this.grey = Boolean(version.GrayScaleCursors);
    this.rgba = cursorRGBA32(version);
    this.primary = CursorPixel.White;
    this.secondary = CursorPixel.Transparent;
    this.classList.add('raster-editor', 'cursor-editor');

    this.canvas = h('sc-pixel-canvas', { 'aria-label': 'Cursor pixels' });
    this.tools = new RasterTools(this.canvas, this, { tools: CURSOR_TOOLS, titles: { placement: 'Set hot spot' } });
    this.zoomControls = buildZoomControls(this.canvas, () => this.zoomToFit());
    const toolbar = h('div', { class: 'toolbar' },
      this.historyButtons(),
      h('span', { class: 'sep' }),
      this.tools.buildToolbar(),
      this.tools.buildPenSize(),
      h('span', { class: 'sep' }),
      this.zoomControls);

    this.statusPos = h('span', { class: 'raster-status-pos' });
    this.statusColor = h('span', { class: 'raster-status-color' });
    this.statusInfo = h('span', { class: 'raster-status-info' });
    const main = h('div', { class: 'raster-main no-strip' },
      this.canvas,
      h('div', { class: 'raster-status' }, this.statusPos, this.statusColor, h('span', { class: 'spacer' }), this.statusInfo));

    // Colours: left click picks the primary, right click the secondary.
    const values = this.grey ? [0, 1, 3, 2] : [0, 1, 2];
    this.swatches = values.map((value) => {
      const el = h('button', {
        type: 'button', class: `cursor-swatch v${value}${value === CursorPixel.Transparent ? ' checker' : ''}`,
        title: `${NAMES[value]} — click for the left button, right-click for the right button`,
        'aria-label': NAMES[value],
        onclick: () => this.setColor('primary', value),
        oncontextmenu: (e) => { e.preventDefault(); this.setColor('secondary', value); },
      }, h('span', null, NAMES[value]));
      el.dataset.value = String(value);
      return el;
    });

    // Hot spot
    if (this.grey) {
      const input = (axis) => h('input', {
        type: 'number', min: 0, max: CURSOR_SIZE - 1, 'aria-label': `Hot spot ${axis}`,
        onchange: () => this.setHotspot(Number(this.hotX.value), Number(this.hotY.value)),
      });
      this.hotX = input('X');
      this.hotY = input('Y');
      this.hotControls = h('div', { class: 'raster-grid2' },
        h('label', { class: 'raster-row' }, h('span', null, 'X'), this.hotX),
        h('label', { class: 'raster-row' }, h('span', null, 'Y'), this.hotY));
    } else {
      this.hotSelect = h('select', { 'aria-label': 'Hot spot', onchange: () => { const v = Number(this.hotSelect.value); this.setHotspot(v, v); } },
        h('option', { value: '0' }, 'Top-left corner (0, 0)'),
        h('option', { value: '8' }, 'Centre (8, 8)'));
      this.hotControls = h('label', { class: 'raster-row' }, h('span', null, 'Position'), this.hotSelect);
    }

    this.tryNormal = h('div', { class: 'cursor-try light' }, 'Move the pointer here');
    this.tryLarge = h('div', { class: 'cursor-try dark' }, '2× size');
    this.previewImage = h('img', { class: 'pixel cursor-preview-image checker', alt: 'Cursor at 4× size', width: 64, height: 64 });

    const right = h('aside', { class: 'raster-side right' },
      panel('Colours',
        h('div', { class: 'cursor-swatches' }, this.swatches),
        h('p', { class: 'raster-note' }, 'Left button draws with the colour marked 1, right button with the one marked 2. Press x to swap.')),
      panel('Hot spot',
        this.hotControls,
        h('p', { class: 'raster-note' }, this.grey
          ? 'The pixel that points. Use the hot-spot tool to place it on the image.'
          : 'This version of SCI only supports the top-left corner or the centre.')),
      panel('Transform',
        h('div', { class: 'raster-actions wrap' },
          button('', { iconName: 'flipH', title: 'Flip horizontally', onclick: () => this.transform((c, r) => ops.flipCelHorizontal(c, r)) }),
          button('', { iconName: 'flipV', title: 'Flip vertically', onclick: () => this.transform((c, r) => ops.flipCelVertical(c, r)) }),
          button('', { iconName: 'prev', title: 'Shift pixels left, wrapping around', onclick: () => this.shift(-1, 0) }),
          button('', { iconName: 'up', title: 'Shift pixels up', onclick: () => this.shift(0, -1) }),
          button('', { iconName: 'down', title: 'Shift pixels down', onclick: () => this.shift(0, 1) }),
          button('', { iconName: 'next', title: 'Shift pixels right', onclick: () => this.shift(1, 0) }),
          button('Invert', { title: 'Swap black and white', onclick: () => this.transform((c, r) => ops.invertCel(c, 1, r)) }),
          button('Clear', { title: 'Make everything transparent', onclick: () => this.transform((c, r) => (r ? ops.drawOnCel(c, (b) => ops.clearRegion(b, r, CursorPixel.Transparent)) : ops.clearCel(c, CursorPixel.Transparent))) }))),
      panel('Preview',
        h('div', { class: 'cursor-preview' }, this.previewImage, h('div', { class: 'cursor-try-boxes' }, this.tryNormal, this.tryLarge))));

    this.replaceChildren(toolbar, h('div', { class: 'raster-body cursor-body' }, main, right));
    this._onPaste = (e) => { if (this.isConnected && !this.hidden) this.tools.handlePasteEvent(e); };
    document.addEventListener('paste', this._onPaste);
    this._resize = new ResizeObserver(() => { if (!this._fitted) this.zoomToFit(); });
    this._resize.observe(this.canvas);
  }

  activate() { if (this._onPaste) document.addEventListener('paste', this._onPaste); }
  deactivate() { document.removeEventListener('paste', this._onPaste); }
  disconnectedCallback() {
    super.disconnectedCallback();
    this.deactivate();
    this._resize?.disconnect();
  }

  // ---- host interface for RasterTools ----------------------------------------------------------

  getBuffer() { return cursorBuffer(this.model); }

  beginEdit() {
    this.pushUndo();
    this.model = cloneCursor(this.model);
  }

  endEdit() {
    this.markDirty();
    this.syncProps();
    this.renderPreview();
  }

  repaint() {
    this.canvas.setImage(this.model.pixels, CURSOR_SIZE, CURSOR_SIZE, this.rgba);
  }

  inkFor(button) { return button === 2 ? this.secondary : this.primary; }

  setColor(which, value) {
    // Grey doesn't exist in SCI0; a stray grey pixel is picked up as white.
    const v = !this.grey && value === CursorPixel.Grey ? CursorPixel.White : value;
    if (which === 'secondary') this.secondary = v;
    else this.primary = v;
    this.syncColors();
  }

  clearColor() { return CursorPixel.Transparent; }

  placeAt(x, y) {
    this.model.hotspot = constrainCursorHotspot(x, y, this.game.version);
    this.syncMarkers();
  }

  onHover(info) {
    if (!info) { this.statusPos.textContent = ''; this.statusColor.textContent = ''; return; }
    this.statusPos.textContent = info.size ? `${info.x}, ${info.y}  (${info.size.width} × ${info.size.height})` : `${info.x}, ${info.y}`;
    this.statusColor.textContent = info.color === undefined ? '' : NAMES[info.color];
  }

  onSelectionChange() { this.syncStatus(); }

  get clipboardKind() { return 'cursor'; }

  regionToRGBA(region) { return celToRGBA(region, this.rgba, { transparent: false }); }

  async regionFromRGBA(image) {
    const pixels = new Uint8Array(image.width * image.height);
    for (let i = 0; i < pixels.length; i++) {
      const d = image.data;
      const luma = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
      if (d[i * 4 + 3] < 128) pixels[i] = CursorPixel.Transparent;
      else if (this.grey && luma >= 96 && luma < 208) pixels[i] = CursorPixel.Grey;
      else pixels[i] = luma >= 128 ? CursorPixel.White : CursorPixel.Black;
    }
    return { width: image.width, height: image.height, pixels };
  }

  // ---- rendering -----------------------------------------------------------------------------

  refresh() {
    this.tools.modelChanged();
    this.repaint();
    this.tools.drawOverlay();
    this.syncProps();
    this.syncColors();
    this.renderPreview();
    this.zoomControls.sync();
  }

  syncMarkers() {
    const { x, y } = this.model.hotspot;
    this.canvas.setMarkers([{ x, y, kind: 'origin', title: `Hot spot (${x}, ${y})` }]);
    if (this.grey) {
      this.hotX.value = x;
      this.hotY.value = y;
    } else {
      this.hotSelect.value = x >= 8 ? '8' : '0';
    }
  }

  syncProps() {
    this.syncMarkers();
    this.syncStatus();
  }

  syncStatus() {
    const s = this.tools.selection;
    const { x, y } = this.model.hotspot;
    this.statusInfo.textContent = [
      s && `Selection ${s.width} × ${s.height} at ${s.x}, ${s.y}`,
      `Cursor ${CURSOR_SIZE} × ${CURSOR_SIZE}`,
      `hot spot ${x}, ${y}`,
    ].filter(Boolean).join('  ·  ');
  }

  syncColors() {
    for (const el of this.swatches) {
      const v = Number(el.dataset.value);
      el.classList.toggle('primary', v === this.primary);
      el.classList.toggle('secondary', v === this.secondary);
      el.setAttribute('aria-pressed', String(v === this.primary));
    }
  }

  zoomToFit() {
    if (fitZoom(this.canvas, CURSOR_SIZE, CURSOR_SIZE, 32)) this._fitted = true;
    this.zoomControls.sync();
  }

  /** Makes the browser show the cursor for real over the preview boxes. */
  renderPreview() {
    const image = celToRGBA(cursorBuffer(this.model), this.rgba, { transparent: false });
    const small = h('canvas', { width: CURSOR_SIZE, height: CURSOR_SIZE });
    small.getContext('2d').putImageData(new ImageData(image.data, CURSOR_SIZE, CURSOR_SIZE), 0, 0);
    const large = h('canvas', { width: CURSOR_SIZE * 2, height: CURSOR_SIZE * 2 });
    const ctx = large.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(small, 0, 0, CURSOR_SIZE * 2, CURSOR_SIZE * 2);
    const { x, y } = this.model.hotspot;
    const hx = Math.min(CURSOR_SIZE - 1, x), hy = Math.min(CURSOR_SIZE - 1, y);
    const url = small.toDataURL('image/png');
    this.tryNormal.style.cursor = `url(${url}) ${hx} ${hy}, crosshair`;
    this.tryLarge.style.cursor = `url(${large.toDataURL('image/png')}) ${hx * 2} ${hy * 2}, crosshair`;
    this.previewImage.src = url;
  }

  // ---- commands ------------------------------------------------------------------------------

  setHotspot(x, y) {
    const hotspot = constrainCursorHotspot(Math.round(x) || 0, Math.round(y) || 0, this.game.version);
    const done = this.apply((m) => (m.hotspot.x === hotspot.x && m.hotspot.y === hotspot.y ? m : { ...m, hotspot }));
    if (!done) this.syncProps();
  }

  transform(fn) {
    const rect = this.tools.effectRect();
    return this.apply((m) => {
      const out = fn(cursorBuffer(m), rect);
      return { ...m, hotspot: { ...m.hotspot }, pixels: out.pixels };
    });
  }

  shift(dx, dy) { this.transform((c, r) => ops.shiftCel(c, dx, dy, r)); }

  // ---- keyboard ------------------------------------------------------------------------------

  handleKey(event, context = {}) {
    if (!this._built || context.inText) return false;
    if (cmdKey(event)) {
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (step) { this.shift(step[0], step[1]); return true; }
      return this.tools.handleKey(event, context);
    }
    if (this.tools.handleKey(event, context)) return true;
    if (event.altKey || event.ctrlKey || event.metaKey) return false;
    if (event.key === 'x') {
      [this.primary, this.secondary] = [this.secondary, this.primary];
      this.syncColors();
      return true;
    }
    return false;
  }
}

customElements.define('sc-cursor-editor', CursorEditor);
