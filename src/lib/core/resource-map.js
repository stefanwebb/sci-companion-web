// Reading and writing of resource maps, package (volume) files and solitary patch files.
// Cf. SCICompanion Resources/ResourceBlob.h, ResourceContainer.h (map navigators), ResourceSources.h and
// PatchResourceSource.cpp.
//
// Map formats:
//   SCI0             6-byte entries: u16 (type<<11 | number), u32 (package<<26 | offset); terminated by 6 x 0xFF.
//   SCI0_LayoutSCI1  as SCI0 but u32 is (package<<28 | offset).
//   SCI1             table of {u8 type|0x80, u16 offset} terminated by type 0xFF, then per-type sorted arrays of
//                    6-byte entries: u16 number, u32 (package<<28 | offset).
//   SCI1.1           same table, 5-byte entries: u16 number, u24 (offset>>1). Single package, word aligned.
//
// Package headers:
//   SCI0             u16 (type<<11 | number), u16 compressedSize(+4), u16 decompressedSize, u16 method
//   SCI1 / SCI1.1    u8 type|0x80, u16 number, u16 compressedSize (+4 for SCI1 only), u16 decompressedSize, u16 method
//
// The same map + package formats are used by three pairs of files (see MAP_SOURCES): resource.map/resource.NNN,
// message.map/resource.msg and altres.map/altres.NNN.
//
// Patch files ("view.000", "12.v56"): u8 type|0x80, u8 n, <gap>, payload. The gap is n bytes, except that
// SCI1.1 uses n = 0x80 (24 bytes, views), 0x81 (2 bytes, pics) and 0x84 (8 bytes).

import { ByteReader, ByteWriter } from './stream.js';
import { ResourceMapFormat, ResourcePackageFormat } from './version.js';
import { NUM_RESOURCE_TYPES, ResourceType } from './resource-types.js';

/**
 * @typedef {Object} MapEntry
 * @property {number} type    as stored in the map (may be >= NUM_RESOURCE_TYPES in corrupt / exotic maps)
 * @property {number} number
 * @property {number} package
 * @property {number} offset
 */

const pad3 = (n) => String(n).padStart(3, '0');

/** "resource.001" */
export function packageFileName(n) {
  return `resource.${pad3(n)}`;
}

/** The map/volume file pairs a game can have. Keys are the `ResourceBlob.source` values for packaged resources. */
export const MAP_SOURCES = Object.freeze({
  map: Object.freeze({ mapFile: 'resource.map', volumeFile: packageFileName }),
  'message-map': Object.freeze({ mapFile: 'message.map', volumeFile: () => 'resource.msg' }),
  'alt-map': Object.freeze({ mapFile: 'altres.map', volumeFile: (n) => `altres.${pad3(n)}` }),
});

// ---- resource maps ---------------------------------------------------------------------------

/**
 * Parses the type lookup table at the start of an SCI1 / SCI1.1 map.
 * @returns {{table: {type:number, offset:number}[], tableEnd: number}|null} `table` includes the 0xFF terminator
 *          (whose offset is the end of the entries); null if this is not an SCI1-style map.
 */
export function parseSCI1LookupTable(map) {
  const table = [];
  let pos = 0;
  let lastOffset = 0;
  while (pos + 3 <= map.length) {
    const type = map[pos];
    const offset = map[pos + 1] | (map[pos + 2] << 8);
    pos += 3;
    if (type === 0xff) {
      if (offset > map.length || offset < pos || offset < lastOffset) return null;
      table.push({ type, offset });
      // The first offset points just past the table (maps may leave a few bytes in between: SCICompanion,
      // for one, writes a 4-byte stamp there).
      return table.length > 1 && table[0].offset >= pos ? { table, tableEnd: pos } : null;
    }
    if (type < 0x80 || type >= 0x80 + 0x20) return null;
    if (offset < lastOffset) return null;
    lastOffset = offset;
    table.push({ type: type & 0x7f, offset });
    if (table.length > 0x20) return null;
  }
  return null;
}

/**
 * Works out the structural format of a resource map from its bytes alone.
 * The SCI0 vs SCI0_LayoutSCI1 distinction can't be made here (it needs the packages): see detectVersion.
 * @returns {number|null} ResourceMapFormat.SCI0, SCI1, SCI11 or SCI2 (unsupported); null if unrecognized
 */
export function detectMapFormat(map) {
  const parsed = parseSCI1LookupTable(map);
  if (parsed) {
    const { table } = parsed;
    // As SCICompanion: the first gap between lookup offsets that is a multiple of only one entry size decides.
    for (let i = 0; i + 1 < table.length; i++) {
      const span = table[i + 1].offset - table[i].offset;
      const six = span % 6 === 0;
      const five = span % 5 === 0;
      if (six && !five) return ResourceMapFormat.SCI1;
      if (five && !six) return ResourceMapFormat.SCI11;
    }
    // Ambiguous by size alone (every span is a multiple of 30). SCI1 entries are sorted by number within a
    // type; see whether the 6-byte reading is plausible.
    return entriesLookSorted(map, table, 6) || !entriesLookSorted(map, table, 5) ? ResourceMapFormat.SCI1 : ResourceMapFormat.SCI11;
  }
  if (map.length >= 6) {
    let terminated = true;
    for (let i = map.length - 6; i < map.length; i++) if (map[i] !== 0xff) terminated = false;
    if (terminated) return ResourceMapFormat.SCI0;
  }
  // SCI2+ maps have a lookup table whose type bytes are not adorned with 0x80.
  if (map.length >= 3 && map[0] < 0x80) return ResourceMapFormat.SCI2;
  return null;
}

function entriesLookSorted(map, table, entrySize) {
  for (let i = 0; i + 1 < table.length; i++) {
    let last = -1;
    for (let p = table[i].offset; p + entrySize <= table[i + 1].offset; p += entrySize) {
      const number = map[p] | (map[p + 1] << 8);
      if (number < last) return false;
      last = number;
    }
  }
  return true;
}

/**
 * @returns {MapEntry[]} entries in on-disk order. Entries are not validated in any way.
 * @throws if the map is structurally unreadable for this format
 */
export function readMapEntries(map, mapFormat) {
  const entries = [];
  if (mapFormat === ResourceMapFormat.SCI0 || mapFormat === ResourceMapFormat.SCI0_LayoutSCI1) {
    const r = new ByteReader(map);
    const shift = mapFormat === ResourceMapFormat.SCI0 ? 26 : 28;
    const mask = (1 << shift) - 1;
    while (r.remaining >= 6) {
      const a = r.u16();
      const b = r.u32();
      if (a >> 11 === 0x1f) break; // 0xFF.. terminator (SCICompanion stops at the first entry of type 0x1f)
      entries.push({ type: a >> 11, number: a & 0x7ff, package: b >>> shift, offset: b & mask });
    }
    return entries;
  }
  const parsed = parseSCI1LookupTable(map);
  if (!parsed) throw new Error('Corrupt resource map: bad type lookup table');
  const { table } = parsed;
  const entrySize = mapFormat === ResourceMapFormat.SCI11 ? 5 : 6;
  for (let i = 0; i + 1 < table.length; i++) {
    const r = new ByteReader(map, table[i].offset);
    const end = Math.min(table[i + 1].offset, map.length);
    while (r.pos + entrySize <= end) {
      const number = r.u16();
      if (entrySize === 5) {
        entries.push({ type: table[i].type, number, package: 0, offset: r.u24() << 1 });
      } else {
        const b = r.u32();
        entries.push({ type: table[i].type, number, package: b >>> 28, offset: b & 0x0fffffff });
      }
    }
  }
  return entries;
}

/** The bytes between the SCI1 lookup table and the first entry (a version stamp in some maps); empty for SCI0. */
export function readMapGap(map, mapFormat) {
  if (mapFormat === ResourceMapFormat.SCI0 || mapFormat === ResourceMapFormat.SCI0_LayoutSCI1) return new Uint8Array(0);
  const parsed = parseSCI1LookupTable(map);
  if (!parsed) return new Uint8Array(0);
  return map.slice(parsed.tableEnd, Math.min(parsed.table[0].offset, map.length));
}

/**
 * Serializes map entries.
 * SCI0-style maps are written in the order given (the first entry for a resource is the one interpreters use).
 * SCI1-style maps are grouped by type and sorted by number (stable), as the interpreter requires.
 * @param {MapEntry[]} entries
 * @param {number} mapFormat
 * @param {Uint8Array} [gap] SCI1 only: bytes to place between the lookup table and the entries
 * @returns {Uint8Array}
 */
export function writeMapEntries(entries, mapFormat, gap = new Uint8Array(0)) {
  const m = new ByteWriter(Math.max(1024, entries.length * 6 + 128));
  if (mapFormat === ResourceMapFormat.SCI0 || mapFormat === ResourceMapFormat.SCI0_LayoutSCI1) {
    const shift = mapFormat === ResourceMapFormat.SCI0 ? 26 : 28;
    const maxOffset = 2 ** shift;
    const maxPackage = 2 ** (32 - shift);
    for (const e of entries) {
      if (e.offset >= maxOffset) throw new Error(`Package ${e.package} is too large for this resource map format`);
      if (e.package >= maxPackage) throw new Error(`Package number ${e.package} is too large for this resource map format (maximum ${maxPackage - 1})`);
      if (e.number > 0x7ff || e.type > 0x1e) throw new Error(`Resource ${e.type}/${e.number} cannot be stored in an SCI0 resource map`);
      m.u16((e.type << 11) | e.number);
      m.u32(e.package * maxOffset + e.offset);
    }
    m.fill(0xff, 6);
    return m.toUint8Array();
  }
  const sci11 = mapFormat === ResourceMapFormat.SCI11;
  const entrySize = sci11 ? 5 : 6;
  const byType = new Map();
  for (const e of entries) {
    if (e.type > 0x1f) throw new Error(`Resource type ${e.type} cannot be stored in a resource map`);
    if (!byType.has(e.type)) byType.set(e.type, []);
    byType.get(e.type).push(e);
  }
  const types = [...byType.keys()].sort((a, b) => a - b);
  let offset = (types.length + 1) * 3 + gap.length;
  for (const type of types) {
    m.u8(type | 0x80).u16(offset);
    offset += byType.get(type).length * entrySize;
  }
  if (offset > 0xffff) throw new Error('Too many resources for the resource map (it is limited to 64K)');
  m.u8(0xff).u16(offset);
  m.bytes(gap);
  for (const type of types) {
    const list = byType.get(type).map((e, i) => [e, i]).sort((a, b) => (a[0].number - b[0].number) || (a[1] - b[1]));
    for (const [e] of list) {
      m.u16(e.number);
      if (sci11) {
        if (e.offset & 1) throw new Error('SCI1.1 resources must be word aligned in the package');
        if (e.offset >= 2 ** 25) throw new Error('Package is too large for the SCI1.1 resource map format');
        m.u24(e.offset >> 1);
      } else {
        if (e.offset >= 2 ** 28) throw new Error(`Package ${e.package} is too large for this resource map format`);
        if (e.package > 15) throw new Error(`Package number ${e.package} is too large for this resource map format (maximum 15)`);
        m.u32(e.package * 2 ** 28 + e.offset);
      }
    }
  }
  return m.toUint8Array();
}

// ---- package files ----------------------------------------------------------------------------

export function packageHeaderSize(packageFormat) {
  return packageFormat === ResourcePackageFormat.SCI0 ? 8 : 9;
}

/** Whether the header's compressed size counts the 4 bytes of (decompressedSize, method) that follow it. */
function compressedSizeIncludesHeader(packageFormat) {
  return packageFormat !== ResourcePackageFormat.SCI11 && packageFormat !== ResourcePackageFormat.SCI2;
}

/** Whether resources must start on even offsets in the package (the SCI1.1 map stores offset >> 1). */
export function isPackageWordAligned(version) {
  return version.MapFormat === ResourceMapFormat.SCI11;
}

/**
 * The largest payload (as stored) that a package header can describe.
 * SCICompanion additionally caps SCI0 resources at 0xffef bytes.
 */
export function maxPackagedResourceSize(version) {
  if (version.MapFormat <= ResourceMapFormat.SCI0_LayoutSCI1) return 0xffef;
  return compressedSizeIncludesHeader(version.PackageFormat) ? 0xffff - 4 : 0xffff;
}

/**
 * Reads the header that precedes each resource in a package file.
 * @returns {{type:number, number:number, compressedSize:number, decompressedSize:number, method:number, dataOffset:number}|null}
 *          null if the header doesn't fit in the file. Sizes are not validated: see isPackageHeaderPlausible.
 */
export function readPackageHeader(pkg, offset, packageFormat) {
  const size = packageHeaderSize(packageFormat);
  if (offset < 0 || offset + size > pkg.length) return null;
  const r = new ByteReader(pkg, offset);
  if (packageFormat === ResourcePackageFormat.SCI0) {
    const a = r.u16();
    const compressedSize = r.u16() - 4;
    const decompressedSize = r.u16();
    const method = r.u16();
    return { type: a >> 11, number: a & 0x7ff, compressedSize, decompressedSize, method, dataOffset: offset + 8 };
  }
  const type = r.u8() & 0x7f;
  const number = r.u16();
  let compressedSize = r.u16();
  if (compressedSizeIncludesHeader(packageFormat)) compressedSize -= 4;
  const decompressedSize = r.u16();
  const method = r.u16();
  return { type, number, compressedSize, decompressedSize, method, dataOffset: offset + 9 };
}

/** Structural sanity of a header returned by readPackageHeader, against the package it came from. */
export function isPackageHeaderPlausible(h, pkg) {
  if (!h || h.compressedSize < 0 || h.dataOffset + h.compressedSize > pkg.length) return false;
  if (h.method === 0) return h.compressedSize === h.decompressedSize;
  return true;
}

/**
 * Writes a package header for a blob-like {type, number, raw, decompressedSize, method}.
 * @param {ByteWriter} w
 */
export function writePackageHeader(w, blob, packageFormat) {
  const compressedSize = blob.raw.length;
  const extra = compressedSizeIncludesHeader(packageFormat) ? 4 : 0;
  if (compressedSize + extra > 0xffff || blob.decompressedSize > 0xffff) {
    throw new Error(`Resource ${blob.type}/${blob.number} is too large for a package (${blob.decompressedSize} bytes; the limit is ${0xffff - extra})`);
  }
  if (packageFormat === ResourcePackageFormat.SCI0) {
    if (blob.number > 0x7ff) throw new Error(`Resource number ${blob.number} is too large for an SCI0 package (maximum 2047)`);
    w.u16((blob.type << 11) | blob.number);
    w.u16(compressedSize + 4);
  } else {
    w.u8(blob.type | 0x80);
    w.u16(blob.number);
    w.u16(compressedSize + extra);
  }
  w.u16(blob.decompressedSize);
  w.u16(blob.method);
}

/**
 * Serializes a set of resources into a fresh resource map and package files (everything is rewritten).
 * Each blob needs: type, number, package, raw (payload as stored), method, decompressedSize.
 * `Game.flush` is more careful (it only rewrites volumes that changed); this is the simple "rebuild" form.
 * @returns {{map: Uint8Array, packages: Map<number, Uint8Array>}}
 */
export function writeMapAndPackages(blobs, version) {
  const { MapFormat: mapFormat, PackageFormat: packageFormat } = version;
  const sorted = [...blobs].sort((a, b) => (a.type - b.type) || (a.number - b.number) || (a.package - b.package));
  const writers = new Map();
  const entries = [];
  for (const blob of sorted) {
    if (blob.type < 0 || blob.type >= NUM_RESOURCE_TYPES) continue;
    let w = writers.get(blob.package);
    if (!w) writers.set(blob.package, (w = new ByteWriter(65536)));
    if (isPackageWordAligned(version)) w.align(2);
    entries.push({ type: blob.type, number: blob.number, package: blob.package, offset: w.tell() });
    writePackageHeader(w, blob, packageFormat);
    w.bytes(blob.raw);
  }
  const packages = new Map();
  for (const [n, w] of writers) packages.set(n, w.toUint8Array());
  return { map: writeMapEntries(entries, mapFormat), packages };
}

// ---- patch files ------------------------------------------------------------------------------

/**
 * How many bytes separate the 2-byte patch header from the payload (GetResourceOffsetInFile in SCICompanion).
 * Normally the second byte is that count; SCI1.1 flags a few fixed sizes with the high bit.
 */
export function patchGapSize(secondByte) {
  if (secondByte & 0x80) {
    switch (secondByte & 0x7f) {
      case 0: return 24;
      case 1: return 2;
      case 4: return 8;
      default: break;
    }
  }
  return secondByte;
}

/**
 * Splits a patch file into its header and payload.
 * The resource type is taken from the first byte (as SCICompanion does), not from the file name.
 * @param {Uint8Array} bytes
 * @param {number} [expectedType] if given, null is returned when the file is of another type
 * @returns {{type:number, header:Uint8Array, payload:Uint8Array}|null}
 */
export function parsePatchFile(bytes, expectedType) {
  if (!bytes || bytes.length < 2) return null;
  const type = bytes[0] & 0x7f;
  if (type >= NUM_RESOURCE_TYPES) return null;
  if (expectedType !== undefined && type !== expectedType) return null;
  const headerSize = 2 + patchGapSize(bytes[1]);
  if (headerSize > bytes.length) return null;
  return { type, header: bytes.subarray(0, headerSize), payload: bytes.subarray(headerSize) };
}

/**
 * The header SCICompanion writes in front of a resource saved as a solitary file: 0x80 | type, then 0 - except
 * for SCI1.1 views (0x80 + 24 zero bytes) and pics (0x81 + 2 zero bytes).
 */
export function makePatchHeader(type, version) {
  let second = 0;
  if (version && version.PackageFormat >= ResourcePackageFormat.SCI11) {
    if (type === ResourceType.View) second = 0x80;
    else if (type === ResourceType.Pic) second = 0x81;
  }
  const header = new Uint8Array(2 + patchGapSize(second));
  header[0] = 0x80 | type;
  header[1] = second;
  return header;
}

/** Builds patch-file bytes for a resource payload. */
export function makePatchFile(type, payload, version) {
  const header = makePatchHeader(type, version);
  const out = new Uint8Array(header.length + payload.length);
  out.set(header, 0);
  out.set(payload, header.length);
  return out;
}
