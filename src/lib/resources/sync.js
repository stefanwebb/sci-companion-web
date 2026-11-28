// Lip-sync resources (cf. SCICompanion Resources/Sync.cpp): a list of (tick, cel) pairs telling the
// talker's mouth view which cel to show while a speech clip plays, optionally followed by Sierra's
// "raw" lip-sync data (a tagged blob their own tools left behind; kept verbatim).
//
// Sync data exists in two places:
//   - Sync resources (type 14, e.g. the KQ6 demo's 1002.SYN): the payload is the bare list.
//   - In front of a base-36 speech clip in resource.aud: there it starts with the bytes 0x8E 0x00
//     (the Sync resource type with the patch bit, and a zero header size).
//
// Model: Sync { entries: [{ tick, cel }], rawData: Uint8Array|null }

import { ByteWriter } from '../core/stream.js';
import { ResourceType } from '../core/resource-types.js';

/** First byte of lip-sync data embedded in an audio volume. */
export const SYNC_MARKER = 0x80 | ResourceType.Sync;
const END_MARKER = 0xffff;

export function createSync() {
  return { entries: [], rawData: null };
}

/**
 * @param {Uint8Array} bytes a Sync resource payload (the bare list)
 * @param {object} [version] unused (the format never changed)
 * @param {{ marker?: boolean }} [options] marker: the data is a block from an audio volume and starts
 *   with 0x8E 0x00. (A block without it is one of Sierra's "raw data only" clips: no entries.)
 * @returns {{ entries: Array<{ tick: number, cel: number }>, rawData: Uint8Array|null, hadMarker?: boolean }}
 */
export function readSync(bytes, version, options = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const sync = createSync();
  let pos = 0;
  if (options.marker) {
    if (data.length >= 2 && data[0] === SYNC_MARKER && data[1] === 0) {
      pos = 2;
      sync.hadMarker = true;
    } else {
      sync.hadMarker = false;
      sync.unterminated = true;
      sync.rawData = data.length ? data.slice() : null;
      return sync;
    }
  }
  let terminated = false;
  while (pos + 2 <= data.length) {
    const tick = data[pos] | (data[pos + 1] << 8);
    pos += 2;
    if (tick === END_MARKER) { terminated = true; break; }
    if (pos + 2 > data.length) { pos -= 2; break; }
    sync.entries.push({ tick, cel: data[pos] | (data[pos + 1] << 8) });
    pos += 2;
  }
  if (!terminated) sync.unterminated = true;
  if (pos < data.length) sync.rawData = data.slice(pos);
  return sync;
}

/**
 * @param {object} sync
 * @param {object} [version]
 * @param {{ marker?: boolean }} [options] marker: prefix 0x8E 0x00, as needed in front of an audio
 *   clip (default: whatever the model was read with, else false)
 * @returns {Uint8Array}
 */
export function writeSync(sync, version, options = {}) {
  const w = new ByteWriter(8 + sync.entries.length * 4 + (sync.rawData?.length ?? 0));
  if (options.marker ?? sync.hadMarker) w.u8(SYNC_MARKER).u8(0);
  for (const entry of sync.entries) w.u16(entry.tick).u16(entry.cel);
  if (!sync.unterminated) w.u16(END_MARKER);
  if (sync.rawData) w.bytes(sync.rawData);
  return w.toUint8Array();
}

/** Tick of the last entry (the sync data's length). */
export function getSyncMaxTicks(sync) {
  return sync.entries.length ? sync.entries[sync.entries.length - 1].tick : 0;
}

/** The mouth cel showing at a tick position. */
export function getCelAtTick(sync, tick) {
  let cel = sync.entries.length ? sync.entries[0].cel : 0;
  for (const entry of sync.entries) {
    if (tick < entry.tick) break;
    cel = entry.cel;
  }
  return cel;
}

/** The raw lip-sync blob as text when it is printable ("{{...}}" style data), else null. */
export function getRawSyncText(sync) {
  if (!sync.rawData || !sync.rawData.length) return null;
  let s = '';
  for (const b of sync.rawData) {
    if (b !== 9 && b !== 10 && b !== 13 && (b < 32 || b > 126)) return null;
    s += String.fromCharCode(b);
  }
  return s;
}

/** Tab separated "tick<TAB>cel" lines, the editor's export format. */
export function syncToText(sync) {
  return sync.entries.map((e) => `${e.tick}\t${e.cel}\n`).join('');
}

/** Parses whitespace separated numbers as alternating tick / cel values (the editor's import format). */
export function syncFromText(text) {
  const sync = createSync();
  const tokens = text.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const value = (parseInt(tokens[i], 10) || 0) & 0xffff;
    if (i % 2 === 0) sync.entries.push({ tick: value, cel: 0 });
    else sync.entries[sync.entries.length - 1].cel = value;
  }
  return sync;
}
