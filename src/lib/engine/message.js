// Message resources (SCI1 late and SCI1.1): looking up the text for a noun / verb / condition / sequence.
// Ports ScummVM's engines/sci/engine/message.cpp and message.h, and the message workaround table of
// workarounds.cpp (the entries for SCI1.1 PC games).
//
// A message text is a JS string with one character per byte.

import { ResourceType } from '../core/resource-types.js';
import { getSciLanguage, K_LANG_NONE, K_LANG_ENGLISH, K_LANG_GERMAN } from './gfx/text16.js';

/**
 * @typedef {Object} MessageTuple
 * @property {number} noun @property {number} verb @property {number} cond @property {number} seq  bytes
 */

/** @returns {MessageTuple} */
export function MessageTuple(noun = 0, verb = 0, cond = 0, seq = 1) {
  return { noun: noun & 0xff, verb: verb & 0xff, cond: cond & 0xff, seq: seq & 0xff };
}

function tupleToString(t) {
  return `noun ${t.noun}, verb ${t.verb}, cond ${t.cond}, seq ${t.seq}`;
}

/**
 * @typedef {Object} MessageRecord
 * @property {MessageTuple} tuple
 * @property {MessageTuple} refTuple
 * @property {string} string  the text, up to its NUL
 * @property {number} length
 * @property {number} talker
 */

// ---- readers ------------------------------------------------------------------------------------

class MessageReader {
  /** @param {Uint8Array} data @param {number} headerSize @param {number} recordSize @param {(m: string) => void} warn */
  constructor(data, headerSize, recordSize, warn) {
    this._data = data;
    this._headerSize = headerSize;
    this._recordSize = recordSize;
    this._messageCount = 0;
    this._warn = warn;
  }

  init() {
    if (this._headerSize > this._data.length) return false;

    // Read message count from last word in header
    this._messageCount = this._data[this._headerSize - 2] | (this._data[this._headerSize - 1] << 8);

    if (this._messageCount * this._recordSize + this._headerSize > this._data.length) return false;

    return true;
  }

  /** The NUL-terminated text at `stringOffset`. */
  _string(stringOffset, tuple, recordPtr) {
    const data = this._data;
    let end = stringOffset;
    while (end < data.length && data[end] !== 0) end++;
    if (end >= data.length) this._warn(`Message ${tupleToString(tuple)} appears truncated at ${recordPtr}`);
    let string = '';
    for (let i = stringOffset; i < end; i += 4096) string += String.fromCharCode.apply(null, data.subarray(i, Math.min(end, i + 4096)));
    return string;
  }
}

export class MessageReaderV2 extends MessageReader {
  constructor(data, warn) { super(data, 6, 4, warn); }

  /** @returns {MessageRecord|null} */
  findRecord(tuple) {
    const data = this._data;
    let recordPtr = this._headerSize;

    for (let i = 0; i < this._messageCount; i++) {
      if ((data[recordPtr] === tuple.noun) && (data[recordPtr + 1] === tuple.verb)) {
        const stringOffset = data[recordPtr + 2] | (data[recordPtr + 3] << 8);
        const string = this._string(stringOffset, tuple, recordPtr);
        return { tuple: { ...tuple }, refTuple: MessageTuple(), talker: 0, string, length: string.length };
      }
      recordPtr += this._recordSize;
    }

    return null;
  }
}

export class MessageReaderV3 extends MessageReader {
  constructor(data, warn) { super(data, 8, 10, warn); }

  /** @returns {MessageRecord|null} */
  findRecord(tuple) {
    const data = this._data;
    let recordPtr = this._headerSize;
    for (let i = 0; i < this._messageCount; i++) {
      if ((data[recordPtr] === tuple.noun) && (data[recordPtr + 1] === tuple.verb)
        && (data[recordPtr + 2] === tuple.cond) && (data[recordPtr + 3] === tuple.seq)) {
        const stringOffset = data[recordPtr + 5] | (data[recordPtr + 6] << 8);
        const string = this._string(stringOffset, tuple, recordPtr);
        return { tuple: { ...tuple }, refTuple: MessageTuple(), talker: data[recordPtr + 4], string, length: string.length };
      }
      recordPtr += this._recordSize;
    }

    return null;
  }
}

export class MessageReaderV4 extends MessageReader {
  constructor(data, warn) { super(data, 10, 11, warn); }

  /** @returns {MessageRecord|null} */
  findRecord(tuple) {
    const data = this._data;
    let recordPtr = this._headerSize;
    for (let i = 0; i < this._messageCount; i++) {
      if ((data[recordPtr] === tuple.noun) && (data[recordPtr + 1] === tuple.verb)
        && (data[recordPtr + 2] === tuple.cond) && (data[recordPtr + 3] === tuple.seq)) {
        const stringOffset = data[recordPtr + 5] | (data[recordPtr + 6] << 8);
        const string = this._string(stringOffset, tuple, recordPtr);
        return {
          tuple: { ...tuple },
          refTuple: MessageTuple(data[recordPtr + 7], data[recordPtr + 8], data[recordPtr + 9]),
          talker: data[recordPtr + 4],
          string,
          length: string.length,
        };
      }
      recordPtr += this._recordSize;
    }

    return null;
  }
}

// ---- workarounds for known broken messages (workarounds.cpp) ------------------------------------
//
// The most common message bug is a script passing the wrong tuple or a message
//  having the wrong tuple. This results in a "missing message" message. These
//  requests just need to be remapped to the right message. In some cases the
//  message text is incorrect, or missing, in which case it can be extracted
//  from another record or faked with a hard-coded response.
//
// Workarounds can be optionally scoped to media (floppy vs cd), language, and
//  room number.

const MSG_WORKAROUND_NONE = 0; // no workaround was found
const MSG_WORKAROUND_REMAP = 1; // use a different tuple instead
const MSG_WORKAROUND_FAKE = 2; // use a hard-coded response
const MSG_WORKAROUND_EXTRACT = 3; // use text from a different record, optionally a substring

const SCI_MEDIA_ALL = 0;
const SCI_MEDIA_FLOPPY = 1;
const SCI_MEDIA_CD = 2;

const REMAP = MSG_WORKAROUND_REMAP;
const FAKE = MSG_WORKAROUND_FAKE;
const EXTRACT = MSG_WORKAROUND_EXTRACT;
const ANY = K_LANG_NONE;

// game, media, language, room, mod, n, v, c, s, [workaround-type, mod, n, v, c, s, tlk, idx, len, text]
const messageWorkarounds = [
  // Clicking Do on bulldozer at camp after Gonzales leaves. Message has wrong cond.
  ['ecoquest2',     SCI_MEDIA_ALL,    ANY,            -1,  560,   1,   4,   0,  1, [REMAP,    560,   1,   4,   4,  1, 99,   0,   0, null]],
  // FPFP CD has several message sequences where audio and text were left out of sync - bug #10964
  //  Some of the texts just say "Dummy Msg" and the real values are concatenated in the first record.
  // Lever Brothers' intro
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  24,   0,   0,  1, [EXTRACT,  220,  24,   0,   0,  1, 99,   0,  25, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  24,   0,   0,  2, [EXTRACT,  220,  24,   0,   0,  1, 99,  26,  20, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  24,   0,   0,  3, [EXTRACT,  220,  24,   0,   0,  1, 99,  47,  58, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  24,   0,   0,  4, [EXTRACT,  220,  24,   0,   0,  1, 99, 106,  34, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  24,   0,   0,  5, [EXTRACT,  220,  24,   0,   0,  1, 99, 141,  27, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  24,   0,   0,  6, [EXTRACT,  220,  24,   0,   0,  1, 99, 169,  29, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  24,   0,   0,  7, [EXTRACT,  220,  24,   0,   0,  1, 99, 199,  52, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  24,   0,   0,  8, [EXTRACT,  220,  24,   0,   0,  1, 99, 252,  37, null]],
  // Kenny's intro
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  30,   0,   0,  3, [EXTRACT,  220,  30,   0,   0,  3, 99,   0,  14, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  30,   0,   0,  4, [EXTRACT,  220,  30,   0,   0,  3, 99,  15, 245, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  220,  30,   0,   0,  5, [EXTRACT,  220,  30,   0,   0,  4, 99,   0,   0, null]],
  // Helen swatting flies
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  660,  35,   0,   0,  1, [EXTRACT,  660,  35,   0,   0,  1, 53,   0,  42, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  660,  35,   0,   0,  2, [EXTRACT,  660,  35,   0,   0,  1, 53,  43,  93, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  660,  35,   0,   0,  3, [EXTRACT,  660,  35,   0,   0,  1, 53, 137,  72, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  660,  35,   0,   0,  4, [EXTRACT,  660,  35,   0,   0,  2, 53,   0,   0, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  660,  35,   0,   0,  5, [EXTRACT,  660,  35,   0,   0,  1, 53, 210,  57, null]],
  ['freddypharkas', SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  660,  35,   0,   0,  6, [EXTRACT,  660,  35,   0,   0,  3, 12,   0,   0, null]],
  // Wrong talker when clicking guns on Srini in room 300
  ['freddypharkas', SCI_MEDIA_FLOPPY, ANY,            -1,  300,  17,  47,   0,  1, [EXTRACT,  300,  17,  47,   0,  1, 40,   0,   0, null]],
  // Missing message when clicking full bottles of water on spigot in room 320
  ['freddypharkas', SCI_MEDIA_FLOPPY, ANY,            -1,  320,  16,  34,   7,  1, [REMAP,    320,  37,  34,   7,  1,  0,   0,   0, null]],
  // During the common Game Over cutscene, the "Ticket, please!" message has the incorrect audio
  //  "Tickets only!", which is the response the skeleton gives when talking to him in the land
  //  of the dead. "Ticket, please!" is the correct message but "Tickets only!"
  //  is the audio that everyone is used to, so we make the text match "Tickets only!" on CD.
  ['kq6',           SCI_MEDIA_CD,     ANY,            -1,  640,   1,   0,   1,  1, [REMAP,    640,   5,   0,   0,  2, 83,   0,   0, null]],
  // Clicking the drink-me potion on ego in the castle basement hallways while guards are around
  ['kq6',           SCI_MEDIA_ALL,    ANY,            -1,  840,   3,  14,   1,  1, [REMAP,    899,   0,   0, 198,  1, 99,   0,   0, null]],
  ['kq6',           SCI_MEDIA_ALL,    ANY,            -1,  899,   1,  14,   1,  1, [REMAP,    899,   0,   0, 198,  1, 99,   0,   0, null]],
  // Clicking Do on the horse on the wall in room 870; the message resource has the wrong verb.
  ['kq6',           SCI_MEDIA_ALL,    ANY,            -1,  870,  12,   5,   0,  1, [REMAP,    870,  12,  75,   0,  1, 99,   0,   0, null]],
  // Asking Yvette about Tut in act 2 party in floppy version - bug #10723
  //  The last two sequences in this five part message reveal a murder that hasn't occurred yet.
  //  We skip these as to not spoil the plot, but only in the act 2 rooms, as the message is used
  //  in later acts where all five parts are appropriate. Sierra fixed this in the CD version by
  //  creating a new three-sequence message for act 2 to accomplish the same thing.
  ['laurabow2',     SCI_MEDIA_FLOPPY, ANY,           350, 1885,   1,   6,  16,  4, [REMAP,   1885,   1,   6,  16,  6,  0,   0,   0, null]],
  ['laurabow2',     SCI_MEDIA_FLOPPY, ANY,           360, 1885,   1,   6,  16,  4, [REMAP,   1885,   1,   6,  16,  6,  0,   0,   0, null]],
  ['laurabow2',     SCI_MEDIA_FLOPPY, ANY,           370, 1885,   1,   6,  16,  4, [REMAP,   1885,   1,   6,  16,  6,  0,   0,   0, null]],
  // Missing message when clicking carbon paper on desk lamp in room 550, floppy 1.0 - bug #10706
  ['laurabow2',     SCI_MEDIA_FLOPPY, ANY,            -1,  550,   5,  39,   6,  1, [REMAP,    550,  45,  39,   6,  1,  0,   0,   0, null]],
  // Looking at coal in room 720, message is prepended with carriage return and newline
  ['laurabow2',     SCI_MEDIA_CD,     K_LANG_ENGLISH, -1,  720,  12,   1,   0,  1, [EXTRACT,  720,  12,   1,   0,  1, 99,   2, 255, null]],
  // Asking Olympia about Pippin Carter during Act 2 in German version - bug #5710
  //  This message contains over seventy trailing newlines, causing the graphics code to
  //  draw a window larger than the screen and crash. We trim the trailing newlines.
  ['laurabow2',     SCI_MEDIA_FLOPPY, K_LANG_GERMAN,  -1, 1892,   1,   6,   3,  1, [EXTRACT, 1892,   1,   6,   3,  1, 25,   0, 249, null]],
  // Asking Ramses about snake oil in German version. Same as above: excessive trailing newlines.
  ['laurabow2',     SCI_MEDIA_FLOPPY, K_LANG_GERMAN,  -1, 1891,   1,   6,  41,  1, [EXTRACT, 1891,   1,   6,  41,  1, 27,   0, 146, null]],
  // Using the game's debugger and clicking "Museum", wrong resource number for "T. Rex Room"
  ['laurabow2',     SCI_MEDIA_ALL,    ANY,            29,    0,   2,   0,   0, 16, [REMAP,     10,   2,   0,   0, 16, 97,   0,   0, null]],
  // Using the hand icon on Keith in the Blue Room (missing message) - bug #6253
  ['pq1sci',        SCI_MEDIA_ALL,    ANY,            -1,   38,  10,   4,   8,  1, [REMAP,     38,  10,   4,   9,  1,  0,   0,   0, null]],
  // Using the eye icon on Keith in the Blue Room (no message and wrong talker) - bug #6253
  ['pq1sci',        SCI_MEDIA_ALL,    ANY,            -1,   38,  10,   1,   0,  1, [EXTRACT,   38,  10,   1,  13,  1, 99,   0,   0, null]],
  // Talking to Kaspar the shopkeeper - bug #6250
  ['qfg1vga',       SCI_MEDIA_ALL,    ANY,            -1,  322,  14,   1,  19,  1, [REMAP,    322,  14,   2,  19,  1,  0,   0,   0, null]],
  // This fixes the error message shown when speech and subtitles are
  // enabled simultaneously in SQ4 - the (very) long dialog when Roger
  // is talking with the aliens is missing - bug #6067.
  // Just output an empty string here instead of showing an error.
  ['sq4',           SCI_MEDIA_CD,     ANY,            -1,   16,   7,   0,   3,  1, [FAKE,      16,   7,   0,   3,  1,  7,   0,   0, '']],
  // Missing message when clicking talk in room 520 - bug #10915
  ['sq4',           SCI_MEDIA_CD,     ANY,            -1,  510,  99,   0,   3,  1, [REMAP,    500,  99,   0,   3,  1,  0,   0,   0, null]],
  // Wrong talker when looking at Cliffy in room 240 after returning from Genetix
  ['sq5',           SCI_MEDIA_ALL,    ANY,            -1,  240,   5,   1,   5,  1, [EXTRACT,  240,   5,   1,   5,  1, 99,   0,   0, null]],
];

const noWorkaround = Object.freeze({ type: MSG_WORKAROUND_NONE });

function isCD(s) {
  return typeof s.isCD === 'function' ? !!s.isCD() : !!s.isCD;
}

/**
 * The workaround for a message request of the running game, or `{type: MSG_WORKAROUND_NONE}`.
 * @returns {{type: number, module?: number, noun?: number, verb?: number, cond?: number, seq?: number,
 *   talker?: number, substringIndex?: number, substringLength?: number, text?: string|null}}
 */
export function findMessageWorkaround(s, module, noun, verb, cond, seq) {
  for (const w of messageWorkarounds) {
    if (w[0] !== s.gameId) continue;
    if (w[4] !== module || w[5] !== noun || w[6] !== verb || w[7] !== cond || w[8] !== seq) continue;
    const media = w[1];
    if (!(media === SCI_MEDIA_ALL || (media === SCI_MEDIA_FLOPPY && !isCD(s)) || (media === SCI_MEDIA_CD && isCD(s)))) continue;
    if (!(w[2] === K_LANG_NONE || w[2] === getSciLanguage(s))) continue;
    if (!(w[3] === -1 || w[3] === s.currentRoomNumber())) continue;
    const [type, mod, n, v, c, sq, talker, substringIndex, substringLength, text] = w[9];
    return { type, module: mod, noun: n, verb: v, cond: c, seq: sq, talker, substringIndex, substringLength, text };
  }
  return noWorkaround;
}

// ---- the cursor stack -----------------------------------------------------------------------------

/** How deep references between messages may nest before they are taken for a circle. */
const MAX_REFERENCE_DEPTH = 64;

export class CursorStack {
  constructor() {
    /** @type {MessageTuple[]} */
    this._stack = [];
    this._module = 0;
  }

  init(module, t) {
    this._stack = [{ ...t }];
    this._module = module;
  }

  empty() { return this._stack.length === 0; }
  size() { return this._stack.length; }
  top() { return this._stack[this._stack.length - 1]; }
  push(t) { this._stack.push({ ...t }); }
  pop() { return this._stack.pop(); }

  getModule() { return this._module; }
  setModule(module) { this._module = module; }

  clone() {
    const copy = new CursorStack();
    copy._stack = this._stack.map((t) => ({ ...t }));
    copy._module = this._module;
    return copy;
  }

  saveState() { return { stack: this._stack.map((t) => ({ ...t })), module: this._module }; }

  static fromState(state) {
    const stack = new CursorStack();
    stack._stack = state.stack.map((t) => ({ ...t }));
    stack._module = state.module;
    return stack;
  }
}

// ---- MessageState ---------------------------------------------------------------------------------

export class MessageState {
  /** @param {object} s the engine state */
  constructor(s) {
    this.s = s;
    this._cursorStack = new CursorStack();
    /** @type {CursorStack[]} */
    this._cursorStackStack = [];
    this._lastReturned = MessageTuple();
    this._lastReturnedModule = 0;
  }

  /**
   * Finds the record the top of `stack` asks for, following references when `recurse` is set (which
   * changes the stack).
   * @param {CursorStack} stack @param {boolean} recurse
   * @returns {MessageRecord|null}
   */
  getRecord(stack, recurse) {
    const s = this.s;
    if (stack.empty()) {
      // SSCI did not check for an empty stack, it would just use the first element
      // from its zero-initialized array and return false when message lookup failed.
      // We know that this occurs from crash analytics. kMessage(K_MESSAGE_NEXT)
      // somehow gets called before an initializing kMessage call. Bug #14613
      s.warn('Message: stack is empty');
      return null;
    }

    // find a workaround for the requested message and use the prescribed module
    let module = stack.getModule();
    const tuple = stack.top();
    const workaround = findMessageWorkaround(s, module, tuple.noun, tuple.verb, tuple.cond, tuple.seq);
    if (workaround.type !== MSG_WORKAROUND_NONE) {
      module = workaround.module;
    }
    const res = s.resMan.find(ResourceType.Message, module);

    if (!res) {
      s.warn(`Failed to open message resource ${module}`);
      return null;
    }

    let reader;
    const version = res.length >= 4 ? Math.floor(((res[0] | (res[1] << 8) | (res[2] << 16) | (res[3] << 24)) >>> 0) / 1000) : -1;
    const warn = (message) => s.warn(`${message} (message resource ${module})`);

    switch (version) {
      case 2:
        reader = new MessageReaderV2(res, warn);
        break;
      case 3:
        reader = new MessageReaderV3(res, warn);
        break;
      case 4:
        reader = new MessageReaderV4(res, warn);
        break;
      default:
        // Ignore message resources with invalid versions.
        s.warn(`Message: unsupported resource version ${version}`);
        return null;
    }

    if (!reader.init()) {
      s.warn('Message: failed to read resource header');
      return null;
    }

    // apply the message workaround
    if (workaround.type === MSG_WORKAROUND_REMAP) {
      // remap the request to a different message record.
      //  this alters the stack, nextMessage() will return the next
      //  record in the sequence following the returned record.
      stack.setModule(module);
      tuple.noun = workaround.noun;
      tuple.verb = workaround.verb;
      tuple.cond = workaround.cond;
      tuple.seq = workaround.seq;
    } else if (workaround.type === MSG_WORKAROUND_FAKE) {
      // return a fake message record hard-coded in the workaround.
      //  this leaves the stack unchanged.
      return {
        tuple: { ...tuple },
        refTuple: MessageTuple(),
        string: workaround.text,
        length: workaround.text.length,
        talker: workaround.talker,
      };
    } else if (workaround.type === MSG_WORKAROUND_EXTRACT) {
      // extract and return text from a different message record.
      //  use the talker provided by the workaround since the correct value
      //  could be in either, or neither, of the records.
      //  this leaves the stack unchanged.
      const textTuple = MessageTuple(workaround.noun, workaround.verb, workaround.cond, workaround.seq);
      const textRecord = reader.findRecord(textTuple);
      if (textRecord) {
        const textLength = (workaround.substringLength === 0) ? textRecord.length : workaround.substringLength;
        if (workaround.substringIndex + textLength <= textRecord.length) {
          return {
            tuple: { ...tuple },
            refTuple: MessageTuple(),
            string: textRecord.string.substring(workaround.substringIndex),
            length: textLength,
            talker: workaround.talker,
          };
        }
      }
    }

    for (;;) {
      const t = stack.top();

      const record = reader.findRecord(t);
      if (!record) {
        // Tuple not found
        if (recurse && (stack.size() > 1)) {
          stack.pop();
          continue;
        }

        return null;
      }

      if (recurse) {
        const ref = record.refTuple;

        if (ref.noun || ref.verb || ref.cond) {
          // (Messages that refer to each other in a circle would grow the stack without end.)
          if (stack.size() >= MAX_REFERENCE_DEPTH) {
            s.warn(`Message: the references of message ${tupleToString(t)} in resource ${module} never end`);
            return null;
          }
          t.seq = (t.seq + 1) & 0xff;
          stack.push(ref);
          continue;
        }
      }

      return record;
    }
  }

  /**
   * Starts a message sequence and gets its first text.
   * @param {number} module message resource number
   * @param {MessageTuple} t
   * @param {number} buf heap address for the text; 0 just asks who speaks
   * @returns {number} the talker, 0 if there is no such message
   */
  getMessage(module, t, buf) {
    this._cursorStack.init(module, t);
    return this.nextMessage(buf);
  }

  /** The next text of the sequence started with getMessage(). */
  nextMessage(buf) {
    if (buf) {
      const record = this.getRecord(this._cursorStack, true);
      if (record) {
        this.outputString(buf, this.processString(record.string, record.length));
        this._lastReturned = { ...record.tuple };
        this._lastReturnedModule = this._cursorStack.getModule();
        const top = this._cursorStack.top();
        top.seq = (top.seq + 1) & 0xff;
        return record.talker;
      }
      let t = MessageTuple();
      if (!this._cursorStack.empty()) {
        t = this._cursorStack.top();
      }
      this.outputString(buf, `Msg ${this._cursorStack.getModule()}: ${tupleToString(t)} not found`);
      return 0;
    }
    const stack = this._cursorStack.clone();

    const record = this.getRecord(stack, true);
    if (record) return record.talker;
    return 0;
  }

  /** Bytes a buffer needs for the message's text (before escapes and stage directions are removed). */
  messageSize(module, t) {
    const stack = new CursorStack();

    stack.init(module, t);
    const record = this.getRecord(stack, true);
    if (record) return record.length + 1;
    return 0;
  }

  /** @returns {MessageTuple|null} the tuple a message refers to, or null if there is no such message */
  messageRef(module, t) {
    const stack = new CursorStack();

    stack.init(module, t);
    const record = this.getRecord(stack, false);
    if (record) return { ...record.refTuple };

    return null;
  }

  pushCursorStack() {
    this._cursorStackStack.push(this._cursorStack.clone());
  }

  popCursorStack() {
    if (this._cursorStackStack.length) this._cursorStack = this._cursorStackStack.pop();
    else throw new Error('Message: attempt to pop from empty stack');
  }

  hexDigitToWrongInt(h) {
    // Hex digits above 9 are incorrectly interpreted by SSCI as 11-16 instead
    // of 10-15 because of a never-fixed typo
    if ((h >= 0x41) && (h <= 0x46)) return h - 0x41 + 11;

    if ((h >= 0x61) && (h <= 0x66)) return h - 0x61 + 11;

    if ((h >= 0x30) && (h <= 0x39)) return h - 0x30;

    return -1;
  }

  /**
   * The three string* functions take the text so far and a cursor `{index}` into `inStr`; when they
   * recognise their kind of sequence they advance the cursor and return the text to append (possibly
   * empty), otherwise null.
   */
  stringHex(inStr, cursor) {
    const index = cursor.index;
    // Hex escape sequences of the form \nn, where n is a hex digit
    if (inStr[index] !== '\\') return null;

    // Check for enough room for a hex escape sequence
    if (index + 2 >= inStr.length) return null;

    const digit1 = this.hexDigitToWrongInt(inStr.charCodeAt(index + 1));
    const digit2 = this.hexDigitToWrongInt(inStr.charCodeAt(index + 2));

    // Check for hex
    if ((digit1 === -1) || (digit2 === -1)) return null;

    cursor.index += 3;

    return String.fromCharCode((digit1 * 16 + digit2) & 0xff);
  }

  stringLit(inStr, cursor) {
    const index = cursor.index;
    // Literal escape sequences of the form \n
    if (inStr[index] !== '\\') return null;

    // Check for enough room for a literal escape sequence
    if (index + 1 >= inStr.length) return null;

    cursor.index += 2;

    return inStr[index + 1];
  }

  stringStage(inStr, cursor) {
    let index = cursor.index;
    // Stage directions of the form (n *), where n is anything but a digit or a lowercase character
    if (inStr[index] !== '(') return null;

    for (let i = index + 1; i < inStr.length; i++) {
      const c = inStr.charCodeAt(i);
      if (c === 0x29) { // ')'
        // Stage direction found, skip it
        index = i + 1;

        // Skip trailing white space
        while ((index < inStr.length) && ((inStr[index] === '\n') || (inStr[index] === '\r') || (inStr[index] === ' '))) index++;

        cursor.index = index;
        return '';
      }

      // If we find a lowercase character or a digit, it's not a stage direction
      if (((c >= 0x61) && (c <= 0x7a)) || ((c >= 0x30) && (c <= 0x39))) return null;
    }

    // We ran into the end of the string without finding a closing bracket
    return null;
  }

  /**
   * A message text as it is shown: hex escapes (\\nn) and literal escapes (\\c) resolved, stage directions
   * "(LIKE THIS)" removed.
   * @param {string} str @param {number} maxLength
   */
  processString(str, maxLength = str.length) {
    let outStr = '';
    const inStr = str;

    const cursor = { index: 0 };

    while (cursor.index < inStr.length && cursor.index < maxLength) {
      let piece;
      // Check for hex escape sequence.
      //  SQ4CD predates this interpreter feature but has a message on the
      //  hintbook screen which appears to contain hex strings and renders
      //  incorrectly if converted, so exclude it. Fixes #11070
      if (this.s.gameId !== 'sq4') {
        piece = this.stringHex(inStr, cursor);
        if (piece !== null) {
          outStr += piece;
          continue;
        }
      }

      // Check for literal escape sequence
      piece = this.stringLit(inStr, cursor);
      if (piece !== null) {
        outStr += piece;
        continue;
      }

      // Check for stage direction
      piece = this.stringStage(inStr, cursor);
      if (piece !== null) continue;

      // None of the above, copy char
      outStr += inStr[cursor.index++];
    }

    return outStr;
  }

  /** Writes a text into the game's buffer. */
  outputString(buf, str) {
    if (!buf) return;

    // LSL6 sets an exit text here, but the buffer size allocated
    // is too small. Don't display a warning in this case, as we
    // don't use the exit text anyway - bug report #5000
    // (On the original this overran the buffer without doing harm; here it must not be written.)
    if (this.s.gameId === 'lsl6' && str.startsWith('\r\n(c) 1993 Sierra On-Line, Inc')) {
      this.s.heap.setString(buf, '');
      return;
    }

    // A hex escape can produce a NUL, which ends the text.
    const nul = str.indexOf('\0');
    this.s.heap.setString(buf, nul < 0 ? str : str.substring(0, nul));
  }

  /** @returns {{module: number, tuple: MessageTuple}} the message nextMessage() returned last */
  lastQuery() {
    return { module: this._lastReturnedModule, tuple: { ...this._lastReturned } };
  }

  saveState() {
    return {
      cursorStack: this._cursorStack.saveState(),
      cursorStackStack: this._cursorStackStack.map((stack) => stack.saveState()),
      lastReturned: { ...this._lastReturned },
      lastReturnedModule: this._lastReturnedModule,
    };
  }

  loadState(state) {
    this._cursorStack = CursorStack.fromState(state.cursorStack);
    this._cursorStackStack = state.cursorStackStack.map((stack) => CursorStack.fromState(stack));
    this._lastReturned = { ...state.lastReturned };
    this._lastReturnedModule = state.lastReturnedModule;
  }
}
