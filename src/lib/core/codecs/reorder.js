// Post-processing for SCI1 compression methods 3 and 4: after LZW1, VGA views and pics are stored in a
// "split" layout (headers / RLE control bytes / literal pixels in separate runs) that has to be woven back
// into the normal resource layout. Ported from SCICompanion's Util/CodecAlt.cpp (FreeSCI / ScummVM).

const VIEW_HEADER_COLORS_8BIT = 0x80;
const PIC_OP_OPX = 0xfe;
const PIC_OPXSC1_DRAW_BITMAP = 1;
const PIC_OPXSC1_SET_PALETTE = 2;
const PAL_SIZE = 1284;
const EXTRA_MAGIC_SIZE = 15;

function fail(what) {
  throw new Error(`${what}: data is corrupt (ran outside the resource)`);
}

function copy(what, src, srcPos, dest, destPos, n) {
  if (n < 0 || srcPos < 0 || destPos < 0 || srcPos + n > src.length || destPos + n > dest.length) fail(what);
  dest.set(src.subarray(srcPos, srcPos + n), destPos);
}

const u16 = (b, p) => b[p] | (b[p + 1] << 8);
function putU16(what, b, p, v) {
  if (p < 0 || p + 2 > b.length) fail(what);
  b[p] = v & 0xff;
  b[p + 1] = (v >> 8) & 0xff;
}

/**
 * Interleaves RLE control bytes (at `rle`) and literal pixels (at `pix`) into `size` bytes at `out`.
 * @returns {[number, number]} the advanced [rle, pix] positions
 */
function decodeRLE(what, src, rle, pix, dest, out, size) {
  let pos = 0;
  while (pos < size) {
    if (rle >= src.length || out >= dest.length) fail(what);
    const next = src[rle++];
    dest[out++] = next;
    pos++;
    switch (next & 0xc0) {
      case 0x40:
      case 0x00:
        copy(what, src, pix, dest, out, next);
        pix += next;
        out += next;
        pos += next;
        break;
      case 0xc0:
        break;
      case 0x80:
        if (pix >= src.length || out >= dest.length) fail(what);
        dest[out++] = src[pix++];
        pos++;
        break;
    }
  }
  return [rle, pix];
}

/** As decodeRLE, but only measures how many control bytes describe `size` bytes of cel data. */
function getRLESize(what, src, rle, size) {
  let pos = 0;
  let count = 0;
  while (pos < size) {
    if (rle >= src.length) fail(what);
    const next = src[rle++];
    pos++;
    count++;
    switch (next & 0xc0) {
      case 0x40:
      case 0x00:
        pos += next;
        break;
      case 0xc0:
        break;
      case 0x80:
        pos++;
        break;
    }
  }
  return count;
}

/**
 * @param {Uint8Array} src LZW1 output
 * @param {number} size size of the final view resource
 * @returns {Uint8Array}
 */
export function reorderView(src, size) {
  const what = 'View reorder';
  const dest = new Uint8Array(size);
  if (src.length < 12) fail(what);
  const celLengths = u16(src, 0) + 2;
  let seeker = 2;
  const loopHeaders = src[seeker++];
  const loopsPresent = src[seeker++];
  const loopMask = u16(src, seeker); seeker += 2;
  const unknown = u16(src, seeker); seeker += 2;
  const palOffset = u16(src, seeker); seeker += 2;
  const celTotal = u16(src, seeker); seeker += 2;
  if (celLengths + 2 * celTotal > src.length) fail(what);

  const ccLengths = new Array(celTotal);
  const ccPos = new Array(celTotal).fill(-1);
  for (let c = 0; c < celTotal; c++) ccLengths[c] = u16(src, celLengths + 2 * c);

  let writer = 0;
  if (size < 8 + 2 * loopHeaders) fail(what);
  dest[writer++] = loopHeaders;
  dest[writer++] = VIEW_HEADER_COLORS_8BIT;
  putU16(what, dest, writer, loopMask); writer += 2;
  putU16(what, dest, writer, unknown); writer += 2;
  putU16(what, dest, writer, palOffset); writer += 2;

  let loopPtr = writer;
  writer += 2 * loopHeaders; // room for the loop offset table

  const celCounts = seeker;
  seeker += loopsPresent;
  if (seeker > src.length) fail(what);

  let bit = 1;
  let celIndex = 0;
  let w = 0;
  let lastLoop = -1;
  for (let l = 0; l < loopHeaders; l++) {
    if (loopMask & bit) { // the loop is not present: it mirrors the previous one
      if (lastLoop === -1) lastLoop = 0;
      putU16(what, dest, loopPtr, lastLoop);
      loopPtr += 2;
    } else {
      if (w >= loopsPresent) fail(what);
      const count = src[celCounts + w];
      if (celIndex + count > celTotal) fail(what);
      lastLoop = writer;
      putU16(what, dest, loopPtr, lastLoop);
      loopPtr += 2;
      putU16(what, dest, writer, count); writer += 2;
      putU16(what, dest, writer, 0); writer += 2;

      // the cel offset table
      let celPtr = writer + 2 * count;
      for (let c = 0; c < count; c++) {
        putU16(what, dest, writer, celPtr); writer += 2;
        ccPos[celIndex + c] = celPtr;
        celPtr += 8 + ccLengths[celIndex + c];
      }
      // the cel headers (the 7th byte is zero-extended to a word), leaving room for each cel's data
      for (let c = 0; c < count; c++) {
        copy(what, src, seeker, dest, writer, 6);
        seeker += 6;
        writer += 6;
        if (seeker >= src.length) fail(what);
        putU16(what, dest, writer, src[seeker++]); writer += 2;
        writer += ccLengths[celIndex + c];
      }
      celIndex += count;
      w++;
    }
    bit <<= 1;
  }
  if (celIndex < celTotal) throw new Error(`View reorder: too few cel headers (${celIndex} of ${celTotal}); data is corrupt`);

  // The RLE control bytes of every cel come first, then all the literal pixel data.
  let rle = celLengths + 2 * celTotal;
  let pix = rle;
  for (let c = 0; c < celTotal; c++) pix += getRLESize(what, src, pix, ccLengths[c]);
  for (let c = 0; c < celTotal; c++) {
    [rle, pix] = decodeRLE(what, src, rle, pix, dest, ccPos[c] + 8, ccLengths[c]);
  }

  if (palOffset) {
    if (writer + 3 + 256 > size) fail(what);
    dest[writer++] = 0x50; // 'P'
    dest[writer++] = 0x41; // 'A'
    dest[writer++] = 0x4c; // 'L'
    for (let c = 0; c < 256; c++) dest[writer++] = c;
    seeker -= 4; // "The missing four. Don't ask why."
    copy(what, src, seeker, dest, writer, 4 * 256 + 4);
  }
  return dest;
}

/**
 * @param {Uint8Array} src LZW1 output
 * @param {number} size size of the final pic resource
 * @returns {Uint8Array}
 */
export function reorderPic(src, size) {
  const what = 'Pic reorder';
  const dest = new Uint8Array(size);
  if (src.length < 13 + 1024 || size < PAL_SIZE + 2) fail(what);
  let writer = 0;
  dest[writer++] = PIC_OP_OPX;
  dest[writer++] = PIC_OPXSC1_SET_PALETTE;
  for (let i = 0; i < 256; i++) dest[writer++] = i; // palette translation map
  writer += 4; // palette stamp (0)

  let seeker = 0;
  const viewSize = u16(src, seeker); seeker += 2;
  const viewStart = u16(src, seeker); seeker += 2;
  const cdataSize = u16(src, seeker); seeker += 2;
  const viewData = seeker;
  seeker += 7;

  copy(what, src, seeker, dest, writer, 4 * 256);
  seeker += 4 * 256;
  writer += 4 * 256;

  if (viewStart !== PAL_SIZE + 2) { // +2 for the opcode
    const n = viewStart - PAL_SIZE - 2;
    copy(what, src, seeker, dest, writer, n);
    seeker += n;
    writer += n;
  }
  if (size !== viewStart + EXTRA_MAGIC_SIZE + viewSize) {
    const n = size - viewSize - viewStart - EXTRA_MAGIC_SIZE;
    copy(what, src, seeker, dest, viewSize + viewStart + EXTRA_MAGIC_SIZE, n);
    seeker += n;
  }
  const cdata = seeker;
  seeker += cdataSize;
  if (seeker > src.length) fail(what);

  writer = viewStart;
  if (writer + EXTRA_MAGIC_SIZE > size) fail(what);
  dest[writer++] = PIC_OP_OPX;
  dest[writer++] = PIC_OPXSC1_DRAW_BITMAP;
  dest[writer++] = 0;
  dest[writer++] = 0;
  dest[writer++] = 0;
  putU16(what, dest, writer, viewSize + 8); writer += 2;
  copy(what, src, viewData, dest, writer, 7);
  writer += 7;
  dest[writer++] = 0;
  decodeRLE(what, src, seeker, cdata, dest, writer, viewSize);
  return dest;
}
