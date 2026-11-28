// Works out a game's SCIVersion from its files.
//
// This is a port of SCICompanion's Resources/VersionDetectionHelper.cpp (SniffSCIVersion and its helpers), plus
// the small parts of CompiledScript / CodeInspector / Vocab99x / AudioMap that it leans on. Each trait is
// detected the way the original does it; the places where this port deliberately differs are marked "DIFF".
//
// The checks that need resource contents decompress lazily, and only what they look at (a handful of views,
// the first pic, script 0 - and, for the rarer eras, the scripts until the lofsa flavour is settled).

import { detectSoundFormat } from '../resources/sound.js';
import {
  ResourceMapFormat, ResourcePackageFormat, SoundFormat, CompressionFormat, ViewFormat, PicFormat,
  AudioVolumeName, MessageMapSource, AudioMapVersion, KernelSet, cloneVersion, sciVersion0,
} from './version.js';
import {
  detectMapFormat, readMapEntries, readPackageHeader, isPackageHeaderPlausible, packageFileName,
  parsePatchFile, MAP_SOURCES,
} from './resource-map.js';
import { ResourceType, isValidResourceType, parsePatchFileName } from './resource-types.js';
import { decompressResource } from './codecs.js';

export { packageFileName };

const VOCAB_CLASS_TABLE = 996;
const VOCAB_SELECTOR_NAMES = 997;
const VOCAB_KERNEL_NAMES = 999;

const u16 = (b, p) => (p + 1 < b.length ? b[p] | (b[p + 1] << 8) : 0);

// ---- file access -----------------------------------------------------------------------------

/**
 * Normalizes the ways callers can hand over a game folder.
 * @param {Map<string, Uint8Array>|((name: string) => Uint8Array|undefined)|{get: Function, names?: Function}} files
 * @returns {{get: (name: string) => Uint8Array|undefined, names: () => string[]}}
 */
function makeFileAccess(files) {
  if (typeof files === 'function') return { get: files, names: () => [] };
  if (files instanceof Map) {
    const lower = new Map();
    for (const key of files.keys()) lower.set(key.toLowerCase(), key);
    return {
      get: (name) => {
        const key = lower.get(name.toLowerCase());
        return key === undefined ? undefined : files.get(key);
      },
      names: () => [...files.keys()].filter((k) => !k.includes('/')),
    };
  }
  if (files && typeof files.get === 'function') {
    return { get: (name) => files.get(name), names: () => (files.names ? [...files.names()] : []) };
  }
  throw new TypeError('detectVersion: expected a Map of files or a file accessor');
}

// ---- resource enumeration (cf. GameFolderHelper::Resources / ResourceContainer) ----------------

/** A resource as seen during detection: nothing is read from the package until asked for. */
class DetectedResource {
  constructor(type, number, loader) {
    this.type = type;
    this.number = number;
    this._loader = loader;
    this._loaded = null;
  }

  _load() {
    return (this._loaded ??= this._loader());
  }

  /** Compression method from the package header (0 when the header can't be read, as in the original). */
  get method() { return this._load().method; }

  /** Decompressed bytes; an empty / zero-filled array when the resource is unreadable. Never throws. */
  get data() {
    const l = this._load();
    if (l.data === undefined) {
      try {
        l.data = decompressResource(l.raw, l.method, l.decompressedSize, l.version, this.type);
      } catch {
        l.data = new Uint8Array(l.decompressedSize);
      }
    }
    return l.data;
  }
}

class ResourceEnumerator {
  constructor(access, version) {
    this.access = access;
    this.version = version; // live: MapFormat / PackageFormat / CompressionFormat are read when needed
    this._maps = new Map();
    this._patches = null;
  }

  _mapEntries(kind) {
    const key = `${kind}:${this.version.MapFormat}`;
    if (!this._maps.has(key)) {
      let entries = [];
      const map = this.access.get(MAP_SOURCES[kind].mapFile);
      if (map) {
        try {
          entries = readMapEntries(map, this.version.MapFormat);
        } catch {
          entries = [];
        }
      }
      this._maps.set(key, entries);
    }
    return this._maps.get(key);
  }

  _patchFiles() {
    if (!this._patches) {
      this._patches = [];
      for (const name of this.access.names()) {
        const parsed = parsePatchFileName(name);
        if (!parsed) continue;
        const patch = parsePatchFile(this.access.get(name));
        if (!patch) continue;
        // As PatchFilesResourceSource: the number comes from the file name, the type from the first byte.
        this._patches.push(new DetectedResource(patch.type, parsed.number, () => ({
          method: 0, raw: patch.payload, data: patch.payload, decompressedSize: patch.payload.length, version: this.version,
        })));
      }
    }
    return this._patches;
  }

  _packaged(kind, entry) {
    const version = this.version;
    return new DetectedResource(entry.type, entry.number, () => {
      const empty = { method: 0, raw: new Uint8Array(0), decompressedSize: 0, version };
      const pkg = this.access.get(MAP_SOURCES[kind].volumeFile(entry.package));
      if (!pkg) return empty;
      const h = readPackageHeader(pkg, entry.offset, version.PackageFormat);
      // The original also treats zero sizes as "corrupted resource!".
      if (!h || h.compressedSize <= 0 || h.decompressedSize === 0 || h.dataOffset + h.compressedSize > pkg.length) return empty;
      return {
        method: h.method,
        raw: pkg.subarray(h.dataOffset, h.dataOffset + h.compressedSize),
        decompressedSize: h.decompressedSize,
        version,
      };
    });
  }

  /**
   * Resources of one type in the order SCICompanion enumerates them: patch files, then message.map /
   * altres.map (messages only), then resource.map; each in on-disk order. With `mostRecentOnly`, only the
   * first resource seen for each number is produced.
   */
  * resources(type, { patches = false, mostRecentOnly = true } = {}) {
    const seen = new Set();
    const pass = (number) => {
      if (!mostRecentOnly) return true;
      if (seen.has(number)) return false;
      seen.add(number);
      return true;
    };
    if (patches) {
      for (const p of this._patchFiles()) if (p.type === type && pass(p.number)) yield p;
    }
    const kinds = [];
    if (type === ResourceType.Message) {
      if (this.version.MessageMapSource === MessageMapSource.MessageMap) kinds.push('message-map');
      else if (this.version.MessageMapSource === MessageMapSource.AltResMap) kinds.push('alt-map');
    }
    kinds.push('map');
    for (const kind of kinds) {
      for (const e of this._mapEntries(kind)) {
        if (e.type === type && pass(e.number)) yield this._packaged(kind, e);
      }
    }
  }

  /** helper.MostRecentResource(type, number, AddInDefaultEnumFlags / None): patch files win. */
  mostRecent(type, number) {
    for (const r of this.resources(type, { patches: true })) if (r.number === number) return r;
    return null;
  }

  /** helper.DoesResourceExist(type, number, nullptr, ResourceSaveLocation::Package) */
  existsInPackage(type, number) {
    for (const r of this.resources(type, { mostRecentOnly: false })) if (r.number === number) return true;
    return false;
  }

  hasAnyPackaged(type) {
    for (const r of this.resources(type)) return r !== undefined;
    return false;
  }
}

// ---- map and package format ------------------------------------------------------------------

/** _DetectMapFormat */
function detectMapFormatAndLayout(access, notes) {
  const map = access.get('resource.map');
  if (!map) throw new Error('No resource.map found: this does not look like an SCI game folder.');
  let format = detectMapFormat(map);
  if (format === null || format === ResourceMapFormat.SCI2) {
    // DIFF: an SCI0 map that lost its terminator (a truncated file, say) is still usable: accept it if its
    // entries really do point at resources.
    const salvageable = [ResourceMapFormat.SCI0, ResourceMapFormat.SCI0_LayoutSCI1].some((m) => (
      [ResourcePackageFormat.SCI0, ResourcePackageFormat.SCI1, ResourcePackageFormat.SCI11].some((p) => scoreFormats(access, m, p) >= 0.6)));
    if (salvageable) {
      notes.push('resource.map is damaged (it does not end the way an SCI0 map should), but its entries are readable.');
      format = ResourceMapFormat.SCI0;
    }
  }
  if (format === null) throw new Error('Unrecognized resource.map format (only SCI0 to SCI1.1 games are supported).');
  if (format === ResourceMapFormat.SCI2) throw new Error('This looks like an SCI2 or later (SCI32) game; only SCI0 to SCI1.1 games are supported.');
  if (format !== ResourceMapFormat.SCI0) return format;

  // It's SCI0 in that there's no lookup table, but the entries themselves could use the "SCI1" bit layout.
  // Interpret them as SCI0 and see whether all the volume files that show up exist.
  const volumesSCI0 = new Set(readMapEntries(map, ResourceMapFormat.SCI0).map((e) => e.package));
  const volumesSCI1 = new Set(readMapEntries(map, ResourceMapFormat.SCI0_LayoutSCI1).map((e) => e.package));
  const exists = (n) => access.get(packageFileName(n)) !== undefined;
  let probablyNotSCI0 = false;
  for (const v of volumesSCI0) {
    if (!exists(v)) {
      probablyNotSCI0 = true;
      break;
    }
  }
  // Verify first though (in case someone just deleted a package file).
  if (probablyNotSCI0) {
    for (const v of volumesSCI1) {
      if (!exists(v)) {
        probablyNotSCI0 = false; // the game is corrupt...
        break;
      }
    }
  }
  return probablyNotSCI0 ? ResourceMapFormat.SCI0_LayoutSCI1 : ResourceMapFormat.SCI0;
}

/** _DetectPackageFormat: walks the chain of resource headers in the first volume until one reading fits. */
function detectPackageFormat(access, mapFormat) {
  if (mapFormat === ResourceMapFormat.SCI11) return ResourcePackageFormat.SCI11;
  let format = ResourcePackageFormat.SCI0;
  // Assume there is always a resource.000 or resource.001
  const file = access.get(packageFileName(0)) ?? access.get(packageFileName(1));
  if (!file) return format;
  const dataReadLimit = 0x100000;
  let pos = 0;
  let sci1Aligned = false;
  while (file.length - pos >= 9 && pos < dataReadLimit) {
    pos += format === ResourcePackageFormat.SCI0 ? 2 : 3; // [type/number] or [type, number]
    const packedSize = u16(file, pos);
    const unpackedSize = u16(file, pos + 2);
    const compression = u16(file, pos + 4);
    pos += 6;
    const offs = format < ResourcePackageFormat.SCI11 ? 4 : 0;
    // Check for impossibilities
    const tryNext = compression > 20 // invalid compression for any version (up to SCI1.1)
      || unpackedSize < packedSize - offs // uncompressed is smaller than packed
      || (compression === 0 && unpackedSize !== packedSize - offs) // no compression but the sizes differ
      || (format < ResourcePackageFormat.SCI11 && compression > 4); // an early format with compression > 4
    if (tryNext) {
      if (format === ResourcePackageFormat.SCI0) format = ResourcePackageFormat.SCI1;
      else if (format === ResourcePackageFormat.SCI1) format = ResourcePackageFormat.SCI11;
      else if (format === ResourcePackageFormat.SCI11 && !sci1Aligned) sci1Aligned = true; // some are word aligned (e.g. QFG1-VGA)
      else {
        if (mapFormat !== ResourceMapFormat.SCI0) format = ResourcePackageFormat.SCI2;
        break;
      }
      pos = 0; // start from the beginning again
    } else if (format < ResourcePackageFormat.SCI11) {
      pos += packedSize - 4;
    } else {
      pos += sci1Aligned && ((9 + packedSize) % 2) ? packedSize + 1 : packedSize;
    }
  }
  return format;
}

/**
 * The fraction of (sampled) map entries whose package header carries the type/number the map promised, for a
 * given reading of the map and package formats. Entries in missing volumes are not evidence either way.
 */
function scoreFormats(access, mapFormat, packageFormat) {
  const map = access.get('resource.map');
  let entries;
  try {
    entries = readMapEntries(map, mapFormat).filter((e) => isValidResourceType(e.type));
  } catch {
    return 0;
  }
  if (!entries.length) return 0;
  const step = Math.max(1, Math.floor(entries.length / 96));
  let good = 0;
  let total = 0;
  for (let i = 0; i < entries.length; i += step) {
    const e = entries[i];
    const pkg = access.get(packageFileName(e.package));
    if (!pkg) continue;
    total++;
    const h = readPackageHeader(pkg, e.offset, packageFormat);
    if (h && h.type === e.type && h.number === e.number && isPackageHeaderPlausible(h, pkg)) good++;
  }
  return total ? good / total : 0;
}

/**
 * DIFF: a safety net the original doesn't have. Its two heuristics above assume an intact game (every volume
 * present; the first volume a gap-less chain of resources). When their answer doesn't explain the map entries
 * but another combination clearly does, use that one instead.
 */
function crossCheckFormats(access, version, notes) {
  const current = scoreFormats(access, version.MapFormat, version.PackageFormat);
  if (current >= 0.9) return;
  const sci0Style = version.MapFormat <= ResourceMapFormat.SCI0_LayoutSCI1;
  const mapFormats = sci0Style ? [ResourceMapFormat.SCI0, ResourceMapFormat.SCI0_LayoutSCI1] : [version.MapFormat];
  const packageFormats = version.MapFormat === ResourceMapFormat.SCI11
    ? [ResourcePackageFormat.SCI11]
    : [ResourcePackageFormat.SCI0, ResourcePackageFormat.SCI1, ResourcePackageFormat.SCI11];
  let best = null;
  let bestScore = current;
  for (const m of mapFormats) {
    for (const p of packageFormats) {
      const s = scoreFormats(access, m, p);
      if (s > bestScore + 0.25) {
        bestScore = s;
        best = [m, p];
      }
    }
  }
  if (best) {
    version.MapFormat = best[0];
    version.PackageFormat = best[1];
    notes.push('The resource map / package format could not be determined the usual way (missing or damaged volume files?); using the format that best matches the map entries.');
  } else if (version.PackageFormat >= ResourcePackageFormat.SCI2) {
    // Nothing fits. SCI2 packages aren't supported, so settle on the SCI1 reading and let loading report what's corrupt.
    version.PackageFormat = ResourcePackageFormat.SCI1;
    notes.push('The package files do not match any supported format; resources may be unreadable.');
  }
}

/**
 * DIFF: a safety net the original doesn't have. Its test ("does one of the first ten views use a method >= 2?")
 * stops working once those views have been edited and saved - we, like SCICompanion, save uncompressed - and
 * a wrong answer here makes every method 1 / 2 resource undecodable. So try a few such resources: if they
 * only decompress under the other numbering, that is the one in use.
 */
function crossCheckCompressionFormat(resources, version, notes) {
  const samples = [];
  let sawSCI1OnlyMethod = false;
  for (const e of resources._mapEntries('map')) {
    if (!isValidResourceType(e.type)) continue;
    const r = resources._packaged('map', e);
    const method = r.method;
    if (method === 3 || method === 4) sawSCI1OnlyMethod = true;
    if ((method === 1 || method === 2) && samples.length < 4) samples.push(r._load());
    if (samples.length >= 4) break;
  }
  const decodes = (format) => samples.filter((l) => {
    try {
      return decompressResource(l.raw, l.method, l.decompressedSize, { CompressionFormat: format }).length === l.decompressedSize;
    } catch {
      return false;
    }
  }).length;
  const other = version.CompressionFormat === CompressionFormat.SCI0 ? CompressionFormat.SCI1 : CompressionFormat.SCI0;
  let switchFormat = false;
  if (samples.length) switchFormat = decodes(version.CompressionFormat) === 0 && decodes(other) === samples.length;
  else if (sawSCI1OnlyMethod) switchFormat = version.CompressionFormat === CompressionFormat.SCI0;
  if (switchFormat) {
    version.CompressionFormat = other;
    notes.push('The compression format was worked out by trial decompression (the usual check, on the first views, gave an answer that does not fit the packaged resources).');
  }
}

// ---- compiled scripts (just enough of CompiledScript.cpp to find and walk code) -----------------

function cstringAt(bytes, offset) {
  let s = '';
  for (let p = offset; p < bytes.length && bytes[p] !== 0; p++) s += String.fromCharCode(bytes[p]);
  return s;
}

/** CompiledObject::Create_SCI0. `pos` is at the 0x1234 magic. Returns null where the original fails. */
function parseObjectSCI0(bytes, pos, isClass) {
  if (pos + 2 > bytes.length || u16(bytes, pos) !== 0x1234) return null; // e.g. KQ4, which uses a different format
  let p = pos + 6; // local var offset, function selector offset
  const numVars = u16(bytes, p);
  p += 2;
  const valuesAt = p;
  p += numVars * 2;
  if (isClass) p += numVars * 2; // property selector ids
  if (p + 2 > bytes.length) return null;
  const numMethods = u16(bytes, p);
  p += 2;
  const selectorsAt = p;
  p += numMethods * 2;
  p += 2; // "there is supposed to be a zero here"
  if (p + numMethods * 2 > bytes.length) return null;
  const methods = [];
  for (let i = 0; i < numMethods; i++) methods.push({ selector: u16(bytes, selectorsAt + i * 2), offset: u16(bytes, p + i * 2) });
  const nameOffset = numVars >= 4 ? u16(bytes, valuesAt + 6) : 0;
  return {
    offset: pos,
    isClass,
    species: numVars >= 3 ? u16(bytes, valuesAt) : 0,
    name: nameOffset ? cstringAt(bytes, nameOffset) : '',
    methods,
  };
}

/**
 * CompiledScript::_LoadSCI0_SCI1.
 * @returns {object|null} null where the original's Load() reports failure
 */
function loadScriptSCI0(bytes, version, { loadExports = true } = {}) {
  if (!bytes.length) return null;
  const script = { bytes, objects: [], exports: [], exportedObjects: [], codeSections: [] };
  let pos = version.HasOldSCI0ScriptHeader ? 2 : 0; // early scripts start with the local variable count
  for (;;) {
    const type = u16(bytes, pos);
    if (type === 0) break;
    if (pos + 4 > bytes.length) return null;
    const size = u16(bytes, pos + 2);
    if (size < 4) return null;
    const body = pos + 4;
    switch (type) {
      case 1: // instance
      case 6: { // class
        const object = parseObjectSCI0(bytes, body, type === 6);
        if (!object) return null;
        script.objects.push(object);
        break;
      }
      case 2:
        script.codeSections.push({ begin: body, end: Math.min(body + size - 4, bytes.length) });
        break;
      case 7:
        if (loadExports) {
          const count = u16(bytes, body);
          const width = version.IsExportWide ? 4 : 2;
          if (body + 2 + count * width > bytes.length) return null;
          for (let i = 0; i < count; i++) script.exports.push(u16(bytes, body + 2 + i * width));
        }
        break;
      default:
        break;
    }
    pos += size;
    if (pos > bytes.length) return null;
  }
  // Instances / classes that are in the export table (which points 8 bytes into the object).
  for (const o of script.objects) if (script.exports.includes(o.offset + 8)) script.exportedObjects.push(o.offset + 8);
  return script;
}

/** CompiledScript::_LoadSCI1_1 (script + heap pair). */
function loadScriptSCI11(bytes, heap) {
  if (!bytes.length) return null;
  const script = { bytes, objects: [], exports: [], exportedObjects: [], codeSections: [] };
  if (!heap) return script; // the original "succeeds" with nothing loaded
  const heapPointerListOffset = u16(bytes, 0);
  const heapPointers = new Set();
  const pointerCount = u16(bytes, heapPointerListOffset);
  for (let i = 0; i < pointerCount; i++) heapPointers.add(u16(bytes, heapPointerListOffset + 2 + i * 2));

  let pos = 6; // the list offset, then 4 bytes that might hold a preload flag
  const numExports = u16(bytes, pos);
  pos += 2;
  for (let i = 0; i < numExports && pos + 2 <= bytes.length; i++, pos += 2) {
    const offset = u16(bytes, pos);
    script.exports.push(offset);
    if (heapPointers.has(pos)) script.exportedObjects.push(offset);
  }
  let addressAfterLastObject = pos;

  // Heap: string pointer list offset, local variables, then the objects.
  let hp = 4 + u16(heap, 2) * 2;
  while (hp + 10 <= heap.length && u16(heap, hp) === 0x1234) {
    const numVars = u16(heap, hp + 2);
    const methodsOffset = u16(heap, hp + 6);
    const value = (i) => (i < numVars ? u16(heap, hp + i * 2) : 0);
    const numMethods = u16(bytes, methodsOffset);
    const methods = [];
    for (let i = 0; i < numMethods && methodsOffset + 2 + i * 4 + 4 <= bytes.length; i++) {
      methods.push({ selector: u16(bytes, methodsOffset + 2 + i * 4), offset: u16(bytes, methodsOffset + 4 + i * 4) });
    }
    const nameOffset = value(8);
    script.objects.push({
      offset: hp,
      isClass: (value(7) & 0x8000) !== 0,
      species: value(5),
      name: nameOffset ? cstringAt(heap, nameOffset) : '',
      methods,
    });
    addressAfterLastObject = Math.max(addressAfterLastObject, (methodsOffset + 2 + numMethods * 4) & 0xffff);
    hp += Math.max(numVars, 5) * 2;
  }
  // Everything between the last object's method table and the heap pointer list is taken to be code.
  if (addressAfterLastObject < heapPointerListOffset) {
    script.codeSections.push({ begin: addressAfterLastObject, end: Math.min(heapPointerListOffset, bytes.length) });
  }
  return script;
}

// Operand layout of the SCI0 - SCI1.1 instruction set (PMachine.cpp OpArgTypes_SCI0), indexed by opcode
// (the raw byte >> 1). 'v': a byte or a word depending on bit 0 of the raw opcode; 'b': always a byte.
const OPERANDS = (() => {
  const t = new Array(128).fill('');
  for (const op of [23, 24, 25, 26, 28, 31, 40, 44, 57, 58]) t[op] = 'v'; // bt bnt jmp ldi pushi link class rest lofsa lofss
  for (const op of [32, 33, 34, 43]) t[op] = 'vb'; // call callk callb super
  t[35] = 'vvb'; // calle
  t[37] = 'b'; // send
  t[42] = 'b'; // self
  t[45] = 'vv'; // lea
  for (let op = 49; op <= 56; op++) t[op] = 'v'; // pToa .. dpTos
  for (let op = 64; op <= 127; op++) t[op] = 'v'; // the load / store / inc / dec variable family
  return t;
})();
const OP_PUSHI = 28;
const OP_CALL = 32;
const OP_CALLK = 33;
const OP_LOFSA = 57;
const OP_LOFSS = 58;
const KQ5CD_BAD_EXPORT = 0xfffe;

function operandBytes(raw) {
  let n = 0;
  for (const kind of OPERANDS[raw >> 1]) n += kind === 'b' || (raw & 1) ? 1 : 2;
  return n;
}

/**
 * InspectCode: feeds each instruction in [begin, end) to `analyze(opcode, operands, pcAfterInstruction)`.
 * @returns {boolean} false if `analyze` asked to stop
 */
function inspectCode(bytes, begin, end, baseOffset, analyze) {
  let p = begin;
  let offset = baseOffset;
  end = Math.min(end, bytes.length);
  while (p < end) {
    const raw = bytes[p++];
    offset++;
    const operands = [];
    for (const kind of OPERANDS[raw >> 1]) {
      const size = kind === 'b' || (raw & 1) ? 1 : 2;
      if (p + size > bytes.length) return true;
      operands.push(size === 2 ? bytes[p] | (bytes[p + 1] << 8) : bytes[p]);
      p += size;
      offset += size;
    }
    if (!analyze(raw >> 1, operands, offset & 0xffff)) return false;
  }
  return true;
}

/** CompiledScript::FindInternalCallsTO: the targets of every `call` found by sweeping the code sections. */
function findInternalCalls(script) {
  const targets = new Set();
  const { bytes } = script;
  for (const section of script.codeSections) {
    let p = section.begin;
    while (p < section.end && p < bytes.length) {
      const raw = bytes[p++];
      const size = operandBytes(raw);
      if (raw >> 1 === OP_CALL && p + size <= bytes.length) {
        let rel = raw & 1 ? bytes[p] : bytes[p] | (bytes[p + 1] << 8);
        if ((raw & 1) && rel >= 0x80) rel |= 0xff00;
        targets.add((p + size + rel) & 0xffff);
      }
      p += size;
    }
  }
  return targets;
}

/**
 * InspectScriptCode: walks the methods of the objects matching `objectFilter` whose selector name matches
 * `methodFilter` and - when there's no object filter - the exported and internal procedures too.
 * @returns {boolean} false if `analyze` asked to stop
 */
function inspectScriptCode(script, selectorName, objectFilter, methodFilter, analyze) {
  const isProcedure = (offset) => !script.exportedObjects.includes(offset) && offset !== 0 && offset !== KQ5CD_BAD_EXPORT;
  const pointers = new Set();
  for (const o of script.objects) for (const m of o.methods) pointers.add(m.offset);
  for (const e of script.exports) if (isProcedure(e)) pointers.add(e);
  const internal = findInternalCalls(script);
  for (const e of script.exports) internal.delete(e);
  for (const i of internal) pointers.add(i);
  const sorted = [...pointers].sort((a, b) => a - b);

  // FindStartEndCode: a function runs to the next known code pointer, or to the end of its code section.
  const inspectFunction = (start) => {
    const section = script.codeSections.find((s) => start >= s.begin && start < s.end);
    if (!section) return true;
    const next = sorted[sorted.indexOf(start) + 1];
    const end = next === undefined ? section.end : Math.min(next, section.end);
    return inspectCode(script.bytes, start, end, start, analyze);
  };

  for (const o of script.objects) {
    if (objectFilter && objectFilter !== o.name) continue;
    for (const m of o.methods) {
      if (methodFilter && methodFilter !== selectorName(m.selector)) continue;
      if (!inspectFunction(m.offset)) return false;
    }
  }
  if (!objectFilter) {
    for (const e of script.exports) if (isProcedure(e) && !inspectFunction(e)) return false;
    for (const i of [...internal].sort((a, b) => a - b)) if (!inspectFunction(i)) return false;
  }
  return true;
}

/** _HasEarlySCI0Scripts: script 0 parses as a clean chain of sections only when read 2 bytes in. */
function hasEarlySCI0Scripts(resources) {
  const script0 = resources.mostRecent(ResourceType.Script, 0);
  if (!script0) return false;
  const bytes = script0.data;
  let offset = 2;
  while (bytes.length > offset) {
    const type = u16(bytes, offset);
    if (type === 0) {
      offset += 2;
      return offset === bytes.length; // reached the end
    }
    if (type >= 17) break; // invalid type
    const skip = u16(bytes, offset + 2);
    if (skip < 2) break; // invalid size
    offset += skip;
  }
  return false;
}

/** CompiledScript::DetectIfExportsAreWide: is the export block (type 7) of script 0 made of 16 or 32-bit entries? */
function detectIfExportsAreWide(bytes, version) {
  let pos = version.HasOldSCI0ScriptHeader ? 2 : 0;
  while (pos + 2 <= bytes.length) {
    const type = u16(bytes, pos);
    if (type === 0) break;
    if (pos + 4 > bytes.length) break;
    const size = u16(bytes, pos + 2);
    if (size < 4) break;
    if (type === 7) {
      const numExports = u16(bytes, pos + 4);
      const dataRemaining = (size - 6) & 0xffff;
      if (dataRemaining === numExports * 2) return false;
      if (dataRemaining === numExports * 4) return true;
    }
    pos += size;
  }
  return false;
}

/** _DetectIsExportWide */
function detectIsExportWide(resources, version) {
  // This used to be SCI0_LayoutSCI1, but LSL1-VGA was incorrectly detected as non-wide exports.
  // DIFF: the original returns false for every ResourceMapFormat.SCI0 game. But a small game whose map could
  // be read with either bit layout (one volume, offsets below 64MB - the LSL1-VGA demo, say) is detected as
  // ResourceMapFormat.SCI0 too, and would then have its 32-bit export table misread. So plain SCI0 games
  // (SCI0 compression, EGA) are not wide, and anything newer gets its script 0 looked at.
  if (version.MapFormat <= ResourceMapFormat.SCI0
    && version.CompressionFormat === CompressionFormat.SCI0 && version.ViewFormat === ViewFormat.EGA) return false;
  if (version.SeparateHeapResources) return false;
  // Now we're left with the middle ones, which sometimes were 32-bit.
  const script0 = resources.mostRecent(ResourceType.Script, 0);
  return script0 ? detectIfExportsAreWide(script0.data, version) : false;
}

/**
 * _DetectLofsaFormat: looks for a lofsa / lofss whose operand only makes sense as an absolute offset, or only
 * as a pc-relative one.
 */
function detectLofsaFormat(resources, version) {
  let lofsa = null; // 'absolute' | 'relative'
  const heaps = new Map();
  if (version.SeparateHeapResources) {
    for (const h of resources.resources(ResourceType.Heap, { patches: true })) heaps.set(h.number, h);
  }
  for (const blob of resources.resources(ResourceType.Script)) {
    let script;
    try {
      // Exports aren't loaded for SCI0-format scripts: reading them depends on IsExportWide, which isn't known yet.
      script = version.SeparateHeapResources
        ? loadScriptSCI11(blob.data, heaps.get(blob.number)?.data)
        : loadScriptSCI0(blob.data, version, { loadExports: false });
    } catch {
      script = null;
    }
    if (!script) continue;
    const size = script.bytes.length & 0xffff;
    const signedSize = (size << 16) >> 16;
    const keepGoing = inspectScriptCode(script, () => '', '', '', (opcode, operands, pc) => {
      if (opcode !== OP_LOFSA && opcode !== OP_LOFSS) return true;
      const absoluteOffset = operands[0];
      const finalRelativeOffset = ((pc + operands[0]) << 16) >> 16; // int16 arithmetic, as the original
      if (absoluteOffset > size) {
        lofsa = 'relative'; // out of bounds as an absolute offset, so it must be a relative signed offset
        return false;
      }
      if (finalRelativeOffset < 0 || finalRelativeOffset >= signedSize) {
        lofsa = 'absolute'; // interpreting it as a relative signed offset puts us outside the script
        return false;
      }
      return true;
    });
    if (!keepGoing) break;
  }
  // If we couldn't figure it out, guess. The 1990 Christmas Card demo needs this (it has limited code).
  return lofsa === 'absolute';
}

// ---- vocab 996 / 997 (cf. Vocab99x.cpp) ---------------------------------------------------------

/** SelectorTable::_Create: selector index -> name. */
function readSelectorNames(bytes, version) {
  const names = [];
  const total = u16(bytes, 0) + 1;
  let firstBadOffset = 0;
  for (let i = 0; i < total && 2 + i * 2 + 2 <= bytes.length; i++) {
    const offset = u16(bytes, 2 + i * 2);
    if (offset === firstBadOffset) {
      names.push(null);
    } else if (offset + 2 <= bytes.length) {
      // length-prefixed (and NUL terminated) string
      const length = u16(bytes, offset);
      let s = '';
      for (let p = offset + 2; s.length < length && p < bytes.length && bytes[p] !== 0; p++) s += String.fromCharCode(bytes[p]);
      if (s === 'BAD SELECTOR') {
        names.push(null);
        firstBadOffset = offset;
      } else {
        names.push(s);
      }
    }
    if (version.HasOldSCI0ScriptHeader) names.push(null); // early KQ4 only has "even" selector values
  }
  return names;
}

/** SpeciesTable::_Create: species index -> script number (4-byte entries: unknown word, script number). */
function readClassTable(bytes) {
  const scripts = [];
  for (let p = 0; p + 4 <= bytes.length; p += 4) scripts.push(u16(bytes, p + 2));
  return scripts;
}

/**
 * _DetectSoundType: mirrors (a simplified version of) what ScummVM does - look at which DoSound sub-function
 * Sound::play calls.
 */
function detectSoundType(resources, version) {
  const selectorBlob = resources.mostRecent(ResourceType.Vocab, VOCAB_SELECTOR_NAMES);
  const classTableBlob = resources.mostRecent(ResourceType.Vocab, VOCAB_CLASS_TABLE);
  if (!selectorBlob || !classTableBlob) return; // GlobalCompiledScriptLookups::Load fails: leave the format alone
  const selectors = readSelectorNames(selectorBlob.data, version);
  const selectorName = (i) => selectors[i] ?? `selector${i}`;
  const classTable = readClassTable(classTableBlob.data);

  // GlobalClassTable::_Create: find the script that really defines the class called "Sound".
  const heaps = new Map();
  if (version.SeparateHeapResources) {
    for (const h of resources.resources(ResourceType.Heap, { patches: true })) heaps.set(h.number, h);
  }
  let soundScript = null;
  for (const blob of resources.resources(ResourceType.Script, { patches: true })) {
    let script = null;
    try {
      if (version.SeparateHeapResources) {
        const heap = heaps.get(blob.number);
        if (heap) script = loadScriptSCI11(blob.data, heap.data);
      } else {
        script = loadScriptSCI0(blob.data, version);
      }
    } catch {
      script = null;
    }
    if (!script) continue;
    if (script.objects.some((o) => o.isClass && o.name === 'Sound' && classTable[o.species] === blob.number)) soundScript = script;
  }
  if (!soundScript) return;

  let soundFormat = SoundFormat.SCI0;
  let pushiParam = 0;
  inspectScriptCode(soundScript, selectorName, 'Sound', 'play', (opcode, operands) => {
    if (opcode === OP_PUSHI) {
      pushiParam = operands[0];
    } else if (opcode === OP_CALLK && operands[0] === 45) { // DoSound (SCI1)
      soundFormat = pushiParam === 1 ? SoundFormat.SCI0 : SoundFormat.SCI1;
      return false;
    }
    return true;
  });
  version.SoundFormat = soundFormat;
}

// ---- views, audio maps -----------------------------------------------------------------------

/** _DetectViewVGAVersion: VGA1.1 views have a 16+ byte header, 16+ byte loop headers and 32+ byte cel headers. */
function detectViewVGAVersion(resources, version) {
  let remainingToCheck = 5;
  for (const view of resources.resources(ResourceType.View)) {
    const data = view.data;
    if (data.length >= 16) {
      const headerSize = u16(data, 0);
      const loopHeaderSize = data[12];
      const celHeaderSize = data[13];
      if (headerSize >= 16 && loopHeaderSize >= 16 && celHeaderSize >= 32) {
        remainingToCheck--;
        if (remainingToCheck) continue; // still possibly VGA1.1 views
      }
    }
    break;
  }
  return remainingToCheck === 0 ? ViewFormat.VGA1_1 : ViewFormat.VGA1;
}

/**
 * AudioMap.cpp _DetermineAudioMapVersion: the entry size shows in how many 0xFF bytes terminate the map.
 * @returns {number} an AudioMapVersion
 * @throws if the format is unknown
 */
export function determineAudioMapVersion(resourceNumber, mainAudioMapResourceNumber, data) {
  let ffCount = 0;
  for (let i = data.length - 1; i >= 0 && data[i] === 0xff; i--) ffCount++;
  if (mainAudioMapResourceNumber === resourceNumber) {
    if (resourceNumber === 65535) {
      if (ffCount >= 6) return AudioMapVersion.SixBytes;
      if (ffCount === 5) return AudioMapVersion.FiveBytes;
    } else if (resourceNumber === 0) {
      // LB2 (non-CD), and apparently the Mother Goose SCI1.1 remake.
      if (ffCount >= 8) return AudioMapVersion.EightBytes;
    }
  } else {
    // A map with noun/verb/cond/seq sync information: maps a message tuple to an audio (speech) resource.
    if (ffCount >= 11) return AudioMapVersion.SyncMapLate;
    if (ffCount >= 10) return AudioMapVersion.SyncMapEarly;
  }
  throw new Error('Unknown audio map format');
}

function detectAudioMaps(resources, version) {
  let audioMap65535 = null;
  let audioMap0 = null;
  let audioMapOther = null;
  // Usually the audio map is 65535. Sometimes (LB2, non-CD version) it is 0.
  for (const map of resources.resources(ResourceType.AudioMap, { patches: true })) {
    if (map.number === 65535) audioMap65535 = map;
    else if (map.number === 0) audioMap0 = map;
    else {
      // Something *other* than 0 or 65535: this game has per-module (base 36) audio maps.
      version.HasSyncResources = true;
      audioMapOther = map;
    }
  }
  let main;
  let base36;
  // If we found neither 65535 nor 0, that's fine. 65535 may be a patch file.
  if (audioMap65535 || !audioMap0) {
    version.AudioMapResourceNumber = 65535;
    main = audioMap65535;
    base36 = audioMapOther ?? audioMap0;
  } else {
    version.AudioMapResourceNumber = 0;
    main = audioMap0;
    base36 = audioMapOther ?? audioMap65535;
  }
  // Work out the format of the audio maps, in case one needs to be made from scratch later.
  // DIFF: the original parses the maps with a version snapshot in which AudioMapResourceNumber is still 65535,
  // so a main map numbered 0 is misread as a sync map (and its version left at None). The intent is used here.
  try {
    if (main) version.MainAudioMapVersion = determineAudioMapVersion(main.number, version.AudioMapResourceNumber, main.data);
    if (base36) version.Base36AudioMapVersion = determineAudioMapVersion(base36.number, version.AudioMapResourceNumber, base36.data);
  } catch {
    // leave whatever wasn't determined at its default
  }
}

// ---- SniffSCIVersion ---------------------------------------------------------------------------

/**
 * @param {Map<string, Uint8Array>|Function|{get: Function, names?: Function}} files the game folder: a Map of
 *        path -> bytes, or an accessor `{ get(name), names() }` (case-insensitive `get`; `names` lists the
 *        top-level files, needed to see patch files). A bare `(name) => bytes` function also works, in which
 *        case patch files are not consulted.
 * @param {{ini?: {get: (section: string, key: string) => string|undefined}}} [options] `ini` is game.ini,
 *        which can override a detected trait ([Version] UsesPolygons).
 * @returns {{version: object, notes: string[]}} a mutable SCIVersion, and remarks worth showing the user
 * @throws if there is no resource.map, or it is not an SCI0 - SCI1.1 map
 */
export function detectVersionDetailed(files, options = {}) {
  const access = makeFileAccess(files);
  const notes = [];
  const exists = (name) => access.get(name) !== undefined;

  // Just as a start...
  const version = cloneVersion(sciVersion0);

  // Audio volume name is easy.
  const hasAud = exists('resource.aud');
  const hasSfx = exists('resource.sfx');
  version.AudioVolumeName = hasAud
    ? (hasSfx ? AudioVolumeName.Both : AudioVolumeName.Aud)
    : (hasSfx ? AudioVolumeName.Sfx : AudioVolumeName.None);
  // Some games (e.g. SQ6) have wave files as the audio format.
  if (version.AudioVolumeName !== AudioVolumeName.None) {
    // When both volumes are present, regular (non base 36) audio lives in resource.sfx.
    const main = access.get(version.AudioVolumeName === AudioVolumeName.Aud ? 'resource.aud' : 'resource.sfx');
    version.AudioIsWav = !!main && main.length >= 4 && main[0] === 0x52 && main[1] === 0x49 && main[2] === 0x46 && main[3] === 0x46; // "RIFF"
  }

  // Is there a message file?
  version.MessageMapSource = exists('message.map')
    ? MessageMapSource.MessageMap
    : (exists('altres.map') ? MessageMapSource.AltResMap : MessageMapSource.Included);

  version.MapFormat = detectMapFormatAndLayout(access, notes);
  version.PackageFormat = detectPackageFormat(access, version.MapFormat);
  crossCheckFormats(access, version, notes);

  // Use resource.000 as the default package file, or resource.001 if there is no resource.000.
  version.DefaultVolumeFile = exists(packageFileName(0)) ? 0 : 1;

  const resources = new ResourceEnumerator(access, version);
  const attempt = (fn) => {
    try {
      fn();
    } catch {
      // Detection has to be robust: a trait we can't work out keeps its current value.
    }
  };

  // See if this is a version that uses hep files. (This doesn't always correspond to ResourceMapFormat.SCI11:
  // PQ1-VGA has an SCI1 map, but separate heap resources.)
  if (version.MapFormat >= ResourceMapFormat.SCI1) {
    attempt(() => { version.SeparateHeapResources = resources.hasAnyPackaged(ResourceType.Heap); });
  }

  // More about messages...
  version.SupportsMessages = version.MessageMapSource !== MessageMapSource.Included || version.SeparateHeapResources;
  if (version.MessageMapSource === MessageMapSource.Included && version.MapFormat >= ResourceMapFormat.SCI1) {
    attempt(() => { if (resources.hasAnyPackaged(ResourceType.Message)) version.SupportsMessages = true; });
  }

  // If there is a palette resource, we *may* have VGA pics and views.
  attempt(() => { version.HasPalette = resources.hasAnyPackaged(ResourceType.Palette); });

  // Test the first few views for their compression method. Though 2 is a valid method for
  // CompressionFormat.SCI0 (Huffman), it is apparently not used with views - so anything >= 2 means the newer
  // numbering (which also covers "early SCI1" EGA games).
  attempt(() => {
    let remainingToCheck = 10;
    for (const view of resources.resources(ResourceType.View)) {
      if (!remainingToCheck) break;
      if (view.method >= 2) {
        version.CompressionFormat = CompressionFormat.SCI1;
        break;
      }
      remainingToCheck--;
    }
  });

  attempt(() => crossCheckCompressionFormat(resources, version, notes));

  // The presence of a palette does not necessarily mean a VGA game: some SCI1 EGA games have palettes left in
  // them from their conversion from VGA. So check the 2nd byte of a view, which is 0x80 for early VGA views.
  // (This has to come after the compression format detection above.)
  if (version.HasPalette) {
    let mustBeVGA = version.MapFormat >= ResourceMapFormat.SCI11 || version.SeparateHeapResources;
    if (!mustBeVGA) {
      attempt(() => {
        for (const view of resources.resources(ResourceType.View)) {
          const data = view.data;
          if (data.length >= 2) {
            mustBeVGA = data[1] === 0x80;
            break;
          }
        }
      });
    }
    if (mustBeVGA) {
      version.PicFormat = PicFormat.VGA1;
      version.ViewFormat = ViewFormat.VGA1; // made more specific below
    }
  }

  let needSoundAutoDetect = true;
  if (version.ViewFormat !== ViewFormat.EGA) {
    attempt(() => { version.ViewFormat = detectViewVGAVersion(resources, version); });
    // ASSUMPTION: all VGA games use SCI1 sound.
    version.SoundFormat = SoundFormat.SCI1;
    needSoundAutoDetect = false;
  } else if (version.MapFormat <= ResourceMapFormat.SCI0 && version.PackageFormat <= ResourcePackageFormat.SCI0) {
    // The reverse is not true (Hoyle is EGA and uses SCI1 sounds), but if both the map and the package format
    // are SCI0, assume SCI0 sound - so that fan-made games are never misdetected.
    version.SoundFormat = SoundFormat.SCI0;
    needSoundAutoDetect = false;
    // DIFF: SCI01 / SCI1 EGA games that still use the SCI0 map and package layouts (QFG2, the 1990 Christmas
    // card) have SCI1 sounds. They're recognizable by their SCI1 compression numbering, which no fan-made SCI0
    // game has, so in that case let the sound resources themselves decide.
    if (version.CompressionFormat === CompressionFormat.SCI1) {
      attempt(() => {
        const votes = [0, 0];
        for (const sound of resources.resources(ResourceType.Sound)) {
          votes[detectSoundFormat(sound.data, SoundFormat.SCI0) === SoundFormat.SCI1 ? 1 : 0]++;
          if (votes[0] + votes[1] >= 8) break;
        }
        if (votes[1] > votes[0]) version.SoundFormat = SoundFormat.SCI1;
      });
    }
  }

  version.GrayScaleCursors = version.ViewFormat !== ViewFormat.EGA;

  // As long as it's not EGA, detect the picture format: VGA1.1 pics start with their header size, 0x26.
  if (version.PicFormat !== PicFormat.EGA) {
    attempt(() => {
      for (const pic of resources.resources(ResourceType.Pic)) {
        if (u16(pic.data, 0) === 0x26) version.PicFormat = PicFormat.VGA1_1;
        break;
      }
    });
  }

  // lofsa changed behaviour after SCI0.
  if (version.MapFormat <= ResourceMapFormat.SCI0 && version.ViewFormat === ViewFormat.EGA) {
    version.lofsaOpcodeIsAbsolute = false; // "early" SCI0
  } else if (version.MapFormat >= ResourceMapFormat.SCI11) {
    version.lofsaOpcodeIsAbsolute = true;
  } else {
    attempt(() => { version.lofsaOpcodeIsAbsolute = detectLofsaFormat(resources, version); });
  }

  attempt(() => { version.IsExportWide = detectIsExportWide(resources, version); });

  // Which is the parser vocab? If vocab 0 is present it's 0. Otherwise it's 900 (or there is none).
  attempt(() => {
    version.MainVocabResource = resources.mostRecent(ResourceType.Vocab, 0) ? 0 : 900;
    version.HasSaidVocab = resources.existsInPackage(ResourceType.Vocab, version.MainVocabResource);
  });

  if (version.MapFormat === ResourceMapFormat.SCI0) {
    attempt(() => { version.HasOldSCI0ScriptHeader = hasEarlySCI0Scripts(resources); });
  }

  // Not sure about this, but it seems reasonable.
  version.sci11Palettes = version.ViewFormat === ViewFormat.VGA1_1;

  // ASSUMPTION: VGA views means fonts can have extended chars.
  version.FontExtendedChars = version.ViewFormat !== ViewFormat.EGA;

  // If there is an audio map other than the main one, the game has sync (and base 36 audio) resources.
  version.HasSyncResources = false;
  if (version.AudioVolumeName !== AudioVolumeName.None) attempt(() => detectAudioMaps(resources, version));

  if (needSoundAutoDetect) attempt(() => detectSoundType(resources, version));

  version.UsesPolygons = version.PicFormat !== PicFormat.EGA;
  const polygons = options.ini?.get('Version', 'UsesPolygons');
  if (polygons !== undefined) version.UsesPolygons = polygons === 'true';

  // _DetectKernelSet: the kernel names are listed in vocab 999 (typical for SCI0), or else SCI0 and SCI1 use
  // roughly the same built-in table.
  attempt(() => {
    version.Kernels = resources.existsInPackage(ResourceType.Vocab, VOCAB_KERNEL_NAMES) ? KernelSet.Provided : KernelSet.SCI0SCI1;
  });

  return { version, notes };
}

/**
 * As detectVersionDetailed, but returns just the version.
 * @returns {object} a mutable SCIVersion
 */
export function detectVersion(files, options) {
  return detectVersionDetailed(files, options).version;
}
