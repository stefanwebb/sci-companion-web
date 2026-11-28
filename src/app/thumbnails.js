// Thumbnail renderers for the game explorer. Each resource type registers a function that
// draws a preview of a resource into a canvas; rendering is scheduled lazily as cards scroll into view
// and cached per resource payload.

/** @type {Map<number, (game: object, blob: object, canvas: HTMLCanvasElement) => void>} */
const renderers = new Map();

/** blob.raw (replaced whenever the resource changes) -> rendered canvas */
const cache = new WeakMap();

export function registerThumbnail(type, render) {
  renderers.set(type, render);
}

export function hasThumbnail(type) {
  return renderers.has(type);
}

// Decoding (pics especially) is CPU heavy: draw a few per frame so scrolling stays smooth.
const queue = [];
let scheduled = false;

/** Small sprites are shown at an integer multiple of their size (up to 4x) so they're legible but still crisp. */
function fit(canvas) {
  const scale = Math.max(1, Math.min(4, Math.floor(104 / Math.max(canvas.width, canvas.height))));
  canvas.style.width = `${canvas.width * scale}px`;
  canvas.classList.add('thumb-ready');
}

function copyTo(canvas, source) {
  canvas.width = source.width;
  canvas.height = source.height;
  canvas.getContext('2d').drawImage(source, 0, 0);
  fit(canvas);
}

function pump() {
  scheduled = false;
  const start = performance.now();
  while (queue.length && performance.now() - start < 12) {
    const job = queue.shift();
    if (!job.canvas.isConnected) continue;
    try {
      renderers.get(job.blob.type)(job.game, job.blob, job.canvas);
      const copy = document.createElement('canvas');
      copyTo(copy, job.canvas);
      cache.set(job.blob.raw, copy);
      fit(job.canvas);
    } catch {
      job.canvas.classList.add('thumb-error');
    }
  }
  if (queue.length) schedule();
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(pump);
}

/** Draws a thumbnail (from cache when possible, otherwise queued). */
export function requestThumbnail(game, blob, canvas) {
  if (!renderers.has(blob.type)) return false;
  const cached = cache.get(blob.raw);
  if (cached) copyTo(canvas, cached);
  else {
    queue.push({ game, blob, canvas });
    schedule();
  }
  return true;
}

/** Writes 0xAABBGGRR pixels into a canvas. */
export function putRGBA32(canvas, rgba, width, height) {
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(width, height);
  new Uint32Array(image.data.buffer).set(rgba);
  ctx.putImageData(image, 0, 0);
}
