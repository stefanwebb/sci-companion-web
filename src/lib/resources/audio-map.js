// Audio maps and audio volumes (cf. SCICompanion Resources/AudioMap.cpp, AudioResourceSource.cpp and
// AudioCacheResourceSource.cpp).
//
// SCI1.1 CD games keep digital audio outside the normal resource volumes, in resource.aud and/or
// resource.sfx. Map resources (type 16) index those files:
//   - the main map (number 65535, or 0 in a few games) lists clips by audio number;
//   - every other map belongs to the message resource of the same number and lists speech clips by
//     (noun, verb, condition, sequence) - "base 36" audio, after the way Sierra named the files -
//     optionally with the size of lip-sync data stored in front of each clip.
// When both volumes exist, resource.sfx holds the main map's clips and resource.aud the speech.

import { ByteReader, ByteWriter } from '../core/stream.js';
import { ResourceType } from '../core/resource-types.js';
import { AudioMapVersion, AudioVolumeName } from '../core/version.js';
import { getAudioClipSize, findSyncSize } from './audio.js';

export { AudioMapVersion, AudioVolumeName };

export const MAIN_AUDIO_MAP = 65535;
const ENTRY_SIZE = Object.freeze({
  [AudioMapVersion.None]: 0,
  [AudioMapVersion.FiveBytes]: 5,
  [AudioMapVersion.SixBytes]: 6,
  [AudioMapVersion.EightBytes]: 8,
  [AudioMapVersion.SyncMapEarly]: 10,
  [AudioMapVersion.SyncMapLate]: 11,
});
const MAX_DELTA = 0x1000000;

/** Main maps index by audio number; the others (sync maps) by message tuple. */
export function isMainAudioMap(mapVersion) {
  return mapVersion <= AudioMapVersion.EightBytes;
}

export function getAudioMapEntrySize(mapVersion) { return ENTRY_SIZE[mapVersion]; }

/**
 * Works out a map's layout from its terminator (a run of 0xFF as long as one entry).
 * @param {Uint8Array} bytes
 * @param {number} number the map's resource number
 * @param {number} [mainMapNumber] the game's main audio map (65535, sometimes 0)
 * @returns {number} AudioMapVersion
 */
export function detectAudioMapVersion(bytes, number, mainMapNumber = MAIN_AUDIO_MAP) {
  let ffCount = 0;
  for (let i = bytes.length - 1; i >= 0 && bytes[i] === 0xff; i--) ffCount++;
  if (number === mainMapNumber) {
    if (number === MAIN_AUDIO_MAP) {
      if (ffCount >= 6) return AudioMapVersion.SixBytes;
      if (ffCount === 5) return AudioMapVersion.FiveBytes;
    } else if (number === 0) {
      if (ffCount >= 8) return AudioMapVersion.EightBytes; // LB2 floppy, Mother Goose
    }
  } else {
    if (ffCount >= 11) return AudioMapVersion.SyncMapLate;
    if (ffCount >= 10) return AudioMapVersion.SyncMapEarly;
  }
  throw new Error(`Unknown audio map format (map ${number})`);
}

/**
 * Parses an audio map.
 * @param {Uint8Array} bytes
 * @param {object} version SCI version traits (AudioMapResourceNumber tells which map is the main one)
 * @param {number} number the map's resource number
 * @param {{ mapVersion?: number, mainMapNumber?: number }} [options] overrides for the sniffed layout
 * @returns {{ number: number, version: number, isMain: boolean, entries: object[] }}
 *   Main map entries:  { number, offset }
 *   Sync map entries:  { number /* = map number *\/, noun, verb, condition, sequence, offset, syncSize, rawSyncSize }
 *   syncSize is the size of the (tick, cel) lip-sync block in front of the clip, rawSyncSize that of
 *   Sierra's raw lip-sync data following it (SyncMapLate only); the audio header starts after both.
 */
export function readAudioMap(bytes, version, number, options = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const mainMapNumber = options.mainMapNumber ?? version?.AudioMapResourceNumber ?? MAIN_AUDIO_MAP;
  const mapVersion = options.mapVersion ?? detectAudioMapVersion(data, number, mainMapNumber);
  const entrySize = ENTRY_SIZE[mapVersion];
  const map = { number, version: mapVersion, isMain: isMainAudioMap(mapVersion), entries: [] };
  const r = new ByteReader(data);
  let cumulative = 0;
  if (mapVersion === AudioMapVersion.SyncMapLate && r.remaining > entrySize) {
    cumulative = r.u32(); // absolute offset the first entry's delta is relative to
    map.baseOffset = cumulative;
  }

  while (r.remaining > entrySize) {
    const entry = { number, offset: 0 };
    switch (mapVersion) {
      case AudioMapVersion.SixBytes:
        entry.number = r.u16();
        entry.offset = r.u32();
        break;
      case AudioMapVersion.FiveBytes:
        entry.number = r.u16();
        cumulative += r.u24();
        entry.offset = cumulative;
        break;
      case AudioMapVersion.EightBytes: {
        entry.number = r.u16();
        const filler = r.u16();
        if (filler !== 0xffff) entry.filler = filler;
        entry.offset = r.u32();
        break;
      }
      case AudioMapVersion.SyncMapEarly: {
        entry.noun = r.u8();
        entry.verb = r.u8();
        entry.condition = r.u8();
        const seq = r.u8();
        entry.sequence = seq & 0x3f;
        if (seq & 0xc0) entry.flags = seq & 0xc0;
        entry.offset = r.u32();
        entry.syncSize = r.u16();
        entry.rawSyncSize = 0;
        break;
      }
      case AudioMapVersion.SyncMapLate: {
        entry.noun = r.u8();
        entry.verb = r.u8();
        entry.condition = r.u8();
        const seq = r.u8();
        entry.sequence = seq & 0x3f;
        cumulative += r.u24();
        entry.offset = cumulative;
        entry.syncSize = seq & 0x80 && r.remaining >= 2 ? r.u16() : 0;
        entry.rawSyncSize = seq & 0x40 && r.remaining >= 2 ? r.u16() : 0;
        // Flags only matter when they announce a size of zero.
        const explicit = (seq & 0x80 && !entry.syncSize ? 0x80 : 0) | (seq & 0x40 && !entry.rawSyncSize ? 0x40 : 0);
        if (explicit) entry.flags = explicit;
        break;
      }
      default:
        throw new Error('Unknown audio map format');
    }
    if (map.isMain) {
      if (entry.number !== 0xffff) map.entries.push(entry);
      else (map.skipped ??= []).push({ index: map.entries.length, ...entry });
    } else if (entry.noun !== 0xff || entry.verb !== 0xff || entry.condition !== 0xff) {
      map.entries.push(entry);
    } else {
      (map.skipped ??= []).push({ index: map.entries.length, ...entry });
    }
  }
  // Normally exactly one all-0xFF terminator entry is left over.
  const rest = data.subarray(r.pos);
  if (rest.length !== entrySize || rest.some((b) => b !== 0xff)) map.terminator = rest.slice();
  return map;
}

/**
 * Serialises an audio map. Offsets in FiveBytes and SyncMapLate maps are stored as 24-bit deltas,
 * so entries must be in ascending offset order and less than 16 MB apart.
 * @returns {Uint8Array}
 */
export function writeAudioMap(map, version) { // eslint-disable-line no-unused-vars
  const w = new ByteWriter(64 + map.entries.length * 11);
  const mapVersion = map.version;
  const entrySize = ENTRY_SIZE[mapVersion];
  if (!entrySize) throw new Error('Unknown audio map format');

  // Re-insert entries the reader set aside (all-0xFF placeholders inside the map).
  const entries = [...map.entries];
  for (const s of [...(map.skipped ?? [])].sort((a, b) => b.index - a.index)) {
    const { index, ...entry } = s;
    entries.splice(Math.min(index, entries.length), 0, entry);
  }

  let cumulative = 0;
  if (mapVersion === AudioMapVersion.SyncMapLate) {
    if (entries.length) {
      cumulative = map.baseOffset !== undefined && map.baseOffset <= entries[0].offset && entries[0].offset - map.baseOffset < MAX_DELTA
        ? map.baseOffset : entries[0].offset;
      w.u32(cumulative);
    }
  }
  const delta = (entry) => {
    const d = entry.offset - cumulative;
    if (d < 0 || d >= MAX_DELTA) {
      throw new Error(`Audio map ${map.number}: clip ${describeEntry(entry)} is too far from the previous one (offsets must ascend by less than 16MB)`);
    }
    cumulative = entry.offset;
    return d;
  };
  for (const entry of entries) {
    switch (mapVersion) {
      case AudioMapVersion.FiveBytes:
        w.u16(entry.number).u24(delta(entry));
        break;
      case AudioMapVersion.SixBytes:
        w.u16(entry.number).u32(entry.offset);
        break;
      case AudioMapVersion.EightBytes:
        w.u16(entry.number).u16(entry.filler ?? 0xffff).u32(entry.offset);
        break;
      case AudioMapVersion.SyncMapEarly:
        w.u8(entry.noun).u8(entry.verb).u8(entry.condition).u8((entry.sequence & 0x3f) | (entry.flags ?? 0));
        w.u32(entry.offset).u16(entry.syncSize ?? 0);
        break;
      case AudioMapVersion.SyncMapLate: {
        const hasSync = (entry.syncSize ?? 0) > 0 || !!((entry.flags ?? 0) & 0x80);
        const hasRaw = (entry.rawSyncSize ?? 0) > 0 || !!((entry.flags ?? 0) & 0x40);
        w.u8(entry.noun).u8(entry.verb).u8(entry.condition).u8((entry.sequence & 0x3f) | (hasSync ? 0x80 : 0) | (hasRaw ? 0x40 : 0));
        w.u24(delta(entry));
        if (hasSync) w.u16(entry.syncSize ?? 0);
        if (hasRaw) w.u16(entry.rawSyncSize ?? 0);
        break;
      }
      default:
        break;
    }
  }
  if (map.terminator !== undefined) w.bytes(map.terminator);
  else w.fill(0xff, entrySize);
  return w.toUint8Array();
}

function describeEntry(entry) {
  return entry.noun === undefined ? `${entry.number}` : `N:${entry.noun} V:${entry.verb} C:${entry.condition} S:${entry.sequence}`;
}

// ---- base 36 names ---------------------------------------------------------------------------

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function toBase36(value, width) {
  let s = '';
  let v = value;
  for (let i = 0; i < width; i++) {
    s = DIGITS[v % 36] + s;
    v = Math.floor(v / 36);
  }
  return s;
}

/**
 * Sierra's 8.3 file name for a speech clip or its lip-sync data: "@nnnNNVV.CCS" (audio) or
 * "#nnnNNVV.CCS" (sync), all fields in base 36 (sequence 36 is written as 0).
 * @param {number} number the message / map resource number
 * @param {{ noun: number, verb: number, cond: number, seq: number }} base36
 * @param {'audio'|'sync'} [kind]
 */
export function formatBase36Name(number, base36, kind = 'audio') {
  return `${kind === 'sync' ? '#' : '@'}${toBase36(number, 3)}${toBase36(base36.noun, 2)}${toBase36(base36.verb, 2)}.${toBase36(base36.cond, 2)}${toBase36(base36.seq % 36, 1)}`;
}

/** @returns {{ kind: 'audio'|'sync', number: number, base36: { noun, verb, cond, seq } }|null} */
export function parseBase36Name(name) {
  const m = /^([@#])([0-9a-z]{3})([0-9a-z]{2})([0-9a-z]{2})\.([0-9a-z]{2})([0-9a-z])$/i.exec(name);
  if (!m) return null;
  const n = (s) => parseInt(s, 36);
  return {
    kind: m[1] === '#' ? 'sync' : 'audio',
    number: n(m[2]),
    base36: { noun: n(m[3]), verb: n(m[4]), cond: n(m[5]), seq: n(m[6]) || 36 },
  };
}

// ---- volumes ---------------------------------------------------------------------------------

const VOLUME_FILE = { [AudioVolumeName.Aud]: 'resource.aud', [AudioVolumeName.Sfx]: 'resource.sfx' };

/**
 * Detects the audio related version traits from the game's files and map resources
 * (the part of SCICompanion's SniffSCIVersion that deals with audio).
 * @param {object} game Game instance
 * @returns {{ AudioVolumeName: number, AudioIsWav: boolean, AudioMapResourceNumber: number,
 *   MainAudioMapVersion: number, Base36AudioMapVersion: number, HasSyncResources: boolean }}
 */
export function detectAudioTraits(game) {
  const hasAud = game.hasFile('resource.aud');
  const hasSfx = game.hasFile('resource.sfx');
  const traits = {
    AudioVolumeName: hasAud ? (hasSfx ? AudioVolumeName.Both : AudioVolumeName.Aud) : (hasSfx ? AudioVolumeName.Sfx : AudioVolumeName.None),
    AudioIsWav: false,
    AudioMapResourceNumber: MAIN_AUDIO_MAP,
    MainAudioMapVersion: AudioMapVersion.None,
    Base36AudioMapVersion: AudioMapVersion.None,
    HasSyncResources: false,
  };
  if (traits.AudioVolumeName === AudioVolumeName.None) return traits;

  const mainVolume = game.readFile(volumeFileFor(traits, false));
  traits.AudioIsWav = !!mainVolume && mainVolume.length >= 4 && mainVolume[0] === 0x52 && mainVolume[1] === 0x49 && mainVolume[2] === 0x46 && mainVolume[3] === 0x46;

  const maps = game.list(ResourceType.AudioMap);
  const map65535 = maps.find((m) => m.number === MAIN_AUDIO_MAP);
  const map0 = maps.find((m) => m.number === 0);
  const other = maps.find((m) => m.number !== MAIN_AUDIO_MAP && m.number !== 0);
  traits.HasSyncResources = !!other;
  let main;
  let base36;
  if (map65535 || !map0) {
    traits.AudioMapResourceNumber = MAIN_AUDIO_MAP;
    main = map65535;
    base36 = other ?? map0;
  } else {
    traits.AudioMapResourceNumber = 0;
    main = map0;
    base36 = other ?? map65535;
  }
  const sniff = (blob) => {
    try {
      return detectAudioMapVersion(blob.data, blob.number, traits.AudioMapResourceNumber);
    } catch {
      return AudioMapVersion.None;
    }
  };
  if (main) traits.MainAudioMapVersion = sniff(main);
  if (base36) traits.Base36AudioMapVersion = sniff(base36);
  return traits;
}

function volumeFileFor(traits, isBase36) {
  let name = traits.AudioVolumeName;
  if (name === AudioVolumeName.Both) name = isBase36 ? AudioVolumeName.Aud : AudioVolumeName.Sfx;
  return VOLUME_FILE[name] ?? 'resource.aud';
}

/** The volume file a clip lives in: 'resource.aud' or 'resource.sfx'. */
export function getAudioVolumeFile(game, isBase36, traits = detectAudioTraits(game)) {
  return volumeFileFor(traits, isBase36);
}

function readGameMaps(game, traits) {
  const maps = [];
  for (const blob of game.list(ResourceType.AudioMap)) {
    let data;
    try { data = blob.data; } catch { continue; }
    try {
      maps.push(readAudioMap(data, game.version, blob.number, { mainMapNumber: traits.AudioMapResourceNumber }));
    } catch {
      // Not a layout we know: leave this map alone.
    }
  }
  return maps;
}

const tupleOf = (entry) => ({ noun: entry.noun, verb: entry.verb, cond: entry.condition, seq: entry.sequence });
const sameTuple = (a, b) => a.noun === b.noun && a.verb === b.verb && a.cond === b.cond && a.seq === b.seq;

/**
 * Lists every audio clip the game's audio maps point at.
 * @param {object} game Game instance
 * @returns {Array<{ number: number, base36: { noun, verb, cond, seq }|null, volume: string, offset: number,
 *   size: number, hasSync: boolean, syncSize: number, mapNumber: number }>}
 *   number   audio number (main map) or message/map number (base 36 speech)
 *   size     bytes of the whole clip in the volume, lip-sync data included
 *   syncSize bytes of lip-sync data in front of the audio header
 *   Also lists loose Audio resources (type 13 patch files) with volume = null and offset = 0.
 */
export function listAudio(game) {
  const traits = detectAudioTraits(game);
  const out = [];
  for (const map of readGameMaps(game, traits)) {
    const volume = volumeFileFor(traits, !map.isMain);
    const bytes = game.readFile(volume);
    if (!bytes) continue;
    for (const entry of map.entries) {
      if (entry.offset >= bytes.length) continue;
      const syncSize = (entry.syncSize ?? 0) + (entry.rawSyncSize ?? 0);
      out.push({
        number: entry.number,
        base36: map.isMain ? null : tupleOf(entry),
        volume,
        offset: entry.offset,
        size: getAudioClipSize(bytes, entry.offset, { syncSize }),
        hasSync: syncSize > 0,
        syncSize,
        mapNumber: map.number,
      });
    }
  }
  for (const blob of game.list(ResourceType.Audio)) {
    let size = 0;
    try { size = blob.data.length + (blob.patchHeader?.length ?? 0); } catch { continue; }
    out.push({ number: blob.number, base36: null, volume: null, offset: 0, size, hasSync: false, syncSize: 0, mapNumber: null });
  }
  return out;
}

/** Finds one clip: by audio number, or by message number + { noun, verb, cond, seq }. */
export function findAudio(game, number, base36 = null) {
  return listAudio(game).find((e) => e.number === number
    && (base36 ? e.base36 && sameTuple(e.base36, base36) : !e.base36));
}

/**
 * The bytes of one clip, ready for readAudio(): lip-sync data (entry.syncSize bytes, if any)
 * followed by the audio header and samples.
 * @param {object} game
 * @param {object} entry an element of listAudio()
 * @returns {Uint8Array}
 */
export function getAudioClip(game, entry) {
  if (entry.volume === null || entry.volume === undefined) {
    const blob = game.get(ResourceType.Audio, entry.number);
    if (!blob) throw new Error(`Audio ${entry.number} not found`);
    // Patch files keep the SOL header in the patch header; put it back in front of the samples.
    const header = blob.patchHeader;
    if (header && header.length > 2) {
      const bytes = new Uint8Array(header.length + blob.data.length);
      bytes.set(header, 0);
      bytes.set(blob.data, header.length);
      return bytes;
    }
    return blob.data;
  }
  const volume = game.readFile(entry.volume);
  if (!volume) throw new Error(`${entry.volume} is missing from the game folder`);
  if (entry.offset + entry.size > volume.length) throw new Error(`Audio clip at offset ${entry.offset} runs past the end of ${entry.volume}`);
  return volume.subarray(entry.offset, entry.offset + entry.size);
}

/**
 * Stores an audio map resource. The main map's number (65535) is above the limit Game.put() applies
 * to ordinary resources, so that limit is lifted for the duration of the call.
 */
function putMapResource(game, number, bytes) {
  if (number <= game.maxResourceNumber) return game.put(ResourceType.AudioMap, number, bytes);
  Object.defineProperty(game, 'maxResourceNumber', { value: 0xffff, configurable: true });
  try {
    return game.put(ResourceType.AudioMap, number, bytes);
  } finally {
    delete game.maxResourceNumber;
  }
}

/**
 * Rebuilds the audio volumes and maps with clips added, replaced or removed (what SCICompanion does
 * when it repackages its audio cache): every remaining clip is copied into a fresh volume, map by
 * map, and each map is rewritten with the new offsets. Call game.flush() afterwards if the maps live
 * in resource.map.
 *
 * @param {object} game Game instance
 * @param {{ put?: object[], remove?: object[] }} changes
 *   put     [{ number, base36: null | { noun, verb, cond, seq }, bytes, syncSize?, rawSyncSize? }]
 *           `bytes` is a whole clip as produced by writeAudioClip(): optional lip-sync block + audio.
 *           syncSize defaults to what the bytes show (see findSyncSize).
 *   remove  [{ number, base36 }]
 * @returns {{ maps: number[], volumes: string[], clips: number }} what was rewritten
 */
export function rebuildAudio(game, { put = [], remove = [] } = {}) {
  const traits = detectAudioTraits(game);
  if (traits.AudioVolumeName === AudioVolumeName.None) {
    if (!put.length) return { maps: [], volumes: [], clips: 0 };
    // A game without audio volumes yet: start with the layout the version calls for.
    traits.AudioVolumeName = game.version.AudioVolumeName && game.version.AudioVolumeName !== AudioVolumeName.Both
      ? game.version.AudioVolumeName : AudioVolumeName.Aud;
    traits.AudioMapResourceNumber = game.version.AudioMapResourceNumber ?? MAIN_AUDIO_MAP;
  }
  const defaultMain = traits.MainAudioMapVersion || game.version.MainAudioMapVersion || AudioMapVersion.FiveBytes;
  const defaultBase36 = traits.Base36AudioMapVersion || game.version.Base36AudioMapVersion || AudioMapVersion.SyncMapEarly;

  // 1. Load every map together with the bytes of its clips.
  const maps = readGameMaps(game, traits).map((map) => {
    const volume = game.readFile(volumeFileFor(traits, !map.isMain));
    const clips = [];
    for (const entry of map.entries) {
      if (!volume || entry.offset >= volume.length) continue; // dangling entries are dropped, as in the original
      const syncSize = (entry.syncSize ?? 0) + (entry.rawSyncSize ?? 0);
      const size = getAudioClipSize(volume, entry.offset, { syncSize });
      clips.push({ entry, bytes: volume.subarray(entry.offset, entry.offset + size) });
    }
    return { map, clips };
  });

  const mainNumber = traits.AudioMapResourceNumber;
  const locate = (key) => {
    const mapNumber = key.base36 ? key.number : mainNumber;
    const holder = maps.find((m) => m.map.number === mapNumber);
    if (!holder) return { mapNumber, holder: null, index: -1 };
    const index = holder.clips.findIndex(({ entry }) => (key.base36
      ? sameTuple(tupleOf(entry), key.base36)
      : entry.number === key.number));
    return { mapNumber, holder, index };
  };

  // 2. Apply the changes.
  for (const key of remove) {
    const { holder, index } = locate(key);
    if (holder && index >= 0) holder.clips.splice(index, 1);
  }
  for (const item of put) {
    if (!item.bytes || !item.bytes.length) throw new Error('Cannot add an empty audio clip');
    let { holder, index } = locate(item);
    const { mapNumber } = locate(item);
    if (!holder) {
      const isMain = !item.base36;
      holder = { map: { number: mapNumber, version: isMain ? defaultMain : defaultBase36, isMain, entries: [] }, clips: [] };
      maps.push(holder);
      index = -1;
    }
    const total = item.syncSize ?? findSyncSize(item.bytes);
    const rawSyncSize = holder.map.version === AudioMapVersion.SyncMapLate ? (item.rawSyncSize ?? 0) : 0;
    const entry = index >= 0 ? { ...holder.clips[index].entry } : { number: item.base36 ? mapNumber : item.number, offset: 0 };
    if (item.base36) {
      entry.noun = item.base36.noun;
      entry.verb = item.base36.verb;
      entry.condition = item.base36.cond;
      entry.sequence = item.base36.seq;
      entry.syncSize = total - rawSyncSize;
      entry.rawSyncSize = rawSyncSize;
      delete entry.flags;
    } else if (total) {
      throw new Error('Only speech (base 36) clips can carry lip-sync data');
    }
    if (index >= 0) holder.clips[index] = { entry, bytes: item.bytes, isNew: holder.clips[index].isNew };
    else holder.clips.push({ entry, bytes: item.bytes, isNew: true });
  }

  // 3. Lay out the volumes. Existing clips keep their order in the file (so an unchanged game
  // rebuilds to identical files); a new clip goes right after the last clip of its map, which keeps
  // each map's offsets ascending and close together (some map layouts store 24-bit deltas).
  maps.sort((a, b) => a.map.number - b.map.number);
  const volumes = new Map();
  for (const holder of maps) {
    const file = volumeFileFor(traits, !holder.map.isMain);
    let parts = volumes.get(file);
    if (!parts) volumes.set(file, parts = { items: [], chunks: [], size: 0 });
    for (const clip of holder.clips) {
      clip.holder = holder;
      if (!clip.isNew) parts.items.push(clip);
    }
    parts.items.sort((x, y) => x.entry.offset - y.entry.offset);
  }
  for (const holder of maps) {
    const { items } = volumes.get(volumeFileFor(traits, !holder.map.isMain));
    for (const clip of holder.clips) {
      if (!clip.isNew) continue;
      let at = -1;
      for (let i = 0; i < items.length; i++) if (items[i].holder === holder) at = i;
      if (at < 0) items.push(clip); else items.splice(at + 1, 0, clip);
    }
  }
  let clipCount = 0;
  for (const parts of volumes.values()) {
    for (const clip of parts.items) {
      clip.entry = { ...clip.entry, offset: parts.size };
      parts.chunks.push(clip.bytes);
      parts.size += clip.bytes.length;
      clipCount++;
    }
  }
  for (const { map, clips } of maps) {
    map.entries = clips.map((clip) => clip.entry);
    delete map.skipped;
    delete map.baseOffset;
  }
  // Clips may be views into the old volume files, so assemble all new volumes before replacing any.
  const built = [];
  for (const [file, parts] of volumes) {
    const bytes = new Uint8Array(parts.size);
    let p = 0;
    for (const chunk of parts.chunks) {
      bytes.set(chunk, p);
      p += chunk.length;
    }
    built.push([file, bytes]);
  }
  const mapBytes = maps.map(({ map }) => [map.number, writeAudioMap(map, game.version)]);

  for (const [file, bytes] of built) game.writeFile(file, bytes);
  for (const [number, bytes] of mapBytes) putMapResource(game, number, bytes);
  return { maps: mapBytes.map(([n]) => n), volumes: built.map(([f]) => f), clips: clipCount };
}

/**
 * Adds or replaces one clip.
 * @param {object} game
 * @param {{ number: number, base36?: { noun, verb, cond, seq }|null }} key
 * @param {Uint8Array} bytes whole clip (see writeAudioClip)
 * @param {{ syncSize?: number, rawSyncSize?: number }} [options]
 */
export function putAudioClip(game, key, bytes, options = {}) {
  return rebuildAudio(game, { put: [{ number: key.number, base36: key.base36 ?? null, bytes, ...options }] });
}

/** Removes one clip (and its lip-sync data). */
export function removeAudioClip(game, key) {
  return rebuildAudio(game, { remove: [{ number: key.number, base36: key.base36 ?? null }] });
}
