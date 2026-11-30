// Font resource editor: a character grid, a glyph pixel editor and a text preview.
// Reimplements SCICompanion's raster editor for fonts (ink / paper only) and its "make font" command.
//
// The model (Font from lib/resources/font.js) is treated as immutable: commands replace it, drawing
// gestures copy the glyph being drawn first. Undo snapshots are therefore plain references.

import { h, button, cmdKey } from '../../app/dom.js';
import { showDialog, toast } from '../../app/dialogs.js';
import { ResourceEditor } from './base.js';
import '../sc-pixel-canvas.js';
import {
  readFont, writeFont, createFontChar, cloneFontChar, validFontCharCount, fontCharLabel, renderText, fontFromGlyphs,
  MAX_FONT_CHAR_COUNT, MAX_FONT_CHAR_SIZE, MAX_FONT_LINE_HEIGHT,
} from '../../lib/resources/font.js';
import * as ops from '../../lib/resources/raster-ops.js';
import { celToRGBA } from '../../lib/resources/image-convert.js';
import { RasterTools, buildZoomControls, fitZoom } from './raster-tools.js';

const PAPER = 0xffffffff, INK = 0xff000000, OUTSIDE = 0xffc4c4c4;
const FONT_RGBA = Uint32Array.of(PAPER, INK);
const COLUMNS = 16;
const FONT_TOOLS = ['select', 'pen', 'line', 'fill', 'rect', 'rectFill', 'ellipse', 'ellipseFill', 'roundRect', 'roundRectFill', 'zoom'];
const SAMPLE = 'The quick brown fox jumps over the lazy dog.\nSIERRA On-Line 0123456789 !?';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function panel(title, ...children) {
  return h('section', { class: 'raster-panel' }, title && h('h3', null, title), children);
}

/** Draws 1-bit pixels into a canvas (white paper, black ink). */
function blit(canvas, buf) {
  canvas.width = Math.max(1, buf.width);
  canvas.height = Math.max(1, buf.height);
  const ctx = canvas.getContext('2d');
  if (!buf.width || !buf.height) return;
  const image = ctx.createImageData(buf.width, buf.height);
  const out = new Uint32Array(image.data.buffer);
  for (let i = 0; i < out.length; i++) out[i] = buf.pixels[i] ? INK : PAPER;
  ctx.putImageData(image, 0, 0);
}

export class FontEditor extends ResourceEditor {
  decode(bytes, version) { return readFont(bytes, version); }
  encode(model, version) { return writeFont(model, version); }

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
    this.index = this.model.chars.length > 65 ? 65 : 0;
    this.scope = 'char';
    this.ink = 1;
    this.previewZoom = 2;
    this.sample = SAMPLE;
    this.limits = ops.getRasterLimits('font', this.game.version);
    this.classList.add('raster-editor', 'font-editor');

    this.canvas = h('sc-pixel-canvas', { 'aria-label': 'Character pixels' });
    this.tools = new RasterTools(this.canvas, this, { tools: FONT_TOOLS });
    this.zoomControls = buildZoomControls(this.canvas, () => this.zoomToFit());

    const toolbar = h('div', { class: 'toolbar' },
      this.historyButtons(),
      h('span', { class: 'sep' }),
      this.tools.buildToolbar(),
      this.tools.buildPenSize(),
      h('span', { class: 'sep' }),
      this.zoomControls,
      h('span', { class: 'spacer' }),
      button('Make from system font…', { iconName: 'font', title: 'Replace all characters with a font installed on this computer', onclick: () => this.makeFromSystemFont() }));

    // Left: all characters
    this.atlas = h('canvas', { class: 'pixel font-atlas-canvas', width: 1, height: 1 });
    this.atlasCursor = h('div', { class: 'font-atlas-cursor' });
    this.atlasBox = h('div', { class: 'font-atlas', tabIndex: 0, role: 'grid', 'aria-label': 'Characters' }, this.atlas, this.atlasCursor);
    this.atlasBox.addEventListener('pointerdown', (e) => {
      const i = this.atlasIndexAt(e);
      if (i >= 0) this.select(i);
    });
    this.atlasBox.addEventListener('pointermove', (e) => {
      const i = this.atlasIndexAt(e);
      this.atlasBox.title = i >= 0 ? fontCharLabel(i) : '';
    });
    this.charLabel = h('strong', { class: 'font-char-label' });
    this.sampleInput = h('textarea', {
      rows: 3, spellcheck: false, 'aria-label': 'Sample text', value: this.sample,
      oninput: () => { this.sample = this.sampleInput.value; this.renderPreview(); },
    });
    this.previewCanvas = h('canvas', { class: 'pixel', width: 1, height: 1 });
    this.previewZoomSelect = h('select', { 'aria-label': 'Preview zoom', onchange: () => { this.previewZoom = Number(this.previewZoomSelect.value); this.renderPreview(); } },
      [1, 2, 3, 4].map((z) => h('option', { value: String(z), selected: z === this.previewZoom }, `${z}×`)));
    const left = h('aside', { class: 'raster-side left font-side' },
      panel('Characters', h('div', { class: 'font-atlas-scroll' }, this.atlasBox), this.charLabel),
      panel('Preview',
        this.sampleInput,
        h('div', { class: 'font-preview' }, this.previewCanvas),
        h('label', { class: 'raster-row' }, h('span', null, 'Zoom'), this.previewZoomSelect)));

    // Centre
    this.statusPos = h('span', { class: 'raster-status-pos' });
    this.statusInfo = h('span', { class: 'raster-status-info' });
    this.emptyNote = h('div', { class: 'raster-empty-note', hidden: true }, 'This character is empty (0 × 0). Give it a width and height to draw it.');
    const main = h('div', { class: 'raster-main no-strip' },
      h('div', { class: 'raster-canvas-wrap' }, this.canvas, this.emptyNote),
      h('div', { class: 'raster-status' }, this.statusPos, h('span', { class: 'spacer' }), this.statusInfo));

    // Right
    const num = (title, onchange, extra = {}) => h('input', { type: 'number', title, 'aria-label': title, onchange, ...extra });
    this.widthInput = num('Character width', () => this.commitSize(), { min: 0, max: MAX_FONT_CHAR_SIZE });
    this.heightInput = num('Character height', () => this.commitSize(), { min: 0, max: MAX_FONT_CHAR_SIZE });
    this.lineInput = num('Line height', () => {
      const lineHeight = clamp(Math.round(Number(this.lineInput.value)) || 1, 1, MAX_FONT_LINE_HEIGHT);
      if (!this.apply((m) => (m.lineHeight === lineHeight ? m : { ...m, lineHeight }))) this.syncProps();
    }, { min: 1, max: MAX_FONT_LINE_HEIGHT });
    const extended = Boolean(this.game.version.FontExtendedChars);
    this.countInput = num('Number of characters', () => this.setCharCount(Number(this.countInput.value)), { min: 1, max: MAX_FONT_CHAR_COUNT, disabled: !extended });
    this.scopeButtons = ['char', 'all'].map((scope) => h('button', {
      type: 'button', class: 'btn', role: 'radio', onclick: () => { this.scope = scope; this.syncScope(); },
      title: scope === 'char' ? 'Size and transform commands change the selected character' : 'Size and transform commands change every character',
    }, scope === 'char' ? 'This character' : 'All characters'));
    const right = h('aside', { class: 'raster-side right' },
      panel('Apply to', h('div', { class: 'raster-segments', role: 'radiogroup', 'aria-label': 'Apply commands to' }, this.scopeButtons)),
      panel('Character',
        h('div', { class: 'raster-grid2' },
          h('label', { class: 'raster-row' }, h('span', null, 'Width'), this.widthInput),
          h('label', { class: 'raster-row' }, h('span', null, 'Height'), this.heightInput)),
        h('div', { class: 'raster-actions wrap' },
          button('', { iconName: 'flipH', title: 'Flip horizontally', onclick: () => this.transform((c, r) => ops.flipCelHorizontal(c, r)) }),
          button('', { iconName: 'flipV', title: 'Flip vertically', onclick: () => this.transform((c, r) => ops.flipCelVertical(c, r)) }),
          button('', { iconName: 'prev', title: 'Shift pixels left, wrapping around', onclick: () => this.shift(-1, 0) }),
          button('', { iconName: 'up', title: 'Shift pixels up', onclick: () => this.shift(0, -1) }),
          button('', { iconName: 'down', title: 'Shift pixels down', onclick: () => this.shift(0, 1) }),
          button('', { iconName: 'next', title: 'Shift pixels right', onclick: () => this.shift(1, 0) }),
          button('Invert', { title: 'Swap ink and paper', onclick: () => this.transform((c, r) => ops.invertCel(c, 1, r)) }),
          button('Clear', { title: 'Erase the character', onclick: () => this.transform((c, r) => (r ? ops.drawOnCel(c, (b) => ops.clearRegion(b, r, 0)) : ops.clearCel(c, 0))) }))),
      panel('Font',
        h('div', { class: 'raster-grid2' },
          h('label', { class: 'raster-row' }, h('span', null, 'Line height'), this.lineInput),
          h('label', { class: 'raster-row', title: extended ? '' : 'Fonts in this version of SCI always have 128 characters' }, h('span', null, 'Characters'), this.countInput))));

    this.replaceChildren(toolbar, h('div', { class: 'raster-body font-body' }, left, main, right));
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

  get current() { return this.model.chars[this.index]; }

  getBuffer() {
    const ch = this.current;
    return ch && ch.width > 0 && ch.height > 0 ? ch : null;
  }

  beginEdit() {
    this.pushUndo();
    const chars = this.model.chars.slice();
    chars[this.index] = cloneFontChar(chars[this.index]);
    this.model = { ...this.model, chars };
  }

  endEdit() {
    this.markDirty();
    this.drawAtlasCell(this.index);
    this.renderPreview();
  }

  repaint() {
    const ch = this.getBuffer();
    if (ch) this.canvas.setImage(ch.pixels, ch.width, ch.height, FONT_RGBA);
    else this.canvas.setImage(Uint8Array.of(0), 1, 1, Uint32Array.of(0));
    this.emptyNote.hidden = Boolean(ch);
  }

  inkFor(button) { return button === 2 ? 1 - this.ink : this.ink; }
  setColor() {}
  clearColor() { return 0; }

  onHover(info) {
    if (!info) { this.statusPos.textContent = ''; return; }
    this.statusPos.textContent = info.size ? `${info.x}, ${info.y}  (${info.size.width} × ${info.size.height})` : `${info.x}, ${info.y}`;
  }

  onSelectionChange() { this.syncStatus(); }

  get clipboardKind() { return 'font'; }

  regionToRGBA(region) { return celToRGBA(region, FONT_RGBA, { transparent: false }); }

  async regionFromRGBA(image) {
    // Dark, opaque pixels are ink.
    const pixels = new Uint8Array(image.width * image.height);
    for (let i = 0; i < pixels.length; i++) {
      const d = image.data;
      const luma = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
      pixels[i] = d[i * 4 + 3] >= 128 && luma < 128 ? 1 : 0;
    }
    return { width: image.width, height: image.height, pixels };
  }

  // ---- rendering -----------------------------------------------------------------------------

  select(index) {
    this.index = clamp(index, 0, this.model.chars.length - 1);
    this.tools.reset();
    this.showChar();
  }

  refresh() {
    this.index = clamp(this.index, 0, this.model.chars.length - 1);
    this.tools.modelChanged();
    this.drawAtlas();
    this.showChar();
    this.syncScope();
    this.renderPreview();
  }

  showChar() {
    this.repaint();
    this.tools.drawOverlay();
    this.syncProps();
    this.positionAtlasCursor();
    this.zoomControls.sync();
  }

  syncProps() {
    const ch = this.current;
    this.widthInput.value = ch.width;
    this.heightInput.value = ch.height;
    this.lineInput.value = this.model.lineHeight;
    this.countInput.value = this.model.chars.length;
    this.charLabel.textContent = `${fontCharLabel(this.index)}  —  ${ch.width} × ${ch.height}`;
    this.syncStatus();
  }

  syncStatus() {
    const ch = this.current;
    const s = this.tools.selection;
    this.statusInfo.textContent = [
      s && `Selection ${s.width} × ${s.height} at ${s.x}, ${s.y}`,
      `Character ${fontCharLabel(this.index)}`,
      `${ch.width} × ${ch.height}`,
      `${this.model.chars.length} characters, line height ${this.model.lineHeight}`,
    ].filter(Boolean).join('  ·  ');
  }

  syncScope() {
    this.scopeButtons.forEach((b, i) => {
      const on = ['char', 'all'][i] === this.scope;
      b.setAttribute('aria-checked', String(on));
      b.setAttribute('aria-pressed', String(on));
    });
  }

  zoomToFit() {
    let w = 1, hgt = 1;
    for (const ch of this.model.chars) { w = Math.max(w, ch.width); hgt = Math.max(hgt, ch.height); }
    if (fitZoom(this.canvas, w, hgt, 24)) this._fitted = true;
    this.zoomControls.sync();
  }

  // The atlas: every character in a 16-column grid of equal cells.
  atlasMetrics() {
    // Cells are as wide as most characters need; the few much wider ones are clipped in this overview.
    const widths = this.model.chars.map((ch) => ch.width).sort((a, b) => a - b);
    const w = Math.max(4, widths[Math.floor(widths.length * 0.9)] ?? 1);
    let hgt = 1;
    for (const ch of this.model.chars) hgt = Math.max(hgt, ch.height);
    const cellW = w + 1, cellH = Math.min(hgt, 30) + 1; // one pixel of gutter right of and below each cell
    const rows = Math.ceil(this.model.chars.length / COLUMNS);
    const scale = clamp(Math.floor(354 / (COLUMNS * cellW)), 1, 3);
    return { cellW, cellH, rows, scale };
  }

  drawAtlas() {
    const m = this._atlas = this.atlasMetrics();
    const canvas = this.atlas;
    canvas.width = COLUMNS * m.cellW;
    canvas.height = m.rows * m.cellH;
    canvas.style.width = `${canvas.width * m.scale}px`;
    canvas.style.height = `${canvas.height * m.scale}px`;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(canvas.width, canvas.height);
    this._atlasPixels = new Uint32Array(image.data.buffer);
    this._atlasImage = image;
    this._atlasPixels.fill(OUTSIDE);
    for (let i = 0; i < this.model.chars.length; i++) this.paintAtlasCell(i);
    ctx.putImageData(image, 0, 0);
    this.positionAtlasCursor();
  }

  paintAtlasCell(i) {
    const m = this._atlas;
    const out = this._atlasPixels;
    const stride = COLUMNS * m.cellW;
    const x0 = (i % COLUMNS) * m.cellW, y0 = Math.floor(i / COLUMNS) * m.cellH;
    for (let y = 0; y < m.cellH; y++) out.fill(OUTSIDE, (y0 + y) * stride + x0, (y0 + y) * stride + x0 + m.cellW);
    const ch = this.model.chars[i];
    const w = Math.min(ch.width, m.cellW - 1), hgt = Math.min(ch.height, m.cellH - 1);
    for (let y = 0; y < hgt; y++) {
      for (let x = 0; x < w; x++) out[(y0 + y) * stride + x0 + x] = ch.pixels[y * ch.width + x] ? INK : PAPER;
    }
  }

  drawAtlasCell(i) {
    const m = this._atlas;
    const ch = this.model.chars[i];
    if (!m) { this.drawAtlas(); return; }
    this.paintAtlasCell(i);
    this.atlas.getContext('2d').putImageData(this._atlasImage, 0, 0);
  }

  atlasIndexAt(event) {
    const m = this._atlas;
    const rect = this.atlas.getBoundingClientRect();
    const col = Math.floor((event.clientX - rect.left) / (m.cellW * m.scale));
    const row = Math.floor((event.clientY - rect.top) / (m.cellH * m.scale));
    const i = row * COLUMNS + col;
    return col >= 0 && col < COLUMNS && row >= 0 && i < this.model.chars.length ? i : -1;
  }

  positionAtlasCursor() {
    const m = this._atlas;
    if (!m) return;
    Object.assign(this.atlasCursor.style, {
      left: `${(this.index % COLUMNS) * m.cellW * m.scale}px`,
      top: `${Math.floor(this.index / COLUMNS) * m.cellH * m.scale}px`,
      width: `${m.cellW * m.scale}px`,
      height: `${m.cellH * m.scale}px`,
    });
    this.atlasCursor.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  renderPreview() {
    const image = renderText(this.model, this.sample || ' ');
    blit(this.previewCanvas, image);
    this.previewCanvas.style.width = `${image.width * this.previewZoom}px`;
    this.previewCanvas.style.height = `${image.height * this.previewZoom}px`;
  }

  // ---- commands ------------------------------------------------------------------------------

  /** Applies a glyph operation to the selected character or to all of them. */
  mapChars(fn) {
    return this.apply((m) => {
      const chars = m.chars.map((ch, i) => (this.scope === 'all' || i === this.index ? fn(ch) : ch));
      return chars.every((ch, i) => ch === m.chars[i]) ? m : { ...m, chars };
    });
  }

  transform(fn) {
    const rect = this.tools.effectRect();
    return this.mapChars((ch) => (ch.width && ch.height ? fn(ch, rect) : ch));
  }

  shift(dx, dy) { this.transform((c, r) => ops.shiftCel(c, dx, dy, r)); }

  commitSize() {
    const width = clamp(Math.round(Number(this.widthInput.value)) || 0, 0, MAX_FONT_CHAR_SIZE);
    const height = clamp(Math.round(Number(this.heightInput.value)) || 0, 0, MAX_FONT_CHAR_SIZE);
    const current = this.current;
    const done = this.mapChars((ch) => {
      // With "all characters", only the dimension that was edited is applied to the others.
      const w = this.scope === 'all' && width === current.width ? ch.width : width;
      const hgt = this.scope === 'all' && height === current.height ? ch.height : height;
      if (w === ch.width && hgt === ch.height) return ch;
      if (w === 0 || hgt === 0) return createFontChar(w, hgt);
      if (!ch.width || !ch.height) return createFontChar(w, hgt);
      return ops.resizeCel(ch, w, hgt, { fill: 0, limits: this.limits });
    });
    if (!done) this.syncProps();
  }

  setCharCount(wanted) {
    const count = validFontCharCount(this.game.version, Math.round(wanted) || 1);
    const done = this.apply((m) => {
      if (count === m.chars.length) return m;
      const chars = m.chars.slice(0, count);
      const template = m.chars[32] ?? m.chars[0];
      while (chars.length < count) chars.push(createFontChar(Math.max(1, template.width), Math.max(1, template.height)));
      return { ...m, chars };
    });
    if (!done) this.syncProps();
  }

  // ---- make from a system font -----------------------------------------------------------------

  /** Renders every character of a CSS font to 1-bit glyphs. */
  rasterize({ family, size, bold, italic, threshold }, count) {
    const canvas = h('canvas', { width: 160, height: 160 });
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${size}px ${family}`;
    ctx.font = font;
    if (!ctx.font.includes(String(size))) throw new Error('That font could not be used.');
    const m = ctx.measureText('Mg');
    const ascent = Math.ceil(m.fontBoundingBoxAscent ?? m.actualBoundingBoxAscent ?? size);
    const descent = Math.ceil(m.fontBoundingBoxDescent ?? m.actualBoundingBoxDescent ?? size / 4);
    const height = clamp(ascent + descent, 1, MAX_FONT_CHAR_SIZE);
    canvas.height = height;
    canvas.width = MAX_FONT_CHAR_SIZE;
    ctx.font = font;
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#000';
    const glyphs = [];
    for (let code = 0; code < count; code++) {
      if (code < 32 || code === 127) { glyphs.push(null); continue; }
      const text = String.fromCharCode(code);
      const width = clamp(Math.ceil(ctx.measureText(text).width), 1, MAX_FONT_CHAR_SIZE);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillText(text, 0, ascent);
      const data = ctx.getImageData(0, 0, width, height).data;
      const pixels = new Uint8Array(width * height);
      for (let i = 0; i < pixels.length; i++) pixels[i] = data[i * 4 + 3] >= threshold ? 1 : 0;
      glyphs.push({ width, height, pixels });
    }
    const made = fontFromGlyphs(glyphs);
    // Control characters: blank and as wide as nothing at all would be confusing; use the space's cell.
    const space = made.chars[32];
    made.chars = made.chars.map((ch, code) => ((code < 32 || code === 127) && space ? createFontChar(1, space.height) : ch));
    return made;
  }

  async makeFromSystemFont() {
    const field = (label, input) => h('label', { class: 'form-row' }, h('span', null, label), input);
    const family = h('input', { type: 'text', name: 'family', value: this._lastFamily ?? 'Georgia', list: 'font-editor-families', autocomplete: 'off', spellcheck: false });
    const families = h('datalist', { id: 'font-editor-families' },
      ['Arial', 'Helvetica', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Georgia', 'Times New Roman', 'Palatino', 'Courier New', 'Menlo', 'Monaco', 'Impact', 'Comic Sans MS', 'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy']
        .map((f) => h('option', { value: f })));
    const size = h('input', { type: 'number', name: 'size', min: 5, max: 72, value: this._lastSize ?? 12 });
    const threshold = h('input', { type: 'range', name: 'threshold', min: 16, max: 240, value: 110, title: 'Lower values make heavier letters' });
    const bold = h('input', { type: 'checkbox', name: 'bold' });
    const italic = h('input', { type: 'checkbox', name: 'italic' });
    const preview = h('canvas', { class: 'pixel', width: 1, height: 1 });
    const info = h('p', { class: 'hint' });
    let current = null;
    const read = () => ({
      family: family.value.trim().includes(' ') && !/^["']/.test(family.value.trim()) ? `"${family.value.trim()}"` : family.value.trim(),
      size: clamp(Math.round(Number(size.value)) || 12, 5, 72),
      bold: bold.checked,
      italic: italic.checked,
      threshold: Number(threshold.value),
    });
    const update = () => {
      try {
        const o = read();
        if (!o.family) throw new Error('Type the name of a font.');
        current = this.rasterize(o, this.model.chars.length);
        const image = renderText(current, this.sample || SAMPLE);
        blit(preview, image);
        const scale = Math.max(1, Math.min(3, Math.floor(560 / image.width)));
        preview.style.width = `${image.width * scale}px`;
        info.textContent = `Line height ${current.lineHeight}. Characters 128–255 are taken from Latin-1.`;
      } catch (e) {
        current = null;
        info.textContent = e.message;
      }
    };
    let timer = 0;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(update, 150); };
    const body = h('div', { class: 'raster-import', oninput: schedule, onchange: schedule },
      h('div', { class: 'raster-import-preview font-make-preview' }, preview),
      info,
      h('div', { class: 'raster-import-grid' }, field('Font family', family), field('Size (pixels)', size), field('Weight threshold', threshold)),
      families,
      h('label', { class: 'field' }, bold, 'Bold'),
      h('label', { class: 'field' }, italic, 'Italic'),
      h('p', { class: 'hint' }, `All ${this.model.chars.length} characters of this font are replaced. Only fonts installed on this computer can be used.`));
    update();
    const made = await showDialog({
      title: 'Make font from a system font',
      body: [body],
      okLabel: 'Replace font',
      wide: true,
      getValue: () => {
        clearTimeout(timer);
        update();
        if (!current) throw new Error(info.textContent || 'The font could not be rendered.');
        this._lastFamily = family.value.trim();
        this._lastSize = read().size;
        return current;
      },
    });
    if (!made) return;
    this.apply(() => made);
    this._fitted = false;
    this.zoomToFit();
  }

  // ---- keyboard ------------------------------------------------------------------------------

  handleKey(event, context = {}) {
    if (!this._built || context.inText) return false;
    const key = event.key;
    if (cmdKey(event)) {
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
      if (step) { this.shift(step[0], step[1]); return true; }
      return this.tools.handleKey(event, context);
    }
    if (this.tools.handleKey(event, context)) return true;
    if (event.altKey || event.ctrlKey || event.metaKey) return false;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -COLUMNS, ArrowDown: COLUMNS }[key];
    if (step) {
      const next = this.index + step;
      if (next >= 0 && next < this.model.chars.length) this.select(next);
      return true;
    }
    if (key === 'x') { this.ink = 1 - this.ink; return true; }
    return false;
  }
}

customElements.define('sc-font-editor', FontEditor);
