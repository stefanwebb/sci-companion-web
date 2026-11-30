// View resource editor: loops of cels (animated sprites), EGA or VGA.
// Reimplements SCICompanion's raster editor for views (MFCViews/RasterView.cpp and friends).
//
// The model is the View from lib/resources/view.js and is treated as immutable: commands replace
// `this.model` with the result of the pure functions in raster-ops.js, so undo snapshots are just
// references to earlier models. Drawing gestures copy the cel being drawn on first (beginEdit) and then
// mutate that private copy in place.

import { h, button, fill, icon, downloadFile, pickFiles, cmdKey } from '../../app/dom.js';
import { showDialog, formDialog, confirmDialog, showMenu, toast } from '../../app/dialogs.js';
import { ResourceEditor } from './base.js';
import '../sc-pixel-canvas.js';
import '../sc-palette-picker.js';
import { ViewFormat } from '../../lib/core/version.js';
import { readView, writeView, cloneCel } from '../../lib/resources/view.js';
import {
  EGA_PALETTE, createPalette, getMergedPalette, loadGlobalPalette, paletteToRGBA32, setPaletteColor, setPaletteUsed,
  palettesEqual,
} from '../../lib/resources/palette.js';
import * as ops from '../../lib/resources/raster-ops.js';
import {
  celToRGBA, renderViewSheet, importImage, importImageSequence, splitImageGrid, rgbaToIndexed, remapViewPalette, encodeGif,
} from '../../lib/resources/image-convert.js';
import { EGA_COLOR_NAMES } from '../../lib/core/ega.js';
import { RasterTools, decodeImage, rgbaToPngBlob, thumbnail, paintThumbnail, pathIcon } from './raster-tools.js';

const ZOOMS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32];
const hex2 = (n) => n.toString(16).padStart(2, '0');
const toHex = (c) => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function panel(title, ...children) {
  return h('section', { class: 'raster-panel' }, title && h('h3', null, title), children);
}

function iconButton(d, title, onclick, options) {
  return h('button', { type: 'button', class: 'btn icon', title, 'aria-label': title, onclick }, pathIcon(d, options));
}

/** The cel pixel that sits on the object's (x, y): bottom centre, moved by the placement. */
function originOf(cel) {
  return { x: Math.floor(cel.width / 2) - cel.placement.x, y: cel.height - 1 - cel.placement.y };
}

export class ViewEditor extends ResourceEditor {
  decode(bytes, version) { return readView(bytes, version); }
  encode(model, version) { return writeView(model, version); }

  // The model is never mutated in place (see the header), so a snapshot is the model itself.
  snapshot() { return this.model; }
  restore(snapshot) { this.model = snapshot; }

  /** Replaces the model with fn(model) as one undo step. Returns false when nothing changed. */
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

  // ---- construction --------------------------------------------------------------------------

  build() {
    const version = this.game.version;
    this.isVGA = version.ViewFormat !== ViewFormat.EGA;
    this.limits = ops.getRasterLimits('view', version);
    this.loop = 0;
    this.cel = 0;
    this.scope = 'cel';
    this.dither = false;
    this.onion = false;
    this.primary = this.limits.defaultColor;
    this.secondary = this.limits.defaultAltColor;
    this.playing = false;
    this.fps = 5;
    this.frame = 0;
    this.classList.add('raster-editor', 'view-editor');
    this.loadPalette();

    this.canvas = h('sc-pixel-canvas', { 'data-file-drop': true, 'aria-label': 'Cel pixels' });
    this.tools = new RasterTools(this.canvas, this, { titles: { placement: 'Set origin (placement)' } });
    this.canvas.addEventListener('zoom-change', () => this.syncZoom());
    this.canvas.addEventListener('dragover', (e) => { e.preventDefault(); this.canvas.classList.add('drop-target'); });
    this.canvas.addEventListener('dragleave', () => this.canvas.classList.remove('drop-target'));
    this.canvas.addEventListener('drop', (e) => {
      e.preventDefault();
      this.canvas.classList.remove('drop-target');
      const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/'));
      if (files.length) this.importFiles(files);
      else toast('Drop image files (PNG, GIF, JPEG, BMP…) here to import them as cels.');
    });

    // Toolbar
    this.ditherButton = h('button', {
      type: 'button', class: 'btn', title: 'Dither: draw with a checkerboard of the primary and secondary colours (d)',
      'aria-pressed': 'false', hidden: this.isVGA, onclick: () => this.toggleDither(),
    }, 'Dither');
    this.onionButton = h('button', {
      type: 'button', class: 'btn icon', title: 'Onion skin: show the previous cel faintly (n)', 'aria-label': 'Onion skin',
      'aria-pressed': 'false', onclick: () => this.toggleOnion(),
    }, icon('layers'));
    this.gridButton = h('button', {
      type: 'button', class: 'btn icon', title: 'Pixel grid (g)', 'aria-label': 'Pixel grid', 'aria-pressed': 'true',
      onclick: () => { this.canvas.showGrid = !this.canvas.showGrid; this.syncZoom(); },
    }, icon('grid'));
    this.zoomLabel = h('span', { class: 'badge raster-zoom', title: 'Zoom' }, '');
    const toolbar = h('div', { class: 'toolbar' },
      this.historyButtons(),
      h('span', { class: 'sep' }),
      this.tools.buildToolbar(),
      this.tools.buildPenSize(),
      this.ditherButton,
      h('span', { class: 'sep' }),
      h('span', { class: 'group' },
        button('', { iconName: 'zoomOut', title: 'Zoom out (-)', onclick: () => this.canvas.stepZoom(-1) }),
        this.zoomLabel,
        button('', { iconName: 'zoomIn', title: 'Zoom in (+)', onclick: () => this.canvas.stepZoom(1) }),
        button('Fit', { title: 'Zoom so the largest cel fits', onclick: () => this.zoomToFit() }),
        this.gridButton,
        this.onionButton),
      h('span', { class: 'spacer' }),
      button('Import', { iconName: 'upload', title: 'Import image files as cels (or drop them on the canvas)', onclick: () => this.pickImport() }),
      this.exportButton = button('Export', { iconName: 'download', title: 'Export as PNG or animated GIF', onclick: () => this.exportMenu() }));

    // Left: loops and animation
    this.loopList = h('div', { class: 'raster-list', role: 'listbox', 'aria-label': 'Loops' });
    this.mirrorSelect = h('select', { 'aria-label': 'Mirror of', onchange: () => this.setMirror(Number(this.mirrorSelect.value)) });
    this.loopActions = {
      add: button('', { iconName: 'plus', title: 'Add a loop after this one', onclick: () => this.addLoop() }),
      dup: button('', { iconName: 'copy', title: 'Duplicate loop', onclick: () => this.apply((m) => ops.duplicateLoop(m, this.loop)) && this.select(this.loop + 1, 0) }),
      del: button('', { iconName: 'trash', title: 'Delete loop', onclick: () => this.deleteLoop() }),
      up: button('', { iconName: 'up', title: 'Move loop up', onclick: () => this.moveLoop(-1) }),
      down: button('', { iconName: 'down', title: 'Move loop down', onclick: () => this.moveLoop(1) }),
    };
    this.animCanvas = h('canvas', { class: 'pixel', width: 1, height: 1 });
    this.animFrame = h('span', { class: 'raster-anim-frame' }, this.animCanvas);
    this.animStage = h('div', { class: 'raster-anim-stage checker' }, this.animFrame);
    this.playButton = button('', { iconName: 'play', title: 'Play / pause the loop (space)', onclick: () => this.togglePlay() });
    this.fpsLabel = h('span', { class: 'raster-fps' }, '');
    this.fpsInput = h('input', {
      type: 'range', min: 1, max: 30, value: this.fps, 'aria-label': 'Animation speed',
      oninput: () => { this.fps = Number(this.fpsInput.value); this.syncAnimation(); },
    });
    const left = h('aside', { class: 'raster-side left' },
      panel('Loops',
        this.loopList,
        h('div', { class: 'raster-actions' }, Object.values(this.loopActions)),
        h('label', { class: 'raster-row' }, h('span', null, 'Mirror of'), this.mirrorSelect)),
      panel('Animation',
        this.animStage,
        h('div', { class: 'raster-actions' }, this.playButton, this.fpsInput, this.fpsLabel)));

    // Centre: canvas, cel strip, status
    this.celStrip = h('div', { class: 'raster-strip-cels', role: 'listbox', 'aria-label': 'Cels of this loop', 'aria-orientation': 'horizontal' });
    this.celActions = {
      add: button('', { iconName: 'plus', title: 'Add a blank cel after this one', onclick: () => this.addCel(false) }),
      dup: button('', { iconName: 'copy', title: 'Duplicate cel', onclick: () => this.addCel(true) }),
      del: button('', { iconName: 'trash', title: 'Delete cel', onclick: () => this.deleteCel() }),
      left: button('', { iconName: 'prev', title: 'Move cel earlier', onclick: () => this.moveCel(-1) }),
      right: button('', { iconName: 'next', title: 'Move cel later', onclick: () => this.moveCel(1) }),
    };
    this.statusPos = h('span', { class: 'raster-status-pos' });
    this.statusColor = h('span', { class: 'raster-status-color' });
    this.statusInfo = h('span', { class: 'raster-status-info' });
    const main = h('div', { class: 'raster-main' },
      this.canvas,
      h('div', { class: 'raster-strip' },
        this.celStrip,
        h('div', { class: 'raster-strip-actions' }, Object.values(this.celActions))),
      h('div', { class: 'raster-status' }, this.statusPos, this.statusColor, h('span', { class: 'spacer' }), this.statusInfo));

    // Right: palette, properties, transforms
    this.picker = h('sc-palette-picker', { 'aria-label': 'Palette' });
    this.picker.addEventListener('pick', (e) => {
      this.primary = e.detail.primary;
      this.secondary = e.detail.secondary;
      this.syncColors();
    });
    this.picker.addEventListener('swatch-dblclick', () => { if (this.isVGA) this.colorInput.click(); });
    this.primaryChip = h('span', { class: 'raster-chip primary', title: 'Primary colour (left mouse button)' });
    this.secondaryChip = h('span', { class: 'raster-chip secondary', title: 'Secondary colour (right mouse button)' });
    this.colorText = h('span', { class: 'raster-color-text' });
    this.colorInput = h('input', {
      type: 'color', title: 'Change this palette colour for this view', 'aria-label': 'Palette colour',
      onchange: () => this.editPaletteColor(this.colorInput.value),
    });
    this.usedCheck = h('input', { type: 'checkbox', onchange: () => this.setPaletteUsed(this.usedCheck.checked) });
    this.paletteNote = h('p', { class: 'raster-note' });
    const paletteTools = this.isVGA && h('div', { class: 'raster-palette-tools' },
      h('label', { class: 'field', title: 'Change the primary colour\'s RGB value in this view\'s own palette' }, this.colorInput, 'Edit'),
      h('label', { class: 'field', title: 'Whether this view\'s palette defines the entry (otherwise the global palette shows through)' }, this.usedCheck, 'Own colour'),
      button('', { iconName: 'more', title: 'Palette commands', onclick: (e) => this.paletteMenu(e.currentTarget) }));

    const num = (title, onchange, extra = {}) => h('input', { type: 'number', title, 'aria-label': title, onchange, ...extra });
    this.widthInput = num('Width', () => this.commitSize(), { min: 1, max: this.limits.maxWidth });
    this.heightInput = num('Height', () => this.commitSize(), { min: 1, max: this.limits.maxHeight });
    this.resizeMode = h('select', { title: 'What happens to the picture when the size changes', 'aria-label': 'Resize mode' },
      h('option', { value: ops.ResizeMode.Normal }, 'Keep top-left'),
      h('option', { value: ops.ResizeMode.AnchorBottomRight }, 'Keep bottom-right'),
      h('option', { value: ops.ResizeMode.Stretch }, 'Stretch'));
    this.placeX = num('Placement X', () => this.commitPlacement());
    this.placeY = num('Placement Y', () => this.commitPlacement());
    this.transparentChip = h('button', {
      type: 'button', class: 'raster-chip-button', title: 'Transparent colour. Click to make the primary colour transparent.',
      onclick: () => this.setTransparent(this.primary),
    });
    this.remapMode = h('select', { title: 'What happens to the pixels when the transparent colour changes', 'aria-label': 'Transparent colour change' },
      h('option', { value: 'none' }, 'Keep pixels'),
      h('option', { value: 'replace' }, 'Repaint old'),
      h('option', { value: 'swap' }, 'Swap colours'));
    this.scalable = h('input', { type: 'checkbox', onchange: () => this.apply((m) => ops.setScalable(m, this.scalable.checked)) });
    this.scopeButtons = ['cel', 'loop', 'view'].map((scope) => h('button', {
      type: 'button', class: 'btn', role: 'radio', onclick: () => { this.scope = scope; this.syncScope(); },
      title: { cel: 'Commands change the selected cel only', loop: 'Commands change every cel of the selected loop', view: 'Commands change every cel of the view' }[scope],
    }, { cel: 'Cel', loop: 'Loop', view: 'View' }[scope]));

    const t = (d, title, fn, options) => iconButton(d, title, fn, options);
    const right = h('aside', { class: 'raster-side right' },
      panel('Palette',
        h('div', { class: 'raster-colors' },
          h('span', { class: 'raster-chips' }, this.secondaryChip, this.primaryChip),
          this.colorText,
          button('', { iconName: 'refresh', title: 'Swap primary and secondary colours (x)', onclick: () => this.swapColors() })),
        this.picker,
        paletteTools,
        this.isVGA && this.paletteNote),
      panel('Apply to',
        h('div', { class: 'raster-segments', role: 'radiogroup', 'aria-label': 'Apply commands to' }, this.scopeButtons)),
      panel('Cel',
        h('div', { class: 'raster-grid2' },
          h('label', { class: 'raster-row' }, h('span', null, 'Width'), this.widthInput),
          h('label', { class: 'raster-row' }, h('span', null, 'Height'), this.heightInput)),
        h('label', { class: 'raster-row' }, h('span', null, 'Resize'), this.resizeMode),
        h('div', { class: 'raster-grid2' },
          h('label', { class: 'raster-row' }, h('span', null, 'Origin X'), this.placeX),
          h('label', { class: 'raster-row' }, h('span', null, 'Origin Y'), this.placeY)),
        h('div', { class: 'raster-row' }, h('span', null, 'Transparent'), h('span', { class: 'raster-inline' }, this.transparentChip, this.remapMode)),
        this.limits.canScale && h('label', { class: 'field' }, this.scalable, 'Interpreter may scale this view')),
      panel('Transform',
        h('div', { class: 'raster-actions wrap' },
          button('', { iconName: 'flipH', title: 'Flip horizontally', onclick: () => this.transform((c, r) => ops.flipCelHorizontal(c, r)) }),
          button('', { iconName: 'flipV', title: 'Flip vertically', onclick: () => this.transform((c, r) => ops.flipCelVertical(c, r)) }),
          t('M2.5 8A5.5 5.5 0 1 0 8 2.5H5M7 .5l-2 2 2 2', 'Rotate 90° counter-clockwise', () => this.rotate(-90)),
          button('', { iconName: 'rotate', title: 'Rotate 90° clockwise', onclick: () => this.rotate(90) }),
          button('Rotate…', { title: 'Rotate by any angle', onclick: () => this.rotateDialog() }),
          button('Scale…', { title: 'Scale the cel to a new size', onclick: () => this.scaleDialog() })),
        h('div', { class: 'raster-actions wrap' },
          button('', { iconName: 'prev', title: 'Shift pixels left, wrapping around', onclick: () => this.shift(-1, 0) }),
          button('', { iconName: 'up', title: 'Shift pixels up', onclick: () => this.shift(0, -1) }),
          button('', { iconName: 'down', title: 'Shift pixels down', onclick: () => this.shift(0, 1) }),
          button('', { iconName: 'next', title: 'Shift pixels right', onclick: () => this.shift(1, 0) }),
          !this.isVGA && button('Invert', { title: 'Invert the colours', onclick: () => this.transform((c, r) => ops.invertCel(c, 15, r)) }),
          !this.isVGA && button('Grey', { title: 'Convert to shades of grey', onclick: () => this.transform((c, r) => ops.greyscaleCelEGA(c, r)) }),
          button('Crop', { title: 'Trim the transparent border around the picture', onclick: () => this.cropToContent() }))));

    this.replaceChildren(toolbar, h('div', { class: 'raster-body' }, left, main, right));
    this._onPaste = (e) => { if (this.isConnected && !this.hidden) this.tools.handlePasteEvent(e); };
    this._resize = new ResizeObserver(() => { if (!this._fitted) this.zoomToFit(); });
    this._resize.observe(this.canvas);
    document.addEventListener('paste', this._onPaste);
  }

  activate() {
    document.addEventListener('paste', this._onPaste);
    if (!this._built) return;
    // The global palette may have been edited in another tab.
    const before = this.displayPalette;
    this.loadPalette();
    if (!before || !palettesEqual(before, this.displayPalette)) this.refresh();
    this.syncAnimation();
  }

  deactivate() {
    document.removeEventListener('paste', this._onPaste);
    clearInterval(this._timer);
    this._timer = 0;
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.deactivate();
    this._resize?.disconnect();
  }

  // ---- palette -------------------------------------------------------------------------------

  loadPalette() {
    this.globalPalette = this.isVGA ? loadGlobalPalette(this.game) : null;
    this.updateDisplayPalette();
  }

  updateDisplayPalette() {
    if (!this.model) return;
    this.displayPalette = this.isVGA ? getMergedPalette(this.model.palette, this.globalPalette) : EGA_PALETTE;
    this.rgba = paletteToRGBA32(this.displayPalette);
    this._pickerKey = null;
  }

  get colorCount() { return this.limits.colors; }

  colorName(index) {
    if (!this.isVGA) return `${index} ${EGA_COLOR_NAMES[index] ?? ''}`.trim();
    const c = this.displayPalette.colors[index];
    return `${index} ${toHex(c)}`;
  }

  syncColors() {
    this.picker.primary = this.primary;
    this.picker.secondary = this.secondary;
    const colors = this.displayPalette.colors;
    this.primaryChip.style.background = toHex(colors[this.primary]);
    this.secondaryChip.style.background = toHex(colors[this.secondary]);
    this.colorText.textContent = this.colorName(this.primary);
    if (this.isVGA) {
      this.colorInput.value = toHex(colors[this.primary]);
      this.usedCheck.checked = Boolean(this.model.palette?.colors[this.primary].used);
    }
  }

  setColor(which, index) {
    if (which === 'secondary') this.secondary = index;
    else this.primary = index;
    this.syncColors();
  }

  swapColors() {
    [this.primary, this.secondary] = [this.secondary, this.primary];
    this.syncColors();
  }

  toggleDither() {
    if (this.isVGA) return;
    this.dither = !this.dither;
    this.ditherButton.setAttribute('aria-pressed', String(this.dither));
  }

  editPaletteColor(hex) {
    const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    const index = this.primary;
    this.apply((m) => ({ ...m, palette: setPaletteColor(m.palette ?? createPalette(), index, r, g, b, 3) }));
  }

  setPaletteUsed(used) {
    const index = this.primary;
    this.apply((m) => {
      let palette = m.palette ?? createPalette();
      if (used && !palette.colors[index].used) {
        // Start from the colour currently shown, so ticking the box doesn't change the picture.
        const c = this.displayPalette.colors[index];
        palette = setPaletteColor(palette, index, c.r, c.g, c.b, 3);
      } else {
        palette = setPaletteUsed(palette, [index], used ? 3 : 0);
      }
      return { ...m, palette };
    });
  }

  paletteMenu(anchor) {
    const has = Boolean(this.model.palette);
    showMenu(anchor, [
      { heading: has ? 'This view has its own palette' : 'This view uses the global palette' },
      {
        label: 'Copy the global palette into the view',
        disabled: !this.globalPalette,
        onclick: () => this.apply((m) => {
          let palette = createPalette();
          this.globalPalette.colors.forEach((c, i) => { if (c.used) palette = setPaletteColor(palette, i, c.r, c.g, c.b, 3); });
          return { ...m, palette };
        }),
      },
      { label: 'Remove the view\'s own palette', disabled: !has, onclick: () => this.apply((m) => ({ ...m, palette: null })) },
      '-',
      {
        label: 'Remap pixels to the global palette',
        disabled: !has || !this.globalPalette,
        onclick: () => this.apply((m) => ({ ...remapViewPalette(m, this.displayPalette, this.globalPalette), palette: null })),
      },
    ]);
  }

  // ---- host interface for RasterTools ----------------------------------------------------------

  get currentLoop() { return this.model.loops[this.loop]; }
  get currentCel() { return this.currentLoop?.cels[this.cel]; }

  getBuffer() { return this.currentCel ?? null; }

  beginEdit() {
    this.pushUndo();
    // Copy on write: every object on the path to the cel is replaced, the rest of the view is shared.
    const loops = this.model.loops.slice();
    const loop = { ...loops[this.loop], cels: loops[this.loop].cels.slice() };
    loop.cels[this.cel] = cloneCel(loop.cels[this.cel]);
    loops[this.loop] = loop;
    this.model = { ...this.model, loops };
  }

  endEdit() {
    if (this._placed && this.scope !== 'cel') {
      const { x, y } = this.currentCel.placement;
      this.model = ops.setPlacement(this.model, this.targets(), x, y, this.limits);
    }
    this._placed = false;
    this.model = ops.syncMirrors(this.model, this.loop, this.cel);
    this.markDirty();
    this.renderLoops();
    this.renderCels();
    this.syncProps();
    this.drawAnimation();
  }

  repaint() {
    const cel = this.currentCel;
    if (!cel) return;
    this.canvas.setImage(cel.pixels, cel.width, cel.height, this.rgba, cel.transparentColor);
  }

  inkFor(button) {
    const right = button === 2;
    if (this.dither) return right ? { color: this.secondary, alt: this.primary } : { color: this.primary, alt: this.secondary };
    return right ? this.secondary : this.primary;
  }

  clearColor() { return this.currentCel.transparentColor; }

  placeAt(x, y) {
    const cel = this.currentCel;
    cel.placement = ops.clampPlacement(Math.floor(cel.width / 2) - x, cel.height - 1 - y, this.limits);
    this._placed = true;
    this.syncMarkers();
    this.placeX.value = cel.placement.x;
    this.placeY.value = cel.placement.y;
  }

  onHover(info) {
    if (!info) {
      this.statusPos.textContent = '';
      this.statusColor.textContent = '';
      return;
    }
    this.statusPos.textContent = info.size ? `${info.x}, ${info.y}  (${info.size.width} × ${info.size.height})` : `${info.x}, ${info.y}`;
    if (info.color === undefined) this.statusColor.textContent = '';
    else this.statusColor.textContent = `Colour ${this.colorName(info.color)}${info.color === this.currentCel.transparentColor ? ' (transparent)' : ''}`;
  }

  onSelectionChange() { this.syncStatus(); }

  get clipboardKind() { return this.isVGA ? 'vga' : 'ega'; }

  regionToRGBA(region) {
    return celToRGBA({ ...region, transparentColor: this.currentCel.transparentColor }, this.rgba);
  }

  async regionFromRGBA(image) {
    const transparentColor = this.currentCel.transparentColor;
    const { pixels } = rgbaToIndexed(image, this.displayPalette.colors, {
      colorCount: this.colorCount, transparentColor, excludeTransparentColor: true,
    });
    return { width: image.width, height: image.height, pixels };
  }

  async fitPaste(width, height) {
    const cel = this.currentCel;
    if (width <= cel.width && height <= cel.height) return;
    const w = Math.min(this.limits.maxWidth, Math.max(cel.width, width)), hgt = Math.min(this.limits.maxHeight, Math.max(cel.height, height));
    if (w === cel.width && hgt === cel.height) return;
    if (await confirmDialog('Grow the cel?', `The pasted image is ${width} × ${height}, larger than the cel (${cel.width} × ${cel.height}). Grow the cel so it fits?`, { okLabel: 'Grow' })) {
      this.apply((m) => ops.resizeCels(m, [{ loop: this.loop, cel: this.cel }], { width: w, height: hgt }, { limits: this.limits }));
    }
  }

  drawUnderlay(ctx) {
    if (!this.onion || !this._onionCanvas) return;
    ctx.globalAlpha = 0.4;
    ctx.drawImage(this._onionCanvas, this._onionOffset.x, this._onionOffset.y);
    ctx.globalAlpha = 1;
  }

  // ---- selection of loop / cel ---------------------------------------------------------------

  select(loop, cel) {
    const loops = this.model.loops;
    this.loop = clamp(loop, 0, loops.length - 1);
    this.cel = clamp(cel, 0, loops[this.loop].cels.length - 1);
    this.tools.reset();
    this.renderLoops();
    this.renderCels();
    this.showCel();
    this.drawAnimation();
  }

  targets() { return ops.celTargets(this.model, this.scope, this.loop, this.cel); }

  // ---- rendering -----------------------------------------------------------------------------

  refresh() {
    const loops = this.model.loops;
    this.loop = clamp(this.loop, 0, loops.length - 1);
    this.cel = clamp(this.cel, 0, loops[this.loop].cels.length - 1);
    this.updateDisplayPalette();
    this.tools.modelChanged();
    if (this._pickerKey !== this.displayPalette) {
      this._pickerKey = this.displayPalette;
      const colors = this.displayPalette.colors.slice(0, this.colorCount).map((c) => ({ r: c.r, g: c.g, b: c.b, used: Boolean(c.used) }));
      this.picker.setPalette(colors, { columns: this.isVGA ? 16 : 8 });
    }
    this.primary = clamp(this.primary, 0, this.colorCount - 1);
    this.secondary = clamp(this.secondary, 0, this.colorCount - 1);
    this.renderLoops();
    this.renderCels();
    this.showCel();
    this.syncScope();
    this.syncAnimation();
    if (this.isVGA) {
      this.paletteNote.textContent = this.model.palette
        ? 'This view defines some colours itself; the rest come from the global palette (999).'
        : 'Colours come from the global palette (999).';
    }
  }

  showCel() {
    this.repaint();
    this.updateOnion();
    this.tools.drawOverlay();
    this.syncProps();
    this.syncColors();
    this.syncZoom();
  }

  syncMarkers() {
    const cel = this.currentCel;
    const o = originOf(cel);
    this.canvas.setMarkers([{ x: o.x, y: o.y, kind: 'origin', title: `Origin (placement ${cel.placement.x}, ${cel.placement.y})` }]);
  }

  syncProps() {
    const cel = this.currentCel;
    const loop = this.currentLoop;
    this.widthInput.value = cel.width;
    this.heightInput.value = cel.height;
    this.placeX.value = cel.placement.x;
    this.placeY.value = cel.placement.y;
    const tc = this.displayPalette.colors[cel.transparentColor % 256];
    this.transparentChip.style.setProperty('--chip', toHex(tc));
    this.transparentChip.textContent = String(cel.transparentColor);
    this.picker.transparentIndex = cel.transparentColor;
    for (const el of this.picker.children) el.classList.toggle('transparent', Number(el.dataset.index) === cel.transparentColor);
    if (this.limits.canScale) this.scalable.checked = this.model.scaleFlags !== 1;
    this.syncMarkers();
    // Mirror selector
    const candidates = ops.mirrorCandidates(this.model, this.loop);
    const mirroredByOthers = this.model.loops.some((l) => l.isMirror && l.mirrorOf === this.loop);
    fill(this.mirrorSelect,
      h('option', { value: '-1' }, 'Nothing'),
      candidates.map((i) => h('option', { value: String(i) }, `Loop ${i}`)));
    this.mirrorSelect.value = loop.isMirror ? String(loop.mirrorOf) : '-1';
    this.mirrorSelect.disabled = candidates.length === 0 || mirroredByOthers || this.loop > this.limits.maxMirrorLoop;
    this.mirrorSelect.title = mirroredByOthers ? 'Other loops mirror this one' : 'Store this loop as the left-right mirror image of another loop';
    // Buttons
    const loops = this.model.loops;
    this.loopActions.del.disabled = loops.length <= 1;
    this.loopActions.up.disabled = this.loop === 0;
    this.loopActions.down.disabled = this.loop >= loops.length - 1;
    this.loopActions.add.disabled = this.loopActions.dup.disabled = loops.length >= this.limits.maxLoops;
    this.celActions.add.disabled = this.celActions.dup.disabled = loop.cels.length >= this.limits.maxCels;
    this.celActions.left.disabled = this.cel === 0;
    this.celActions.right.disabled = this.cel >= loop.cels.length - 1;
    this.celActions.del.disabled = loop.cels.length === 1 && ops.deleteCel(this.model, this.loop, this.cel) === this.model;
    this.syncStatus();
  }

  syncStatus() {
    const cel = this.currentCel;
    const loop = this.currentLoop;
    const s = this.tools.selection;
    this.statusInfo.textContent = [
      s && `Selection ${s.width} × ${s.height} at ${s.x}, ${s.y}`,
      `Cel ${cel.width} × ${cel.height}`,
      `Loop ${this.loop}, cel ${this.cel} of ${loop.cels.length}`,
      loop.isMirror && `mirror of loop ${loop.mirrorOf}`,
    ].filter(Boolean).join('  ·  ');
  }

  syncScope() {
    this.scopeButtons.forEach((b, i) => {
      const on = ['cel', 'loop', 'view'][i] === this.scope;
      b.setAttribute('aria-checked', String(on));
      b.setAttribute('aria-pressed', String(on));
    });
  }

  syncZoom() {
    this.zoomLabel.textContent = `${this.canvas.zoom}×`;
    this.gridButton.setAttribute('aria-pressed', String(this.canvas.showGrid));
  }

  zoomToFit() {
    const availW = this.canvas.clientWidth - 64, availH = this.canvas.clientHeight - 64;
    if (availW <= 0 || availH <= 0) return;
    let w = 1, hgt = 1;
    for (const loop of this.model.loops) for (const cel of loop.cels) { w = Math.max(w, cel.width); hgt = Math.max(hgt, cel.height); }
    let best = 1;
    for (const z of ZOOMS) if (w * z <= availW && hgt * z <= availH) best = z;
    this._fitted = true;
    this.canvas.zoom = best;
    this.syncZoom();
  }

  renderLoops() {
    const rows = this.model.loops.map((loop, i) => h('div', {
      class: 'raster-loop', role: 'option', 'aria-selected': String(i === this.loop),
      onclick: () => this.select(i, i === this.loop ? this.cel : 0),
    },
    h('span', { class: 'raster-thumb-box checker' }, thumbnail(loop.cels[0], this.rgba, { box: 36, transparentIndex: loop.cels[0].transparentColor, maxScale: 2 })),
    h('span', { class: 'raster-loop-text' },
      h('strong', null, `Loop ${i}`),
      h('small', null, `${loop.cels.length} cel${loop.cels.length === 1 ? '' : 's'}${loop.isMirror ? ` · mirrors ${loop.mirrorOf}` : ''}`))));
    fill(this.loopList, rows);
    rows[this.loop]?.scrollIntoView({ block: 'nearest' });
  }

  renderCels() {
    const cels = this.currentLoop.cels;
    const items = cels.map((cel, i) => h('button', {
      type: 'button', class: 'raster-cel', role: 'option', 'aria-selected': String(i === this.cel),
      title: `Cel ${i}: ${cel.width} × ${cel.height}`,
      onclick: () => this.select(this.loop, i),
    },
    h('span', { class: 'raster-thumb-box checker' }, thumbnail(cel, this.rgba, { box: 56, boxHeight: 48, transparentIndex: cel.transparentColor, maxScale: 3 })),
    h('small', null, String(i))));
    fill(this.celStrip, items);
    items[this.cel]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // ---- onion skin and animation --------------------------------------------------------------

  toggleOnion() {
    this.onion = !this.onion;
    this.onionButton.setAttribute('aria-pressed', String(this.onion));
    this.updateOnion();
    this.tools.drawOverlay();
  }

  updateOnion() {
    this._onionCanvas = null;
    const cels = this.currentLoop.cels;
    if (!this.onion || cels.length < 2) return;
    const prev = cels[(this.cel - 1 + cels.length) % cels.length];
    const cel = this.currentCel;
    this._onionCanvas = paintThumbnail(h('canvas'), prev, this.rgba, { transparentIndex: prev.transparentColor });
    const a = originOf(cel), b = originOf(prev);
    this._onionOffset = { x: a.x - b.x, y: a.y - b.y };
  }

  togglePlay() {
    this.playing = !this.playing;
    this.frame = this.cel;
    this.syncAnimation();
  }

  syncAnimation() {
    clearInterval(this._timer);
    this._timer = 0;
    this.fpsLabel.textContent = `${this.fps} fps`;
    fill(this.playButton, icon(this.playing ? 'pause' : 'play'));
    this.playButton.setAttribute('aria-pressed', String(this.playing));
    if (this.playing && this.isConnected) {
      this._timer = setInterval(() => {
        this.frame = (this.frame + 1) % this.currentLoop.cels.length;
        this.drawAnimation();
      }, 1000 / this.fps);
    }
    this.drawAnimation();
  }

  /** Bounding box of a loop's cels when all are drawn at the same object position. */
  loopBounds(cels) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const cel of cels) {
      const o = originOf(cel);
      x0 = Math.min(x0, -o.x); y0 = Math.min(y0, -o.y);
      x1 = Math.max(x1, cel.width - o.x); y1 = Math.max(y1, cel.height - o.y);
    }
    return { x0, y0, width: x1 - x0, height: y1 - y0 };
  }

  drawAnimation() {
    const cels = this.currentLoop.cels;
    const index = this.playing ? this.frame % cels.length : this.cel;
    const cel = cels[index];
    const b = this.loopBounds(cels);
    const canvas = this.animCanvas;
    if (canvas.width !== b.width || canvas.height !== b.height) {
      canvas.width = b.width;
      canvas.height = b.height;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, b.width, b.height);
    const img = celToRGBA(cel, this.rgba);
    const o = originOf(cel);
    ctx.putImageData(new ImageData(img.data, cel.width, cel.height), -o.x - b.x0, -o.y - b.y0);
    // Fit the stage (integer scale when enlarging keeps the pixels crisp).
    const boxW = Math.max(60, (this.animStage.clientWidth || 170) - 12), boxH = 120;
    const fit = Math.min(boxW / b.width, boxH / b.height);
    const scale = fit >= 1 ? Math.min(4, Math.floor(fit)) : fit;
    canvas.style.width = `${Math.round(b.width * scale)}px`;
    canvas.style.height = `${Math.round(b.height * scale)}px`;
    // Baseline: the row of the object's y coordinate.
    this.animFrame.style.setProperty('--baseline', `${Math.round((-b.y0 + 1) * scale)}px`);
  }

  // ---- loop and cel commands -----------------------------------------------------------------

  addLoop() {
    if (this.apply((m) => ops.insertLoop(m, this.loop, { maxLoops: this.limits.maxLoops }))) this.select(this.loop + 1, 0);
  }

  deleteLoop() {
    this.apply((m) => ops.deleteLoop(m, this.loop));
  }

  moveLoop(direction) {
    const to = direction < 0 ? this.loop - 1 : this.loop + 2;
    if (this.apply((m) => ops.moveLoop(m, this.loop, to))) this.select(this.loop + direction, this.cel);
  }

  setMirror(source) {
    const done = this.apply((m) => (source < 0 ? ops.unmakeMirror(m, this.loop) : ops.makeMirror(m, this.loop, source)));
    if (!done) this.syncProps();
  }

  addCel(duplicate) {
    if (this.apply((m) => ops.insertCel(m, this.loop, this.cel, { duplicate, maxCels: this.limits.maxCels }))) this.select(this.loop, this.cel + 1);
  }

  deleteCel() {
    this.apply((m) => ops.deleteCel(m, this.loop, this.cel));
  }

  moveCel(direction) {
    const to = direction < 0 ? this.cel - 1 : this.cel + 2;
    if (this.apply((m) => ops.moveCel(m, this.loop, this.cel, to))) this.select(this.loop, this.cel + direction);
  }

  // ---- properties ----------------------------------------------------------------------------

  commitSize() {
    const width = Math.round(Number(this.widthInput.value)), height = Math.round(Number(this.heightInput.value));
    if (!(width >= 1) || !(height >= 1)) { this.syncProps(); return; }
    const done = this.apply((m) => ops.resizeCels(m, this.targets(), { width, height }, { mode: this.resizeMode.value, limits: this.limits }));
    if (!done) this.syncProps();
  }

  commitPlacement() {
    const x = Math.round(Number(this.placeX.value)) || 0, y = Math.round(Number(this.placeY.value)) || 0;
    if (!this.apply((m) => ops.setPlacement(m, this.targets(), x, y, this.limits))) this.syncProps();
  }

  setTransparent(color) {
    this.apply((m) => ops.setTransparentColor(m, this.targets(), color, { remap: this.remapMode.value }));
  }

  // ---- transforms ----------------------------------------------------------------------------

  /** Applies a cel operation to the scope's cels; `rect` is the selection, if any. */
  transform(fn) {
    const rect = this.tools.effectRect();
    return this.apply((m) => ops.updateCels(m, this.targets(), (cel) => fn(cel, rect)));
  }

  shift(dx, dy) {
    this.transform((c, r) => ops.shiftCel(c, dx, dy, r));
  }

  rotate(degrees) {
    this.tools.clearSelection();
    this.apply((m) => ops.rotateCels(m, this.targets(), degrees, { limits: this.limits }));
  }

  async rotateDialog() {
    const values = await formDialog('Rotate', [{ name: 'degrees', label: 'Degrees clockwise', type: 'number', value: this._lastAngle ?? 45, min: -360, max: 360 }], { okLabel: 'Rotate' });
    if (!values) return;
    this._lastAngle = values.degrees;
    this.rotate(values.degrees);
  }

  async scaleDialog() {
    const cel = this.currentCel;
    const values = await formDialog('Scale', [
      { name: 'width', label: 'Width', type: 'number', value: cel.width * 2 > this.limits.maxWidth ? cel.width : cel.width * 2, min: 1, max: this.limits.maxWidth },
      { name: 'height', label: 'Height', type: 'number', value: cel.height * 2 > this.limits.maxHeight ? cel.height : cel.height * 2, min: 1, max: this.limits.maxHeight },
    ], { okLabel: 'Scale', intro: `The picture is stretched to the new size (now ${cel.width} × ${cel.height}).` });
    if (!values) return;
    this.tools.clearSelection();
    this.apply((m) => ops.updateCels(m, this.targets(), (c) => ops.scaleCel(c, values.width, values.height, this.limits)));
  }

  cropToContent() {
    this.tools.clearSelection();
    this.apply((m) => ops.updateCels(m, this.targets(), (c) => {
      const b = ops.contentBounds(c);
      if (!b || (b.width === c.width && b.height === c.height)) return c;
      const region = ops.copyRegion(c, b);
      // Keep the picture where it is on screen: the origin moves with the crop.
      const o = originOf(c);
      const placement = ops.clampPlacement(Math.floor(b.width / 2) - (o.x - b.x), b.height - 1 - (o.y - b.y), this.limits);
      return { ...c, ...region, placement };
    }));
  }

  // ---- import --------------------------------------------------------------------------------

  async pickImport() {
    const files = await pickFiles({ accept: 'image/*', multiple: true });
    if (files.length) this.importFiles(files);
  }

  async importFiles(files) {
    let images;
    try {
      const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      images = await Promise.all(sorted.map((f) => decodeImage(f)));
    } catch (e) {
      toast(`Could not read the image: ${e.message}`, 'error');
      return;
    }
    const result = await this.importDialog(images);
    if (!result) return;
    const { cels, palette, destination } = result;
    const loop = this.loop, cel = this.cel;
    const done = this.apply((m) => {
      let next = m;
      if (destination === 'cel') {
        // Keep the placement of the cel being replaced.
        next = ops.replaceCel(next, loop, cel, { ...cels[0], placement: { ...m.loops[loop].cels[cel].placement } });
        for (let i = 1; i < cels.length; i++) next = ops.insertCelAt(next, loop, cel + i, cels[i]);
      } else if (destination === 'insert') {
        cels.forEach((c, i) => { next = ops.insertCelAt(next, loop, cel + 1 + i, c); });
      } else if (destination === 'loop') {
        next = ops.setLoopCels(next, loop, cels);
      } else {
        next = ops.insertLoop(next, next.loops.length - 1, { maxLoops: this.limits.maxLoops });
        if (next === m) throw new Error('This view cannot have more loops.');
        next = ops.setLoopCels(next, next.loops.length - 1, cels);
      }
      if (next.loops[loop].cels.length > this.limits.maxCels) throw new Error(`A loop can have at most ${this.limits.maxCels} cels.`);
      if (palette) next = { ...next, palette };
      return next;
    });
    if (!done) return;
    if (destination === 'insert') this.select(loop, cel + 1);
    else if (destination === 'newLoop') this.select(this.model.loops.length - 1, 0);
    else if (destination === 'loop') this.select(loop, 0);
    this.zoomToFit();
  }

  /** Scales an image down (smoothly) so it fits the cel size limit. */
  fitImage(image) {
    const { maxWidth, maxHeight } = this.limits;
    if (image.width <= maxWidth && image.height <= maxHeight) return image;
    const scale = Math.min(maxWidth / image.width, maxHeight / image.height);
    const w = Math.max(1, Math.floor(image.width * scale)), hgt = Math.max(1, Math.floor(image.height * scale));
    const src = h('canvas', { width: image.width, height: image.height });
    src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(image.data), image.width, image.height), 0, 0);
    const dst = h('canvas', { width: w, height: hgt });
    const ctx = dst.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, w, hgt);
    const data = ctx.getImageData(0, 0, w, hgt);
    return { width: w, height: hgt, data: data.data };
  }

  /** Converts decoded images to cels according to the dialog options. */
  convertImport(images, o) {
    let frames = images;
    if (o.columns > 1 || o.rows > 1) frames = images.flatMap((img) => splitImageGrid(img, { columns: o.columns, rows: o.rows }));
    if (o.colorKey) {
      frames = frames.map((img) => {
        const data = new Uint8ClampedArray(img.data);
        const [r, g, b] = data;
        for (let i = 0; i < data.length; i += 4) if (data[i] === r && data[i + 1] === g && data[i + 2] === b) data[i + 3] = 0;
        return { ...img, data };
      });
    }
    const scaled = frames.some((f) => f.width > this.limits.maxWidth || f.height > this.limits.maxHeight);
    frames = frames.map((f) => this.fitImage(f));
    const options = {
      transparentColor: o.transparentColor, excludeTransparentColor: true, dither: o.dither,
      colorCount: this.colorCount,
    };
    let palette = null;
    if (o.mode === 'quantize') {
      const free = new Uint8Array(256);
      for (let i = o.from; i <= o.to; i++) free[i] = 1;
      Object.assign(options, { mode: 'quantize', palette: this.displayPalette, free, refine: true });
    } else {
      Object.assign(options, { mode: 'match', palette: this.displayPalette });
    }
    const result = frames.length === 1 ? importImage(frames[0], options) : importImageSequence(frames, options);
    const cels = result.cels ?? [result.cel];
    if (o.mode === 'quantize') {
      // The generated colours join the view's own palette; everything else keeps coming from where it did.
      palette = this.model.palette ? { ...this.model.palette, colors: this.model.palette.colors.map((c) => ({ ...c })) } : createPalette();
      for (let i = o.from; i <= o.to; i++) {
        const c = result.palette.colors[i];
        if (c.used === 3) palette.colors[i] = { r: c.r, g: c.g, b: c.b, used: 3 };
      }
    }
    return { cels, palette, shownPalette: o.mode === 'quantize' ? getMergedPalette(palette, this.globalPalette) : this.displayPalette, scaled };
  }

  /** The import options dialog with a live preview. Resolves to { cels, palette, destination } or null. */
  importDialog(images) {
    const cel = this.currentCel;
    const total = images.length;
    // Suggest the largest run of entries the global palette leaves unused for generated colours.
    let from = 64, to = 254;
    if (this.isVGA && this.globalPalette) {
      let best = 0, start = -1;
      for (let i = 0; i <= 256; i++) {
        const free = i < 256 && !this.globalPalette.colors[i].used && i !== cel.transparentColor;
        if (free && start < 0) start = i;
        if (!free && start >= 0) {
          if (i - start > best) { best = i - start; from = start; to = i - 1; }
          start = -1;
        }
      }
    }
    const field = (label, input, hint) => h('label', { class: 'form-row' }, h('span', null, label), input, hint && h('span', { class: 'hint' }, hint));
    const mode = h('select', { name: 'mode' },
      h('option', { value: 'match' }, 'Use the colours the view already has'),
      h('option', { value: 'quantize' }, 'Generate new colours for the image'));
    const fromInput = h('input', { type: 'number', name: 'from', min: 0, max: 255, value: from });
    const toInput = h('input', { type: 'number', name: 'to', min: 0, max: 255, value: to });
    const range = h('div', { class: 'raster-import-range', hidden: true },
      h('span', null, 'into palette entries'), fromInput, h('span', null, 'to'), toInput);
    const dither = h('input', { type: 'checkbox', name: 'dither' });
    const colorKey = h('input', { type: 'checkbox', name: 'colorKey' });
    const transparent = h('input', { type: 'number', name: 'transparent', min: 0, max: this.colorCount - 1, value: cel.transparentColor });
    const columns = h('input', { type: 'number', name: 'columns', min: 1, max: 64, value: 1 });
    const rows = h('input', { type: 'number', name: 'rows', min: 1, max: 64, value: 1 });
    const destination = h('select', { name: 'destination' },
      h('option', { value: 'cel' }, 'Replace the selected cel'),
      h('option', { value: 'insert' }, 'Insert after the selected cel'),
      h('option', { value: 'loop' }, 'Replace all cels of this loop'),
      h('option', { value: 'newLoop' }, 'Add as a new loop'));
    if (total > 1) destination.value = 'loop';
    const preview = h('canvas', { class: 'pixel', width: 1, height: 1 });
    const info = h('p', { class: 'hint' });
    let current = null;
    const read = () => ({
      mode: this.isVGA ? mode.value : 'match',
      from: clamp(Math.round(Number(fromInput.value)) || 0, 0, 255),
      to: clamp(Math.round(Number(toInput.value)) || 0, 0, 255),
      dither: dither.checked,
      colorKey: colorKey.checked,
      transparentColor: clamp(Math.round(Number(transparent.value)) || 0, 0, this.colorCount - 1),
      columns: clamp(Math.round(Number(columns.value)) || 1, 1, 64),
      rows: clamp(Math.round(Number(rows.value)) || 1, 1, 64),
    });
    const update = () => {
      range.hidden = mode.value !== 'quantize';
      const o = read();
      try {
        if (o.mode === 'quantize' && o.to < o.from) throw new Error('The palette range is empty.');
        current = this.convertImport(images, o);
      } catch (e) {
        current = null;
        info.textContent = e.message;
        return;
      }
      const sheet = renderViewSheet({ loops: [{ cels: current.cels }] }, paletteToRGBA32(current.shownPalette), { transparent: true });
      preview.width = sheet.width;
      preview.height = sheet.height;
      preview.getContext('2d').putImageData(new ImageData(sheet.data, sheet.width, sheet.height), 0, 0);
      const fit = Math.min(560 / sheet.width, 220 / sheet.height);
      const scale = fit >= 1 ? Math.min(4, Math.floor(fit)) : fit;
      preview.style.width = `${Math.round(sheet.width * scale)}px`;
      const first = current.cels[0];
      info.textContent = `${current.cels.length} cel${current.cels.length === 1 ? '' : 's'}, ${first.width} × ${first.height}${current.cels.length > 1 ? ' (first)' : ''}`
        + `${current.scaled ? ` — scaled down to fit ${this.limits.maxWidth} × ${this.limits.maxHeight}` : ''}`;
    };
    let timer = 0;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(update, 120); };
    const body = h('div', { class: 'raster-import', oninput: schedule, onchange: schedule },
      h('div', { class: 'raster-import-preview checker' }, preview),
      info,
      this.isVGA && field('Colours', mode),
      this.isVGA && range,
      h('div', { class: 'raster-import-grid' },
        field('Transparent colour index', transparent),
        field('Sheet columns', columns),
        field('Sheet rows', rows)),
      h('label', { class: 'field' }, dither, 'Dither (mix neighbouring colours to approximate the image)'),
      h('label', { class: 'field' }, colorKey, 'The colour of the top-left pixel is transparent'),
      field('Destination', destination));
    update();
    return showDialog({
      title: total > 1 ? `Import ${total} images` : 'Import image',
      body: [body],
      okLabel: 'Import',
      wide: true,
      getValue: () => {
        clearTimeout(timer);
        update();
        if (!current) throw new Error(info.textContent || 'The image could not be converted.');
        return { cels: current.cels, palette: current.palette, destination: destination.value };
      },
    });
  }

  // ---- export --------------------------------------------------------------------------------

  exportMenu() {
    const name = `view${this.number}`;
    const save = async (file, sheet) => downloadFile(file, await rgbaToPngBlob(sheet));
    showMenu(this.exportButton, [
      { label: 'Cel as PNG', icon: 'image', onclick: () => save(`${name}-loop${this.loop}-cel${this.cel}.png`, celToRGBA(this.currentCel, this.rgba)) },
      { label: 'Loop as PNG sheet', icon: 'image', onclick: () => save(`${name}-loop${this.loop}.png`, renderViewSheet(this.model, this.rgba, { loop: this.loop, transparent: true })) },
      { label: 'Whole view as PNG sheet', icon: 'image', onclick: () => save(`${name}.png`, renderViewSheet(this.model, this.rgba, { transparent: true })) },
      '-',
      { label: 'Loop as animated GIF', icon: 'play', onclick: () => this.exportGif(`${name}-loop${this.loop}.gif`) },
    ]);
  }

  exportGif(file) {
    const cels = this.currentLoop.cels;
    const b = this.loopBounds(cels);
    // A palette index no cel uses becomes the GIF's transparent colour (cels may differ in theirs).
    const { used } = ops.findUsedColors(cels.map((c) => ({ pixels: c.pixels.filter((p) => p !== c.transparentColor) })));
    let transparent = used.indexOf(0);
    if (transparent < 0 || transparent >= 256) transparent = cels[0].transparentColor;
    const frames = cels.map((cel) => {
      const pixels = new Uint8Array(b.width * b.height).fill(transparent);
      const o = originOf(cel);
      const dx = -o.x - b.x0, dy = -o.y - b.y0;
      for (let y = 0; y < cel.height; y++) {
        for (let x = 0; x < cel.width; x++) {
          const p = cel.pixels[y * cel.width + x];
          if (p !== cel.transparentColor) pixels[(y + dy) * b.width + x + dx] = p;
        }
      }
      return pixels;
    });
    const colors = this.displayPalette.colors.slice(0, 256).map((c) => [c.r, c.g, c.b]);
    const bytes = encodeGif({ width: b.width, height: b.height, colors, frames, transparentIndex: transparent, delayMs: Math.round(1000 / this.fps) });
    downloadFile(file, bytes, 'image/gif');
  }

  // ---- keyboard ------------------------------------------------------------------------------

  handleKey(event, context = {}) {
    if (!this._built || context.inText) return false;
    const key = event.key;
    if (cmdKey(event)) {
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
      if (step) { this.shift(step[0], step[1]); return true; }
      if (key === ']') { this.rotate(90); return true; }
      if (key === '[') { this.rotate(-90); return true; }
      if (key === '\\') { this.rotate(180); return true; }
      return this.tools.handleKey(event, context);
    }
    if (this.tools.handleKey(event, context)) return true;
    if (event.altKey || event.ctrlKey || event.metaKey) return false;
    const onButton = event.target instanceof HTMLElement && event.target.matches('button, [role="option"]');
    switch (key) {
      case 'ArrowLeft': this.select(this.loop, (this.cel - 1 + this.currentLoop.cels.length) % this.currentLoop.cels.length); return true;
      case 'ArrowRight': this.select(this.loop, (this.cel + 1) % this.currentLoop.cels.length); return true;
      case 'ArrowUp': this.select((this.loop - 1 + this.model.loops.length) % this.model.loops.length, this.cel); return true;
      case 'ArrowDown': this.select((this.loop + 1) % this.model.loops.length, this.cel); return true;
      case 'x': this.swapColors(); return true;
      case 'd': if (this.isVGA) return false; this.toggleDither(); return true;
      case 'n': this.toggleOnion(); return true;
      case ' ': if (onButton) return false; this.togglePlay(); return true;
      default: return false;
    }
  }
}

customElements.define('sc-view-editor', ViewEditor);
