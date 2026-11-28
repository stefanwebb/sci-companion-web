// A small ZIP reader/writer on top of the platform's Compression Streams API
// (available in browsers and in Node), so games can be imported/exported as a single file.

import { ByteReader, ByteWriter } from './stream.js';

let crcTable;
export function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function pipeThrough(bytes, stream) {
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

const inflateRaw = (bytes) => pipeThrough(bytes, new DecompressionStream('deflate-raw'));
const deflateRaw = (bytes) => pipeThrough(bytes, new CompressionStream('deflate-raw'));

function decodeName(bytes, utf8) {
  if (utf8) return new TextDecoder().decode(bytes);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

/**
 * @param {Uint8Array} zip
 * @returns {Promise<Map<string, Uint8Array>>} path -> contents (directories omitted)
 */
export async function unzip(zip) {
  // Find the end-of-central-directory record by scanning backwards.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip[i] === 0x50 && zip[i + 1] === 0x4b && zip[i + 2] === 0x05 && zip[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a zip file');
  const r = new ByteReader(zip, eocd + 10);
  const count = r.u16();
  r.skip(4);
  const cdOffset = r.u32();

  const files = new Map();
  r.seek(cdOffset);
  for (let i = 0; i < count; i++) {
    if (r.u32() !== 0x02014b50) throw new Error('Corrupt zip central directory');
    r.skip(4);
    const flags = r.u16();
    const method = r.u16();
    r.skip(8);
    const compressedSize = r.u32();
    const size = r.u32();
    const nameLen = r.u16();
    const extraLen = r.u16();
    const commentLen = r.u16();
    r.skip(8);
    const localOffset = r.u32();
    const name = decodeName(r.bytes(nameLen), (flags & 0x800) !== 0).replace(/\\/g, '/');
    r.skip(extraLen + commentLen);
    if (name.endsWith('/')) continue;
    if (flags & 1) throw new Error('Encrypted zip files are not supported');

    const lr = new ByteReader(zip, localOffset + 26);
    const localNameLen = lr.u16();
    const localExtraLen = lr.u16();
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const raw = zip.subarray(start, start + compressedSize);
    let data;
    if (method === 0) data = raw.slice();
    else if (method === 8) data = await inflateRaw(raw);
    else throw new Error(`Unsupported zip compression method ${method} for ${name}`);
    if (data.length !== size) throw new Error(`Zip entry ${name} is corrupt`);
    files.set(name, data);
  }
  return files;
}

/**
 * @param {Map<string, Uint8Array>|Iterable<[string, Uint8Array]>} files
 * @returns {Promise<Uint8Array>}
 */
export async function zip(files) {
  const w = new ByteWriter(1 << 16);
  const central = new ByteWriter(4096);
  const encoder = new TextEncoder();
  // Fixed DOS timestamp (1980-01-01) keeps output reproducible.
  const dosTime = 0;
  const dosDate = 0x21;
  let count = 0;
  for (const [name, data] of files) {
    const nameBytes = encoder.encode(name);
    const crc = crc32(data);
    let method = 8;
    let payload = data.length ? await deflateRaw(data) : data;
    if (payload.length >= data.length) {
      method = 0;
      payload = data;
    }
    const offset = w.tell();
    w.u32(0x04034b50).u16(20).u16(0x800).u16(method).u16(dosTime).u16(dosDate);
    w.u32(crc).u32(payload.length).u32(data.length).u16(nameBytes.length).u16(0);
    w.bytes(nameBytes).bytes(payload);

    central.u32(0x02014b50).u16(20).u16(20).u16(0x800).u16(method).u16(dosTime).u16(dosDate);
    central.u32(crc).u32(payload.length).u32(data.length).u16(nameBytes.length).u16(0).u16(0);
    central.u16(0).u16(0).u32(0).u32(offset);
    central.bytes(nameBytes);
    count++;
  }
  const cdOffset = w.tell();
  const cd = central.toUint8Array();
  w.bytes(cd);
  w.u32(0x06054b50).u16(0).u16(0).u16(count).u16(count).u32(cd.length).u32(cdOffset).u16(0);
  return w.toUint8Array();
}

/**
 * If every path in the archive lives under one top-level folder, strips that folder
 * (people commonly zip the game's directory rather than its contents).
 */
export function stripCommonRoot(files) {
  let root = null;
  for (const path of files.keys()) {
    const i = path.indexOf('/');
    if (i < 0) return files;
    const top = path.slice(0, i + 1);
    if (root === null) root = top;
    else if (root !== top) return files;
  }
  if (!root) return files;
  const out = new Map();
  for (const [path, data] of files) out.set(path.slice(root.length), data);
  return out;
}
