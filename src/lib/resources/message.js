// Message resources (SCI1 late / SCI1.1): text entries keyed by noun / verb / condition / sequence.
// Port of SCICompanion's Resources/Message.cpp, extended so every format version can be written
// (the original only writes the 4.x layout) and so Sierra's own files round-trip byte-for-byte.
//
// Layout (all little-endian; text offsets are absolute):
//   u16 version, u16 0
//   2.x (version <= 2101):  u16 count,                           records { noun, verb, u16 textOffset }
//   3.x (version <= 3411):  u16 end, u16 count,                  records { noun, verb, cond, seq, talker, u16 textOffset, 3 unknown bytes }
//   4.x (anything newer):   u16 end, u16 mysteryNumber, u16 count, records { noun, verb, cond, seq, talker, u16 textOffset,
//                                                                          refNoun, refVerb, refCond, refSeq }
//   NUL-terminated texts in record order, then (rarely) trailing bytes that no record points at.
// `end` is the offset of the first byte past the texts, relative to offset 6.

import { ByteReader, ByteWriter } from '../core/stream.js';

export const MessageFormat = Object.freeze({ V2: 2, V3: 3, V4: 4 });

/** Highest version numbers that still use the 2.x and 3.x layouts (SCICompanion's thresholds). */
export const MESSAGE_VERSION_MAX_V2 = 0x835; // 2101
export const MESSAGE_VERSION_MAX_V3 = 0xd53; // 3411
/** Version given to messages created when a game has no message 0 to copy the version from. */
export const DEFAULT_MESSAGE_VERSION = 4000;

/** The talker SCICompanion gives new entries (NARRATOR in the template game). */
export const DEFAULT_TALKER = 99;

/**
 * @typedef {object} MessageEntry
 * @property {number} noun 0-255
 * @property {number} verb 0-255
 * @property {number} condition 0-255 ("case"); always 0 in 2.x
 * @property {number} sequence 0-255, normally starting at 1; always 0 in 2.x
 * @property {number} talker 0-255; always 0 in 2.x
 * @property {string} text single-byte text (bytes map 1:1 to code units)
 * @property {number} refNoun 4.x only: the entry this one redirects to (0,0,0,x = no redirect)
 * @property {number} refVerb 4.x only
 * @property {number} refCondition 4.x only
 * @property {number} refSequence 4.x only
 * @property {number} unknown 3.x only: the three undocumented record bytes as a 24-bit little-endian number
 *
 * @typedef {object} MessageModel
 * @property {number} version message format version as stored in the resource, e.g. 4211 or 3340
 * @property {number} mysteryNumber 4.x header word (roughly "next message id"); preserved, 0 for new resources
 * @property {MessageEntry[]} entries
 * @property {Uint8Array} [trailing] bytes after the last text (seen in a few Sierra files); preserved verbatim
 */

/** Which record layout a message format version uses. */
export function getMessageFormat(msgVersion) {
  if (msgVersion <= MESSAGE_VERSION_MAX_V2) return MessageFormat.V2;
  if (msgVersion <= MESSAGE_VERSION_MAX_V3) return MessageFormat.V3;
  return MessageFormat.V4;
}

/**
 * Which entry fields exist in a format version (SCICompanion's MessagePropertyFlags); editors hide the rest.
 * @returns {{noun:boolean, verb:boolean, condition:boolean, sequence:boolean, talker:boolean, refs:boolean}}
 */
export function getMessageProperties(msgVersion) {
  const format = getMessageFormat(msgVersion);
  const full = format !== MessageFormat.V2;
  return { noun: true, verb: true, condition: full, sequence: full, talker: full, refs: format === MessageFormat.V4 };
}

/** Reads just the format version of a message resource (e.g. to create a sibling in the same format). */
export function checkMessageVersion(bytes) {
  if (bytes.length < 2) throw new Error('Message resource is too small to have a version');
  return bytes[0] | (bytes[1] << 8);
}

/** @returns {MessageModel} an empty message resource of the given format version */
export function createMessage(msgVersion = DEFAULT_MESSAGE_VERSION) {
  return { version: msgVersion, mysteryNumber: 0, entries: [] };
}

/**
 * A new entry with SCICompanion's defaults (sequence 1, talker 99), overridden by `fields`.
 * @param {Partial<MessageEntry>} [fields]
 * @returns {MessageEntry}
 */
export function createMessageEntry(fields = {}) {
  return {
    noun: 0,
    verb: 0,
    condition: 0,
    sequence: 1,
    talker: DEFAULT_TALKER,
    text: '',
    refNoun: 0,
    refVerb: 0,
    refCondition: 0,
    refSequence: 0,
    unknown: 0,
    ...fields,
  };
}

function readTextAt(bytes, offset) {
  if (offset >= bytes.length) return { text: '', end: offset };
  let s = '';
  let i = offset;
  while (i < bytes.length && bytes[i] !== 0) s += String.fromCharCode(bytes[i++]);
  return { text: s, end: Math.min(i + 1, bytes.length) };
}

/**
 * @param {Uint8Array} bytes
 * @param {object} [version] SCIVersion (unused: the layout is chosen by the version number inside the resource)
 * @returns {MessageModel}
 */
export function readMessage(bytes, version) {
  if (bytes.length < 6) throw new Error('Message resource is too small');
  const r = new ByteReader(bytes);
  const msgVersion = r.u16();
  r.skip(2);
  const format = getMessageFormat(msgVersion);
  const model = { version: msgVersion, mysteryNumber: 0, entries: [] };
  let recordSize = 4;
  if (format === MessageFormat.V3) {
    r.skip(2);
    recordSize = 10;
  } else if (format === MessageFormat.V4) {
    r.skip(2);
    model.mysteryNumber = r.remaining >= 2 ? r.u16() : 0;
    recordSize = 11;
  }
  let count = r.remaining >= 2 ? r.u16() : 0;
  // Tolerate a count that runs past the end of the data.
  count = Math.min(count, Math.floor(r.remaining / recordSize));
  let textEnd = r.tell() + count * recordSize;
  for (let i = 0; i < count; i++) {
    const entry = createMessageEntry({ sequence: 0, talker: 0 });
    entry.noun = r.u8();
    entry.verb = r.u8();
    if (format !== MessageFormat.V2) {
      entry.condition = r.u8();
      entry.sequence = r.u8();
      entry.talker = r.u8();
    }
    const offset = r.u16();
    if (format === MessageFormat.V3) {
      entry.unknown = r.u24();
    } else if (format === MessageFormat.V4) {
      entry.refNoun = r.u8();
      entry.refVerb = r.u8();
      entry.refCondition = r.u8();
      entry.refSequence = r.u8();
    }
    const { text, end } = readTextAt(bytes, offset);
    entry.text = text;
    if (end > textEnd) textEnd = end;
    model.entries.push(entry);
  }
  if (textEnd < bytes.length) model.trailing = bytes.slice(textEnd);
  return model;
}

/**
 * @param {MessageModel} model
 * @param {object} [version] SCIVersion (unused: the layout follows model.version, i.e. the game's own format)
 * @returns {Uint8Array}
 */
export function writeMessage(model, version) {
  const format = getMessageFormat(model.version);
  const entries = model.entries;
  const headerSize = format === MessageFormat.V2 ? 6 : format === MessageFormat.V3 ? 8 : 10;
  const recordSize = format === MessageFormat.V2 ? 4 : format === MessageFormat.V3 ? 10 : 11;
  if (entries.length > 0xffff) throw new Error('A message resource cannot hold more than 65535 entries');
  let textOffset = headerSize + recordSize * entries.length;
  let total = textOffset;
  for (const e of entries) {
    if (e.text.includes('\0')) throw new Error('Message text cannot contain a NUL character');
    total += e.text.length + 1;
  }
  if (total > 0xffff) {
    throw new Error(`Message resource is too large (${total} bytes of entries and text; offsets are limited to 65535)`);
  }

  const out = new ByteWriter(total + (model.trailing?.length ?? 0));
  out.u16(model.version).u16(0);
  if (format !== MessageFormat.V2) out.u16(total - 6);
  if (format === MessageFormat.V4) out.u16(model.mysteryNumber ?? 0);
  out.u16(entries.length);
  for (const e of entries) {
    out.u8(e.noun).u8(e.verb);
    if (format !== MessageFormat.V2) out.u8(e.condition).u8(e.sequence).u8(e.talker);
    out.u16(textOffset);
    if (format === MessageFormat.V3) out.u24(e.unknown ?? 0);
    else if (format === MessageFormat.V4) out.u8(e.refNoun ?? 0).u8(e.refVerb ?? 0).u8(e.refCondition ?? 0).u8(e.refSequence ?? 0);
    textOffset += e.text.length + 1;
  }
  for (const e of entries) out.cstring(e.text);
  if (model.trailing?.length) out.bytes(model.trailing);
  return out.toUint8Array();
}

// ---- tuples ------------------------------------------------------------------------------------

/**
 * Packs noun/verb/condition/sequence as 0xSSVVNNCC, the key SCICompanion uses to pair entries with
 * base-36 audio / lip-sync resources.
 */
export function getMessageTuple(entry) {
  return ((entry.condition & 0xff) | ((entry.noun & 0xff) << 8) | ((entry.verb & 0xff) << 16) | ((entry.sequence & 0xff) << 24)) >>> 0;
}

export function setMessageTuple(entry, tuple) {
  entry.condition = tuple & 0xff;
  entry.noun = (tuple >>> 8) & 0xff;
  entry.verb = (tuple >>> 16) & 0xff;
  entry.sequence = (tuple >>> 24) & 0xff;
  return entry;
}

/** Index of the entry with this noun/verb/condition/sequence, or -1. */
export function findMessageEntry(model, noun, verb, condition = 0, sequence = 1) {
  return model.entries.findIndex((e) => e.noun === noun && e.verb === verb && e.condition === condition && e.sequence === sequence);
}

// ---- validation --------------------------------------------------------------------------------

/**
 * The checks SCICompanion runs before saving a message resource.
 * `errors` block saving (duplicate tuples); `warnings` are "save anyway?" prompts (sequence not starting at 1).
 * Like the original, only the first problem of each kind is reported.
 * @returns {{errors: {message:string, entries:number[]}[], warnings: {message:string, noun:number, verb:number, condition:number}[]}}
 */
export function validateMessage(model) {
  const errors = [];
  const warnings = [];
  const tuples = new Map();
  for (let i = 0; i < model.entries.length; i++) {
    const entry = model.entries[i];
    const tuple = getMessageTuple(entry);
    if (tuples.has(tuple)) {
      const other = tuples.get(tuple);
      errors.push({
        message: 'Entries must be distinct. The following entries have the same noun/verb/condition/sequence:\n'
          + `${entry.text}\n${model.entries[other].text}`,
        entries: [other, i],
      });
      return { errors, warnings };
    }
    tuples.set(tuple, i);
  }

  const hasFirst = new Map();
  for (const e of model.entries) {
    const key = (e.noun & 0xff) + ((e.verb & 0xff) << 8) + ((e.condition & 0xff) << 16);
    hasFirst.set(key, hasFirst.get(key) || e.sequence === 1);
  }
  for (const key of [...hasFirst.keys()].sort((a, b) => a - b)) {
    if (hasFirst.get(key)) continue;
    const noun = key & 0xff, verb = (key >> 8) & 0xff, condition = (key >> 16) & 0xff;
    warnings.push({
      message: `The following message: (noun:${noun}, verb:${verb}, cond:${condition}) has a sequence that doesn't begin at 1.`,
      noun,
      verb,
      condition,
    });
    break;
  }
  return { errors, warnings };
}

// ---- tab-separated export / import (matches SV.exe and SCICompanion) -----------------------------

/**
 * One line per text line: "noun\tverb\tcond\tseq\ttalker\ttext"; continuation lines of a multi-line
 * text start with five tabs.
 * @param {MessageModel} model
 * @param {{eol?: string}} [options] line ending, '\n' by default (SCICompanion on Windows writes '\r\n')
 */
export function exportMessageToText(model, { eol = '\n' } = {}) {
  let out = '';
  for (const e of model.entries) {
    out += `${e.noun}\t${e.verb}\t${e.condition}\t${e.sequence}\t${e.talker}\t`;
    const lines = e.text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) out += '\t\t\t\t\t';
      out += lines[i] + eol;
    }
  }
  return out;
}

function parseByte(s) {
  const m = /^\s*([+-]?\d+)/.exec(s);
  return m ? parseInt(m[1], 10) & 0xff : null;
}

/**
 * Parses the format written by exportMessageToText. Lines that are not valid entries are skipped.
 * @param {string} text
 * @returns {MessageEntry[]} the entries (append them to a model's `entries`, as the original's import does)
 */
export function importMessageFromText(text) {
  let lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  // A file with DOS line endings has '\r' before every '\n'; a Unix one keeps any '\r' as part of the text.
  if (lines.length && lines.every((l) => l.endsWith('\r'))) lines = lines.map((l) => l.slice(0, -1));
  const entries = [];
  for (const line of lines) {
    const pieces = line.split('\t');
    if (pieces.length < 6) continue;
    const rest = pieces.slice(5).join('\t');
    if (pieces.slice(0, 5).every((p) => p === '')) {
      if (entries.length) entries[entries.length - 1].text += `\n${rest}`;
      continue;
    }
    const numbers = pieces.slice(0, 5).map(parseByte);
    if (numbers.includes(null)) continue;
    const [noun, verb, condition, sequence, talker] = numbers;
    entries.push(createMessageEntry({ noun, verb, condition, sequence, talker, text: rest }));
  }
  return entries;
}
