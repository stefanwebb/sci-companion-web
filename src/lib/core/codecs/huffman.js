// SCI Huffman decoder (SCI0 method 2, SCI01/SCI1 method 1).
// Ported from SCICompanion's Util/Codec.cpp (after Carl Muckenhoupt's sde.c).
//
// Layout: u8 nodeCount, u8 terminator, nodeCount x {u8 value, u8 siblings}, then the bit stream (MSB first).
// A node with siblings == 0 is a leaf. Otherwise a 1 bit follows the low nibble and a 0 bit the high
// nibble (offsets in nodes, relative to the current one); a low nibble of 0 means "literal byte follows",
// and the literal equal to `terminator` ends the stream.

/**
 * @param {Uint8Array} src compressed bytes
 * @param {number} length expected output size
 * @returns {{data: Uint8Array, wrote: number}}
 */
export function unpackHuffman(src, length) {
  if (src.length < 2) throw new Error('Huffman: data too short');
  const dest = new Uint8Array(length);
  const nodeCount = src[0];
  const terminator = src[1] | 0x100;
  const nodes = 2;
  const nodesEnd = nodes + nodeCount * 2;
  if (nodesEnd > src.length) throw new Error('Huffman: node table runs past the end of the data');
  const totalBits = src.length * 8;
  let bitPos = nodesEnd * 8;
  let wrote = 0;

  for (;;) {
    let node = nodes;
    let c = -1;
    for (;;) {
      if (node + 1 >= nodesEnd) throw new Error('Huffman: tree walks off the node table (corrupt data)');
      const siblings = src[node + 1];
      if (siblings === 0) {
        c = src[node];
        break;
      }
      if (bitPos >= totalBits) return { data: dest, wrote }; // ran out of input
      const bit = (src[bitPos >> 3] >> (7 - (bitPos & 7))) & 1;
      bitPos++;
      let next;
      if (bit) {
        next = siblings & 0x0f;
        if (next === 0) {
          // 8-bit literal straddling the byte boundary
          if (bitPos + 8 > totalBits) return { data: dest, wrote };
          const byte = bitPos >> 3;
          const shift = bitPos & 7;
          c = (((src[byte] << shift) | ((src[byte + 1] ?? 0) >> (8 - shift))) & 0xff) | 0x100;
          bitPos += 8;
          break;
        }
      } else {
        next = siblings >> 4;
      }
      node += next << 1;
    }
    if (c === terminator) break;
    if (wrote >= length) throw new Error('Huffman: output overflows the declared size (corrupt data)');
    dest[wrote++] = c & 0xff;
  }
  return { data: dest, wrote };
}
