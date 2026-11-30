// Tiny DOM helpers shared by the components (no framework).

/**
 * Hyperscript-style element factory.
 *   h('button', { class: 'btn', onclick: fn, title: 'Save' }, icon('save'), 'Save')
 * Props starting with "on" are listeners; known DOM properties are assigned, everything else is an attribute.
 */
/**
 * The URL of a file of the app itself, such as `/help/`. The site may be served from a sub-path (Greenwood's
 * `basePath`, e.g. `/sci-companion-web` on GitHub Pages), which Greenwood exposes as `__GWD_BASE_PATH__`.
 * @param {string} path a root-relative path starting with `/`
 * @returns {string}
 */
export function appUrl(path) {
  return `${globalThis.__GWD_BASE_PATH__ ?? ''}${path}`;
}

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key in el && !['list', 'form', 'popover', 'role'].includes(key) && !key.startsWith('aria')) el[key] = value;
      else el.setAttribute(key, value === true ? '' : value);
    }
  }
  append(el, children);
  return el;
}

export function append(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(parent, child);
    else parent.append(child);
  }
  return parent;
}

export function clear(el) {
  el.replaceChildren();
  return el;
}

/** Replaces an element's children; like h(), skips null/false and flattens arrays. */
export function fill(el, ...children) {
  el.replaceChildren();
  return append(el, children);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// 16x16 stroke icons (hand-drawn paths; currentColor).
const ICONS = {
  folder: 'M1.5 4.5v8h13v-7h-6l-1.5-2h-4z',
  zip: 'M3.5 1.5h9v13h-9zM8 1.5v2M8 5v2M8 8.5v2',
  plus: 'M8 3v10M3 8h10',
  save: 'M2.5 2.5h9l2 2v9h-11zM5 2.5v4h5v-4M5 13.5v-4h6v4',
  download: 'M8 2v8M4.5 7l3.5 3.5L11.5 7M2.5 13.5h11',
  upload: 'M8 11V3M4.5 6.5 8 3l3.5 3.5M2.5 13.5h11',
  close: 'M4 4l8 8M12 4l-8 8',
  trash: 'M3 4.5h10M6 4.5v-2h4v2M4.5 4.5l.5 9h6l.5-9M6.5 7v4M9.5 7v4',
  undo: 'M5.5 3 2.5 6l3 3M2.5 6h7a4 4 0 0 1 0 8H6',
  redo: 'M10.5 3l3 3-3 3M13.5 6h-7a4 4 0 0 0 0 8H10',
  play: 'M4.5 3v10l8-5z',
  pause: 'M5 3v10M11 3v10',
  stop: 'M4 4h8v8H4z',
  prev: 'M10.5 3.5 6 8l4.5 4.5',
  next: 'M5.5 3.5 10 8l-4.5 4.5',
  up: 'M3.5 10.5 8 6l4.5 4.5',
  down: 'M3.5 5.5 8 10l4.5-4.5',
  menu: 'M2.5 4h11M2.5 8h11M2.5 12h11',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.5 10.5l3.5 3.5',
  pencil: 'M2.5 13.5l1-3.5 7-7 2.5 2.5-7 7zM9 4.5 11.5 7',
  line: 'M3 13 13 3',
  rect: 'M2.5 3.5h11v9h-11z',
  rectFill: 'M2.5 3.5h11v9h-11zM4.5 5.5h7v5h-7zM5.5 6.5h5v3h-5z',
  ellipse: 'M8 3c3.3 0 5.5 2.2 5.5 5s-2.2 5-5.5 5-5.5-2.2-5.5-5S4.700 3 8 3z',
  fill: 'M3 9l5-5 5 5-5 4.500zM8 4V1.500M13.500 11.500c0 1-.5 2-1 2s-1-1-1-2 1-2 1-2 1 1 1 2z',
  eyedropper: 'M10 3l3 3-1.500 1.500-3-3zM9 5 3 11l-.5 2.500L5 13l6-6',
  select: 'M2.500 2.500h3M8 2.500h3M13.500 2.500v3M13.500 8v3M13.500 13.500h-3M8 13.500H5M2.500 13.500v-3M2.500 8V5',
  eraser: 'M6 13.500 2.500 10l6.500-6.500 4.500 4.500-5.500 5.500zM6 6.500l4.500 4.500M6 13.500h7.500',
  move: 'M8 1.500v13M1.500 8h13M8 1.500 6 3.500M8 1.500l2 2M8 14.500l-2-2M8 14.500l2-2M1.500 8l2-2M1.500 8l2 2M14.500 8l-2-2M14.500 8l-2 2',
  zoomIn: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.500 10.500 14 14M5 7h4M7 5v4',
  zoomOut: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.500 10.500 14 14M5 7h4',
  grid: 'M2.500 2.500h11v11h-11zM2.500 6.200h11M2.500 9.800h11M6.200 2.500v11M9.800 2.500v11',
  flipH: 'M8 1.500v13M6 4 2.500 8 6 12zM10 4l3.500 4L10 12z',
  flipV: 'M1.500 8h13M4 6l4-3.500L12 6zM4 10l4 3.500L12 10z',
  copy: 'M5.500 5.500h8v8h-8zM2.500 10.500v-8h8',
  paste: 'M5 3.500H3.500v10h9v-10H11M5.500 2.500h5v2h-5z',
  sun: 'M8 5.500a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5zM8 1.500v1.500M8 13v1.500M1.500 8H3M13 8h1.500M3.400 3.400l1.100 1.100M11.500 11.500l1.100 1.100M3.400 12.600l1.100-1.100M11.500 4.500l1.100-1.100',
  moon: 'M13 9.500A5.500 5.500 0 0 1 6.500 3a5.500 5.500 0 1 0 6.500 6.500z',
  info: 'M8 14.500a6.500 6.500 0 1 0 0-13 6.500 6.500 0 0 0 0 13zM8 7.500v3.500M8 5h.01',
  warning: 'M8 2 1.500 13.500h13zM8 6.500v3.500M8 11.800h.01',
  check: 'M3 8.500 6.500 12 13 4.500',
  code: 'M5.500 4 1.500 8l4 4M10.500 4l4 4-4 4',
  build: 'M9.500 2.500a3.500 3.500 0 0 0-3.300 4.700L2 11.400V14h2.600l4.200-4.200A3.500 3.500 0 0 0 13.500 6.500L11.500 8.500 9.500 8l-.5-2 2-2a3.500 3.500 0 0 0-1.500-.500z',
  image: 'M2.500 3.500h11v9h-11zM2.500 10.500 6 7l3 3 2-2 2.500 2.500M10.500 6h.01',
  music: 'M6 12.500V3.500l7-1.500v9M6 12.500a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM13 11a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
  text: 'M3 3.500h10M8 3.500v9.500M6 13h4',
  book: 'M2.500 3h4.500a1.500 1.500 0 0 1 1.500 1.500V13.500a1.500 1.500 0 0 0-1.500-1.500H2.500zM14 3H9.500A1.500 1.500 0 0 0 8 4.500V13.500a1.500 1.500 0 0 1 1.500-1.500H14z',
  palette: 'M8 1.500a6.500 6.500 0 1 0 0 13c1 0 1.500-.700 1.500-1.500 0-1.300 1-1.500 2-1.500h1A2.500 2.500 0 0 0 15 9c0-4-3-7.500-7-7.500zM4.500 8h.01M6 5h.01M9.500 4.500h.01M12 7h.01',
  cursor: 'M3.500 2v11l3-3 2 4.500 1.800-.800-2-4.400h4.200z',
  font: 'M3 13 7 3h2l4 10M5 9.500h6',
  chat: 'M2.500 3.500h11v7h-6L4.500 13.500v-3h-2z',
  speaker: 'M2.500 6v4h2.500l3.500 3V3L5 6zM11 5.500a3.500 3.500 0 0 1 0 5M12.800 3.500a6 6 0 0 1 0 9',
  file: 'M3.500 1.500h6l3 3v10h-9zM9.500 1.500v3h3',
  box: 'M2 5l6-3 6 3v6l-6 3-6-3zM2 5l6 3 6-3M8 8v6',
  link: 'M6.500 9.500a3 3 0 0 0 4.200 0l2.300-2.300a3 3 0 0 0-4.200-4.200L7.500 4.300M9.500 6.500a3 3 0 0 0-4.200 0L3 8.800A3 3 0 0 0 7.200 13l1.300-1.300',
  layers: 'M8 2 1.500 5.500 8 9l6.500-3.500zM1.500 8.500 8 12l6.500-3.500M1.500 11.500 8 15l6.500-3.500',
  refresh: 'M13.500 8A5.500 5.500 0 1 1 11.900 4.100M13.500 2v3h-3',
  help: 'M8 14.500a6.500 6.500 0 1 0 0-13 6.500 6.500 0 0 0 0 13zM6 6.200a2 2 0 1 1 3 1.700c-.700.400-1 .800-1 1.600M8 11.800h.01',
  rotate: 'M13.500 8A5.500 5.500 0 1 1 8 2.500h3M9 .500l2 2-2 2',
  mirror: 'M8 1.500v13M6 4.500 2.500 11.500H6zM10 4.500l3.500 7H10z',
  eye: 'M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  polygon: 'M3 12.500 2 5.500l6-3.500 6 4-2 7.500zM3 12.500h.01M2 5.500h.01M8 2h.01M14 6h.01M12 13.500h.01',
  // Game player and debugger.
  expand: 'M2.500 6V2.500H6M10 2.500h3.500V6M13.500 10v3.500H10M6 13.500H2.500V10',
  collapse: 'M6 2.500V6H2.500M13.500 6H10V2.500M10 13.500V10h3.500M2.500 10H6v3.500',
  settings: 'M2.500 4.500h6M11.500 4.500h2M2.500 11.500h2M7.500 11.500h6M10 3v3M6 10v3',
  speakerOff: 'M2.500 6v4h2.500l3.500 3V3L5 6zM11 6l3.500 4M14.500 6 11 10',
  bug: 'M8 5.500a3 3 0 0 1 3 3v2a3 3 0 0 1-6 0v-2a3 3 0 0 1 3-3zM6 5.500a2 2 0 0 1 4 0M5 8.500H2.500M13.500 8.500H11M5.200 11 3 12.500M10.800 11l2.200 1.500M5.500 6.500 3.500 4.500M10.500 6.500l2-2M8 8v5.500',
  stepOver: 'M2.500 9a5.500 5.500 0 0 1 10.500-2.500M13.500 3v3.500H10M8 12.500h.01',
  stepInto: 'M8 2v7M5 6l3 3 3-3M8 13h.01',
  stepOut: 'M8 9.500v-7M5 5.500l3-3 3 3M8 13h.01',
  camera: 'M2 5h2.500l1-1.500h5l1 1.500H14v8H2zM8 11a2.200 2.200 0 1 0 0-4.400 2.200 2.200 0 0 0 0 4.400z',
  dock: 'M2.500 3.500h11v9h-11zM9.500 3.500v9',
};

/** @param {keyof typeof ICONS} name */
export function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.3');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICONS[name] ?? ICONS.file);
  svg.append(path);
  return svg;
}

export function button(label, { iconName, title, onclick, variant = '', disabled = false, pressed } = {}) {
  return h('button', {
    type: 'button',
    class: `btn ${variant}${iconName && !label ? ' icon' : ''}`,
    title: title ?? (label ? undefined : ''),
    'aria-label': label ? undefined : title,
    'aria-pressed': pressed === undefined ? undefined : String(pressed),
    disabled,
    onclick,
  }, iconName && icon(iconName), label);
}

/** Saves bytes (or a Blob) to the user's downloads. */
export function downloadFile(name, data, mime = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Opens the native file picker. Resolves to an array of File (empty if cancelled). */
export function pickFiles({ accept = '', multiple = false, directory = false } = {}) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple, style: { display: 'none' } });
    if (directory) input.webkitdirectory = true;
    input.addEventListener('change', () => { resolve([...input.files]); input.remove(); });
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

export function debounce(fn, ms) {
  let timer = 0;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  wrapped.flush = (...args) => { clearTimeout(timer); fn(...args); };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? '');

/** True when the platform's "command" modifier (Cmd on macOS, Ctrl elsewhere) is held. */
export function cmdKey(event) {
  return isMac ? event.metaKey : event.ctrlKey;
}

export function shortcutLabel(key) {
  return `${isMac ? '⌘' : 'Ctrl+'}${key}`;
}

/** Draws palette-indexed pixels into a canvas at 1:1. `rgba32` is a Uint32Array of 0xAABBGGRR. */
export function blitIndexed(canvas, pixels, width, height, rgba32, transparentIndex = -1) {
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(width, height);
  const out = new Uint32Array(image.data.buffer);
  for (let i = 0; i < out.length; i++) {
    const p = pixels[i];
    out[i] = p === transparentIndex ? 0 : rgba32[p];
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}
