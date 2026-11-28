// Zoomable display surface for palette-indexed images, shared by the view, font, cursor and pic editors.
// It only displays and reports pointer positions in image pixels; tools live in the host editor.
//
//   canvas.setImage(pixels, width, height, rgba32, transparentIndex)
//   canvas.zoom = 8; canvas.showGrid = true; canvas.pixelAspect = 1.2;
//   canvas.setSelection({ x, y, width, height } | null); canvas.setMarkers([{ x, y, kind }]);
//   events: px-down / px-move / px-up / px-hover / px-leave  (detail: { x, y, inside, buttons, button, shiftKey, altKey, metaKey, ctrlKey })
//           zoom-change (detail: { zoom })

import { h } from '../app/dom.js';

const ZOOM_LEVELS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 48];

export class PixelCanvas extends HTMLElement {
  constructor() {
    super();
    this._zoom = 4;
    this._aspect = 1;
    this._grid = true;
    this.width = 1;
    this.height = 1;
    this._built = false;
  }

  connectedCallback() {
    if (this._built) return;
    this._built = true;
    this.classList.add('pixel-canvas');
    this.canvas = h('canvas', { class: 'pixel pc-image', width: 1, height: 1 });
    /** A second canvas of the same pixel size for the host to draw tool previews / overlays on. */
    this.overlay = h('canvas', { class: 'pixel pc-overlay', width: 1, height: 1 });
    this.gridEl = h('div', { class: 'pc-grid' });
    this.selectionEl = h('div', { class: 'pc-selection', hidden: true });
    this.markerLayer = h('div', { class: 'pc-markers' });
    this.stage = h('div', { class: 'pc-stage checker' }, this.canvas, this.overlay, this.gridEl, this.selectionEl, this.markerLayer);
    this.append(h('div', { class: 'pc-pad' }, this.stage));
    this.tabIndex = 0;

    this.stage.addEventListener('pointerdown', (e) => {
      if (e.button > 2) return;
      this.focus({ preventScroll: true });
      this.stage.setPointerCapture(e.pointerId);
      this._down = true;
      this.emit('px-down', e);
      e.preventDefault();
    });
    this.stage.addEventListener('pointermove', (e) => this.emit(this._down ? 'px-move' : 'px-hover', e));
    const up = (e) => {
      if (!this._down) return;
      this._down = false;
      this.emit('px-up', e);
    };
    this.stage.addEventListener('pointerup', up);
    this.stage.addEventListener('pointercancel', up);
    this.stage.addEventListener('pointerleave', () => { if (!this._down) this.dispatchEvent(new CustomEvent('px-leave')); });
    this.stage.addEventListener('contextmenu', (e) => e.preventDefault());
    this.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      this.stepZoom(e.deltaY < 0 ? 1 : -1, e);
    }, { passive: false });
    this.layout();
  }

  emit(type, e) {
    const rect = this.stage.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / (rect.width / this.width);
    const fy = (e.clientY - rect.top) / (rect.height / this.height);
    const x = Math.floor(fx);
    const y = Math.floor(fy);
    this.dispatchEvent(new CustomEvent(type, {
      detail: {
        x, y, fx, fy,
        inside: x >= 0 && y >= 0 && x < this.width && y < this.height,
        button: e.button,
        buttons: e.buttons,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
      },
    }));
  }

  /** Draws an indexed image. `rgba32` is a Uint32Array (0xAABBGGRR). */
  setImage(pixels, width, height, rgba32, transparentIndex = -1) {
    const resized = width !== this.width || height !== this.height;
    this.width = width;
    this.height = height;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.overlay.width = width;
      this.overlay.height = height;
    }
    const ctx = this.canvas.getContext('2d');
    const image = ctx.createImageData(width, height);
    const out = new Uint32Array(image.data.buffer);
    for (let i = 0; i < out.length; i++) {
      const p = pixels[i];
      out[i] = p === transparentIndex ? 0 : rgba32[p];
    }
    ctx.putImageData(image, 0, 0);
    if (resized) this.layout();
  }

  /** Draws ready-made RGBA pixels (Uint32Array of 0xAABBGGRR). */
  setImageRGBA(rgba, width, height) {
    const resized = width !== this.width || height !== this.height;
    this.width = width;
    this.height = height;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.overlay.width = width;
      this.overlay.height = height;
    }
    const ctx = this.canvas.getContext('2d');
    const image = ctx.createImageData(width, height);
    new Uint32Array(image.data.buffer).set(rgba);
    ctx.putImageData(image, 0, 0);
    if (resized) this.layout();
  }

  clearOverlay() {
    this.overlay.getContext('2d').clearRect(0, 0, this.overlay.width, this.overlay.height);
  }

  get zoom() { return this._zoom; }
  set zoom(value) {
    const z = Math.max(1, Math.min(64, value));
    if (z === this._zoom) return;
    this._zoom = z;
    this.layout();
    this.dispatchEvent(new CustomEvent('zoom-change', { detail: { zoom: z } }));
  }

  get pixelAspect() { return this._aspect; }
  set pixelAspect(value) { this._aspect = value; this.layout(); }

  get showGrid() { return this._grid; }
  set showGrid(value) { this._grid = Boolean(value); this.layout(); }

  stepZoom(direction, anchorEvent) {
    const i = ZOOM_LEVELS.findIndex((z) => z >= this._zoom);
    const next = ZOOM_LEVELS[Math.max(0, Math.min(ZOOM_LEVELS.length - 1, (i < 0 ? ZOOM_LEVELS.length - 1 : i) + direction))];
    if (next === this._zoom) return;
    // Keep the pixel under the pointer stationary while zooming.
    let anchor = null;
    if (anchorEvent) {
      const rect = this.stage.getBoundingClientRect();
      anchor = { fx: (anchorEvent.clientX - rect.left) / rect.width, fy: (anchorEvent.clientY - rect.top) / rect.height, cx: anchorEvent.clientX, cy: anchorEvent.clientY };
    }
    this.zoom = next;
    if (anchor) {
      const rect = this.stage.getBoundingClientRect();
      this.scrollLeft += rect.left + anchor.fx * rect.width - anchor.cx;
      this.scrollTop += rect.top + anchor.fy * rect.height - anchor.cy;
    }
  }

  /** Picks the largest zoom level at which the whole image fits in the visible area. */
  zoomToFit() {
    const availW = this.clientWidth - 48;
    const availH = this.clientHeight - 48;
    let best = 1;
    for (const z of ZOOM_LEVELS) if (this.width * z <= availW && this.height * z * this._aspect <= availH) best = z;
    this.zoom = best;
  }

  layout() {
    if (!this._built) return;
    const w = this.width * this._zoom;
    const hgt = Math.round(this.height * this._zoom * this._aspect);
    this.stage.style.width = `${w}px`;
    this.stage.style.height = `${hgt}px`;
    const showGrid = this._grid && this._zoom >= 6;
    this.gridEl.hidden = !showGrid;
    if (showGrid) this.gridEl.style.backgroundSize = `${this._zoom}px ${this._zoom * this._aspect}px`;
    this.positionSelection();
    this.positionMarkers();
  }

  /** @param {{x:number,y:number,width:number,height:number}|null} rect in image pixels */
  setSelection(rect) {
    this._selection = rect;
    this.positionSelection();
  }

  positionSelection() {
    const r = this._selection;
    this.selectionEl.hidden = !r;
    if (!r) return;
    const zy = this._zoom * this._aspect;
    Object.assign(this.selectionEl.style, {
      left: `${r.x * this._zoom}px`,
      top: `${r.y * zy}px`,
      width: `${r.width * this._zoom}px`,
      height: `${r.height * zy}px`,
    });
  }

  /** Point markers drawn over the image (e.g. a view cel's origin, a cursor hot spot). @param {Array<{x:number,y:number,kind?:string,title?:string}>} markers */
  setMarkers(markers) {
    this._markers = markers ?? [];
    this.positionMarkers();
  }

  positionMarkers() {
    if (!this.markerLayer) return;
    const zy = this._zoom * this._aspect;
    this.markerLayer.replaceChildren(...(this._markers ?? []).map((m) => h('div', {
      class: `pc-marker ${m.kind ?? ''}`,
      title: m.title,
      style: { left: `${(m.x + 0.5) * this._zoom}px`, top: `${(m.y + 0.5) * zy}px` },
    })));
  }
}

customElements.define('sc-pixel-canvas', PixelCanvas);
