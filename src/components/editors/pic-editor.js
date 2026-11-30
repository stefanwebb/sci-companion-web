// Pic editor: the background pictures of a game - a list of drawing commands replayed onto the visual,
// priority and control screens. Reimplements SCICompanion's pic editor (PicView / PicDoc / the command
// side pane, palette, pen and import dialogs, fake ego and the SCI1.1 polygon tool).
//
// Model: { pic, polygons }. The libraries in lib/resources/pic*.js and polygon.js are pure, so undo
// snapshots are shallow copies: commands, polygons and the palette are never modified in place.

import { encodeIndexedPNG } from '../../lib/image/png.js';
import { encodeIndexedTIFF } from '../../lib/image/tiff.js';
import { h, button, fill, icon, downloadFile, pickFiles, cmdKey, shortcutLabel, blitIndexed } from '../../app/dom.js';
import { showDialog, formDialog, showMenu, toast } from '../../app/dialogs.js';
import { ResourceEditor } from './base.js';
import '../sc-pixel-canvas.js';
import '../sc-palette-picker.js';
import { ResourceType, resourceInfo } from '../../lib/core/resource-types.js';
import { PicFormat } from '../../lib/core/version.js';
import { EGA_COLORS, EGA_COLOR_NAMES, EGA_RGBA32 } from '../../lib/core/ega.js';
import { getDisplayPalette, loadGlobalPalette, paletteToRGBA32, createPalette, clonePalette } from '../../lib/resources/palette.js';
import { readView } from '../../lib/resources/view.js';
import { importImage } from '../../lib/resources/image-convert.js';
import {
  readPic, writePic, validatePic, getPicTraits, DEFAULT_PIC_HEIGHT, PIC_HEIGHT_MAX, EGA_PALETTE_SIZE, MAX_PATTERN_NR,
} from '../../lib/resources/pic.js';
import {
  PicRenderer, PicScreen, PicScreenFlags, drawCommand, drawPic, commandIndexAtPoint, priorityFromY, getVisualColors, EGA_COLORS_RGBA32,
} from '../../lib/resources/pic-render.js';
import * as ops from '../../lib/resources/pic-ops.js';
import {
  PolygonType, loadPolygons, savePolygons, createPolygon, deletePolygonPoint, setPolygonPoint,
  insertPolygonPoint, fixupPolygon, hitTestPolygonPoint, hitTestPolygonEdge, canBeInPolygons,
} from '../../lib/resources/polygon.js';

const ROW_HEIGHT = 22;
const SVG_NS = 'http://www.w3.org/2000/svg';
const SCREENS = [
  { id: PicScreen.Visual, name: 'Visual', key: 'F2', flag: PicScreenFlags.Visual },
  { id: PicScreen.Priority, name: 'Priority', key: 'F3', flag: PicScreenFlags.Priority },
  { id: PicScreen.Control, name: 'Control', key: 'F4', flag: PicScreenFlags.Control },
];
const POLYGON_TYPE_LABELS = ['Total access', 'Nearest access', 'Barred access', 'Contained access'];
const TOOL_HINTS = {
  none: 'Pick a drawing tool to add commands at the current position.',
  line: 'Line: click to place points; right-click or Esc ends the line. Shift keeps it horizontal or vertical.',
  pen: 'Pen: click to stamp. Right-click cycles the texture.',
  fill: 'Fill: click an unpainted (white) area to fill it.',
  circle: 'Ellipse: click two opposite corners (or drag). Shift makes it a circle.',
  points: 'Edit points: drag a highlighted point to move it; Delete removes the point under the pointer.',
  history: 'History: click a pixel to go to just before it was last drawn; right-click to go just after.',
  polygon: 'Polygon: click to add points, click the first point or right-click to close. Drag points of the selected polygon; right-click a point or edge for more.',
};

/** Commands copied from any pic editor in this page. */
let commandClipboard = null;

function svg(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v);
  el.append(...children.filter(Boolean));
  return el;
}

const css = ([r, g, b]) => `rgb(${r} ${g} ${b})`;
const cssFromWord = (c) => `rgb(${c & 0xff} ${(c >> 8) & 0xff} ${(c >> 16) & 0xff})`;

/** CSS background showing an EGA dither pair as the checkerboard the interpreter draws. */
function ditherBackground(pair) {
  const c1 = css(EGA_COLORS[(pair >> 4) & 15]), c2 = css(EGA_COLORS[pair & 15]);
  if (c1 === c2) return c1;
  return `conic-gradient(${c1} 25%, ${c2} 0 50%, ${c1} 0 75%, ${c2} 0) 0 0 / 4px 4px`;
}

function pairName(pair) {
  const a = EGA_COLOR_NAMES[(pair >> 4) & 15], b = EGA_COLOR_NAMES[pair & 15];
  return a === b ? a : `${a} / ${b}`;
}

/** A small popover panel anchored to an element (for colour and pen choosers). */
function openPopover(anchor, className, ...content) {
  document.querySelector('.pic-popover[popover]')?.remove();
  const el = h('div', { class: `pic-popover ${className}`, popover: 'auto' }, content);
  document.body.append(el);
  el.addEventListener('toggle', (e) => { if (e.newState === 'closed') el.remove(); });
  el.showPopover();
  const rect = anchor.getBoundingClientRect();
  let left = rect.left;
  let top = rect.bottom + 4;
  if (left + el.offsetWidth > innerWidth - 8) left = Math.max(8, innerWidth - el.offsetWidth - 8);
  if (top + el.offsetHeight > innerHeight - 8) top = Math.max(8, rect.top - el.offsetHeight - 4);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  (el.querySelector('[aria-pressed="true"], [aria-selected="true"]') ?? el.querySelector('button, input, select'))?.focus();
  return el;
}

/** Arrow-key navigation for a grid of buttons. */
function gridKeys(container, columns) {
  container.addEventListener('keydown', (e) => {
    const items = [...container.querySelectorAll('button')];
    const i = items.indexOf(document.activeElement);
    if (i < 0) return;
    const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key];
    if (!delta) return;
    e.preventDefault();
    e.stopPropagation();
    items[Math.max(0, Math.min(items.length - 1, i + delta))].focus();
  });
}

/** The shape of a pen as a small element in the current text colour. */
function penShape(size, patternNR, usePattern, rectangle, scale = 2) {
  const bitmap = ops.getPenBitmap(size, patternNR, usePattern, rectangle);
  const canvas = h('canvas', { width: 16 * scale, height: 15 * scale });
  const ctx = canvas.getContext('2d');
  const ox = (16 - bitmap.width) >> 1, oy = (15 - bitmap.height) >> 1;
  for (let y = 0; y < bitmap.height; y++) {
    for (let x = 0; x < bitmap.width; x++) {
      if (bitmap.pixels[y * bitmap.width + x]) ctx.fillRect((x + ox) * scale, (y + oy) * scale, scale, scale);
    }
  }
  const url = `url(${canvas.toDataURL()})`;
  return h('span', { class: 'pic-pen-shape', style: { width: `${16 * scale}px`, height: `${15 * scale}px`, maskImage: url, webkitMaskImage: url } });
}

/** Decodes an image file and scales it for a pic. `fit`: 'fit' (keep proportions), 'stretch' or 'crop'. */
async function fileToImageData(file, maxWidth, maxHeight, fit) {
  const bitmap = await createImageBitmap(file);
  let w, hgt;
  if (fit === 'stretch') {
    w = maxWidth;
    hgt = maxHeight;
  } else if (fit === 'crop') {
    w = Math.min(bitmap.width, maxWidth);
    hgt = Math.min(bitmap.height, maxHeight);
  } else {
    const scale = Math.min(maxWidth / bitmap.width, maxHeight / bitmap.height);
    w = Math.max(1, Math.round(bitmap.width * scale));
    hgt = Math.max(1, Math.round(bitmap.height * scale));
  }
  const canvas = h('canvas', { width: w, height: hgt });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  if (fit === 'crop') ctx.drawImage(bitmap, 0, 0);
  else ctx.drawImage(bitmap, 0, 0, w, hgt);
  bitmap.close?.();
  return ctx.getImageData(0, 0, w, hgt);
}

export class PicEditor extends ResourceEditor {
  // ---- loading, saving, undo -----------------------------------------------------------------------

  async load() {
    const blob = this.game.get(this.type, this.number);
    if (!blob) throw new Error(`${resourceInfo[this.type].title} ${this.number} no longer exists.`);
    const version = this.game.version;
    const pic = readPic(blob.data, version);
    const polygons = version.UsesPolygons ? loadPolygons(this.game, this.number) : [];
    this._savedPolygons = JSON.stringify(polygons);
    return { pic, polygons };
  }

  encode(model, version) { return writePic(model.pic, version); }

  snapshot() {
    const { pic, polygons } = this.model;
    return { pic: { ...pic, commands: pic.commands.slice() }, polygons: polygons.slice(), position: this.position };
  }

  restore(snapshot) {
    this.model = { pic: snapshot.pic, polygons: snapshot.polygons };
    this.position = snapshot.position;
    this.clearGesture();
  }

  save() {
    if (!this._built) return false;
    this.cancelGesture(false);
    if (!super.save()) return false;
    const title = this.workspace.resourceTitle(this.type, this.number);
    for (const warning of validatePic(this.model.pic, this.game.version)) {
      this.workspace.log(`${title}: ${warning.replace(/\s*\n\s*/g, ' ')}`, 'warning');
      toast(warning.split('\n')[0], 'info');
    }
    if (this.game.version.UsesPolygons) {
      const key = JSON.stringify(this.model.polygons);
      if (key !== this._savedPolygons) {
        try {
          const path = savePolygons(this.game, this.number, this.model.polygons);
          this._savedPolygons = key;
          this.workspace.log(`Saved ${this.model.polygons.length} polygon${this.model.polygons.length === 1 ? '' : 's'} to ${path}.`, 'success');
        } catch (e) {
          toast(`Could not save the polygons: ${e.message}`, 'error');
        }
      }
    }
    return true;
  }

  // ---- building the DOM ----------------------------------------------------------------------------

  build() {
    const version = this.game.version;
    const pic = this.model.pic;
    this.traits = getPicTraits(version);
    this.classList.add('pic-editor');
    this.position = pic.commands.length;
    this.screen = PicScreen.Visual;
    this.tool = 'none';
    this.pen = { size: 2, rectangle: false, usePattern: false, patternNR: 0, random: true };
    this.selAnchor = -1;
    this.selFocus = -1;
    this.pointer = null;
    this.drag = null;
    this.lineStart = null;
    this.circleStart = null;
    this.pasting = null;
    this.newPoly = null;
    this.selectedPoly = this.model.polygons.length ? 0 : -1;
    this.hoverPoint = null;
    this.showBands = false;
    this.showFinal = false;
    this.showPolygons = version.UsesPolygons && this.model.polygons.length > 0;
    this.sideTab = 'commands';
    this.ego = { on: false, x: 160, y: 120, viewNumber: -1, loop: 0, cel: 0, view: null, colors: EGA_RGBA32, priority: -1 };
    this.renderer = new PicRenderer(pic);
    this._rgba = null;
    this._renderQueued = false;
    this._chipKey = '';
    this._userZoomed = false;

    this.buildToolbar();

    // Main canvas
    this.canvas = h('sc-pixel-canvas', { 'data-file-drop': '', 'aria-label': 'Picture' });
    this.canvas.showGrid = false;
    this.canvas.pixelAspect = localStorage.getItem('sci-pic-aspect') === '1' ? 1.2 : 1;

    // Position bar
    this.slider = h('input', { type: 'range', min: 0, max: pic.commands.length, step: 1, 'aria-label': 'Draw position', oninput: () => this.seek(Number(this.slider.value)) });
    this.posLabel = h('span', { class: 'pic-pos-label' });
    this.finalButton = button('', { iconName: 'eye', title: 'Preview the finished picture: also draw the commands after the current position', pressed: false, onclick: () => { this.showFinal = !this.showFinal; this.syncToggles(); this.requestRender(); } });
    const posbar = h('div', { class: 'pic-posbar' },
      button('', { iconName: 'prev', variant: 'ghost', title: 'Previous command (←)', onclick: () => this.seek(this.position - 1) }),
      this.slider,
      button('', { iconName: 'next', variant: 'ghost', title: 'Next command (→)', onclick: () => this.seek(this.position + 1) }),
      this.posLabel,
      this.finalButton);

    // Status line
    this.statusPos = h('span', { class: 'pic-status-pos' });
    this.statusColors = h('span', { class: 'pic-status-colors' });
    this.statusHint = h('span', { class: 'pic-status-hint' });
    const status = h('div', { class: 'pic-status', role: 'status' }, this.statusPos, this.statusColors, h('span', { class: 'spacer' }), this.statusHint);

    // Side pane
    this.thumbs = SCREENS.map((s) => {
      const canvas = h('canvas', { width: pic.width, height: pic.height });
      const el = h('button', { type: 'button', class: 'pic-thumb', title: `Show the ${s.name.toLowerCase()} screen (${s.key})`, onclick: () => this.setScreen(s.id) },
        canvas, h('span', null, s.name, ' ', h('kbd', null, s.key)));
      return { ...s, canvas, el };
    });
    this.listScroll = h('div', { class: 'pic-list', tabIndex: 0, role: 'listbox', 'aria-label': 'Commands', 'aria-multiselectable': 'true' });
    this.listSpacer = h('div', { class: 'pic-list-spacer' });
    this.listRows = h('div', { class: 'pic-list-rows' });
    this.listSpacer.append(this.listRows);
    this.listScroll.append(this.listSpacer);
    this.listScroll.addEventListener('scroll', () => this.renderList());
    this.listScroll.addEventListener('pointerdown', (e) => this.onListPointer(e));
    this.listScroll.addEventListener('contextmenu', (e) => { e.preventDefault(); this.showListMenu({ x: e.clientX, y: e.clientY }); });
    this.listCount = h('span', { class: 'badge' });
    this.commandsPane = h('div', { class: 'pic-commands' },
      h('div', { class: 'pic-pane-tools' },
        button('', { iconName: 'copy', variant: 'ghost', title: `Copy the selected commands (${shortcutLabel('C')})`, onclick: () => this.copySelection() }),
        button('', { iconName: 'paste', variant: 'ghost', title: `Paste commands at the current position (${shortcutLabel('V')})`, onclick: () => this.paste() }),
        button('', { iconName: 'trash', variant: 'ghost', title: 'Delete the selected commands (Delete)', onclick: () => this.deleteSelection() }),
        button('', { iconName: 'more', variant: 'ghost', title: 'More', onclick: (e) => this.showListMenu(e.currentTarget) }),
        h('span', { class: 'spacer' }),
        this.listCount),
      this.listScroll);
    this.polyList = h('div', { class: 'pic-polys' });
    this.polyToggle = button('', { iconName: 'eye', variant: 'ghost', title: 'Show the polygons on the picture', pressed: false, onclick: () => { this.showPolygons = !this.showPolygons; this.syncToggles(); this.drawVectors(); } });
    this.polygonsPane = h('div', { class: 'pic-polygons', hidden: true },
      h('div', { class: 'pic-pane-tools' },
        button('New', { iconName: 'plus', variant: 'ghost', title: 'Draw a new polygon', onclick: () => this.startNewPolygon() }),
        button('', { iconName: 'trash', variant: 'ghost', title: 'Delete the selected polygon', onclick: () => this.deletePolygon() }),
        this.polyToggle,
        h('span', { class: 'spacer' }),
        h('span', { class: 'hint' }, 'Saved to poly/', String(this.number), '.shp')),
      this.polyList);
    this.sideTabs = version.UsesPolygons ? h('div', { class: 'pic-side-tabs', role: 'tablist' },
      h('button', { type: 'button', role: 'tab', dataset: { tab: 'commands' }, onclick: () => this.setSideTab('commands') }, 'Commands'),
      h('button', { type: 'button', role: 'tab', dataset: { tab: 'polygons' }, onclick: () => this.setSideTab('polygons') }, 'Polygons')) : null;
    const side = h('aside', { class: 'pic-side' },
      h('div', { class: 'pic-thumbs' }, this.thumbs.map((t) => t.el)),
      this.sideTabs, this.commandsPane, this.polygonsPane);

    this.append(h('div', { class: 'pic-body' },
      h('div', { class: 'pic-main' }, this.canvas, posbar, status),
      side));

    // Vector overlay (polygons, priority bands, point handles) and the priority bar gutter live in the canvas stage.
    this.vectors = svg('svg', { class: 'pic-vectors', preserveAspectRatio: 'none' });
    this.priBar = h('div', { class: 'pic-pribar', hidden: true });
    this.priBar.addEventListener('pointerdown', (e) => this.onPriBarDown(e));
    this.priBar.addEventListener('pointermove', (e) => this.onPriBarMove(e));
    this.priBar.addEventListener('pointerup', (e) => this.onPriBarUp(e));
    this.priBar.addEventListener('pointercancel', (e) => this.onPriBarUp(e));

    this.canvas.addEventListener('px-down', (e) => this.onDown(e.detail));
    this.canvas.addEventListener('px-move', (e) => this.onMove(e.detail));
    this.canvas.addEventListener('px-hover', (e) => this.onMove(e.detail));
    this.canvas.addEventListener('px-up', (e) => this.onUp(e.detail));
    this.canvas.addEventListener('px-leave', () => { this.pointer = null; this.hoverPoint = null; this.requestRender(); });
    this.canvas.addEventListener('zoom-change', () => { this.syncZoom(); this.drawVectors(); });
    this.canvas.addEventListener('wheel', () => { this._userZoomed = true; }, { passive: true });
    this.canvas.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; this.canvas.classList.add('drop-target'); } });
    this.canvas.addEventListener('dragleave', () => this.canvas.classList.remove('drop-target'));
    this.canvas.addEventListener('drop', (e) => {
      this.canvas.classList.remove('drop-target');
      const file = [...(e.dataTransfer?.files ?? [])].find((f) => f.type.startsWith('image/'));
      if (!file) return;
      e.preventDefault();
      e.stopPropagation();
      this.importImageFile(file);
    });

    this._resize = new ResizeObserver(() => {
      if (!this._userZoomed && this.canvas.clientWidth > 100) this.fitZoom();
      this.renderList();
    });
    this._resize.observe(this.canvas);
    this._resize.observe(this.listScroll);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._resize?.disconnect();
  }

  activate() {
    if (!this._built) return;
    this.renderList();
    this.requestRender();
  }

  buildToolbar() {
    const version = this.game.version;
    const tools = [
      ['none', 'cursor', 'Pointer: no drawing (Esc)'],
      ['line', 'line', 'Line (L)'],
      this.traits.supportsPenCommands && ['pen', 'pencil', 'Pen (P)'],
      ['fill', 'fill', 'Fill (F)'],
      ['circle', 'ellipse', 'Ellipse (C)'],
      ['points', 'move', 'Edit points: move or delete the points of existing commands (E)'],
      ['history', 'search', 'History: go to where a pixel was drawn (H)'],
      version.UsesPolygons && ['polygon', 'polygon', 'Polygons (G)'],
    ].filter(Boolean);
    this.toolButtons = new Map(tools.map(([id, iconName, title]) => [id, button('', { iconName, title, pressed: false, onclick: () => this.setTool(id) })]));

    // V / P / C: a toggle plus a colour chip per screen.
    this.pens = SCREENS.map((s) => {
      const toggle = h('button', { type: 'button', class: 'btn pic-pen-toggle', 'aria-pressed': 'false', title: `Draw on the ${s.name.toLowerCase()} screen`, onclick: () => this.togglePen(s.id) }, s.name[0]);
      const chip = h('span', { class: 'pic-chip' });
      const choose = h('button', { type: 'button', class: 'btn pic-pen-color', title: `Choose the ${s.name.toLowerCase()} colour`, onclick: () => this.choosePenColor(s.id, choose) }, chip);
      return { ...s, toggle, chip, choose, el: h('span', { class: 'pic-pen group' }, toggle, choose) };
    });

    this.penButton = h('button', { type: 'button', class: 'btn pic-pen-style', title: 'Pen style', onclick: () => this.choosePenStyle() });
    this.bandsButton = button('', { iconName: 'layers', title: this.traits.canChangePriorityLines ? 'Priority bands (B): show them, and drag their boundaries in the strip right of the picture' : 'Show the priority bands (B)', pressed: false, onclick: () => this.toggleBands() });
    this.egoButton = button('Ego', { title: 'Fake ego (Y): show a view on the picture to check sizes, priorities and control lines. Drag it, or Alt+click to move it.', pressed: false, onclick: () => this.toggleEgo() });
    this.egoOptions = button('', { iconName: 'down', title: 'Fake ego options', onclick: () => this.chooseEgo() });

    this.paletteSelect = !this.traits.isVGA ? h('select', { title: 'Which of the pic\'s four palettes to draw with', 'aria-label': 'Palette', onchange: () => { this.renderer.setPaletteNumber(Number(this.paletteSelect.value)); this.requestRender(); } },
      [0, 1, 2, 3].map((n) => h('option', { value: String(n) }, `Palette ${n}`))) : null;
    this.zoomLabel = h('span', { class: 'badge pic-zoom-label' });
    this.aspectButton = button('1.2', { title: 'Sierra aspect ratio: show pixels 20% taller, as on the original displays', pressed: this.canvas?.pixelAspect === 1.2, onclick: () => this.toggleAspect() });

    this.replaceChildren(h('div', { class: 'toolbar' },
      this.historyButtons(),
      h('span', { class: 'sep' }),
      h('span', { class: 'group', role: 'toolbar', 'aria-label': 'Tools' }, [...this.toolButtons.values()]),
      h('span', { class: 'sep' }),
      this.pens.map((p) => p.el),
      this.traits.supportsPenCommands && this.penButton,
      h('span', { class: 'sep' }),
      button('', { iconName: 'palette', title: this.traits.isVGA ? 'Palette…' : 'Edit the EGA palettes…', onclick: () => this.editPalette() }),
      this.paletteSelect,
      this.bandsButton,
      h('span', { class: 'group' }, this.egoButton, this.egoOptions),
      h('span', { class: 'sep' }),
      button('Import', { iconName: 'image', title: this.traits.isVGA ? 'Import an image as the background (or drop an image on the picture)' : 'Convert an image to drawing commands (or drop an image on the picture)', onclick: () => this.pickImage() }),
      button('', { iconName: 'more', title: 'More', onclick: (e) => this.showPicMenu(e.currentTarget) }),
      h('span', { class: 'spacer' }),
      h('span', { class: 'group' },
        button('', { iconName: 'zoomOut', title: 'Zoom out (-)', onclick: () => this.zoomBy(-1) }),
        this.zoomLabel,
        button('', { iconName: 'zoomIn', title: 'Zoom in (+)', onclick: () => this.zoomBy(1) }),
        button('Fit', { title: 'Zoom to fit (0)', onclick: () => { this._userZoomed = false; this.fitZoom(); } }),
        this.aspectButton)));
  }

  // ---- syncing DOM to state ------------------------------------------------------------------------

  refresh() {
    const pic = this.model.pic;
    this.renderer.setPic(pic);
    const n = pic.commands.length;
    if (!(this.position >= 0 && this.position <= n)) this.position = n;
    if (this.selFocus >= n) this.selFocus = this.selAnchor = n - 1;
    if (this.selectedPoly >= this.model.polygons.length) this.selectedPoly = this.model.polygons.length - 1;
    if (this._paletteRef !== pic.palette || !this._visualColors) {
      this._paletteRef = pic.palette;
      this._displayPalette = pic.isVGA ? getDisplayPalette(this.game, pic.palette) : null;
      this._visualColors = getVisualColors(pic, { palette: this._displayPalette ?? undefined });
    }
    const sizeKey = `${pic.width}x${pic.height}`;
    if (sizeKey !== this._sizeKey) {
      const first = !this._sizeKey;
      this._sizeKey = sizeKey;
      for (const t of this.thumbs) {
        t.canvas.width = pic.width;
        t.canvas.height = pic.height;
      }
      this.vectors.setAttribute('viewBox', `0 0 ${pic.width} ${pic.height}`);
      // A taller (or shorter) picture: show all of it again.
      if (!first && !this._userZoomed) requestAnimationFrame(() => this.fitZoom());
    }
    this._pointsCache = null;
    this.syncTools();
    this.syncToggles();
    this.syncPosition();
    this.renderPolygonList();
    this.requestRender();
  }

  syncTools() {
    for (const [id, el] of this.toolButtons) el.setAttribute('aria-pressed', String(id === this.tool));
    this.canvas.dataset.tool = this.tool;
    if (this.traits.supportsPenCommands) {
      fill(this.penButton, penShape(this.pen.size, this.pen.patternNR, this.pen.usePattern, this.pen.rectangle, 1), icon('down'));
    }
    this.syncHint();
  }

  syncHint() {
    let hint = TOOL_HINTS[this.tool];
    if (this.pasting) hint = 'Pasting: move the commands into place and click to drop them; Enter keeps their original position, Esc cancels.';
    else if (['line', 'pen', 'fill', 'circle'].includes(this.tool) && this.state && !(this.state.drawEnable & SCREENS[this.screen].flag)) {
      hint = `Nothing is being drawn on the ${SCREENS[this.screen].name.toLowerCase()} screen: its ${SCREENS[this.screen].name[0]} button is off.`;
      this.statusHint.classList.add('warn');
    }
    if (!hint.startsWith('Nothing')) this.statusHint.classList.remove('warn');
    this.statusHint.textContent = hint;
  }

  syncToggles() {
    this.bandsButton.setAttribute('aria-pressed', String(this.showBands));
    this.egoButton.setAttribute('aria-pressed', String(this.ego.on));
    this.finalButton.setAttribute('aria-pressed', String(this.showFinal));
    this.polyToggle?.setAttribute('aria-pressed', String(this.showPolygons));
    this.aspectButton.setAttribute('aria-pressed', String(this.canvas.pixelAspect === 1.2));
    this.priBar.hidden = !this.showBands;
    for (const t of this.thumbs) t.el.setAttribute('aria-pressed', String(t.id === this.screen));
    if (this.sideTabs) {
      for (const tab of this.sideTabs.children) tab.setAttribute('aria-selected', String(tab.dataset.tab === this.sideTab));
      this.commandsPane.hidden = this.sideTab !== 'commands';
      this.polygonsPane.hidden = this.sideTab !== 'polygons';
    }
  }

  syncZoom() {
    this.zoomLabel.textContent = `${this.canvas.zoom}×`;
  }

  syncPosition() {
    const n = this.model.pic.commands.length;
    this.slider.max = String(n);
    this.slider.value = String(this.position);
    this.posLabel.textContent = `${this.position} / ${n}`;
    this.listCount.textContent = `${n} command${n === 1 ? '' : 's'}`;
    this.renderList(true);
  }

  // ---- rendering -----------------------------------------------------------------------------------

  requestRender() {
    if (this._renderQueued) return;
    this._renderQueued = true;
    requestAnimationFrame(() => {
      this._renderQueued = false;
      if (this._built && this.isConnected) this.renderNow();
    });
  }

  /** The commands to draw on top of the picture at the current position: what the active tool would add. */
  previewCommands() {
    if (this.pasting) return ops.offsetCommands(this.pasting.commands, this.pasting.dx, this.pasting.dy, this.model.pic.width, this.model.pic.height);
    const p = this.pointer;
    if (!p || this.drag) return null;
    switch (this.tool) {
      case 'line':
        if (this.lineStart) return [ops.createLine(this.lineStart.x, this.lineStart.y, p.sx, p.sy)];
        break;
      case 'circle':
        if (this.circleStart) return [ops.createCircle(this.circleStart.x, this.circleStart.y, p.sx, p.sy)];
        break;
      case 'pen':
        if (p.inside) return [this.penCommand(p.x, p.y)];
        break;
      case 'fill':
        if (p.inside) return [ops.createFill(p.x, p.y)];
        break;
      default:
        break;
    }
    return null;
  }

  renderNow() {
    if (!this.vectors.isConnected) {
      // The vector overlay and the priority strip live inside the canvas stage, which exists once it is connected.
      if (!this.canvas.stage) return;
      this.canvas.stage.append(this.vectors, this.priBar);
      this.canvas.stage.classList.remove('checker');
    }
    const base = this.renderer.seek(this.position);
    this.state = base.state;
    const preview = this.previewCommands();
    let r = base;
    if (preview || this.showFinal) {
      r = this.renderer.overlay(this.position, preview ? (screens, state) => { for (const c of preview) drawCommand(c, screens, state); } : null, { drawRest: this.showFinal });
    }
    this.current = r;
    const { width, height } = r;
    const n = width * height;
    if (!this._rgba || this._rgba.length !== n) this._rgba = new Uint32Array(n);
    const out = this._rgba;
    const buffer = this.screen === PicScreen.Priority ? r.priority : this.screen === PicScreen.Control ? r.control : r.visual;
    const lut = this.screen === PicScreen.Visual ? this._visualColors : EGA_COLORS_RGBA32;
    for (let i = 0; i < n; i++) out[i] = lut[buffer[i]];
    if (this.ego.on && this.screen === PicScreen.Visual) this.compositeEgo(out, r);
    this.canvas.setImageRGBA(out, width, height);
    for (const t of this.thumbs) {
      const b = t.id === PicScreen.Priority ? r.priority : t.id === PicScreen.Control ? r.control : r.visual;
      blitIndexed(t.canvas, b, width, height, t.id === PicScreen.Visual ? this._visualColors : EGA_COLORS_RGBA32);
    }
    this.syncChips();
    this.syncStatus();
    this.drawVectors();
  }

  /** Updates the V / P / C buttons from the drawing state at the current position. */
  syncChips() {
    const s = this.state;
    const key = `${s.drawEnable}|${s.egaColor}|${s.paletteOffset}|${s.priorityValue}|${s.controlValue}|${this.renderer.paletteNumber}`;
    if (key === this._chipKey) return;
    this._chipKey = key;
    const isVGA = this.model.pic.isVGA;
    const [v, p, c] = this.pens;
    v.toggle.setAttribute('aria-pressed', String((s.drawEnable & PicScreenFlags.Visual) !== 0));
    p.toggle.setAttribute('aria-pressed', String((s.drawEnable & PicScreenFlags.Priority) !== 0));
    c.toggle.setAttribute('aria-pressed', String((s.drawEnable & PicScreenFlags.Control) !== 0));
    v.chip.style.background = isVGA ? cssFromWord(this._visualColors[s.paletteOffset & 0xff]) : ditherBackground(s.egaColor);
    v.choose.title = isVGA ? `Visual colour: ${s.paletteOffset}` : `Visual colour: entry ${s.paletteOffset} (${pairName(s.egaColor)})`;
    p.chip.style.background = css(EGA_COLORS[s.priorityValue & 15]);
    p.chip.textContent = String(s.priorityValue);
    p.choose.title = `Priority: ${s.priorityValue}`;
    c.chip.style.background = css(EGA_COLORS[s.controlValue & 15]);
    c.chip.textContent = String(s.controlValue);
    c.choose.title = `Control colour: ${s.controlValue} (${ops.CONTROL_COLOR_NAMES[s.controlValue & 15]})`;
    for (const pen of [p, c]) pen.chip.dataset.dark = String([0, 1, 4, 5, 6, 8].includes(Number(pen.chip.textContent) & 15));
    this.syncHint();
  }

  syncStatus() {
    const p = this.pointer;
    const r = this.current;
    if (!p || !p.inside || !r) {
      this.statusPos.textContent = this.ego.on ? this.egoStatus() : '';
      fill(this.statusColors);
      return;
    }
    const i = p.y * r.width + p.x;
    const band = priorityFromY(p.y, this.state.priorityLines);
    this.statusPos.textContent = `${p.x}, ${p.y}  ·  band ${band}${this.ego.on ? `  ·  ${this.egoStatus()}` : ''}`;
    const v = r.visual[i], pri = r.priority[i], ctl = r.control[i];
    const visualName = this.model.pic.isVGA ? `${v}` : (r.undithered ? pairName(v) : EGA_COLOR_NAMES[v & 15]);
    fill(this.statusColors,
      h('span', { class: 'pic-readout' }, h('i', { style: { background: cssFromWord(this._visualColors[v]) } }), `V ${visualName}`),
      h('span', { class: 'pic-readout' }, h('i', { style: { background: css(EGA_COLORS[pri & 15]) } }), `P ${pri}`),
      h('span', { class: 'pic-readout' }, h('i', { style: { background: css(EGA_COLORS[ctl & 15]) } }), `C ${ctl}`));
  }

  // ---- vector overlay ------------------------------------------------------------------------------

  drawVectors() {
    if (!this.vectors) return;
    const pic = this.model.pic;
    const zoom = this.canvas.zoom, aspect = this.canvas.pixelAspect;
    const rx = 3.5 / zoom, ry = 3.5 / (zoom * aspect);
    const out = [];
    const handle = (x, y, cls) => svg('rect', { class: `pic-handle ${cls ?? ''}`, x: x + 0.5 - rx, y: y + 0.5 - ry, width: rx * 2, height: ry * 2 });

    if (this.showBands && this.state) {
      const bars = this.state.priorityLines;
      for (let i = 0; i < bars.length; i++) {
        if (bars[i] >= pic.height) continue;
        out.push(svg('line', { class: 'pic-band', x1: 0, x2: pic.width, y1: bars[i], y2: bars[i], stroke: css(EGA_COLORS[(i + 1) & 15]) }));
      }
      this.drawPriBar();
    }

    if (this.showPolygons || this.tool === 'polygon') {
      this.model.polygons.forEach((poly, i) => {
        const selected = i === this.selectedPoly;
        out.push(svg('polygon', {
          class: `pic-poly type${poly.type}${selected ? ' selected' : ''}`,
          points: poly.points.map((pt) => `${pt.x + 0.5},${pt.y + 0.5}`).join(' '),
        }));
        if (selected && this.tool === 'polygon') {
          poly.points.forEach((pt, k) => out.push(handle(pt.x, pt.y, `${k === 0 ? 'first' : ''}${this.hoverPoly?.point === k ? ' hover' : ''}`)));
        }
      });
      if (this.newPoly) {
        const pts = this.newPoly.points.map((pt) => `${pt.x + 0.5},${pt.y + 0.5}`);
        if (this.pointer) pts.push(`${this.pointer.x + 0.5},${this.pointer.y + 0.5}`);
        out.push(svg('polyline', { class: 'pic-poly new', points: pts.join(' ') }));
        this.newPoly.points.forEach((pt, k) => out.push(handle(pt.x, pt.y, k === 0 ? 'first' : '')));
      }
    }

    if (this.tool === 'points' && this.pointer && !this.pasting) {
      const hover = this.hoverPoint;
      for (const pt of this.nearbyPoints ?? []) {
        out.push(handle(pt.x, pt.y, hover && pt.x === hover.x && pt.y === hover.y ? 'hover' : ''));
      }
    }

    if ((this.tool === 'line' && this.lineStart) || (this.tool === 'circle' && this.circleStart)) {
      const s = this.lineStart ?? this.circleStart;
      out.push(handle(s.x, s.y, 'first'));
    }

    if (this.pasting) {
      const b = this.pasting.bounds;
      out.push(svg('rect', { class: 'pic-paste-box', x: b.left + this.pasting.dx, y: b.top + this.pasting.dy, width: b.right - b.left, height: b.bottom - b.top }));
    }

    if (this.ego.on && this.egoCel()) {
      const cel = this.egoCel();
      const base = ops.getViewBoundsRect(this.ego.x, this.ego.y, cel);
      const ok = this.egoCanBeHere();
      out.push(svg('rect', { class: `pic-ego-base${ok ? '' : ' blocked'}`, x: base.left, y: base.top, width: base.right - base.left, height: base.bottom - base.top + 1 }));
      if (this.screen !== PicScreen.Visual) {
        const rect = ops.getViewRect(this.ego.x, this.ego.y, cel);
        out.push(svg('rect', { class: 'pic-ego-box', x: rect.left, y: rect.top + 1, width: rect.right - rect.left, height: rect.bottom - rect.top }));
      }
    }
    this.vectors.replaceChildren(...out);
  }

  drawPriBar() {
    const pic = this.model.pic;
    const bars = this.state.priorityLines;
    const parts = [];
    let top = 0;
    for (let band = 0; band <= bars.length; band++) {
      const bottom = Math.min(pic.height, band < bars.length ? bars[band] : pic.height);
      if (bottom > top) {
        parts.push(h('div', {
          class: 'pic-pribar-band',
          title: `Priority ${band}: rows ${top}–${bottom - 1}`,
          style: { top: `${(top / pic.height) * 100}%`, height: `${((bottom - top) / pic.height) * 100}%`, background: css(EGA_COLORS[band & 15]) },
        }));
      }
      top = Math.max(top, bottom);
    }
    this.priBar.classList.toggle('editable', this.traits.canChangePriorityLines);
    this.priBar.replaceChildren(...parts);
  }

  // ---- screens, zoom, position ---------------------------------------------------------------------

  setScreen(screen) {
    if (screen === this.screen) return;
    this.screen = screen;
    this._pointsCache = null;
    this.syncToggles();
    this.syncHint();
    this.requestRender();
  }

  fitZoom() {
    this.canvas.zoomToFit();
    this.syncZoom();
    this.drawVectors();
  }

  zoomBy(direction) {
    this._userZoomed = true;
    this.canvas.stepZoom(direction);
    this.syncZoom();
  }

  toggleAspect() {
    this.canvas.pixelAspect = this.canvas.pixelAspect === 1.2 ? 1 : 1.2;
    localStorage.setItem('sci-pic-aspect', this.canvas.pixelAspect === 1.2 ? '1' : '0');
    if (!this._userZoomed) this.fitZoom();
    this.syncToggles();
    this.drawVectors();
  }

  /** Moves the draw position. @param {number} pos number of commands drawn */
  seek(pos, { select = true, extend = false } = {}) {
    const n = this.model.pic.commands.length;
    pos = Math.max(0, Math.min(n, pos));
    this.cancelGesture(false);
    this.position = pos;
    if (select) {
      this.selFocus = pos - 1;
      if (!extend || this.selAnchor < 0) this.selAnchor = pos - 1;
    }
    this._pointsCache = null;
    this.syncPosition();
    this.requestRender();
  }

  // ---- command list --------------------------------------------------------------------------------

  selectionRange() {
    if (this.selFocus < 0 || this.selAnchor < 0) return null;
    return [Math.min(this.selAnchor, this.selFocus), Math.max(this.selAnchor, this.selFocus)];
  }

  /** @param {boolean} [reveal] scroll so that the current position is visible */
  renderList(reveal = false) {
    if (!this.listScroll || this.commandsPane.hidden) return;
    const commands = this.model.pic.commands;
    const total = commands.length + 1; // row 0 is "start"
    this.listSpacer.style.height = `${total * ROW_HEIGHT}px`;
    const viewHeight = this.listScroll.clientHeight;
    if (reveal && viewHeight > 0) {
      const top = this.position * ROW_HEIGHT;
      if (top < this.listScroll.scrollTop + ROW_HEIGHT) this.listScroll.scrollTop = Math.max(0, top - ROW_HEIGHT * 2);
      else if (top + ROW_HEIGHT > this.listScroll.scrollTop + viewHeight) this.listScroll.scrollTop = top + ROW_HEIGHT * 3 - viewHeight;
    }
    const first = Math.max(0, Math.floor(this.listScroll.scrollTop / ROW_HEIGHT) - 4);
    const last = Math.min(total, first + Math.ceil((viewHeight || 400) / ROW_HEIGHT) + 8);
    const range = this.selectionRange();
    const isVGA = this.model.pic.isVGA;
    const rows = [];
    for (let row = first; row < last; row++) {
      const i = row - 1;
      if (i < 0) {
        rows.push(h('div', { class: `pic-cmd start${this.position === 0 ? ' current' : ''}`, dataset: { index: '-1' }, role: 'option', 'aria-selected': 'false' }, h('span', { class: 'pic-cmd-text' }, 'Start of picture')));
        continue;
      }
      const c = commands[i];
      let swatch = null;
      if (c.type === 'setPriority' || c.type === 'setControl') swatch = css(EGA_COLORS[c.value & 15]);
      else if (c.type === 'setVisual' && isVGA) swatch = cssFromWord(this._visualColors[c.color & 0xff]);
      const selected = range && i >= range[0] && i <= range[1];
      rows.push(h('div', {
        class: `pic-cmd${i < this.position ? '' : ' pending'}${selected ? ' selected' : ''}${i === this.position - 1 ? ' current' : ''}`,
        dataset: { index: String(i) },
        role: 'option',
        'aria-selected': String(Boolean(selected)),
      },
      h('span', { class: 'pic-cmd-num' }, String(i)),
      h('span', { class: 'pic-cmd-chip', style: { background: css(ops.getCommandColor(c)) } }),
      h('span', { class: 'pic-cmd-text' }, ops.describeCommand(c)),
      swatch && h('span', { class: 'pic-cmd-swatch', style: { background: swatch } })));
    }
    this.listRows.style.transform = `translateY(${first * ROW_HEIGHT}px)`;
    this.listRows.replaceChildren(...rows);
  }

  onListPointer(e) {
    const row = e.target.closest('.pic-cmd');
    if (!row) return;
    const i = Number(row.dataset.index);
    if (e.button === 2) {
      // Right-click keeps a multi-selection that contains the row.
      const range = this.selectionRange();
      if (range && i >= range[0] && i <= range[1]) return;
    }
    this.listScroll.focus({ preventScroll: true });
    this.seek(i + 1, { extend: e.shiftKey });
  }

  showListMenu(anchor) {
    const range = this.selectionRange();
    const n = this.model.pic.commands.length;
    showMenu(anchor, [
      { label: 'Copy', icon: 'copy', shortcut: shortcutLabel('C'), disabled: !range, onclick: () => this.copySelection() },
      { label: 'Cut', shortcut: shortcutLabel('X'), disabled: !range, onclick: () => this.cutSelection() },
      { label: 'Paste', icon: 'paste', shortcut: shortcutLabel('V'), disabled: !commandClipboard, onclick: () => this.paste() },
      '-',
      { label: range && range[1] > range[0] ? `Delete ${range[1] - range[0] + 1} commands` : 'Delete', icon: 'trash', shortcut: 'Del', disabled: !range, onclick: () => this.deleteSelection() },
      { label: 'Delete everything after the current position', disabled: this.position >= n, onclick: () => this.cropAfter() },
      '-',
      { label: 'Select all', shortcut: shortcutLabel('A'), disabled: n === 0, onclick: () => this.selectAll() },
    ]);
  }

  selectAll() {
    const n = this.model.pic.commands.length;
    if (!n) return;
    this.selAnchor = 0;
    this.selFocus = n - 1;
    this.renderList();
  }

  copySelection() {
    const range = this.selectionRange();
    if (!range) return false;
    commandClipboard = this.model.pic.commands.slice(range[0], range[1] + 1);
    toast(`Copied ${commandClipboard.length} command${commandClipboard.length === 1 ? '' : 's'}.`);
    return true;
  }

  cutSelection() {
    if (this.copySelection()) this.deleteSelection();
  }

  deleteSelection() {
    const range = this.selectionRange();
    if (!range) return;
    const [start, end] = range;
    this.mutate((m) => {
      m.pic.commands = ops.removeCommandRange(m.pic.commands, start, end);
      this.position = ops.positionAfterRemove(this.position, start, end);
      this.selAnchor = this.selFocus = this.position - 1;
    });
  }

  cropAfter() {
    this.mutate((m) => { m.pic.commands = m.pic.commands.slice(0, this.position); });
  }

  paste() {
    if (!commandClipboard?.length) {
      toast('There are no copied pic commands to paste.');
      return;
    }
    const commands = ops.filterCommandsForVersion(commandClipboard, this.game.version);
    if (!commands.length) {
      toast('None of the copied commands can be used in this kind of pic.');
      return;
    }
    if (commands.length < commandClipboard.length) toast(`${commandClipboard.length - commands.length} of the copied commands are not supported by this kind of pic and were left out.`);
    this.cancelGesture(false);
    if (!ops.containsDrawCommands(commands)) {
      this.insertCommands(commands);
      return;
    }
    const pic = this.model.pic;
    this.pasting = { commands, bounds: ops.getCommandsBounds(commands, pic.width, pic.height), dx: 0, dy: 0 };
    this.syncHint();
    this.canvas.focus({ preventScroll: true });
    this.requestRender();
  }

  commitPaste() {
    const { commands, dx, dy } = this.pasting;
    const pic = this.model.pic;
    const moved = dx || dy ? ops.offsetCommands(commands, dx, dy, pic.width, pic.height) : commands;
    this.pasting = null;
    this.insertCommands(moved);
    this.syncHint();
  }

  /** Inserts commands at the draw position as one undo step, and moves the position past them. */
  insertCommands(commands) {
    if (!Array.isArray(commands)) commands = [commands];
    if (!commands.length) return;
    this.mutate((m) => {
      const result = ops.insertCommands(m.pic.commands, this.position, commands);
      m.pic.commands = result.commands;
      this.position += result.delta;
      this.selAnchor = this.selFocus = this.position - 1;
    });
  }

  // ---- V / P / C ----------------------------------------------------------------------------------

  togglePen(screen) {
    const s = this.state;
    const flag = SCREENS[screen].flag;
    const on = (s.drawEnable & flag) !== 0;
    let command;
    if (screen === PicScreen.Visual) command = on ? ops.createDisableVisual() : (this.model.pic.isVGA ? ops.createSetVisualVGA(s.paletteOffset) : ops.createSetVisual(0, s.paletteOffset));
    else if (screen === PicScreen.Priority) command = on ? ops.createDisablePriority() : ops.createSetPriority(s.priorityValue);
    else command = on ? ops.createDisableControl() : ops.createSetControl(s.controlValue);
    this.insertCommands(command);
  }

  choosePenColor(screen, anchor) {
    const s = this.state;
    const pick = (command) => { popover.hidePopover(); this.insertCommands(command); };
    let popover;
    if (screen === PicScreen.Visual && this.model.pic.isVGA) {
      const picker = h('sc-palette-picker', { 'aria-label': 'Visual colour' });
      picker.setPalette(this._displayPalette.colors.map((c) => ({ ...c, used: Boolean(c.used) })), { columns: 16 });
      picker.primary = s.paletteOffset;
      picker.addEventListener('pick', (e) => pick(ops.createSetVisualVGA(e.detail.primary)));
      popover = openPopover(anchor, 'pic-vga-colors', h('h3', null, 'Visual colour'), picker,
        h('p', { class: 'hint' }, 'Colour 255 is the unpainted background: fills only spread over it.'));
      return;
    }
    let grid;
    if (screen === PicScreen.Visual) {
      const base = this.renderer.paletteNumber * EGA_PALETTE_SIZE;
      grid = h('div', { class: 'pic-swatches cols8' }, Array.from({ length: EGA_PALETTE_SIZE }, (_, i) => {
        const pair = s.palettes[base + i];
        return h('button', { type: 'button', class: 'pic-swatch', 'aria-pressed': String(i === s.paletteOffset), title: `${i}: ${pairName(pair)}`, style: { background: ditherBackground(pair) }, onclick: () => pick(ops.createSetVisual(0, i)) });
      }));
      gridKeys(grid, 8);
      popover = openPopover(anchor, 'pic-ega-colors', h('h3', null, `Visual colour · palette ${this.renderer.paletteNumber}`), grid,
        h('p', { class: 'hint' }, 'White is the unpainted background: fills only spread over white pixels.'),
        button('Edit palettes…', { iconName: 'palette', onclick: () => { popover.hidePopover(); this.editPalette(); } }));
      return;
    }
    const isPriority = screen === PicScreen.Priority;
    const current = isPriority ? s.priorityValue : s.controlValue;
    grid = h('div', { class: `pic-swatches ${isPriority ? 'cols8' : 'cols4 named'}` }, EGA_COLORS.map((rgb, i) => h('button', {
      type: 'button',
      class: 'pic-swatch',
      'aria-pressed': String(i === current),
      title: isPriority ? `Priority ${i}` : `${i}: ${ops.CONTROL_COLOR_NAMES[i]}`,
      dataset: { dark: String([0, 1, 4, 5, 6, 8].includes(i)) },
      style: { background: css(rgb) },
      onclick: () => pick(isPriority ? ops.createSetPriority(i) : ops.createSetControl(i)),
    }, isPriority ? String(i) : `${i} ${ops.CONTROL_COLOR_NAMES[i].slice(3).toLowerCase()}`)));
    gridKeys(grid, isPriority ? 8 : 4);
    popover = openPopover(anchor, 'pic-index-colors', h('h3', null, isPriority ? 'Priority' : 'Control colour'), grid,
      h('p', { class: 'hint' }, isPriority ? 'Higher priorities are drawn in front of actors standing further up the screen.' : 'Scripts usually treat white (15) as a wall.'));
  }

  // ---- pen style -----------------------------------------------------------------------------------

  penCommand(x, y) {
    return ops.createPattern(x, y, this.pen.size, this.pen.patternNR, this.pen.usePattern, this.pen.rectangle);
  }

  choosePenStyle() {
    const current = ops.indexFromPenStyle(this.pen);
    const grid = h('div', { class: 'pic-pens' }, Array.from({ length: 32 }, (_, i) => {
      const style = ops.penStyleFromIndex(i);
      return h('button', {
        type: 'button',
        class: 'pic-pen-cell',
        'aria-pressed': String(i === current),
        title: `${style.rectangle ? 'Square' : 'Round'}, size ${style.size}${style.usePattern ? ', textured' : ''}`,
        onclick: () => {
          Object.assign(this.pen, { size: style.size, rectangle: style.rectangle, usePattern: style.usePattern });
          popover.hidePopover();
          this.setTool('pen');
        },
      }, penShape(style.size, this.pen.patternNR, style.usePattern, style.rectangle, 2));
    }));
    gridKeys(grid, 8);
    const nr = h('input', { type: 'number', min: 0, max: MAX_PATTERN_NR - 1, value: this.pen.patternNR, onchange: () => { this.pen.patternNR = Math.max(0, Math.min(MAX_PATTERN_NR - 1, Number(nr.value) | 0)); this.syncTools(); } });
    const random = h('input', { type: 'checkbox', checked: this.pen.random, onchange: () => { this.pen.random = random.checked; } });
    const popover = openPopover(this.penButton, 'pic-pen-popover', h('h3', null, 'Pen style'), grid,
      h('label', { class: 'field' }, 'Texture number', nr),
      h('label', { class: 'field' }, random, 'New random texture after each click'));
  }

  // ---- tools ---------------------------------------------------------------------------------------

  setTool(tool) {
    if (!this.toolButtons.has(tool)) return;
    this.cancelGesture(false);
    this.tool = tool;
    if (tool === 'polygon') {
      this.showPolygons = true;
      this.setSideTab('polygons');
    }
    this._pointsCache = null;
    this.syncTools();
    this.syncToggles();
    this.requestRender();
  }

  clearGesture() {
    this.lineStart = null;
    this.circleStart = null;
    this.pasting = null;
    this.newPoly = null;
    this.drag = null;
    this.hoverPoint = null;
    this.hoverPoly = null;
  }

  /** Abandons whatever is in progress (a line being drawn, a paste, a new polygon, a drag). @returns {boolean} whether there was anything */
  cancelGesture(render = true) {
    const drag = this.drag;
    const had = Boolean(this.lineStart || this.circleStart || this.pasting || this.newPoly || drag);
    this.clearGesture();
    if (drag?.undo) {
      // A drag that already changed the model: take it back.
      this.restore(this.undoStack.pop());
      this.renderer.setPic(this.model.pic);
      this.dispatchEvent(new CustomEvent('editor-change'));
      if (render) this.refresh();
      return true;
    }
    if (had && render && this._built) {
      this.syncHint();
      this.requestRender();
    }
    return had;
  }

  clampPoint(d) {
    const pic = this.model.pic;
    return { x: Math.max(0, Math.min(pic.width - 1, d.x)), y: Math.max(0, Math.min(pic.height - 1, d.y)) };
  }

  /** Remembers the pointer position, with the snapped position the line / ellipse tools use. */
  trackPointer(d) {
    const p = this.clampPoint(d);
    let sx = p.x, sy = p.y;
    const start = this.lineStart ?? this.circleStart;
    if (start && d.shiftKey) {
      const dx = Math.abs(start.x - sx), dy = Math.abs(start.y - sy);
      if (this.lineStart) {
        if (dx > dy) sy = start.y;
        else sx = start.x;
      } else {
        const dd = Math.min(dx, dy);
        sx = start.x + Math.sign(sx - start.x) * dd;
        sy = start.y + Math.sign(sy - start.y) * Math.round(dd / this.canvas.pixelAspect);
      }
    }
    this.pointer = { ...p, sx, sy, inside: d.inside };
    return this.pointer;
  }

  onDown(d) {
    const p = this.trackPointer(d);
    if (d.button === 1) return;
    const right = d.button === 2;
    if (this.pasting) {
      if (right) this.cancelGesture();
      else this.commitPaste();
      return;
    }
    const busy = this.lineStart || this.circleStart || this.newPoly;
    if (!right && !busy && this.ego.on && this.egoCel() && (d.altKey || ops.hitTestView(p.x, p.y, this.ego.x, this.ego.y, this.egoCel()))) {
      if (d.altKey) {
        this.ego.x = p.x;
        this.ego.y = p.y;
      }
      this.drag = { kind: 'ego', ox: this.ego.x - p.x, oy: this.ego.y - p.y };
      this.requestRender();
      return;
    }
    switch (this.tool) {
      case 'line':
        if (right) {
          this.cancelGesture();
        } else if (!this.lineStart) {
          this.lineStart = { x: p.x, y: p.y };
          this.requestRender();
        } else {
          const start = this.lineStart;
          this.insertCommands(ops.createLine(start.x, start.y, p.sx, p.sy));
          this.lineStart = { x: p.sx, y: p.sy };
        }
        break;
      case 'circle':
        if (right) {
          this.cancelGesture();
        } else if (!this.circleStart) {
          this.circleStart = { x: p.x, y: p.y, pressed: true };
          this.requestRender();
        } else {
          const start = this.circleStart;
          this.circleStart = null;
          this.insertCommands(ops.createCircle(start.x, start.y, p.sx, p.sy));
        }
        break;
      case 'pen':
        if (right) {
          this.pen.patternNR = (this.pen.patternNR + 1) % MAX_PATTERN_NR;
          this.syncTools();
          this.requestRender();
        } else if (d.inside) {
          this.insertCommands(this.penCommand(p.x, p.y));
          if (this.pen.random && this.pen.usePattern) {
            this.pen.patternNR = Math.floor(Math.random() * MAX_PATTERN_NR);
            this.syncTools();
          }
        }
        break;
      case 'fill':
        if (!right && d.inside) this.insertCommands(ops.createFill(p.x, p.y));
        break;
      case 'history':
        if (d.inside) this.historyClick(p, right);
        break;
      case 'points':
        if (right) {
          this.deleteHoverPoint();
        } else if (this.hoverPoint) {
          const hp = this.hoverPoint;
          this.pushUndo();
          this.drag = { kind: 'point', undo: true, moved: false, start: { x: hp.x, y: hp.y }, modifier: ops.beginModify(this.model.pic.commands, hp.type, hp.index, hp.first) };
        }
        break;
      case 'polygon':
        this.polygonDown(p, right);
        break;
      default:
        break;
    }
  }

  onMove(d) {
    const p = this.trackPointer(d);
    const pic = this.model.pic;
    if (this.pasting) {
      const b = this.pasting.bounds;
      this.pasting.dx = p.x - b.left - ((b.right - b.left) >> 1);
      this.pasting.dy = p.y - b.top - ((b.bottom - b.top) >> 1);
    } else if (this.drag?.kind === 'ego') {
      this.ego.x = Math.max(0, Math.min(pic.width - 1, p.x + this.drag.ox));
      this.ego.y = Math.max(0, Math.min(pic.height - 1, p.y + this.drag.oy));
    } else if (this.drag?.kind === 'point') {
      const { start, modifier } = this.drag;
      this.drag.moved = true;
      pic.commands = ops.moveModifiedPoint(pic.commands, modifier, p.x - start.x, p.y - start.y);
      this.renderer.setPic(pic);
      this.hoverPoint = { ...this.hoverPoint, x: p.x, y: p.y };
      this.nearbyPoints = [{ x: p.x, y: p.y }];
    } else if (this.drag?.kind === 'polyPoint') {
      const polygons = this.model.polygons;
      polygons[this.selectedPoly] = setPolygonPoint(polygons[this.selectedPoly], this.drag.point, p);
      this.drag.moved = true;
    } else if (this.tool === 'points') {
      this.updateHoverPoint(p);
    } else if (this.tool === 'polygon' && !this.newPoly) {
      const poly = this.model.polygons[this.selectedPoly];
      const point = poly ? hitTestPolygonPoint(poly, p.x, p.y, this.hitMargin()) : -1;
      this.hoverPoly = point >= 0 ? { point } : null;
    }
    if (this.circleStart?.pressed && (p.x !== this.circleStart.x || p.y !== this.circleStart.y)) this.circleStart.dragged = true;
    this.requestRender();
  }

  onUp(d) {
    const p = this.trackPointer(d);
    if (this.circleStart?.pressed) {
      const start = this.circleStart;
      start.pressed = false;
      if (start.dragged) {
        this.circleStart = null;
        this.insertCommands(ops.createCircle(start.x, start.y, p.sx, p.sy));
      }
    }
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (drag.kind === 'point') {
      if (drag.moved) {
        this.markDirty();
        this._pointsCache = null;
        this.renderList();
      } else {
        this.undoStack.pop();
      }
      this.updateHoverPoint(p);
    } else if (drag.kind === 'polyPoint') {
      if (drag.moved || drag.inserted) {
        const polygons = this.model.polygons;
        polygons[this.selectedPoly] = fixupPolygon(polygons[this.selectedPoly]);
        this.markDirty();
        this.renderPolygonList();
      } else {
        this.undoStack.pop();
      }
    }
    this.requestRender();
  }

  historyClick(p, after) {
    const index = commandIndexAtPoint(this.model.pic, p.x, p.y, { screen: this.screen, paletteNumber: this.renderer.paletteNumber });
    if (index < 0) {
      toast(`Nothing has been drawn at ${p.x}, ${p.y} on the ${SCREENS[this.screen].name.toLowerCase()} screen.`);
      return;
    }
    this.seek(index + (after ? 1 : 0));
    if (!after) {
      this.selAnchor = this.selFocus = index;
      this.renderList();
    }
  }

  // ---- point editing -------------------------------------------------------------------------------

  hitMargin() {
    // A comfortable grab distance on screen, in picture pixels.
    return Math.max(2, Math.round(7 / this.canvas.zoom));
  }

  allPoints() {
    if (this._pointsCache) return this._pointsCache;
    const commands = this.model.pic.commands;
    const options = { upTo: this.position, screens: SCREENS[this.screen].flag };
    const out = [];
    for (const type of ['line', 'fill', 'pattern', 'circle']) {
      for (const pt of ops.getCommandPoints(commands, type, options)) out.push({ ...pt, type });
    }
    this._pointsCache = out;
    return out;
  }

  updateHoverPoint(p) {
    const grab = this.hitMargin() ** 2 + 1;
    const near = Math.max(ops.LIGHT_UP_DISTANCE_SQ, grab * 4);
    let best = null, bestD = Infinity;
    const nearby = [];
    for (const pt of this.allPoints()) {
      const dd = (pt.x - p.x) ** 2 + (pt.y - p.y) ** 2;
      if (dd >= near) continue;
      if (nearby.length < 400) nearby.push(pt);
      if (dd <= grab && dd < bestD) {
        bestD = dd;
        best = pt;
      }
    }
    this.nearbyPoints = nearby;
    this.hoverPoint = best;
  }

  deleteHoverPoint() {
    const hp = this.hoverPoint;
    if (!hp) return false;
    this.mutate((m) => {
      const before = m.pic.commands.length;
      const modifier = ops.beginModify(m.pic.commands, hp.type, hp.index, hp.first);
      m.pic.commands = ops.deleteModifiedPoint(m.pic.commands, modifier);
      this.position = Math.max(0, this.position - (before - m.pic.commands.length));
      this.selAnchor = this.selFocus = this.position - 1;
    });
    this.hoverPoint = null;
    this.nearbyPoints = [];
    return true;
  }

  // ---- priority bands ------------------------------------------------------------------------------

  toggleBands() {
    this.showBands = !this.showBands;
    this.syncToggles();
    this.drawVectors();
  }

  priBarY(e) {
    const rect = this.canvas.stage.getBoundingClientRect();
    return Math.round((e.clientY - rect.top) / (rect.height / this.model.pic.height));
  }

  onPriBarDown(e) {
    // The strip sits inside the canvas stage: don't let the stage treat this as a click on the picture.
    e.stopPropagation();
    if (!this.traits.canChangePriorityLines || e.button !== 0) return;
    const y = this.priBarY(e);
    const bars = this.state.priorityLines;
    const margin = Math.max(1, Math.round(6 / (this.canvas.zoom * this.canvas.pixelAspect)));
    let index = -1, best = Infinity;
    for (let i = 0; i < bars.length; i++) {
      const dd = Math.abs(bars[i] - y);
      if (dd <= margin && dd < best) { best = dd; index = i; }
    }
    if (index < 0) return;
    e.preventDefault();
    this.priBar.setPointerCapture(e.pointerId);
    this.pushUndo();
    this.drag = { kind: 'bar', undo: true, index, moved: false };
  }

  onPriBarMove(e) {
    e.stopPropagation();
    if (this.drag?.kind !== 'bar') return;
    const y = this.priBarY(e);
    const m = this.model;
    const before = m.pic.commands.length;
    m.pic = ops.setPriorityBar(m.pic, this.drag.index, y);
    // A pic without a priority bars command just got one at the very start.
    if (m.pic.commands.length > before) {
      this.position += m.pic.commands.length - before;
      this.syncPosition();
    }
    this.drag.moved = true;
    this.renderer.setPic(m.pic);
    this.requestRender();
  }

  onPriBarUp(e) {
    e.stopPropagation();
    if (this.drag?.kind !== 'bar') return;
    const moved = this.drag.moved;
    this.drag = null;
    if (moved) {
      this.markDirty();
      this.renderList();
    } else {
      this.undoStack.pop();
    }
  }

  // ---- fake ego ------------------------------------------------------------------------------------

  egoCel() {
    const view = this.ego.view;
    if (!view) return null;
    const loop = view.loops[Math.min(this.ego.loop, view.loops.length - 1)];
    return loop?.cels[Math.min(this.ego.cel, loop.cels.length - 1)] ?? null;
  }

  loadEgoView(number) {
    const blob = this.game.get(ResourceType.View, number);
    if (!blob) return false;
    try {
      const view = readView(blob.data, this.game.version);
      this.ego.view = view;
      this.ego.viewNumber = number;
      this.ego.loop = Math.min(this.ego.loop, view.loops.length - 1);
      this.ego.cel = 0;
      const vga = this.game.version.ViewFormat !== 0;
      this.ego.colors = vga ? paletteToRGBA32(getDisplayPalette(this.game, view.palette)) : EGA_COLORS_RGBA32;
      return true;
    } catch (e) {
      toast(`View ${number} could not be read: ${e.message}`, 'error');
      return false;
    }
  }

  toggleEgo() {
    if (!this.ego.on && !this.ego.view) {
      const views = this.game.list(ResourceType.View);
      if (!views.length || !this.loadEgoView(views[0].number)) {
        // No usable view: a plain box stands in.
        const pixels = new Uint8Array(16 * 34).fill(12);
        for (let y = 0; y < 34; y++) for (let x = 0; x < 16; x++) if (x < 2 || x > 13 || y < 2 || y > 31) pixels[y * 16 + x] = 15;
        this.ego.view = { loops: [{ cels: [{ width: 16, height: 34, placement: { x: 0, y: 0 }, transparentColor: 255, pixels }] }] };
        this.ego.colors = EGA_COLORS_RGBA32;
      }
    }
    this.ego.on = !this.ego.on;
    this.ego.x = Math.min(this.ego.x, this.model.pic.width - 1);
    this.ego.y = Math.min(this.ego.y, this.model.pic.height - 1);
    this.syncToggles();
    this.requestRender();
  }

  chooseEgo() {
    const views = this.game.list(ResourceType.View);
    if (!views.length) {
      toast('This game has no views to use as the ego.');
      return;
    }
    if (!this.ego.view || this.ego.viewNumber < 0) this.loadEgoView(views[0].number);
    const update = () => {
      loop.max = String(Math.max(0, (this.ego.view?.loops.length ?? 1) - 1));
      loop.value = String(this.ego.loop);
      cel.max = String(Math.max(0, (this.ego.view?.loops[this.ego.loop]?.cels.length ?? 1) - 1));
      cel.value = String(this.ego.cel);
      pri.value = String(this.ego.priority);
      if (!this.ego.on) this.toggleEgo();
      this.requestRender();
    };
    const select = h('select', { onchange: () => { this.loadEgoView(Number(select.value)); update(); } },
      views.map((v) => h('option', { value: String(v.number), selected: v.number === this.ego.viewNumber }, this.game.getResourceName(ResourceType.View, v.number) ? `${v.number}: ${this.game.getResourceName(ResourceType.View, v.number)}` : `View ${v.number}`)));
    const loop = h('input', { type: 'number', min: 0, onchange: () => { this.ego.loop = Math.max(0, Math.min(Number(loop.max), Number(loop.value) | 0)); this.ego.cel = 0; update(); } });
    const cel = h('input', { type: 'number', min: 0, onchange: () => { this.ego.cel = Math.max(0, Math.min(Number(cel.max), Number(cel.value) | 0)); update(); } });
    const pri = h('select', { onchange: () => { this.ego.priority = Number(pri.value); update(); } },
      h('option', { value: '-1' }, 'From its position'), Array.from({ length: 16 }, (_, i) => h('option', { value: String(i) }, String(i))));
    openPopover(this.egoOptions, 'pic-ego-popover', h('h3', null, 'Fake ego'),
      h('label', { class: 'field' }, 'View', select),
      h('label', { class: 'field' }, 'Loop', loop),
      h('label', { class: 'field' }, 'Cel', cel),
      h('label', { class: 'field' }, 'Priority', pri),
      h('p', { class: 'hint' }, 'Drag the ego on the picture, or Alt+click to bring it to the pointer. The bar at its feet turns red where it could not stand.'));
    update();
  }

  egoPriority() {
    return this.ego.priority >= 0 ? this.ego.priority : priorityFromY(this.ego.y, this.state.priorityLines);
  }

  egoCanBeHere() {
    const cel = this.egoCel();
    const r = this.current;
    if (!cel || !r) return true;
    let ok = ops.canBeHere(r.control, r.width, r.height, ops.getViewBoundsRect(this.ego.x, this.ego.y, cel));
    if (ok && this.showPolygons && this.model.polygons.length) ok = canBeInPolygons(this.model.polygons, this.ego.x, this.ego.y);
    return ok;
  }

  egoStatus() {
    return `ego ${this.ego.x}, ${this.ego.y} pri ${this.egoPriority()}${this.egoCanBeHere() ? '' : ' (blocked)'}`;
  }

  /** Draws the ego over the RGBA picture, hidden where the priority screen is in front of it. */
  compositeEgo(out, r) {
    const cel = this.egoCel();
    if (!cel) return;
    const priority = this.egoPriority();
    const colors = this.ego.colors;
    const x0 = this.ego.x + (cel.placement?.x ?? 0) - (cel.width >> 1);
    const y0 = this.ego.y + (cel.placement?.y ?? 0) - cel.height + 1;
    for (let cy = 0; cy < cel.height; cy++) {
      const y = y0 + cy;
      if (y < 0 || y >= r.height) continue;
      for (let cx = 0; cx < cel.width; cx++) {
        const x = x0 + cx;
        if (x < 0 || x >= r.width) continue;
        const v = cel.pixels[cy * cel.width + cx];
        if (v === cel.transparentColor) continue;
        const i = y * r.width + x;
        if (r.priority[i] <= priority) out[i] = colors[v];
      }
    }
  }

  // ---- polygons ------------------------------------------------------------------------------------

  setSideTab(tab) {
    if (!this.sideTabs) return;
    this.sideTab = tab;
    this.syncToggles();
    if (tab === 'commands') this.renderList(true);
  }

  renderPolygonList() {
    if (!this.sideTabs) return;
    const polygons = this.model.polygons;
    if (!polygons.length) {
      fill(this.polyList, h('p', { class: 'hint pic-polys-empty' }, 'No polygons yet. Polygons tell the game where actors can walk. Choose New, then click points on the picture.'));
      return;
    }
    fill(this.polyList, polygons.map((poly, i) => {
      const type = h('select', { 'aria-label': 'Type', onchange: () => this.mutate((m) => { m.polygons[i] = fixupPolygon({ ...m.polygons[i], type: Number(type.value) }); }) },
        POLYGON_TYPE_LABELS.map((label, t) => h('option', { value: String(t), selected: t === poly.type }, label)));
      const name = h('input', {
        type: 'text', value: poly.name, placeholder: 'default', spellcheck: false, 'aria-label': 'Name',
        title: 'Leave empty for one of the room\'s default polygons; a named polygon gets its own variable in the .shp file',
        onchange: () => {
          const value = name.value.trim().replace(/[^A-Za-z0-9_]/g, '_');
          this.mutate((m) => { m.polygons[i] = { ...m.polygons[i], name: value }; });
        },
      });
      return h('div', { class: `pic-poly-row type${poly.type}${i === this.selectedPoly ? ' selected' : ''}`, onpointerdown: () => this.selectPolygon(i), onfocusin: () => this.selectPolygon(i) },
        h('span', { class: 'pic-poly-swatch' }), type, name, h('span', { class: 'badge' }, `${poly.points.length} pts`));
    }));
  }

  selectPolygon(index) {
    if (index === this.selectedPoly) return;
    this.selectedPoly = index;
    this.showPolygons = true;
    [...this.polyList.children].forEach((row, i) => row.classList.toggle('selected', i === index));
    this.syncToggles();
    this.drawVectors();
  }

  startNewPolygon() {
    this.setTool('polygon');
    this.selectedPoly = -1;
    this.newPoly = { points: [] };
    this.renderPolygonList();
    this.canvas.focus({ preventScroll: true });
    this.drawVectors();
  }

  finishNewPolygon() {
    const points = this.newPoly?.points ?? [];
    this.newPoly = null;
    if (points.length < 3) {
      if (points.length) toast('A polygon needs at least three points.');
      this.requestRender();
      return;
    }
    this.mutate((m) => {
      m.polygons.push(fixupPolygon(createPolygon(PolygonType.BarredAccess, points)));
      this.selectedPoly = m.polygons.length - 1;
    });
  }

  deletePolygon() {
    const i = this.selectedPoly;
    if (i < 0 || !this.model.polygons[i]) return;
    this.mutate((m) => {
      m.polygons.splice(i, 1);
      this.selectedPoly = Math.min(i, m.polygons.length - 1);
    });
  }

  polygonDown(p, right) {
    const polygons = this.model.polygons;
    const margin = this.hitMargin();
    if (this.newPoly) {
      const pts = this.newPoly.points;
      const closing = pts.length >= 3 && Math.max(Math.abs(pts[0].x - p.x), Math.abs(pts[0].y - p.y)) <= margin;
      if (right || closing) this.finishNewPolygon();
      else {
        pts.push({ x: p.x, y: p.y });
        this.drawVectors();
      }
      return;
    }
    const poly = polygons[this.selectedPoly];
    const point = poly ? hitTestPolygonPoint(poly, p.x, p.y, margin) : -1;
    const edge = poly && point < 0 ? hitTestPolygonEdge(poly, p.x, p.y, margin) : -1;
    if (right) {
      if (point < 0 && edge < 0) return;
      const stage = this.canvas.stage.getBoundingClientRect();
      const anchor = { x: stage.left + (p.x + 0.5) * (stage.width / this.model.pic.width), y: stage.top + (p.y + 0.5) * (stage.height / this.model.pic.height) };
      showMenu(anchor, point >= 0
        ? [{ label: 'Delete point', icon: 'trash', disabled: poly.points.length <= 3, onclick: () => this.deletePolygonPoint(point) }]
        : [{ label: 'Add a point here', icon: 'plus', onclick: () => this.mutate((m) => { m.polygons[this.selectedPoly] = fixupPolygon(insertPolygonPoint(poly, edge, p)); }) }]);
      return;
    }
    if (point >= 0) {
      this.pushUndo();
      this.drag = { kind: 'polyPoint', undo: true, point, moved: false };
      return;
    }
    if (edge >= 0) {
      // Dragging an edge pulls a new point out of it.
      this.pushUndo();
      this.model.polygons[this.selectedPoly] = insertPolygonPoint(poly, edge, p);
      this.drag = { kind: 'polyPoint', undo: true, point: edge + 1, moved: false, inserted: true };
      this.requestRender();
      return;
    }
    // Clicking another polygon's outline selects it; clicking anywhere else starts a new one.
    const other = polygons.findIndex((q, i) => i !== this.selectedPoly && (hitTestPolygonPoint(q, p.x, p.y, margin) >= 0 || hitTestPolygonEdge(q, p.x, p.y, margin) >= 0));
    if (other >= 0) {
      this.selectPolygon(other);
      this.renderPolygonList();
      return;
    }
    this.selectedPoly = -1;
    this.newPoly = { points: [{ x: p.x, y: p.y }] };
    this.renderPolygonList();
    this.drawVectors();
  }

  deletePolygonPoint(point) {
    const poly = this.model.polygons[this.selectedPoly];
    if (!poly || poly.points.length <= 3) return;
    this.mutate((m) => { m.polygons[this.selectedPoly] = fixupPolygon(deletePolygonPoint(poly, point)); });
    this.hoverPoly = null;
  }

  // ---- palettes ------------------------------------------------------------------------------------

  editPalette() {
    if (this.traits.isVGA) this.editVGAPalette();
    else this.editEGAPalettes();
  }

  async editEGAPalettes() {
    const original = this.state.palettes.slice();
    const palettes = original.slice();
    let paletteNumber = this.renderer.paletteNumber;
    let selected = this.state.paletteOffset;
    const tabs = h('div', { class: 'pic-side-tabs', role: 'tablist' }, [0, 1, 2, 3].map((n) => h('button', { type: 'button', role: 'tab', onclick: () => { paletteNumber = n; sync(); } }, `Palette ${n}`)));
    const grid = h('div', { class: 'pic-swatches cols8 large' });
    gridKeys(grid, 8);
    const rowFor = (which) => {
      const row = h('div', { class: 'pic-swatches cols16' }, EGA_COLORS.map((rgb, i) => h('button', {
        type: 'button', class: 'pic-swatch', title: EGA_COLOR_NAMES[i], style: { background: css(rgb) },
        onclick: () => {
          const at = paletteNumber * EGA_PALETTE_SIZE + selected;
          const pair = palettes[at];
          palettes[at] = which === 0 ? ops.makeEgaColor(i, i) : which === 1 ? ops.makeEgaColor(i, ops.egaColor2(pair)) : ops.makeEgaColor(ops.egaColor1(pair), i);
          sync();
        },
      })));
      gridKeys(row, 16);
      return row;
    };
    const rows = [rowFor(1), rowFor(2), rowFor(0)];
    const label = h('strong');
    const whole = h('input', { type: 'checkbox', name: 'whole', checked: true });
    const sync = () => {
      [...tabs.children].forEach((t, n) => t.setAttribute('aria-selected', String(n === paletteNumber)));
      fill(grid, Array.from({ length: EGA_PALETTE_SIZE }, (_, i) => {
        const pair = palettes[paletteNumber * EGA_PALETTE_SIZE + i];
        return h('button', { type: 'button', class: 'pic-swatch', 'aria-pressed': String(i === selected), title: `${i}: ${pairName(pair)}`, style: { background: ditherBackground(pair) }, onclick: () => { selected = i; sync(); grid.children[i]?.focus(); } });
      }));
      const pair = palettes[paletteNumber * EGA_PALETTE_SIZE + selected];
      label.textContent = `Entry ${selected}: ${pairName(pair)}`;
      [...rows[0].children].forEach((b, i) => b.setAttribute('aria-pressed', String(i === ops.egaColor1(pair))));
      [...rows[1].children].forEach((b, i) => b.setAttribute('aria-pressed', String(i === ops.egaColor2(pair))));
      [...rows[2].children].forEach((b, i) => b.setAttribute('aria-pressed', String(i === ops.egaColor1(pair) && i === ops.egaColor2(pair))));
    };
    sync();
    const result = await showDialog({
      title: 'EGA palettes',
      okLabel: 'Apply',
      body: [
        h('p', { class: 'hint' }, 'A pic draws with 40 colours, each a dither of two of the 16 EGA colours. It can hold four such palettes (for day and night, say); the game chooses which one to draw with.'),
        tabs, grid, label,
        h('div', { class: 'pic-pal-rows' },
          h('span', null, 'First colour'), rows[0],
          h('span', null, 'Second colour'), rows[1],
          h('span', null, 'Both (solid)'), rows[2]),
        h('label', { class: 'field' }, whole, 'Write entire palette'),
        h('p', { class: 'hint' }, 'The change is added as palette commands at the current position. Without "write entire palette" only the changed entries are written - and entries of palette 0 set that way stay fixed whichever palette the game draws with.'),
      ],
      getValue: (form) => ({ whole: form.elements.whole.checked }),
    });
    if (!result) return;
    const commands = ops.createPaletteCommands(original, palettes, result.whole);
    if (!commands.length) return;
    this.insertCommands(commands);
  }

  async editVGAPalette() {
    const pic = this.model.pic;
    const palette = pic.palette ? clonePalette(pic.palette) : createPalette();
    const merged = () => getDisplayPalette(this.game, palette);
    let selected = this.state.paletteOffset;
    const picker = h('sc-palette-picker', { 'aria-label': 'Palette' });
    const color = h('input', { type: 'color', 'aria-label': 'Colour' });
    const used = h('input', { type: 'checkbox' });
    const label = h('strong');
    const hex = (c) => `#${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    const sync = () => {
      const shown = merged().colors;
      picker.setPalette(shown.map((c, i) => ({ r: c.r, g: c.g, b: c.b, used: Boolean(palette.colors[i].used) })), { columns: 16 });
      picker.primary = selected;
      const own = palette.colors[selected];
      label.textContent = `Colour ${selected}${own.used ? '' : ' (from the game\'s palette)'}`;
      color.value = hex(shown[selected]);
      used.checked = Boolean(own.used);
    };
    picker.addEventListener('pick', (e) => { selected = e.detail.primary; sync(); });
    color.addEventListener('input', () => {
      const v = parseInt(color.value.slice(1), 16);
      palette.colors[selected] = { r: v >> 16, g: (v >> 8) & 0xff, b: v & 0xff, used: palette.colors[selected].used || 3 };
      sync();
    });
    used.addEventListener('change', () => {
      const shown = merged().colors[selected];
      palette.colors[selected] = used.checked ? { r: shown.r, g: shown.g, b: shown.b, used: 3 } : { r: 0, g: 0, b: 0, used: 0 };
      sync();
    });
    queueMicrotask(sync);
    const ok = await showDialog({
      title: `Palette of pic ${this.number}`,
      okLabel: 'Apply',
      body: [
        h('p', { class: 'hint' }, 'Bright swatches are colours this pic defines itself; dimmed ones come from the game\'s global palette (999). Colour 0 is always black and 255 always white.'),
        picker,
        h('div', { class: 'pic-vga-edit' }, label, color, h('label', { class: 'field' }, used, 'Defined by this pic')),
      ],
    });
    if (!ok) return;
    this.mutate((m) => { m.pic = { ...m.pic, palette }; });
  }

  // ---- importing images ----------------------------------------------------------------------------

  async pickImage() {
    const [file] = await pickFiles({ accept: 'image/*' });
    if (file) this.importImageFile(file);
  }

  async importImageFile(file) {
    const pic = this.model.pic;
    const maxHeight = this.game.version.PicFormat === PicFormat.VGA1_1 ? PIC_HEIGHT_MAX : DEFAULT_PIC_HEIGHT;
    let source;
    try {
      source = await createImageBitmap(file);
    } catch {
      toast(`${file.name} is not an image this browser can read.`, 'error');
      return;
    }
    const natural = { width: source.width, height: source.height };
    source.close?.();
    const sameSize = natural.width <= pic.width && natural.height <= maxHeight;
    const isVGA = this.traits.isVGA;
    const global = isVGA ? loadGlobalPalette(this.game) : null;
    const freeCount = global ? global.colors.filter((c, i) => !c.used && i > 0 && i < 255).length : 0;
    const hasBackground = Boolean(ops.getBackgroundBitmap(pic));

    const fit = h('select', { name: 'fit' },
      h('option', { value: 'fit', selected: !sameSize }, `Scale to fit ${pic.width}×${maxHeight}`),
      h('option', { value: 'stretch' }, `Stretch to ${pic.width}×${maxHeight}`),
      h('option', { value: 'crop', selected: sameSize }, 'Keep its size (crop if too large)'));
    const preview = h('canvas', { class: 'pixel pic-import-preview', width: pic.width, height: maxHeight });
    const info = h('p', { class: 'hint' });
    const fields = [];
    let controls;
    if (isVGA) {
      const mode = h('select', { name: 'mode' }, h('option', { value: 'quantize' }, 'Make a new palette from the image'), h('option', { value: 'match' }, 'Use the pic\'s current colours'));
      const keep = h('input', { type: 'checkbox', name: 'keep', checked: freeCount >= 64 });
      const dither = h('input', { type: 'checkbox', name: 'dither' });
      const overlay = h('input', { type: 'checkbox', name: 'overlay' });
      const insert = h('input', { type: 'checkbox', name: 'insert' });
      controls = { mode, keep, dither, overlay, insert };
      fields.push(
        h('label', { class: 'form-row' }, h('span', null, 'Palette'), mode),
        global && h('label', { class: 'field' }, keep, `Keep the game's fixed colours (use only its ${freeCount} free palette entries)`),
        h('label', { class: 'field' }, dither, 'Dither'),
        hasBackground && h('label', { class: 'field' }, overlay, 'Overlay on the current background (transparent parts keep it)'),
        this.traits.allowMultipleBitmaps && h('label', { class: 'field' }, insert, 'Add as another image at the current position instead of replacing the background'));
    } else {
      const colorSet = h('select', { name: 'colorSet' }, h('option', { value: 'all' }, 'All 136 dithered colours'), h('option', { value: 'smooth' }, 'Only smooth dithers'), h('option', { value: 'solid' }, 'The 16 pure colours'));
      const maxColors = h('input', { type: 'number', name: 'maxColors', min: 1, max: 40, value: 40 });
      const usePic = h('input', { type: 'checkbox', name: 'usePic' });
      const ignoreWhite = h('input', { type: 'checkbox', name: 'ignoreWhite' });
      controls = { colorSet, maxColors, usePic, ignoreWhite };
      fields.push(
        h('label', { class: 'form-row' }, h('span', null, 'Colours'), colorSet),
        h('label', { class: 'form-row' }, h('span', null, 'Number of colours (1-40)'), maxColors),
        h('label', { class: 'field' }, usePic, 'Use the pic\'s current palette instead of choosing colours'),
        h('label', { class: 'field' }, ignoreWhite, 'Don\'t draw white areas at the left and right edges'));
    }

    let result = null;
    let token = 0;
    const convert = async () => {
      const mine = ++token;
      info.textContent = 'Converting…';
      let image;
      try {
        image = await fileToImageData(file, pic.width, maxHeight, fit.value);
      } catch (e) {
        info.textContent = e.message;
        return;
      }
      if (mine !== token) return;
      const ctx = preview.getContext('2d');
      ctx.clearRect(0, 0, preview.width, preview.height);
      try {
        if (isVGA) {
          const quantize = controls.mode.value === 'quantize' && !controls.insert.checked;
          let options;
          if (quantize) {
            const keep = global && controls.keep.checked;
            const basePalette = keep ? global : createPalette();
            const free = Array.from({ length: 256 }, (_, i) => i > 0 && i < 255 && (!keep || !global.colors[i].used));
            options = { mode: 'quantize', palette: basePalette, free, transparentColor: 255, dither: controls.dither.checked };
          } else {
            options = { mode: 'match', palette: this._displayPalette, transparentColor: 255, excludeTransparentColor: true, dither: controls.dither.checked };
          }
          const converted = importImage(image, options);
          let cel = { width: converted.cel.width, height: converted.cel.height, transparentColor: 255, pixels: converted.cel.pixels };
          const current = ops.getBackgroundBitmap(pic);
          if (controls.overlay.checked && current && !controls.insert.checked) cel = ops.overlayBitmap(cel, current);
          const shownPalette = quantize ? getDisplayPalette(this.game, converted.palette) : this._displayPalette;
          const colors = paletteToRGBA32(shownPalette);
          colors[255] = 0xffffffff;
          blitIndexed(preview, cel.pixels, cel.width, cel.height, colors);
          result = { cel, palette: quantize ? converted.palette : null, insert: controls.insert.checked };
          info.textContent = `${cel.width}×${cel.height} pixels, ${new Set(cel.pixels).size} colours.`;
        } else {
          const picPalette = controls.usePic.checked ? this.state.palettes.slice(0, EGA_PALETTE_SIZE) : undefined;
          const commands = ops.convertImageToEGACommands(image, {
            colorSet: controls.colorSet.value,
            maxColors: Math.max(1, Math.min(40, Number(controls.maxColors.value) || 40)),
            ignoreWhite: controls.ignoreWhite.checked,
            picPalette,
          });
          const test = { ...pic, commands: picPalette ? [ops.createSetPalette(0, picPalette), ...commands] : commands };
          const r = drawPic(test);
          blitIndexed(preview, r.visual, r.width, r.height, EGA_COLORS_RGBA32);
          const total = writePic({ ...pic, commands: [...pic.commands, ...commands] }, this.game.version).length;
          result = { commands };
          info.textContent = `${commands.length} commands. The pic would be ${total.toLocaleString()} bytes${total > 64000 ? ' - too large for a resource (the limit is about 64,000). Use fewer colours or a simpler image.' : '.'}`;
          info.classList.toggle('pic-too-big', total > 64000);
        }
      } catch (e) {
        result = null;
        info.textContent = e.message;
      }
    };
    let timer = 0;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(convert, 120); };
    const form = h('div', { class: 'pic-import', onchange: schedule }, h('label', { class: 'form-row' }, h('span', null, 'Size'), fit), fields);
    convert();
    const ok = await showDialog({
      title: isVGA ? `Import ${file.name} as the background` : `Convert ${file.name} to drawing commands`,
      okLabel: 'Import',
      wide: true,
      body: [h('div', { class: 'pic-import-layout' }, h('div', { class: 'pic-import-stage' }, preview), form), info],
      getValue: () => {
        if (!result) throw new Error('The image could not be converted.');
        return true;
      },
    });
    clearTimeout(timer);
    token++;
    if (!ok || !result) return;
    if (result.commands) {
      this.insertCommands(result.commands);
    } else if (result.insert) {
      this.insertCommands(ops.createDrawBitmap(result.cel));
    } else {
      this.mutate((m) => {
        const before = m.pic.commands.length;
        m.pic = ops.setBackgroundBitmap(m.pic, result.cel, result.palette ?? undefined);
        this.position += m.pic.commands.length - before;
      });
    }
  }

  // ---- menu actions --------------------------------------------------------------------------------

  showPicMenu(anchor) {
    const isVGA = this.traits.isVGA;
    showMenu(anchor, [
      { heading: `Export the ${SCREENS[this.screen].name.toLowerCase()} screen (lossless)` },
      { label: 'PNG image', icon: 'download', onclick: () => this.exportImage('png') },
      { label: 'TIFF image', icon: 'download', onclick: () => this.exportImage('tiff') },
      '-',
      !isVGA && { label: this.renderer.undithered ? 'Show dithered colours' : 'Show undithered colours', onclick: () => this.toggleUndithered() },
      { label: this.canvas.showGrid ? 'Hide the pixel grid' : 'Show the pixel grid (when zoomed in)', icon: 'grid', onclick: () => { this.canvas.showGrid = !this.canvas.showGrid; } },
      isVGA && { label: 'Remove set-visual commands', onclick: () => this.mutate((m) => {
        m.pic.commands = ops.removeSetVisual(m.pic.commands);
        this.position = m.pic.commands.length;
      }) },
      this.game.version.PicFormat === PicFormat.VGA1_1 && { label: 'Change height…', onclick: () => this.changeHeight() },
      '-',
      { heading: 'Keys' },
      { label: 'Step through commands', shortcut: '← →' },
      { label: 'First / last command', shortcut: 'Home End' },
      { label: 'Visual / priority / control', shortcut: 'F2 F3 F4' },
    ]);
  }

  toggleUndithered() {
    this.renderer.setUndithered(!this.renderer.undithered);
    this._visualColors = getVisualColors(this.model.pic, { undithered: this.renderer.undithered });
    this.requestRender();
  }

  async changeHeight() {
    const values = await formDialog('Change height', [{ name: 'height', label: 'Height in pixels (190-200)', type: 'number', value: this.model.pic.height, min: DEFAULT_PIC_HEIGHT, max: PIC_HEIGHT_MAX }], {
      intro: 'Pics are normally 190 pixels tall; they can be up to 200 for scenes without the icon bar. Import a background of the new height afterwards: the saved height is that of the background image.',
    });
    if (!values || values.height === this.model.pic.height) return;
    this.mutate((m) => { m.pic = ops.setPicSize(m.pic, m.pic.width, values.height); });
    this._userZoomed = false;
    this.fitZoom();
  }

  /**
   * Exports the current screen losslessly as an indexed (palette) PNG or TIFF: every pixel keeps its exact
   * palette index, so the file can be re-imported without any colour matching. The 1.2 Sierra aspect
   * setting is recorded in the file's resolution fields when it's switched on.
   */
  async exportImage(format) {
    const r = this.current;
    if (!r) return;
    const screen = SCREENS[this.screen].name.toLowerCase();
    const buffer = this.screen === PicScreen.Priority ? r.priority : this.screen === PicScreen.Control ? r.control : r.visual;
    const image = {
      width: r.width,
      height: r.height,
      pixels: buffer,
      palette: [...(this.screen === PicScreen.Visual ? this._visualColors : EGA_COLORS_RGBA32)],
      pixelAspect: this.canvas.pixelAspect ?? 1,
    };
    const name = `pic${this.number}-${screen}`;
    try {
      if (format === 'tiff') {
        downloadFile(`${name}.tiff`, encodeIndexedTIFF({ ...image, description: `SCI pic ${this.number}, ${screen} screen` }), 'image/tiff');
      } else {
        downloadFile(`${name}.png`, await encodeIndexedPNG({ ...image, text: { Software: 'SCI Companion', Description: `SCI pic ${this.number}, ${screen} screen` } }), 'image/png');
      }
    } catch (e) {
      toast(`Export failed: ${e.message}`, 'error');
    }
  }

  // ---- keyboard ------------------------------------------------------------------------------------

  handleKey(event, { inText }) {
    if (!this._built) return false;
    const key = event.key;
    if (key === 'F2' || key === 'F3' || key === 'F4') {
      this.setScreen({ F2: PicScreen.Visual, F3: PicScreen.Priority, F4: PicScreen.Control }[key]);
      return true;
    }
    if (inText) return false;
    if (document.querySelector('.pic-popover:popover-open, .menu:popover-open')) return false;
    const onButton = event.target instanceof HTMLElement && event.target.matches('button, a, summary');
    if (cmdKey(event)) {
      switch (key.toLowerCase()) {
        case 'c': return this.copySelection() || true;
        case 'x': this.cutSelection(); return true;
        case 'v': this.paste(); return true;
        case 'a': this.selectAll(); return true;
        default: return false;
      }
    }
    if (event.altKey) return false;
    switch (key) {
      case 'Escape':
        if (!this.cancelGesture()) this.setTool('none');
        return true;
      case 'Enter':
        if (onButton) return false;
        if (this.pasting) { this.commitPaste(); return true; }
        if (this.newPoly) { this.finishNewPolygon(); return true; }
        return false;
      case 'ArrowLeft':
      case 'ArrowUp':
        this.seek(this.position - 1, { extend: event.shiftKey });
        return true;
      case 'ArrowRight':
      case 'ArrowDown':
        this.seek(this.position + 1, { extend: event.shiftKey });
        return true;
      case 'PageUp':
        this.seek(this.position - 20, { extend: event.shiftKey });
        return true;
      case 'PageDown':
        this.seek(this.position + 20, { extend: event.shiftKey });
        return true;
      case 'Home':
        this.seek(0, { extend: event.shiftKey });
        return true;
      case 'End':
        this.seek(this.model.pic.commands.length, { extend: event.shiftKey });
        return true;
      case 'Delete':
      case 'Backspace':
        if (this.tool === 'points' && this.deleteHoverPoint()) return true;
        if (this.tool === 'polygon') {
          if (this.newPoly) {
            this.newPoly.points.pop();
            if (!this.newPoly.points.length) this.newPoly = null;
            this.drawVectors();
          } else if (this.hoverPoly) this.deletePolygonPoint(this.hoverPoly.point);
          else this.deletePolygon();
          return true;
        }
        this.deleteSelection();
        return true;
      case '+':
      case '=':
        this.zoomBy(1);
        return true;
      case '-':
        this.zoomBy(-1);
        return true;
      case '0':
        this._userZoomed = false;
        this.fitZoom();
        return true;
      default:
        break;
    }
    const tool = { l: 'line', p: 'pen', f: 'fill', c: 'circle', e: 'points', h: 'history', g: 'polygon' }[key.toLowerCase()];
    if (tool && this.toolButtons.has(tool)) {
      this.setTool(tool);
      return true;
    }
    if (key.toLowerCase() === 'b') { this.toggleBands(); return true; }
    if (key.toLowerCase() === 'y') { this.toggleEgo(); return true; }
    return false;
  }
}

customElements.define('sc-pic-editor', PicEditor);
