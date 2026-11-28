// Drawing-tool controller shared by the view, font and cursor editors.
//
// It turns the pointer events of an <sc-pixel-canvas> into edits of a palette-indexed buffer
// ({ width, height, pixels }), using the primitives in lib/resources/raster-ops.js. The editor (the "host")
// owns the model; the controller asks it for the buffer and tells it when a gesture starts and ends:
//
//   host.getBuffer()            the buffer being edited, or null. May be mutated between beginEdit/endEdit.
//   host.beginEdit()            called once before a gesture's first change (push undo, copy-on-write).
//                               getBuffer() must return the buffer to draw on from then on.
//   host.endEdit()              the gesture's changes are complete (mark dirty, sync mirrors, thumbnails).
//   host.repaint()              redraw the canvas image from the buffer.
//   host.inkFor(button)         ink for the left (0) or right (2) mouse button: an index or { color, alt }.
//   host.setColor(which, i)     eyedropper result; which = 'primary' | 'secondary'.
//   host.clearColor()           index that erases (the transparent colour / background).
//   host.placeAt(x, y)          placement / hot-spot tool (called between beginEdit and endEdit).
//   host.onHover({x, y, inside, color} | null)   pointer feedback for the status line.
//   host.onSelectionChange(rect | null)
//   host.onToolChange(name)
//   host.clipboardKind          only clips of the same kind are pasted as raw indices ('ega', 'vga', ...).
//   host.regionToRGBA(region)   -> { width, height, data } for the system clipboard (PNG).
//   host.regionFromRGBA(image)  -> Promise<region | null>: convert a pasted image to indices.
//   host.fitPaste(w, h)         -> Promise<void>: chance to grow the buffer before a paste (optional).
//   host.drawUnderlay(ctx)      draw below the hover preview on the overlay canvas, e.g. onion skin (optional).

import { h } from '../../app/dom.js';
import { toast } from '../../app/dialogs.js';
import { cmdKey, shortcutLabel } from '../../app/dom.js';
import {
  drawPen, drawLine, drawRect, drawEllipse, drawRoundRect, floodFill, replaceColorInBuffer, replaceColorWithPen,
  copyRegion, clearRegion, pasteRegion,
} from '../../lib/resources/raster-ops.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A 16x16 icon from path data; `fill` paints closed shapes solid (for the "filled" tool variants). */
export function pathIcon(d, { fill = false } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', fill ? 'currentColor' : 'none');
  svg.setAttribute('fill-opacity', fill ? '0.45' : '1');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.3');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

const RECT = 'M2.5 3.5h11v9h-11z';
const ELLIPSE = 'M8 3c3.3 0 5.5 2.2 5.5 5s-2.2 5-5.5 5-5.5-2.2-5.5-5S4.7 3 8 3z';
const ROUND = 'M5.5 3.5h5a3 3 0 0 1 3 3v3a3 3 0 0 1-3 3h-5a3 3 0 0 1-3-3v-3a3 3 0 0 1 3-3z';

/** name -> { title, key, icon path, filled } */
export const TOOL_INFO = {
  select: { title: 'Select', hint: 'drag to select; drag the selection to move it (Alt-drag copies)', key: 's', d: 'M2.5 2.5h3M8 2.5h3M13.5 2.5v3M13.5 8v3M13.5 13.5h-3M8 13.5H5M2.5 13.5v-3M2.5 8V5' },
  pen: { title: 'Pen', key: 'p', d: 'M2.5 13.5l1-3.5 7-7 2.5 2.5-7 7zM9 4.5 11.5 7' },
  line: { title: 'Line', hint: 'Shift constrains to 45°', key: 'l', d: 'M3 13 13 3' },
  fill: { title: 'Flood fill', key: 'f', d: 'M3 9l5-5 5 5-5 4.5zM8 4V1.5M13.5 11.5c0 1-.5 2-1 2s-1-1-1-2 1-2 1-2 1 1 1 2z' },
  replace: { title: 'Replace colour', hint: 'paints the secondary colour over the primary colour only; Shift-click replaces it everywhere', key: 'c', d: 'M2.5 5.5h5v5h-5zM8.5 5.5h5v5h-5zM5 3.5c2-2 4-2 6 0M11 3.5V1.800M11 3.500H9.300' },
  eyedropper: { title: 'Eyedropper', hint: 'or hold Alt with any tool', key: 'i', d: 'M10 3l3 3-1.5 1.5-3-3zM9 5 3 11l-.5 2.5L5 13l6-6' },
  rect: { title: 'Rectangle', hint: 'Shift for a square', key: 'r', d: RECT },
  rectFill: { title: 'Filled rectangle', key: 'R', d: RECT, filled: true },
  ellipse: { title: 'Ellipse', hint: 'Shift for a circle', key: 'e', d: ELLIPSE },
  ellipseFill: { title: 'Filled ellipse', key: 'E', d: ELLIPSE, filled: true },
  roundRect: { title: 'Rounded rectangle', key: 'o', d: ROUND },
  roundRectFill: { title: 'Filled rounded rectangle', key: 'O', d: ROUND, filled: true },
  placement: { title: 'Set origin', hint: 'click or drag the marker', key: 'h', d: 'M8 1.5v4M8 10.5v4M1.5 8h4M10.5 8h4M8 8h.01' },
  zoom: { title: 'Zoom', hint: 'click zooms in, right-click zooms out', key: 'z', d: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.5 10.5 14 14M5 7h4M7 5v4' },
};

export const DEFAULT_TOOLS = ['select', 'pen', 'line', 'fill', 'replace', 'eyedropper', 'rect', 'rectFill', 'ellipse', 'ellipseFill', 'roundRect', 'roundRectFill', 'placement', 'zoom'];

const SHAPES = new Set(['line', 'rect', 'rectFill', 'ellipse', 'ellipseFill', 'roundRect', 'roundRectFill']);

/** Raw-index clipboard shared by all raster editors in the page. */
let internalClip = null; // { kind, region, rgba: {width,height,data} }

function normRect(ax, ay, bx, by, buf) {
  const x0 = Math.max(0, Math.min(ax, bx)), y0 = Math.max(0, Math.min(ay, by));
  const x1 = Math.min(buf.width - 1, Math.max(ax, bx)), y1 = Math.min(buf.height - 1, Math.max(ay, by));
  return { x: x0, y: y0, width: Math.max(0, x1 - x0 + 1), height: Math.max(0, y1 - y0 + 1) };
}

export async function rgbaToPngBlob(image) {
  const canvas = h('canvas', { width: image.width, height: image.height });
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(image.data), image.width, image.height), 0, 0);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

/** Decodes an image file / blob to { width, height, data } RGBA. */
export async function decodeImage(blob) {
  const bitmap = await createImageBitmap(blob);
  const canvas = h('canvas', { width: bitmap.width, height: bitmap.height });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { width: data.width, height: data.height, data: data.data };
}

export class RasterTools {
  /**
   * @param {import('../sc-pixel-canvas.js').PixelCanvas} canvas
   * @param {object} host see the header comment
   * @param {{tools?: string[], titles?: Record<string,string>}} [options]
   */
  constructor(canvas, host, { tools = DEFAULT_TOOLS, titles = {} } = {}) {
    this.canvas = canvas;
    this.host = host;
    this.toolNames = tools;
    this.titles = titles;
    this.tool = tools.includes('pen') ? 'pen' : tools[0];
    this.penSize = 1;
    /** @type {{x:number,y:number,width:number,height:number}|null} */
    this.selection = null;
    /** Lifted pixels being moved: { region, base, transparent } */
    this.floating = null;
    this.gesture = null;
    this.hover = null;
    this.buttons = new Map();

    canvas.addEventListener('px-down', (e) => this.onDown(e.detail));
    canvas.addEventListener('px-move', (e) => this.onMove(e.detail));
    canvas.addEventListener('px-up', (e) => this.onUp(e.detail));
    canvas.addEventListener('px-hover', (e) => this.onHover(e.detail));
    canvas.addEventListener('px-leave', () => { this.hover = null; this.host.onHover?.(null); this.drawOverlay(); });
  }

  // ---- toolbar -------------------------------------------------------------------------------

  /** Tool toggle buttons (a radio group). */
  buildToolbar() {
    const group = h('span', { class: 'group raster-toolgroup', role: 'radiogroup', 'aria-label': 'Drawing tools' });
    for (const name of this.toolNames) {
      const info = TOOL_INFO[name];
      const title = this.titles[name] ?? info.title;
      const btn = h('button', {
        type: 'button',
        class: 'btn icon',
        role: 'radio',
        title: `${title} (${info.key})${info.hint ? ` — ${info.hint}` : ''}`,
        'aria-label': title,
        onclick: () => this.setTool(name),
      }, pathIcon(info.d, { fill: info.filled }));
      this.buttons.set(name, btn);
      group.append(btn);
    }
    this.syncToolbar();
    return group;
  }

  /** A pen-size stepper. */
  buildPenSize() {
    this.penInput = h('input', {
      type: 'number', min: 1, max: 32, value: this.penSize, title: 'Pen size ([ and ])', 'aria-label': 'Pen size',
      onchange: () => this.setPenSize(Number(this.penInput.value)),
    });
    return h('label', { class: 'field raster-pen-size' }, 'Size', this.penInput);
  }

  setPenSize(size) {
    this.penSize = Math.max(1, Math.min(32, Math.round(size) || 1));
    if (this.penInput) this.penInput.value = String(this.penSize);
    this.drawOverlay();
  }

  syncToolbar() {
    for (const [name, btn] of this.buttons) {
      const on = name === this.tool;
      btn.setAttribute('aria-checked', String(on));
      btn.setAttribute('aria-pressed', String(on));
    }
  }

  setTool(name) {
    if (!this.toolNames.includes(name)) return;
    if (name !== 'select') this.clearSelection();
    this.tool = name;
    this.syncToolbar();
    this.canvas.dataset.tool = name;
    this.drawOverlay();
    this.host.onToolChange?.(name);
  }

  // ---- selection -----------------------------------------------------------------------------

  setSelection(rect) {
    this.selection = rect && rect.width > 0 && rect.height > 0 ? rect : null;
    this.canvas.setSelection(this.selection);
    this.host.onSelectionChange?.(this.selection);
  }

  /** Drops the selection; lifted pixels stay where they are (they are already part of the image). */
  clearSelection() {
    this.floating = null;
    if (this.selection) this.setSelection(null);
  }

  /** Forget all transient state without touching the model (after undo/redo, or when another cel is shown). */
  reset() {
    this.gesture = null;
    this.floating = null;
    this.selection = null;
    this.canvas.setSelection(null);
    this.host.onSelectionChange?.(null);
    this.drawOverlay();
  }

  /**
   * Call after the model was changed by something other than this controller's own gestures (a command,
   * undo/redo): lifted pixels are settled, and a selection that no longer fits the buffer is dropped.
   */
  modelChanged() {
    this.gesture = null;
    this.floating = null;
    const buf = this.host.getBuffer();
    const s = this.selection;
    if (s && (!buf || s.x < 0 || s.y < 0 || s.x + s.width > buf.width || s.y + s.height > buf.height)) this.setSelection(null);
    this.drawOverlay();
  }

  /**
   * The rectangle commands should apply to: the selection (which is then no longer "lifted"), or null
   * for the whole buffer.
   */
  effectRect() {
    this.floating = null;
    return this.selection ? { ...this.selection } : null;
  }

  selectAll() {
    const buf = this.host.getBuffer();
    if (!buf) return;
    if (this.tool !== 'select') this.setTool('select');
    this.floating = null;
    this.setSelection({ x: 0, y: 0, width: buf.width, height: buf.height });
  }

  /** Lifts the selected pixels so they can be moved. `copy` leaves the original pixels in place. */
  lift(copy = false) {
    if (this.floating || !this.selection) return;
    this.host.beginEdit();
    const buf = this.host.getBuffer();
    const region = copyRegion(buf, this.selection);
    if (!copy) clearRegion(buf, this.selection, this.host.clearColor());
    this.floating = { region, base: buf.pixels.slice(), transparent: false };
  }

  /** Redraws base + lifted pixels at the selection's position. */
  compose() {
    const buf = this.host.getBuffer();
    const f = this.floating;
    if (!buf || !f) return;
    buf.pixels.set(f.base);
    pasteRegion(buf, f.region, this.selection.x, this.selection.y, f.transparent ? { transparentColor: this.host.clearColor() } : undefined);
    this.host.repaint();
  }

  /** Every change starts with host.beginEdit(): the buffer may only be written to after it. */
  liftOrContinue(copy = false) {
    if (!this.floating) {
      this.lift(copy);
      return;
    }
    this.host.beginEdit();
    // Alt-dragging pixels that are already lifted stamps a copy where they are now.
    if (copy) this.floating.base = this.host.getBuffer().pixels.slice();
  }

  moveSelection(dx, dy) {
    if (!this.selection || (!dx && !dy)) return;
    this.liftOrContinue(false);
    this.selection = { ...this.selection, x: this.selection.x + dx, y: this.selection.y + dy };
    this.canvas.setSelection(this.selection);
    this.compose();
    this.host.endEdit();
  }

  deleteSelection() {
    if (!this.selection) return false;
    this.host.beginEdit();
    if (this.floating) {
      this.host.getBuffer().pixels.set(this.floating.base);
      this.floating = null;
    } else {
      clearRegion(this.host.getBuffer(), this.selection, this.host.clearColor());
    }
    this.host.repaint();
    this.host.endEdit();
    this.setSelection(null);
    return true;
  }

  // ---- clipboard -----------------------------------------------------------------------------

  /** Copies the selection (or the whole buffer) to the internal clipboard and, as a PNG, to the system clipboard. */
  copy({ cut = false } = {}) {
    const buf = this.host.getBuffer();
    if (!buf) return;
    const rect = this.selection ?? { x: 0, y: 0, width: buf.width, height: buf.height };
    const region = this.floating ? { ...this.floating.region, pixels: this.floating.region.pixels.slice() } : copyRegion(buf, rect);
    const rgba = this.host.regionToRGBA(region);
    internalClip = { kind: this.host.clipboardKind, region, rgba };
    if (cut) {
      if (this.selection) this.deleteSelection();
      else {
        this.host.beginEdit();
        clearRegion(this.host.getBuffer(), rect, this.host.clearColor());
        this.host.repaint();
        this.host.endEdit();
      }
    }
    try {
      // The promise form keeps the write inside the user gesture while the PNG is encoded. Not awaited:
      // the browser may leave it pending behind a permission prompt, and the internal clipboard works regardless.
      navigator.clipboard.write([new ClipboardItem({ 'image/png': rgbaToPngBlob(rgba) })]).catch(() => {});
    } catch {
      // No clipboard API (insecure context).
    }
  }

  /** Handles a DOM paste event (or a direct call with `image` = decoded RGBA, or nothing for the internal clip). */
  async paste({ image = null, transparent = false } = {}) {
    let region = null;
    const clip = internalClip && internalClip.kind === this.host.clipboardKind ? internalClip : null;
    if (image) {
      const same = clip && clip.rgba.width === image.width && clip.rgba.height === image.height
        && clip.rgba.data.every((v, i) => v === image.data[i]);
      region = same ? clip.region : await this.host.regionFromRGBA(image);
    } else if (clip) {
      region = clip.region;
    }
    if (!region) return false;
    await this.host.fitPaste?.(region.width, region.height);
    const buf = this.host.getBuffer();
    if (!buf) return false;
    const at = this.selection && !this.floating ? { x: this.selection.x, y: this.selection.y } : { x: 0, y: 0 };
    if (this.tool !== 'select') this.setTool('select');
    this.floating = null;
    this.host.beginEdit();
    this.floating = { region: { ...region, pixels: region.pixels.slice() }, base: this.host.getBuffer().pixels.slice(), transparent };
    this.setSelection({ x: at.x, y: at.y, width: region.width, height: region.height });
    this.compose();
    this.host.endEdit();
    return true;
  }

  /** For the host's `paste` event listener. Returns true if the event was consumed. */
  handlePasteEvent(event) {
    const target = event.target;
    if (target instanceof HTMLElement && target.matches('input, textarea, select, [contenteditable]')) return false;
    const file = [...(event.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
    const transparent = this._pasteTransparent === true;
    this._pasteTransparent = false;
    event.preventDefault();
    (async () => {
      try {
        const image = file ? await decodeImage(file) : null;
        if (!(await this.paste({ image, transparent })) && !file) toast('Nothing to paste: copy part of an image first.');
      } catch (e) {
        toast(`Could not paste: ${e.message}`, 'error');
      }
    })();
    return true;
  }

  // ---- pointer -------------------------------------------------------------------------------

  inSelection(d) {
    const s = this.selection;
    return Boolean(s) && d.x >= s.x && d.y >= s.y && d.x < s.x + s.width && d.y < s.y + s.height;
  }

  pick(d, which) {
    const buf = this.host.getBuffer();
    if (!buf || !d.inside) return;
    this.host.setColor(which, buf.pixels[d.y * buf.width + d.x]);
  }

  onDown(d) {
    const buf = this.host.getBuffer();
    if (!buf || d.button === 1) return;
    const right = d.button === 2;
    let tool = this.tool;
    if (d.altKey && tool !== 'select' && tool !== 'zoom') tool = 'eyedropper';
    this.hover = null;

    if (tool === 'zoom') {
      this.canvas.stepZoom(right ? -1 : 1);
      return;
    }
    if (tool === 'eyedropper') {
      this.gesture = { tool, which: right ? 'secondary' : 'primary' };
      this.pick(d, this.gesture.which);
      return;
    }
    if (tool === 'select') {
      if (this.inSelection(d) && !right) {
        this.liftOrContinue(d.altKey);
        this.gesture = { tool: 'move', startX: d.x, startY: d.y, origin: { ...this.selection } };
      } else {
        this.floating = null;
        this.gesture = { tool: 'marquee', startX: Math.max(0, Math.min(buf.width - 1, d.x)), startY: Math.max(0, Math.min(buf.height - 1, d.y)) };
        this.setSelection(null);
      }
      this.drawOverlay();
      return;
    }
    if (tool === 'fill') {
      if (!d.inside) return;
      this.host.beginEdit();
      floodFill(this.host.getBuffer(), d.x, d.y, this.host.inkFor(d.button));
      this.host.repaint();
      this.host.endEdit();
      return;
    }

    this.host.beginEdit();
    const target = this.host.getBuffer();
    const ink = this.host.inkFor(d.button);
    if (tool === 'pen') {
      this.gesture = { tool, ink, lastX: d.x, lastY: d.y };
      drawPen(target, d.x, d.y, ink, this.penSize);
    } else if (tool === 'replace') {
      // Left: primary -> secondary. Right: the other way round.
      const from = this.host.inkFor(right ? 2 : 0), to = this.host.inkFor(right ? 0 : 2);
      const a = typeof from === 'number' ? from : from.color, b = typeof to === 'number' ? to : to.color;
      if (d.shiftKey) replaceColorInBuffer(target, a, b);
      else replaceColorWithPen(target, d.x, d.y, a, b, this.penSize);
      this.gesture = { tool, from: a, to: b, lastX: d.x, lastY: d.y, all: d.shiftKey };
    } else if (tool === 'placement') {
      this.gesture = { tool };
      this.host.placeAt(d.x, d.y);
    } else if (SHAPES.has(tool)) {
      this.gesture = { tool, ink, startX: d.x, startY: d.y, snapshot: target.pixels.slice() };
      this.drawShape(target, this.gesture, d);
    }
    this.host.repaint();
    this.drawOverlay();
  }

  drawShape(buf, g, d) {
    let { x, y } = d;
    const dx = x - g.startX, dy = y - g.startY;
    if (d.shiftKey) {
      if (g.tool === 'line') {
        // Horizontal, vertical or diagonal.
        if (Math.abs(dx) > 2 * Math.abs(dy)) y = g.startY;
        else if (Math.abs(dy) > 2 * Math.abs(dx)) x = g.startX;
        else {
          const n = Math.max(Math.abs(dx), Math.abs(dy));
          x = g.startX + Math.sign(dx) * n;
          y = g.startY + Math.sign(dy) * n;
        }
      } else {
        const n = Math.max(Math.abs(dx), Math.abs(dy));
        x = g.startX + (dx < 0 ? -n : n);
        y = g.startY + (dy < 0 ? -n : n);
      }
    }
    g.endX = x;
    g.endY = y;
    const penSize = this.penSize;
    switch (g.tool) {
      case 'line': drawLine(buf, g.startX, g.startY, x, y, g.ink, { penSize }); break;
      case 'rect': drawRect(buf, g.startX, g.startY, x, y, g.ink, { penSize }); break;
      case 'rectFill': drawRect(buf, g.startX, g.startY, x, y, g.ink, { filled: true }); break;
      case 'ellipse': drawEllipse(buf, g.startX, g.startY, x, y, g.ink); break;
      case 'ellipseFill': drawEllipse(buf, g.startX, g.startY, x, y, g.ink, { filled: true }); break;
      case 'roundRect': drawRoundRect(buf, g.startX, g.startY, x, y, g.ink); break;
      case 'roundRectFill': drawRoundRect(buf, g.startX, g.startY, x, y, g.ink, { filled: true }); break;
      default: break;
    }
  }

  onMove(d) {
    const g = this.gesture;
    this.reportHover(d);
    if (!g) return;
    const buf = this.host.getBuffer();
    if (!buf) return;
    switch (g.tool) {
      case 'eyedropper':
        this.pick(d, g.which);
        return;
      case 'marquee':
        this.setSelection(normRect(g.startX, g.startY, d.x, d.y, buf));
        return;
      case 'move': {
        const x = g.origin.x + d.x - g.startX, y = g.origin.y + d.y - g.startY;
        if (x === this.selection.x && y === this.selection.y) return;
        this.selection = { ...this.selection, x, y };
        this.canvas.setSelection(this.selection);
        this.compose();
        return;
      }
      case 'pen':
        if (d.x === g.lastX && d.y === g.lastY) return;
        drawLine(buf, g.lastX, g.lastY, d.x, d.y, g.ink, { penSize: this.penSize });
        g.lastX = d.x;
        g.lastY = d.y;
        break;
      case 'replace': {
        if (g.all || (d.x === g.lastX && d.y === g.lastY)) return;
        // Walk the segment so fast strokes leave no gaps.
        const steps = Math.max(Math.abs(d.x - g.lastX), Math.abs(d.y - g.lastY));
        for (let i = 1; i <= steps; i++) {
          replaceColorWithPen(buf, Math.round(g.lastX + ((d.x - g.lastX) * i) / steps), Math.round(g.lastY + ((d.y - g.lastY) * i) / steps), g.from, g.to, this.penSize);
        }
        g.lastX = d.x;
        g.lastY = d.y;
        break;
      }
      case 'placement':
        this.host.placeAt(d.x, d.y);
        return;
      default:
        buf.pixels.set(g.snapshot);
        this.drawShape(buf, g, d);
        this.host.onHover?.({ x: d.x, y: d.y, inside: d.inside, size: { width: Math.abs(g.endX - g.startX) + 1, height: Math.abs(g.endY - g.startY) + 1 } });
        break;
    }
    this.host.repaint();
  }

  onUp(d) {
    const g = this.gesture;
    this.gesture = null;
    if (!g) return;
    switch (g.tool) {
      case 'eyedropper':
        break;
      case 'marquee':
        if (this.selection && this.selection.width <= 1 && this.selection.height <= 1 && d.x === g.startX && d.y === g.startY) this.setSelection(null);
        break;
      default:
        this.host.endEdit();
        break;
    }
    this.hover = d.inside ? { x: d.x, y: d.y } : null;
    this.drawOverlay();
  }

  reportHover(d) {
    const buf = this.host.getBuffer();
    if (!buf) return;
    this.host.onHover?.({ x: d.x, y: d.y, inside: d.inside, color: d.inside ? buf.pixels[d.y * buf.width + d.x] : undefined });
  }

  onHover(d) {
    this.hover = d.inside ? { x: d.x, y: d.y } : null;
    this.reportHover(d);
    this.drawOverlay();
  }

  /** Onion skin (from the host) plus a faint footprint of the pen under the pointer. */
  drawOverlay() {
    const overlay = this.canvas.overlay;
    if (!overlay) return;
    const ctx = overlay.getContext('2d');
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    this.host.drawUnderlay?.(ctx);
    const p = this.hover;
    if (!p || this.gesture) return;
    const sized = this.tool === 'pen' || this.tool === 'line' || this.tool === 'replace' || this.tool === 'rect';
    const size = sized ? this.penSize : 1;
    if (this.tool === 'select' || this.tool === 'zoom') return;
    const o = size > 1 ? size >> 1 : 0;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.fillRect(p.x - o, p.y - o, size, size);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.fillRect(p.x, p.y, 1, 1);
  }

  // ---- keyboard ------------------------------------------------------------------------------

  /** @returns {boolean} true when the key was handled */
  handleKey(event, { inText } = {}) {
    if (inText) return false;
    const key = event.key;
    if (cmdKey(event)) {
      switch (key.toLowerCase()) {
        case 'c': this.copy(); return true;
        case 'x': this.copy({ cut: true }); return true;
        case 'v': this._pasteTransparent = event.shiftKey; return false; // the paste event follows
        case 'a': this.selectAll(); return true;
        case '=': case '+': this.canvas.stepZoom(1); return true;
        case '-': this.canvas.stepZoom(-1); return true;
        default: return false;
      }
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return false;
    if (this.selection) {
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
      if (step) {
        const n = event.shiftKey ? 8 : 1;
        this.moveSelection(step[0] * n, step[1] * n);
        return true;
      }
      if (key === 'Delete' || key === 'Backspace') return this.deleteSelection();
      if (key === 'Escape' || key === 'Enter') { this.clearSelection(); return true; }
    }
    if (key === '[') { this.setPenSize(this.penSize - 1); return true; }
    if (key === ']') { this.setPenSize(this.penSize + 1); return true; }
    if (key === '+' || key === '=') { this.canvas.stepZoom(1); return true; }
    if (key === '-') { this.canvas.stepZoom(-1); return true; }
    if (key === 'g') { this.canvas.showGrid = !this.canvas.showGrid; return true; }
    for (const name of this.toolNames) {
      if (TOOL_INFO[name].key === key) {
        this.setTool(name);
        return true;
      }
    }
    return false;
  }
}

/** Shortcut text for tooltips, e.g. "⌘C". */
export function shortcut(key) {
  return shortcutLabel(key);
}

/**
 * A small canvas showing an indexed buffer, scaled by an integer factor to fit a box (crisp pixels).
 * @param {{width:number,height:number,pixels:Uint8Array}} buf
 * @param {ArrayLike<number>} rgba32
 * @param {{box?: number, boxHeight?: number, transparentIndex?: number, maxScale?: number}} [options]
 */
export function thumbnail(buf, rgba32, { box = 56, boxHeight = box, transparentIndex = -1, maxScale = 4 } = {}) {
  const canvas = h('canvas', { class: 'pixel raster-thumb' });
  paintThumbnail(canvas, buf, rgba32, { box, boxHeight, transparentIndex, maxScale });
  return canvas;
}

export function paintThumbnail(canvas, buf, rgba32, { box = 56, boxHeight = box, transparentIndex = -1, maxScale = 4 } = {}) {
  const w = Math.max(1, buf.width), hgt = Math.max(1, buf.height);
  canvas.width = w;
  canvas.height = hgt;
  const ctx = canvas.getContext('2d');
  if (buf.width > 0 && buf.height > 0) {
    const image = ctx.createImageData(w, hgt);
    const out = new Uint32Array(image.data.buffer);
    const n = rgba32.length;
    for (let i = 0; i < out.length; i++) {
      const p = buf.pixels[i];
      out[i] = p === transparentIndex ? 0 : rgba32[p % n];
    }
    ctx.putImageData(image, 0, 0);
  }
  const fit = Math.min(box / w, boxHeight / hgt);
  const scale = fit >= 1 ? Math.max(1, Math.min(maxScale, Math.floor(fit))) : fit;
  canvas.style.width = `${Math.max(1, Math.round(w * scale))}px`;
  canvas.style.height = `${Math.max(1, Math.round(hgt * scale))}px`;
  return canvas;
}

const FIT_ZOOMS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32];

/** Sets the largest standard zoom at which a width x height image fits the canvas viewport. */
export function fitZoom(canvas, width, height, max = 32) {
  const availW = canvas.clientWidth - 64, availH = canvas.clientHeight - 64;
  if (availW <= 0 || availH <= 0) return false;
  let best = 1;
  for (const z of FIT_ZOOMS) if (z <= max && width * z <= availW && height * z <= availH) best = z;
  canvas.zoom = best;
  return true;
}

/** Zoom out / label / zoom in / fit / grid buttons for a pixel canvas; keeps itself in sync. */
export function buildZoomControls(canvas, fit) {
  const label = h('span', { class: 'badge raster-zoom', title: 'Zoom' }, '');
  const mk = (iconPath, title, onclick) => h('button', { type: 'button', class: 'btn icon', title, 'aria-label': title, onclick }, pathIcon(iconPath));
  const grid = mk('M2.5 2.5h11v11h-11zM2.5 6.2h11M2.5 9.8h11M6.2 2.5v11M9.8 2.5v11', 'Pixel grid (g)', () => { canvas.showGrid = !canvas.showGrid; sync(); });
  const sync = () => {
    label.textContent = `${canvas.zoom}×`;
    grid.setAttribute('aria-pressed', String(canvas.showGrid));
  };
  canvas.addEventListener('zoom-change', sync);
  const group = h('span', { class: 'group' },
    mk('M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.5 10.5 14 14M5 7h4', 'Zoom out (-)', () => canvas.stepZoom(-1)),
    label,
    mk('M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.5 10.5 14 14M5 7h4M7 5v4', 'Zoom in (+)', () => canvas.stepZoom(1)),
    h('button', { type: 'button', class: 'btn', title: 'Zoom to fit', onclick: () => { fit(); sync(); } }, 'Fit'),
    grid);
  group.sync = sync;
  queueMicrotask(sync);
  return group;
}
