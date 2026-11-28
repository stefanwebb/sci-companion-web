// The two LZW flavours used by SCI0 - SCI1 packages.
// Ported from SCICompanion's Util/Codec.cpp (FreeSCI / Carl Muckenhoupt's SCI decoder), cross-checked
// against ScummVM's engines/sci/resource/decompressor.cpp.
//
//   decompressLZW   SCI0 method 1: 9-12 bit codes packed LSB first. A code refers to a run in the output
//                   (position + length), 0x100 resets the dictionary, 0x101 ends the stream.
//   decompressLZW1  SCI01/SCI1 methods 2, 3 and 4: 9-12 bit codes packed MSB first, classic
//                   prefix-code/suffix-byte dictionary.

/**
 * SCI0 LZW.
 * @param {Uint8Array} src compressed bytes
 * @param {number} length expected output size
 * @returns {{data: Uint8Array, wrote: number}} `wrote` is how many bytes the stream actually produced
 */
export function unpackLZW(src, length) {
  const dest = new Uint8Array(length);
  const tokenPos = new Uint32Array(4096);
  const tokenLen = new Uint32Array(4096);
  const totalBits = src.length * 8;
  let bitPos = 0;
  let bitLen = 9;
  let maxToken = 0x200;
  let tokenCount = 0x102;
  let lastLength = 0;
  let wrote = 0;

  while (bitPos + bitLen <= totalBits) {
    const byte = bitPos >> 3;
    // Up to 12 bits starting at any bit offset fit in three bytes.
    const window = src[byte] | ((src[byte + 1] ?? 0) << 8) | ((src[byte + 2] ?? 0) << 16);
    const token = (window >> (bitPos & 7)) & ((1 << bitLen) - 1);
    bitPos += bitLen;

    if (token === 0x101) break; // terminator
    if (token === 0x100) { // reset
      bitLen = 9;
      maxToken = 0x200;
      tokenCount = 0x102;
      continue;
    }
    if (token > 0xff) {
      if (token >= tokenCount) throw new Error(`LZW: bad token 0x${token.toString(16)} (corrupt data)`);
      lastLength = tokenLen[token] + 1;
      let from = tokenPos[token];
      // The last token may run past the end of the output; the original truncates it.
      const n = Math.min(lastLength, length - wrote);
      for (let i = 0; i < n; i++) dest[wrote++] = dest[from++];
    } else {
      lastLength = 1;
      if (wrote < length) dest[wrote++] = token;
    }
    if (tokenCount === maxToken) {
      if (bitLen < 12) {
        bitLen++;
        maxToken <<= 1;
      } else {
        continue; // dictionary full: no more tokens until a reset
      }
    }
    tokenPos[tokenCount] = wrote - lastLength;
    tokenLen[tokenCount++] = lastLength;
    if (wrote >= length) break;
  }
  return { data: dest, wrote };
}

/**
 * SCI01 / SCI1 LZW ("LZW1").
 * @param {Uint8Array} src compressed bytes
 * @param {number} length size of the output buffer (the stream may legitimately produce less: see the
 *                 view / pic reordering methods, whose header gives the size *after* reordering)
 * @returns {{data: Uint8Array, wrote: number}}
 */
export function unpackLZW1(src, length) {
  const dest = new Uint8Array(length);
  const tokenData = new Uint8Array(0x1004);
  const tokenNext = new Uint16Array(0x1004);
  const stack = new Uint8Array(0x1014);
  const totalBits = src.length * 8;
  let bitPos = 0;
  let numBits = 9;
  let curToken = 0x102;
  let endToken = 0x1ff;
  let lastChar = 0;
  let lastBits = 0;
  let first = true;
  let wrote = 0;

  while (wrote < length && bitPos + numBits <= totalBits) {
    const byte = bitPos >> 3;
    const window = (src[byte] << 16) | ((src[byte + 1] ?? 0) << 8) | (src[byte + 2] ?? 0);
    const bits = (window >> (24 - (bitPos & 7) - numBits)) & ((1 << numBits) - 1);
    bitPos += numBits;

    if (bits === 0x101) break; // end of data
    if (first) {
      first = false;
      lastBits = bits;
      lastChar = bits & 0xff;
      dest[wrote++] = lastChar;
      continue;
    }
    if (bits === 0x100) { // start over
      numBits = 9;
      curToken = 0x102;
      endToken = 0x1ff;
      first = true;
      continue;
    }
    let token = bits;
    let sp = 0;
    if (token >= curToken) { // code not in the dictionary yet: previous string + its first character
      token = lastBits;
      stack[sp++] = lastChar;
    }
    while (token > 0xff && token < 0x1004) { // follow the links back
      if (sp >= stack.length - 1) throw new Error('LZW1: dictionary chain too long (corrupt data)');
      stack[sp++] = tokenData[token];
      token = tokenNext[token];
    }
    lastChar = stack[sp++] = token & 0xff;
    while (sp > 0 && wrote < length) dest[wrote++] = stack[--sp];
    if (curToken <= endToken) {
      tokenData[curToken] = lastChar;
      tokenNext[curToken] = lastBits;
      curToken++;
      if (curToken === endToken && numBits !== 12) {
        numBits++;
        endToken = (endToken << 1) + 1;
      }
    }
    lastBits = bits;
  }
  return { data: dest, wrote };
}
