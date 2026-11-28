// GIF (87a / 89a) decoder in plain JS (no canvas; works in browsers and Node), plus a helper to insert a
// comment block into an encoded GIF. The encoder lives in resources/image-convert.js (encodeGif).
//
// decodeGIF returns every frame as it is stored (its own rectangle, palette indices, disposal method);
// compositeGIF plays the frames onto the logical screen the way a browser would, giving full-size frames.

const SIGNATURES = ['GIF87a', 'GIF89a'];

export function isGIF(bytes) {
  if (bytes.length < 6) return false;
  const sig = String.fromCharCode(...bytes.subarray(0, 6));
  return SIGNATURES.includes(sig);
}

function readColorTable(bytes, pos, size) {
  const colors = [];
  for (let i = 0; i < size; i++) colors.push([bytes[pos + i * 3], bytes[pos + i * 3 + 1], bytes[pos + i * 3 + 2]]);
  return colors;
}

/** Concatenates the data sub-blocks starting at `pos`; returns the data and the position after the terminator. */
function readSubBlocks(bytes, pos) {
  const parts = [];
  let total = 0;
  while (pos < bytes.length) {
    const n = bytes[pos++];
    if (n === 0) break;
    parts.push(bytes.subarray(pos, pos + n));
    total += Math.min(n, bytes.length - pos);
    pos += n;
  }
  const data = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { data.set(p, o); o += p.length; }
  return { data, end: pos };
}

/** GIF's variable-code-width LZW. Stops at the end code, at `pixelCount` pixels or when the data runs out. */
function lzwDecode(data, minCodeSize, pixelCount) {
  const out = new Uint8Array(pixelCount);
  if (minCodeSize < 2 || minCodeSize > 11) throw new Error(`Corrupt GIF: LZW minimum code size ${minCodeSize}`);
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  for (let i = 0; i < clear; i++) suffix[i] = i;
  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let available = clear + 2;
  let oldCode = -1;
  let first = 0;
  let datum = 0, bits = 0, pos = 0, op = 0;
  while (op < pixelCount) {
    while (bits < codeSize) {
      if (pos >= data.length) return out; // truncated: leave the rest as index 0
      datum |= data[pos++] << bits;
      bits += 8;
    }
    let code = datum & codeMask;
    datum >>>= codeSize;
    bits -= codeSize;
    if (code === clear) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      available = clear + 2;
      oldCode = -1;
      continue;
    }
    if (code === eoi) break;
    if (oldCode === -1) {
      if (code >= clear) throw new Error('Corrupt GIF: bad first LZW code');
      out[op++] = code;
      oldCode = first = code;
      continue;
    }
    const inCode = code;
    let sp = 0;
    if (code >= available) { // the KwKwK case
      stack[sp++] = first;
      code = oldCode;
    }
    while (code >= clear) {
      stack[sp++] = suffix[code];
      code = prefix[code];
    }
    first = suffix[code];
    stack[sp++] = first;
    if (available < 4096) {
      prefix[available] = oldCode;
      suffix[available] = first;
      available++;
      if ((available & codeMask) === 0 && available < 4096) {
        codeSize++;
        codeMask += available;
      }
    }
    oldCode = inCode;
    while (sp > 0 && op < pixelCount) out[op++] = stack[--sp];
  }
  return out;
}

function deinterlace(pixels, width, height) {
  const out = new Uint8Array(pixels.length);
  let row = 0;
  for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
    for (let y = start; y < height; y += step) {
      out.set(pixels.subarray(row * width, row * width + width), y * width);
      row++;
    }
  }
  return out;
}

/**
 * Decodes a GIF.
 * @param {Uint8Array} bytes
 * @returns {{width:number, height:number, globalPalette: Array<[number,number,number]>|null, backgroundIndex:number,
 *   loopCount: number|undefined, comments: string[],
 *   frames: Array<{x:number, y:number, width:number, height:number, indices:Uint8Array,
 *     palette: Array<[number,number,number]>, localPalette:boolean, transparentIndex:number, delayMs:number, disposal:number}>}}
 *   `palette` is the colour table that applies to the frame (its local one or the global one); `transparentIndex`
 *   is -1 when the frame has none. Comments are Latin-1 strings.
 */
export function decodeGIF(bytes) {
  if (!isGIF(bytes)) throw new Error('Not a GIF file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  const flags = bytes[10];
  const backgroundIndex = bytes[11];
  let pos = 13;
  let globalPalette = null;
  if (flags & 0x80) {
    const size = 2 << (flags & 7);
    globalPalette = readColorTable(bytes, pos, size);
    pos += size * 3;
  }
  const frames = [];
  const comments = [];
  let loopCount;
  let gce = null;
  while (pos < bytes.length) {
    const block = bytes[pos++];
    if (block === 0x3b) break; // trailer
    if (block === 0x21) {
      const label = bytes[pos++];
      if (label === 0xf9) {
        const { data, end } = readSubBlocks(bytes, pos);
        pos = end;
        gce = {
          disposal: (data[0] >> 2) & 7,
          hasTransparency: (data[0] & 1) !== 0,
          delayMs: (data[1] | (data[2] << 8)) * 10,
          transparentIndex: data[3],
        };
      } else if (label === 0xfe) {
        const { data, end } = readSubBlocks(bytes, pos);
        pos = end;
        let s = '';
        for (let i = 0; i < data.length; i++) s += String.fromCharCode(data[i]);
        comments.push(s);
      } else if (label === 0xff) {
        const { data, end } = readSubBlocks(bytes, pos);
        pos = end;
        // The application identifier is the first sub-block; NETSCAPE2.0 / ANIMEXTS1.0 loop counts follow.
        const id = String.fromCharCode(...data.subarray(0, 11));
        if ((id === 'NETSCAPE2.0' || id === 'ANIMEXTS1.0') && data[11] === 1) loopCount = data[12] | (data[13] << 8);
      } else {
        pos = readSubBlocks(bytes, pos).end;
      }
      continue;
    }
    if (block === 0x2c) {
      const x = view.getUint16(pos, true);
      const y = view.getUint16(pos + 2, true);
      const w = view.getUint16(pos + 4, true);
      const h = view.getUint16(pos + 6, true);
      const f = bytes[pos + 8];
      pos += 9;
      let palette = globalPalette;
      const localPalette = (f & 0x80) !== 0;
      if (localPalette) {
        const size = 2 << (f & 7);
        palette = readColorTable(bytes, pos, size);
        pos += size * 3;
      }
      const minCodeSize = bytes[pos++];
      const { data, end } = readSubBlocks(bytes, pos);
      pos = end;
      let indices = lzwDecode(data, minCodeSize, w * h);
      if (f & 0x40) indices = deinterlace(indices, w, h);
      frames.push({
        x, y, width: w, height: h, indices,
        palette: palette ?? Array.from({ length: 256 }, (_, i) => [i, i, i]),
        localPalette,
        transparentIndex: gce?.hasTransparency ? gce.transparentIndex : -1,
        delayMs: gce?.delayMs ?? 0,
        disposal: gce?.disposal ?? 0,
      });
      gce = null;
      continue;
    }
    throw new Error(`Corrupt GIF: unexpected block 0x${block.toString(16)} at offset ${pos - 1}`);
  }
  if (!frames.length) throw new Error('The GIF has no images');
  return { width, height, globalPalette, backgroundIndex, loopCount, comments, frames };
}

/**
 * Plays the frames of a decoded GIF onto its logical screen (honouring frame position, transparency and
 * the disposal methods) and returns one full-size image per frame.
 * @param {ReturnType<typeof decodeGIF>} gif
 * @returns {Array<{width:number, height:number, data:Uint8ClampedArray, indices?:Uint8Array, delayMs:number}>}
 *   `data` is RGBA (areas nothing has been drawn on are transparent). `indices` is given when every frame
 *   uses the global colour table: palette indices of the same composition, with undrawn areas set to the
 *   first frame's transparent index (or the background index).
 */
export function compositeGIF(gif) {
  const { width, height } = gif;
  const shared = gif.frames.every((f) => !f.localPalette);
  const blank = gif.frames[0].transparentIndex >= 0 ? gif.frames[0].transparentIndex : gif.backgroundIndex;
  let rgba = new Uint8ClampedArray(width * height * 4);
  let idx = shared ? new Uint8Array(width * height).fill(blank) : null;
  const out = [];
  for (const f of gif.frames) {
    const saved = f.disposal === 3 ? { rgba: rgba.slice(), idx: idx?.slice() } : null;
    for (let y = 0; y < f.height; y++) {
      const sy = f.y + y;
      if (sy >= height) break;
      for (let x = 0; x < f.width; x++) {
        const sx = f.x + x;
        if (sx >= width) break;
        const v = f.indices[y * f.width + x];
        if (v === f.transparentIndex) continue;
        const c = f.palette[v] ?? [0, 0, 0];
        const o = (sy * width + sx) * 4;
        rgba[o] = c[0]; rgba[o + 1] = c[1]; rgba[o + 2] = c[2]; rgba[o + 3] = 255;
        if (idx) idx[sy * width + sx] = v;
      }
    }
    out.push({ width, height, data: rgba.slice(), ...(idx ? { indices: idx.slice() } : {}), delayMs: f.delayMs });
    if (f.disposal === 2) {
      for (let y = f.y; y < Math.min(height, f.y + f.height); y++) {
        for (let x = f.x; x < Math.min(width, f.x + f.width); x++) {
          rgba.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 4);
          if (idx) idx[y * width + x] = blank;
        }
      }
    } else if (saved) {
      rgba = saved.rgba;
      idx = saved.idx ?? null;
    }
  }
  return out;
}

/**
 * Inserts a comment extension right after the header (and global colour table) of an encoded GIF.
 * @param {Uint8Array} bytes a GIF
 * @param {string} text Latin-1 text
 * @returns {Uint8Array}
 */
export function addGIFComment(bytes, text) {
  if (!isGIF(bytes)) throw new Error('Not a GIF file');
  const flags = bytes[10];
  const at = 13 + (flags & 0x80 ? (2 << (flags & 7)) * 3 : 0);
  const block = [0x21, 0xfe];
  for (let i = 0; i < text.length; i += 255) {
    const part = text.slice(i, i + 255);
    block.push(part.length);
    for (let k = 0; k < part.length; k++) block.push(part.charCodeAt(k) & 0xff);
  }
  block.push(0);
  const out = new Uint8Array(bytes.length + block.length);
  out.set(bytes.subarray(0, at), 0);
  out.set(block, at);
  out.set(bytes.subarray(at), at + block.length);
  return out;
}
