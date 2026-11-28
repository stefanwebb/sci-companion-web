// In-memory model of an SCI game folder.
//
// A game is a virtual file system (path -> bytes) plus the list of resources found in its resource sources:
//   - resource.map + resource.NNN package files,
//   - message.map + resource.msg, or altres.map + altres.NNN (messages, when `version.MessageMapSource` says so),
//   - loose patch files in the game folder ("view.000", "12.v56"), which override packaged resources.
// (Audio volumes - resource.aud / resource.sfx - are handled elsewhere and are never touched here.)
//
// Nothing here touches the DOM or storage: persistence layers observe `changedFiles` / `deletedFiles`
// (and the 'change' event).
//
// Saving is conservative: `flush()` rewrites only the volume files that hold a changed resource, keeps every
// other volume byte-for-byte, and carries over map entries it could not load (missing volumes, exotic types).

import { IniFile } from './ini.js';
import { ByteWriter, bytesToString, stringToBytes } from './stream.js';
import { ResourceType, resourceInfo, isValidResourceType, parsePatchFileName, getPatchFileName } from './resource-types.js';
import { ResourceMapFormat, MessageMapSource, describeVersion, getMaximumResourceNumber } from './version.js';
import {
  MAP_SOURCES, readMapEntries, readMapGap, writeMapEntries, readPackageHeader, writePackageHeader,
  isPackageWordAligned, maxPackagedResourceSize, parsePatchFile, makePatchFile, makePatchHeader,
} from './resource-map.js';
import { detectVersionDetailed } from './version-detection.js';
import { decompressResource, compressionMethodName } from './codecs.js';

export { parsePatchFile, makePatchFile };

/** Where a resource is stored. `Map`, `MessageMap` and `AltMap` are "packaged" sources (a map + volume files). */
export const ResourceSource = Object.freeze({
  Map: 'map',
  Patch: 'patch',
  MessageMap: 'message-map',
  AltMap: 'alt-map',
});

const MAX_DETAILED_WARNINGS = 40;

// When several sources hold a resource, the interpreter (and SCICompanion) prefer patch files, then the
// message map, then resource.map.
const sourceRank = (source) => (source === ResourceSource.Patch ? 0 : source === ResourceSource.Map ? 2 : 1);

export class ResourceBlob {
  constructor(init) {
    this.type = init.type;
    this.number = init.number;
    this.package = init.package ?? 0;
    /** Compression method of `raw`. */
    this.method = init.method ?? 0;
    /** Payload exactly as stored in the package (possibly compressed). */
    this.raw = init.raw;
    this.decompressedSize = init.decompressedSize ?? init.raw.length;
    /** A ResourceSource value. */
    this.source = init.source ?? ResourceSource.Map;
    /** For patch-file resources: the path of the file inside the game folder. */
    this.path = init.path ?? null;
    /** For patch-file resources: the header bytes that precede the payload in the file. */
    this.patchHeader = init.patchHeader ?? null;
    this.version = init.version;
    // Stored resources are their own data (unless the header's two sizes disagree: then `data` sorts it out).
    this._data = !this.method && this.raw.length === this.decompressedSize ? this.raw : null;
    this.error = null;
    // Packaged resources: where the resource sat in its volume / map when loaded (null for new ones).
    this._offset = init.offset ?? null;
    this._order = init.order ?? 0;
  }

  get id() { return `${resourceInfo[this.type].id}:${this.number}`; }
  get compressedSize() { return this.raw.length; }
  get isPatch() { return this.source === ResourceSource.Patch; }

  /** The game-folder file that holds this resource: "resource.001", "resource.msg", "12.v56"... */
  get file() {
    return MAP_SOURCES[this.source] ? MAP_SOURCES[this.source].volumeFile(this.package) : this.path;
  }

  /** Display name of the compression used for `raw`: "None", "LZW", "Huffman", "DCL"... */
  get compression() { return compressionMethodName(this.method, this.version); }

  /** Decompressed payload. Throws if the compression method is unsupported or the data is corrupt. */
  get data() {
    if (!this._data) {
      try {
        this._data = decompressResource(this.raw, this.method, this.decompressedSize, this.version, this.type);
      } catch (e) {
        this.error = e;
        throw e;
      }
    }
    return this._data;
  }
}

export class Game extends EventTarget {
  /**
   * @param {Map<string, Uint8Array>} files path (forward slashes, relative to the game folder) -> contents
   * @throws if the folder has no resource.map that can be understood (not an SCI0 - SCI1.1 game)
   */
  constructor(files) {
    super();
    this.files = files;
    this._lower = new Map();
    for (const key of files.keys()) this._lower.set(key.toLowerCase(), key);
    /** Paths written / removed since the last call to takePendingChanges(). */
    this.changedFiles = new Set();
    this.deletedFiles = new Set();
    /** Problems found while loading (missing volumes, corrupt map entries...). Loading itself doesn't throw for these. */
    this.warnings = [];
    this._loadIni();
    const detected = detectVersionDetailed({
      get: (name) => this.readFile(name),
      names: () => [...this.files.keys()].filter((k) => !k.includes('/')),
    }, { ini: this.ini });
    this.version = detected.version;
    this.warnings.push(...detected.notes);
    /** @type {ResourceBlob[]} */
    this.resources = [];
    this._resourcesDirty = false;
    /** Per packaged source: the map entries that aren't loaded as blobs, and what needs rewriting. */
    this._sources = new Map();
    this._newOrder = -1;
    this._loadResources();
  }

  // ---- files -------------------------------------------------------------------------------

  /** Case-insensitive lookup of the real stored path. */
  findFile(name) { return this._lower.get(name.toLowerCase()); }
  hasFile(name) { return this._lower.has(name.toLowerCase()); }

  readFile(name) {
    const key = this._lower.get(name.toLowerCase());
    return key === undefined ? undefined : this.files.get(key);
  }

  readTextFile(name) {
    const bytes = this.readFile(name);
    return bytes === undefined ? undefined : bytesToString(bytes);
  }

  writeFile(name, bytes, { silent = false } = {}) {
    const key = this._lower.get(name.toLowerCase()) ?? name;
    this._lower.set(key.toLowerCase(), key);
    this.files.set(key, bytes);
    this.changedFiles.add(key);
    this.deletedFiles.delete(key);
    if (!silent) this._emit('files', { path: key });
    return key;
  }

  writeTextFile(name, text, options) { return this.writeFile(name, stringToBytes(text), options); }

  deleteFile(name, { silent = false } = {}) {
    const key = this._lower.get(name.toLowerCase());
    if (key === undefined) return false;
    this._lower.delete(key.toLowerCase());
    this.files.delete(key);
    this.changedFiles.delete(key);
    this.deletedFiles.add(key);
    if (!silent) this._emit('files', { path: key });
    return true;
  }

  /** Paths under a folder (e.g. "src/"), optionally filtered by extension. */
  listFiles(prefix = '', ext = null) {
    const p = prefix.toLowerCase();
    const out = [];
    for (const key of this.files.keys()) {
      const lower = key.toLowerCase();
      if (!lower.startsWith(p)) continue;
      if (ext && !lower.endsWith(ext)) continue;
      out.push(key);
    }
    return out.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
  }

  /** Hands the accumulated file changes to a persistence layer and resets the tracking sets. */
  takePendingChanges() {
    this.flush();
    const changed = [...this.changedFiles];
    const deleted = [...this.deletedFiles];
    this.changedFiles.clear();
    this.deletedFiles.clear();
    return { changed, deleted };
  }

  get hasPendingChanges() {
    return this._resourcesDirty || this.changedFiles.size > 0 || this.deletedFiles.size > 0;
  }

  // ---- game.ini ----------------------------------------------------------------------------

  _loadIni() {
    this.ini = new IniFile(this.readTextFile('game.ini') ?? '');
  }

  _saveIni() {
    this.writeTextFile(this.findFile('game.ini') ?? 'game.ini', this.ini.toString(), { silent: true });
  }

  get name() { return this.ini.get('Game', 'Name', 'Untitled game'); }
  set name(value) {
    this.ini.set('Game', 'Name', value);
    this._saveIni();
    this._emit('meta');
  }

  get versionLabel() { return describeVersion(this.version); }
  get maxResourceNumber() { return getMaximumResourceNumber(this.version); }

  /** The largest resource (in bytes) that fits in this game's package files. */
  get maxResourceSize() { return maxPackagedResourceSize(this.version); }

  /**
   * Whether new resources are saved as patch files rather than into the packages
   * (game.ini [Game] SaveToPatchFiles, as in SCICompanion). Messages of games with a message map always go there.
   */
  get savesToPatchFiles() { return (this.ini.get('Game', 'SaveToPatchFiles', 'false') ?? '').toLowerCase() === 'true'; }
  set savesToPatchFiles(value) {
    this.ini.set('Game', 'SaveToPatchFiles', value ? 'true' : 'false');
    this._saveIni();
    this._emit('meta');
  }

  /** The friendly name assigned to a resource in game.ini, e.g. [View] n000=Ego. */
  getResourceName(type, number) {
    const info = resourceInfo[type];
    return this.ini.get(info.title, `n${String(number).padStart(3, '0')}`)
      ?? this.ini.get(info.title, `n${number}`)
      ?? null;
  }

  setResourceName(type, number, name) {
    const info = resourceInfo[type];
    const key = `n${String(number).padStart(3, '0')}`;
    if (name) this.ini.set(info.title, key, name);
    else this.ini.delete(info.title, key);
    this._saveIni();
    this._emit('resources', { type, number });
  }

  /** "Ego" if named, else the patch-style name like "view.000". */
  displayName(type, number) {
    return this.getResourceName(type, number) ?? getPatchFileName(type, number, this.version);
  }

  // ---- loading -----------------------------------------------------------------------------

  /** The packaged source that holds messages apart from resource.map, if this game has one. */
  get messageSource() {
    if (this.version.MessageMapSource === MessageMapSource.MessageMap) return ResourceSource.MessageMap;
    if (this.version.MessageMapSource === MessageMapSource.AltResMap) return ResourceSource.AltMap;
    return null;
  }

  _warn(counter, message) {
    counter.count++;
    if (counter.count <= MAX_DETAILED_WARNINGS) this.warnings.push(message);
    else counter.suppressed++;
  }

  _loadResources() {
    const counter = { count: 0, suppressed: 0 };
    const safely = (what, fn) => {
      try {
        fn();
      } catch (e) {
        this.warnings.push(`${what}: ${e.message}`);
      }
    };
    safely('Could not read resource.map', () => this._loadMapSource(ResourceSource.Map, null, counter));
    const messageSource = this.messageSource;
    if (messageSource && this.hasFile(MAP_SOURCES[messageSource].mapFile)) {
      // As SCICompanion, only message resources are taken from message.map / altres.map.
      safely(`Could not read ${MAP_SOURCES[messageSource].mapFile}`, () => this._loadMapSource(messageSource, ResourceType.Message, counter));
    }
    safely('Could not read the patch files', () => this._loadPatchFiles(counter));
    if (counter.suppressed) this.warnings.push(`...and ${counter.suppressed} more problems like the above.`);
  }

  /**
   * Reads one map + volumes pair. Every map entry ends up either as a ResourceBlob or as an "opaque" entry
   * that is preserved when saving.
   * @param {string} kind a packaged ResourceSource
   * @param {number|null} onlyType if set, entries of other types are kept opaque
   */
  _loadMapSource(kind, onlyType, counter) {
    const version = this.version;
    const desc = MAP_SOURCES[kind];
    const state = { kind, opaque: [], gap: new Uint8Array(0), dirtyVolumes: new Set() };
    this._sources.set(kind, state);
    const map = this.readFile(desc.mapFile);
    if (!map) return;
    const entries = readMapEntries(map, version.MapFormat);
    state.gap = readMapGap(map, version.MapFormat);

    const seen = new Set();
    const missing = new Map();
    let duplicates = 0;
    entries.forEach((e, order) => {
      const volume = desc.volumeFile(e.package);
      const label = isValidResourceType(e.type) ? `${resourceInfo[e.type].id} ${e.number}` : `type ${e.type} #${e.number}`;
      const opaque = { type: e.type, number: e.number, package: e.package, _offset: e.offset, _order: order, segment: null };
      const pkg = this.readFile(volume);
      if (!pkg) {
        missing.set(volume, (missing.get(volume) ?? 0) + 1);
        state.opaque.push(opaque);
        return;
      }
      const h = readPackageHeader(pkg, e.offset, version.PackageFormat);
      if (!h || h.compressedSize < 0 || h.dataOffset + h.compressedSize > pkg.length) {
        this._warn(counter, `Corrupt map entry for ${label}: it points outside ${volume}`);
        state.opaque.push(opaque);
        return;
      }
      if (!isValidResourceType(e.type) || (onlyType !== null && e.type !== onlyType)) {
        // We know where this resource starts and ends, so it can be carried along even though it isn't loaded.
        opaque.segment = pkg.slice(e.offset, h.dataOffset + h.compressedSize);
        state.opaque.push(opaque);
        return;
      }
      // Maps of SCI0 games edited with SCI Studio / SCICompanion list older versions of a resource after the
      // current one, and multi-disk games list a resource once per volume. Keep the first entry per volume.
      const key = `${e.type}:${e.number}:${volume}`;
      if (seen.has(key)) {
        duplicates++;
        state.opaque.push(opaque); // superseded (no segment): dropped if its volume is ever rewritten
        return;
      }
      seen.add(key);
      if (h.type !== e.type) {
        this._warn(counter, `${label} in ${volume} has a header for a ${resourceInfo[h.type]?.id ?? `type ${h.type}`} resource; the data may be corrupt`);
      }
      this.resources.push(new ResourceBlob({
        // As in SCICompanion, the map (not the package header) decides what a resource is.
        type: e.type,
        number: e.number,
        package: e.package,
        method: h.method,
        // Copy so the blob stays valid after the package file is rewritten.
        raw: pkg.slice(h.dataOffset, h.dataOffset + h.compressedSize),
        decompressedSize: h.decompressedSize,
        source: kind,
        version,
        offset: e.offset,
        order,
      }));
    });
    for (const [volume, count] of missing) {
      this.warnings.push(`Missing ${volume}: ${count} resource${count === 1 ? '' : 's'} listed in ${desc.mapFile} ${count === 1 ? 'is' : 'are'} unavailable`);
    }
    if (duplicates && version.MapFormat >= ResourceMapFormat.SCI1) {
      this.warnings.push(`${desc.mapFile} lists ${duplicates} resource${duplicates === 1 ? '' : 's'} more than once; the first entry is used`);
    }
  }

  _loadPatchFiles(counter) {
    for (const path of this.files.keys()) {
      if (path.includes('/')) continue;
      const parsed = parsePatchFileName(path);
      if (!parsed) continue;
      const patch = parsePatchFile(this.files.get(path));
      if (!patch) {
        this._warn(counter, `${path} is named like a patch file but doesn't have a valid resource header; ignored`);
        continue;
      }
      if (patch.type !== parsed.type) {
        this._warn(counter, `${path} is named like a ${resourceInfo[parsed.type].id} patch but its header says ${resourceInfo[patch.type].id}; treating it as ${resourceInfo[patch.type].id} ${parsed.number}`);
      }
      this.resources.push(new ResourceBlob({
        type: patch.type, // as SCICompanion: the header's type byte, not the file name, decides
        number: parsed.number,
        package: 0,
        raw: patch.payload,
        source: ResourceSource.Patch,
        path,
        patchHeader: patch.header,
        version: this.version,
      }));
    }
  }

  // ---- resources ---------------------------------------------------------------------------

  /**
   * The effective resources of a type: one per number (patch files win over the message map, which wins over
   * resource.map), sorted by number.
   * @returns {ResourceBlob[]}
   */
  list(type) {
    const byNumber = new Map();
    for (const r of this.resources) {
      if (r.type !== type) continue;
      const existing = byNumber.get(r.number);
      if (!existing || sourceRank(r.source) < sourceRank(existing.source)) byNumber.set(r.number, r);
    }
    return [...byNumber.values()].sort((a, b) => a.number - b.number);
  }

  /** Every stored copy of a resource (packaged copies in each volume plus any patch file). */
  copies(type, number) {
    return this.resources.filter((r) => r.type === type && r.number === number);
  }

  /** @returns {ResourceBlob|undefined} the copy the game would use */
  get(type, number) {
    let found;
    for (const r of this.resources) {
      if (r.type !== type || r.number !== number) continue;
      if (r.source === ResourceSource.Patch) return r;
      if (!found || sourceRank(r.source) < sourceRank(found.source)) found = r;
    }
    return found;
  }

  /** Decompressed bytes of a resource, or undefined when it doesn't exist. */
  getData(type, number) { return this.get(type, number)?.data; }
  has(type, number) { return this.get(type, number) !== undefined; }

  /** Resource types that have at least one resource, in type order. */
  presentTypes() {
    return [...new Set(this.resources.map((r) => r.type))].sort((a, b) => a - b);
  }

  /** The lowest unused resource number of a type at or above `from`. */
  nextFreeNumber(type, from = 0) {
    const used = new Set(this.resources.filter((r) => r.type === type).map((r) => r.number));
    let n = from;
    while (used.has(n)) n++;
    return n;
  }

  _sourceState(kind) {
    let state = this._sources.get(kind);
    if (!state) this._sources.set(kind, (state = { kind, opaque: [], gap: new Uint8Array(0), dirtyVolumes: new Set() }));
    return state;
  }

  _markDirty(blob) {
    // Blobs from sources this class doesn't manage (audio volumes, say) are saved by whoever added them.
    if (!MAP_SOURCES[blob.source]) return;
    this._sourceState(blob.source).dirtyVolumes.add(blob.file);
    this._resourcesDirty = true;
  }

  /** Where a brand new resource of this type goes (cf. _AssignDefaultResourceSourceFlags in SCICompanion). */
  _defaultSource(type, requested) {
    if (requested === ResourceSource.Patch || requested === 'patch') return ResourceSource.Patch;
    if (requested === ResourceSource.MessageMap || requested === ResourceSource.AltMap) return requested;
    const packaged = requested === ResourceSource.Map || requested === 'package';
    if (type === ResourceType.Message && requested !== ResourceSource.Map) {
      const messageSource = this.messageSource;
      if (messageSource && this.hasFile(MAP_SOURCES[messageSource].mapFile)) return messageSource;
    }
    if (!packaged && this.savesToPatchFiles) return ResourceSource.Patch;
    return ResourceSource.Map;
  }

  /**
   * Adds or replaces a resource. All existing copies (in any volume, and any patch file) are updated,
   * so the interpreter sees the new data wherever it looks. Packaged resources are written out by `flush()`.
   * @param {number} type
   * @param {number} number
   * @param {Uint8Array} data uncompressed payload
   * @param {object} [options]
   * @param {string} [options.name] friendly name to record in game.ini ('' removes it)
   * @param {number} [options.package] volume number for a *new* packaged resource (default: `version.DefaultVolumeFile`)
   * @param {string} [options.source] where a *new* resource goes: ResourceSource.Patch, ResourceSource.Map (or
   *        'package'), ResourceSource.MessageMap / AltMap. Default: the message map for messages of games that
   *        have one, else patch files if `savesToPatchFiles`, else resource.map.
   * @returns {ResourceBlob}
   */
  put(type, number, data, { name, package: pkg, source } = {}) {
    if (!isValidResourceType(type)) throw new Error(`Invalid resource type ${type}`);
    const existing = this.copies(type, number);
    const isNew = existing.length === 0;
    // Existing resources can always be replaced, whatever their number (and audio maps are numbered 65535).
    const maxNumber = isNew && type !== ResourceType.AudioMap ? this.maxResourceNumber : 0xffff;
    if (!Number.isInteger(number) || number < 0 || number > maxNumber) {
      throw new Error(`Resource number must be between 0 and ${maxNumber}`);
    }
    const newSource = isNew ? this._defaultSource(type, source) : null;
    const packaged = isNew ? newSource !== ResourceSource.Patch : existing.some((b) => MAP_SOURCES[b.source] !== undefined);
    if (packaged && data.length > this.maxResourceSize) {
      throw new Error(`${resourceInfo[type].title} ${number} is ${data.length} bytes, over the ${this.maxResourceSize} byte limit for a resource`);
    }
    const bytes = data.slice();
    if (isNew) {
      if (newSource === ResourceSource.Patch) {
        const header = makePatchHeader(type, this.version);
        const path = this.writeFile(getPatchFileName(type, number, this.version), concat(header, bytes), { silent: true });
        this.resources.push(new ResourceBlob({ type, number, raw: bytes, source: newSource, path, patchHeader: header, version: this.version }));
      } else {
        const blob = new ResourceBlob({
          type,
          number,
          // The SCI1.1 map has no package field: everything lives in volume 0.
          package: this.version.MapFormat === ResourceMapFormat.SCI11 ? 0 : (pkg ?? this._defaultPackage(newSource)),
          raw: bytes,
          source: newSource,
          version: this.version,
          order: this._newOrder--, // new entries go first in SCI0 maps, most recent first
        });
        const state = this._sourceState(newSource);
        if (!this.hasFile(blob.file) && state.opaque.some((o) => MAP_SOURCES[newSource].volumeFile(o.package) === blob.file)) {
          throw new Error(`Cannot add a resource to ${blob.file}: that file is missing from the game folder`);
        }
        this.resources.push(blob);
        this._markDirty(blob);
      }
    }
    for (const blob of existing) {
      blob.raw = bytes;
      blob._data = bytes;
      blob.method = 0;
      blob.decompressedSize = bytes.length;
      blob.error = null;
      if (blob.source === ResourceSource.Patch) {
        blob.patchHeader ??= makePatchHeader(type, this.version);
        this.writeFile(blob.path, concat(blob.patchHeader, bytes), { silent: true });
      } else {
        this._markDirty(blob);
      }
    }
    if (name !== undefined) {
      const info = resourceInfo[type];
      const key = `n${String(number).padStart(3, '0')}`;
      if (name) this.ini.set(info.title, key, name);
      else this.ini.delete(info.title, key);
      this._saveIni();
    }
    this._emit('resources', { type, number, added: isNew });
    return this.get(type, number);
  }

  _defaultPackage(kind) {
    if (kind === ResourceSource.Map) return this.version.DefaultVolumeFile;
    // message.map / altres.map: use the volume number the existing entries use.
    const first = this.resources.find((r) => r.source === kind) ?? this._sourceState(kind).opaque[0];
    return first ? first.package : 0;
  }

  /** Removes every copy of a resource (packaged copies are dropped from the packages by `flush()`). */
  remove(type, number) {
    const existing = this.copies(type, number);
    if (!existing.length) return false;
    for (const blob of existing) {
      if (blob.source === ResourceSource.Patch) this.deleteFile(blob.path, { silent: true });
      else this._markDirty(blob);
    }
    this.resources = this.resources.filter((r) => !(r.type === type && r.number === number));
    const info = resourceInfo[type];
    this.ini.delete(info.title, `n${String(number).padStart(3, '0')}`);
    this._saveIni();
    this._emit('resources', { type, number, removed: true });
    return true;
  }

  // ---- saving ------------------------------------------------------------------------------

  /**
   * Writes changed packaged resources back to the source they came from: the volume files that hold a changed
   * (or added / removed) resource are rebuilt, and the corresponding map is rewritten. Volumes without changes
   * are left exactly as they are. Patch files are written immediately by `put`, so they aren't involved here.
   * If anything can't be written (a volume grown too large, say) an error is thrown and no file is changed.
   * @returns {boolean} whether anything was written
   */
  flush() {
    if (!this._resourcesDirty) return false;
    const plans = [];
    for (const state of this._sources.values()) {
      if (state.dirtyVolumes.size) plans.push(this._planSourceFlush(state));
    }
    for (const plan of plans) plan.commit();
    this._resourcesDirty = false;
    return plans.length > 0;
  }

  /**
   * Rewrites every volume file from scratch, which drops whatever is no longer referenced: superseded versions
   * of resources in SCI0 volumes, and map entries that point at nothing. Volumes missing from the game folder
   * (and their map entries) are left alone.
   * @param {object} [options]
   * @param {boolean} [options.consolidate] also do what SCICompanion's "Rebuild resources" does to
   *        resource.map: keep one copy of each resource and move everything into the default volume.
   * @returns {boolean} whether anything was written
   */
  rebuild({ consolidate = false } = {}) {
    if (consolidate) {
      const target = this.version.MapFormat === ResourceMapFormat.SCI11 ? 0 : this.version.DefaultVolumeFile;
      const seen = new Set();
      this.resources = this.resources.filter((r) => {
        if (r.source !== ResourceSource.Map) return true;
        this._markDirty(r); // its old volume
        const key = `${r.type}:${r.number}`;
        if (seen.has(key)) return false;
        seen.add(key);
        r.package = target;
        this._markDirty(r);
        return true;
      });
    }
    for (const state of this._sources.values()) {
      const volumeOf = (item) => MAP_SOURCES[state.kind].volumeFile(item.package);
      for (const r of this.resources) if (r.source === state.kind) state.dirtyVolumes.add(volumeOf(r));
      for (const o of state.opaque) if (this.hasFile(volumeOf(o))) state.dirtyVolumes.add(volumeOf(o));
      if (state.dirtyVolumes.size) this._resourcesDirty = true;
    }
    const written = this.flush();
    if (written) this._emit('resources', { rebuilt: true });
    return written;
  }

  _planSourceFlush(state) {
    const version = this.version;
    const desc = MAP_SOURCES[state.kind];
    const aligned = isPackageWordAligned(version);
    const blobs = this.resources.filter((r) => r.source === state.kind);
    const volumeOf = (item) => desc.volumeFile(item.package);
    const newOffsets = new Map();
    const dropped = new Set();
    const volumes = new Map();
    for (const volume of state.dirtyVolumes) {
      const items = [...blobs, ...state.opaque].filter((item) => volumeOf(item) === volume);
      // Keep the existing layout order; new resources go at the end.
      items.sort((a, b) => ((a._offset ?? Infinity) - (b._offset ?? Infinity)) || (b._order - a._order));
      const w = new ByteWriter(65536);
      for (const item of items) {
        const isBlob = item instanceof ResourceBlob;
        if (!isBlob && !item.segment) {
          dropped.add(item); // a stale older version, or an entry whose data could never be located
          continue;
        }
        if (aligned) w.align(2);
        newOffsets.set(item, w.tell());
        if (isBlob) {
          writePackageHeader(w, item, version.PackageFormat);
          w.bytes(item.raw);
        } else {
          w.bytes(item.segment);
        }
      }
      volumes.set(volume, w.toUint8Array());
    }
    const items = [...blobs, ...state.opaque.filter((o) => !dropped.has(o))].sort((a, b) => a._order - b._order);
    const map = writeMapEntries(items.map((item) => ({
      type: item.type,
      number: item.number,
      package: item.package,
      offset: newOffsets.get(item) ?? item._offset,
    })), version.MapFormat, state.gap);

    return {
      commit: () => {
        for (const [volume, bytes] of volumes) {
          // A resource.NNN that no longer holds anything is removed (other kinds have a fixed volume name).
          if (!bytes.length && state.kind === ResourceSource.Map) this.deleteFile(volume, { silent: true });
          else this.writeFile(volume, bytes, { silent: true });
        }
        this.writeFile(desc.mapFile, map, { silent: true });
        for (const [item, offset] of newOffsets) item._offset = offset;
        state.opaque = state.opaque.filter((o) => !dropped.has(o));
        // Normalize the order so later flushes keep the map stable.
        items.forEach((item, i) => { item._order = i; });
        state.dirtyVolumes.clear();
      },
    };
  }

  _emit(kind, detail = {}) {
    this.dispatchEvent(new CustomEvent('change', { detail: { kind, ...detail } }));
  }
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export { ResourceType };
