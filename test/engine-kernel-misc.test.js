import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { Heap } from '../src/lib/engine/heap.js';
import { SciVersion } from '../src/lib/engine/sci-version.js';
import { MessageState } from '../src/lib/engine/message.js';
import { stringKernels } from '../src/lib/engine/kernel/strings.js';
import {
  mathKernels, LCGRandom, getRandomNumber, kGetAngle_SCI0, kGetAngle_SCI1, ATan,
} from '../src/lib/engine/kernel/math.js';
import { movementKernels } from '../src/lib/engine/kernel/movement.js';
import {
  fileKernels, wrapFilename, saveState, loadState, closeAllFileHandles, flushFileHandles, isSaveCatalogue,
} from '../src/lib/engine/kernel/files.js';

// ---- a small engine state ----------------------------------------------------------------------

// Every fake object has these properties, in this order; a property's selector number is its index.
const PROPS = [
  'client', 'x', 'y', 'xStep', 'yStep', 'dx', 'dy', 'b_i1', 'b_i2', 'b_di', 'b_incr', 'b_xAxis', 'b_movCnt',
  'moveSpeed', 'signal', 'xLast', 'yLast', 'mover', 'heading', 'looper', 'view', 'loop', 'spare',
];
const METHODS = ['cantBeHere', 'canBeHere', 'moveDone', 'doit', 'isBlocked'];

const kSignalHitObstacle = 0x0400;
const SIGNAL = 0xffff;

function strBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
  return out;
}

function bytesStr(bytes) {
  return String.fromCharCode(...bytes);
}

/** An in-memory `s.files`: case-insensitive names, DOS wildcards. */
function makeFiles(initial = {}) {
  const store = new Map(Object.entries(initial).map(([name, text]) => [name.toLowerCase(), strBytes(text)]));
  return {
    store,
    read(name) { return store.get(name.toLowerCase()) ?? null; },
    write(name, bytes) { store.set(name.toLowerCase(), bytes); },
    remove(name) { return store.delete(name.toLowerCase()); },
    exists(name) { return store.has(name.toLowerCase()); },
    rename(from, to) {
      const bytes = store.get(from.toLowerCase());
      if (!bytes) return false;
      store.delete(from.toLowerCase());
      store.set(to.toLowerCase(), bytes);
      return true;
    },
    list(pattern) {
      const re = new RegExp(`^${pattern.toLowerCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
      return [...store.keys()].filter((name) => re.test(name)).sort();
    },
    text(name) { return bytesStr(store.get(name.toLowerCase())); },
  };
}

function makeState({
  sciVersion = SciVersion.V1_1, gameId = 'sci-fanmade', game = null, resources = new Map(), texts = new Map(),
  handleMoveCount = false, hasCantBeHere = true, files = makeFiles(), seed = 1, room = 0, isCD = false,
} = {}) {
  const heap = new Heap();
  const sel = {};
  PROPS.forEach((name, i) => { sel[name] = i; });
  METHODS.forEach((name, i) => { sel[name] = PROPS.length + i; });
  if (!hasCantBeHere) sel.cantBeHere = -1;
  const objects = new Set();
  const s = {
    sciVersion,
    gameId,
    heap,
    sel: new Proxy(sel, { get: (target, key) => (key in target ? target[key] : -1) }),
    acc: 0,
    gameObject: 0,
    rng: { seed },
    millis: 0,
    isCD,
    files,
    fileHandles: null,
    warnings: [],
    features: { handleMoveCount: () => handleMoveCount },
    scripts: { propertyCount: () => PROPS.length },
    gfx: { cache: { kernelViewGetLoopCount: () => 4 } },
    resMan: {
      find(type, number) {
        const own = resources.get(`${type}:${number}`);
        if (own) return own;
        return game?.get(type, number)?.data ?? null;
      },
    },
    warn(message) { this.warnings.push(message); },
    getMillis() { return this.millis; },
    getTicks() { return Math.floor((this.millis * 60) / 1000); },
    currentRoomNumber() { return room; },
    isObject(addr) { return objects.has(addr); },
    getObjectName() { return 'object'; },
    readSelector(obj, selector) {
      if (selector < 0 || selector >= PROPS.length || !objects.has(obj)) return 0;
      return heap.r16(obj + selector * 2);
    },
    readSelectorSigned(obj, selector) { return (this.readSelector(obj, selector) << 16) >> 16; },
    writeSelector(obj, selector, value) {
      if (selector < 0 || selector >= PROPS.length || !objects.has(obj)) return;
      heap.w16(obj + selector * 2, value);
    },
    lookupText(value, index = 0) {
      if (value >= 1000) return heap.getString(value);
      return texts.get(value)?.[index] ?? '';
    },
    invoke(obj, selector, args = []) { return { op: 'invoke', obj, selector, args }; },
    delay(ms) { return { op: 'delay', ms }; },
    // Test helpers.
    newObject(props = {}) {
      const obj = heap.alloc(PROPS.length * 2);
      objects.add(obj);
      for (const [name, value] of Object.entries(props)) heap.w16(obj + sel[name] * 2, value);
      return obj;
    },
    prop(obj, name) { return (heap.r16(obj + sel[name] * 2) << 16) >> 16; },
    str(text) {
      const addr = heap.alloc(text.length + 1);
      heap.setString(addr, text);
      return addr;
    },
    buf(size = 256) { return heap.alloc(size); },
  };
  s.msgState = new MessageState(s);
  return s;
}

/**
 * Runs a generator kernel function, answering each invoke request through `answer(request)`.
 * @returns {{result: any, calls: {obj: number, selector: number, args: number[]}[]}}
 */
function drive(s, fn, args, answer = () => 0) {
  const gen = fn(s, args);
  const calls = [];
  let r = gen.next();
  while (!r.done) {
    assert.equal(r.value.op, 'invoke');
    calls.push(r.value);
    r = gen.next(answer(r.value) & 0xffff);
  }
  return { result: r.value, calls };
}

const u16 = (v) => v & 0xffff;

// ---- strings -----------------------------------------------------------------------------------

function format(s, fmt, ...args) {
  const dest = s.buf();
  const fmtArgs = typeof fmt === 'string' ? [s.str(fmt)] : fmt;
  assert.equal(stringKernels.Format(s, [dest, ...fmtArgs, ...args]), dest);
  return s.heap.getString(dest);
}

test('Format: numbers', () => {
  const s = makeState();
  assert.equal(format(s, 'n=%d', 42), 'n=42');
  assert.equal(format(s, '%d', 0xffff), '-1');
  assert.equal(format(s, '%u', 0xffff), '65535');
  assert.equal(format(s, '%x', 0xffff), 'ffff');
  assert.equal(format(s, '%x', 255), 'ff');
  assert.equal(format(s, '%d,%d,%d', 1, 2, 3), '1,2,3');
  // The "unsigned" flag does not outlive its directive.
  assert.equal(format(s, '%u %d', 0xfffe, 0xfffe), '65534 -2');
});

test('Format: field width, padding and alignment', () => {
  const s = makeState();
  assert.equal(format(s, '[%5d]', 42), '[   42]');
  assert.equal(format(s, '[%-5d]', 42), '[42   ]');
  assert.equal(format(s, '[%05d]', 42), '[00042]');
  assert.equal(format(s, '[%2d]', 12345), '[12345]');
  // Zero fill goes in front of everything that was written, the sign included (as in ScummVM).
  assert.equal(format(s, '[%05d]', u16(-42)), '[00-42]');
  assert.equal(format(s, '[%4x]', 0xab), '[  ab]');
  assert.equal(format(s, '[%8s]', s.str('abc')), '[     abc]');
  assert.equal(format(s, '[%-8s]', s.str('abc')), '[abc     ]');
  assert.equal(format(s, '[%=6s]', s.str('ab')), '[  ab  ]');
  assert.equal(format(s, '[%=5s]', s.str('ab')), '[ ab  ]');
  assert.equal(format(s, '[%2s]', s.str('abcdef')), '[abcdef]');
  // A string is padded with spaces even when zero fill was asked for.
  assert.equal(format(s, '[%05s]', s.str('ab')), '[   ab]');
});

test('Format: characters, %% and unknown directives', () => {
  const s = makeState();
  assert.equal(format(s, '%c%c', 65, 0x142), 'AB');
  assert.equal(format(s, '[%3c]', 65), '[  A]');
  assert.equal(format(s, '[%-3c]', 65), '[A  ]');
  assert.equal(format(s, '[%c]', 0), '[]');
  assert.equal(format(s, '100%% sure'), '100% sure');
  assert.equal(format(s, '%d%%', 50), '50%');
  assert.equal(format(s, 'a%qb'), 'a%qb');
  assert.equal(format(s, 'tail %'), 'tail ');
  assert.equal(format(s, 'tail %5'), 'tail %');
  assert.equal(format(s, 'no directives'), 'no directives');
});

test('Format: strings from the heap and from text resources', () => {
  const texts = new Map([[5, ['zero', 'Hello %s, you are %d', 'far text']], [7, ['%d-%s-%d']]]);
  const s = makeState({ texts });
  // A pointer takes one argument, a text resource number two (resource, index).
  assert.equal(format(s, '%s|%d', s.str('heap'), 9), 'heap|9');
  assert.equal(format(s, '%s|%d', 5, 2, 9), 'far text|9');
  assert.equal(format(s, '%s+%s+%s', 5, 0, s.str('mid'), 5, 2), 'zero+mid+far text');
  assert.equal(format(s, '[%10s]', 5, 2), '[  far text]');
  // The format itself as a text resource: Format(dest, resource, index, ...).
  assert.equal(format(s, [5, 1], s.str('Roger'), 33), 'Hello Roger, you are 33');
  assert.equal(format(s, [7, 0], 1, 5, 0, 3), '1-zero-3');
  // A text resource without its index is not a call the kernel can make sense of.
  const dest = s.str('untouched');
  assert.equal(stringKernels.Format(s, [dest, 5]), 0);
  assert.equal(s.heap.getString(dest), 'untouched');
});

test('StrCpy: plain, limited, and raw memory with a negative length', () => {
  const s = makeState();
  const src = s.str('Sierra On-Line');
  const dest = s.buf(32);
  s.heap.bytes.fill(0x2e, dest, dest + 32);
  assert.equal(stringKernels.StrCpy(s, [dest, src]), dest);
  assert.equal(s.heap.getString(dest), 'Sierra On-Line');

  // A positive length copies that many characters and terminates the string.
  s.heap.bytes.fill(0x2e, dest, dest + 32);
  stringKernels.StrCpy(s, [dest, src, 6]);
  assert.equal(s.heap.getString(dest), 'Sierra');
  assert.equal(s.heap.r8(dest + 7), 0x2e);
  // ...and stops at the end of a shorter source.
  s.heap.bytes.fill(0x2e, dest, dest + 32);
  stringKernels.StrCpy(s, [dest, s.str('ab'), 10]);
  assert.equal(s.heap.getString(dest), 'ab');
  assert.equal(s.heap.r8(dest + 4), 0x2e);

  // A negative length copies bytes, through NULs and without adding one.
  const raw = s.buf(8);
  s.heap.bytes.set([1, 0, 2, 0, 3, 0, 4, 0], raw);
  s.heap.bytes.fill(0x2e, dest, dest + 32);
  assert.equal(stringKernels.StrCpy(s, [dest, raw, u16(-6)]), dest);
  assert.deepEqual([...s.heap.bytes.subarray(dest, dest + 8)], [1, 0, 2, 0, 3, 0, 0x2e, 0x2e]);

  // A null source clears the destination.
  s.heap.setString(dest, 'old');
  stringKernels.StrCpy(s, [dest, 0, 5]);
  assert.equal(s.heap.getString(dest), '');
});

test('StrAt reads and writes one character', () => {
  const s = makeState();
  const str = s.str('KQ4');
  assert.equal(stringKernels.StrAt(s, [str, 1]), 0x51);
  assert.equal(stringKernels.StrAt(s, [str, 1, 0x71]), 0x51, 'returns the old character');
  assert.equal(s.heap.getString(str), 'Kq4');
  assert.equal(stringKernels.StrAt(s, [str, 3]), 0);
  stringKernels.StrAt(s, [str, 0, 0x16b]);
  assert.equal(s.heap.getString(str), 'kq4', 'only the low byte is stored');
  // An offset of -1 reads the byte before the string, as the original did.
  s.heap.w8(str + 5, 0x7a);
  assert.equal(stringKernels.StrAt(s, [str + 6, 0xffff]), 0x7a);
  assert.equal(stringKernels.StrAt(s, [SIGNAL, 0]), 0);
});

test('ReadNumber: decimal, hexadecimal, negative, and 16-bit wrap-around', () => {
  const s = makeState();
  const read = (text) => stringKernels.ReadNumber(s, [s.str(text)]);
  assert.equal(read('123'), 123);
  assert.equal(read('  42nd'), 42);
  assert.equal(read('-45'), u16(-45));
  assert.equal(read('$1F'), 31);
  assert.equal(read('$ff'), 255);
  assert.equal(read('-$10'), u16(-16));
  assert.equal(read('$fFfF'), 0xffff);
  assert.equal(read('$12G4'), 0x12);
  assert.equal(read('70000'), 70000 & 0xffff);
  assert.equal(read(''), 0);
  assert.equal(read('abc'), 0);
});

test('StrEnd, StrCat, StrCmp, StrLen', () => {
  const s = makeState();
  const a = s.buf(32);
  s.heap.setString(a, 'abc');
  assert.equal(stringKernels.StrEnd(s, [a]), a + 3);
  assert.equal(stringKernels.StrLen(s, [a]), 3);
  assert.equal(stringKernels.StrLen(s, [0]), 0);
  assert.equal(stringKernels.StrCat(s, [a, s.str('def')]), a);
  assert.equal(s.heap.getString(a), 'abcdef');

  assert.equal(stringKernels.StrCmp(s, [s.str('same'), s.str('same')]), 0);
  assert.equal(stringKernels.StrCmp(s, [s.str('abc'), s.str('abd')]), u16(-1));
  assert.equal(stringKernels.StrCmp(s, [s.str('abd'), s.str('abc')]), 1);
  assert.equal(stringKernels.StrCmp(s, [s.str('ab'), s.str('abc')]), u16(-0x63));
  assert.equal(stringKernels.StrCmp(s, [s.str('abc'), s.str('abd'), 2]), 0);
  assert.equal(stringKernels.StrCmp(s, [s.str('abc'), s.str('abd'), 3]), u16(-1));
});

test('GetFarText and StrSplit', () => {
  const resources = new Map([[`${ResourceType.Text}:1005`, strBytes('first\0second\0third\0')]]);
  const s = makeState({ texts: new Map([[5, ['zero', 'one']]]), resources });
  const dest = s.buf();
  assert.equal(stringKernels.GetFarText(s, [5, 1, dest]), dest);
  assert.equal(s.heap.getString(dest), 'one');
  // The first argument is always a resource number, also above the "pointer" limit of 1000.
  stringKernels.GetFarText(s, [1005, 2, dest]);
  assert.equal(s.heap.getString(dest), 'third');
  // Without a destination the kernel allocates one.
  const made = stringKernels.GetFarText(s, [5, 0, 0]);
  assert.ok(made >= 1000);
  assert.equal(s.heap.getString(made), 'zero');

  // No second language is active: the first language's text.
  assert.equal(stringKernels.StrSplit(s, [dest, s.str('Hello#GHallo'), 0]), dest);
  assert.equal(s.heap.getString(dest), 'Hello');
  stringKernels.StrSplit(s, [dest, s.str('Just English'), s.str('\r--\r')]);
  assert.equal(s.heap.getString(dest), 'Just English');
  assert.equal(stringKernels.SetQuitStr(s, [dest]), undefined);
});

// ---- messages ------------------------------------------------------------------------------------

const K_MESSAGE_GET = 0;
const K_MESSAGE_NEXT = 1;
const K_MESSAGE_SIZE = 2;
const K_MESSAGE_REFNOUN = 3;
const K_MESSAGE_REFVERB = 4;
const K_MESSAGE_REFCOND = 5;
const K_MESSAGE_PUSH = 6;
const K_MESSAGE_POP = 7;
const K_MESSAGE_LASTMESSAGE = 8;

/**
 * Builds a message resource.
 * @param {number} version 2101, 3411, 4000...
 * @param {{noun: number, verb: number, cond?: number, seq?: number, talker?: number, ref?: number[], text: string}[]} records
 */
function buildMessage(version, records) {
  const major = Math.floor(version / 1000);
  const headerSize = major === 2 ? 6 : major === 3 ? 8 : 10;
  const recordSize = major === 2 ? 4 : major === 3 ? 10 : 11;
  const textStart = headerSize + records.length * recordSize;
  const out = [version & 0xff, (version >> 8) & 0xff, 0, 0];
  while (out.length < headerSize - 2) out.push(0);
  out.push(records.length & 0xff, records.length >> 8);
  const texts = [];
  let offset = textStart;
  for (const r of records) {
    if (major === 2) out.push(r.noun, r.verb, offset & 0xff, offset >> 8);
    else if (major === 3) out.push(r.noun, r.verb, r.cond ?? 0, r.seq ?? 1, r.talker ?? 0, offset & 0xff, offset >> 8, 0, 0, 0);
    else out.push(r.noun, r.verb, r.cond ?? 0, r.seq ?? 1, r.talker ?? 0, offset & 0xff, offset >> 8, ...(r.ref ?? [0, 0, 0]), 1);
    texts.push(...strBytes(r.text), 0);
    offset += r.text.length + 1;
  }
  return Uint8Array.from([...out, ...texts]);
}

function messageResources(entries) {
  return new Map(Object.entries(entries).map(([number, bytes]) => [`${ResourceType.Message}:${number}`, bytes]));
}

test('Message: GET, NEXT, SIZE and the last message in the SCI1.1 template game', () => {
  const s = makeState({ game: loadTemplateGame('sci11') });
  const buf = s.buf(400);
  const message = (...args) => stringKernels.Message(s, args);

  // Message 13 holds a two-part sequence spoken by talker 99.
  assert.equal(message(K_MESSAGE_GET, 13, 1, 0, 0, 1, buf), 99);
  assert.equal(s.heap.getString(buf), 'These are some credits for your game.');
  assert.equal(message(K_MESSAGE_SIZE, 13, 1, 0, 0, 1), 'These are some credits for your game.'.length + 1);
  assert.equal(message(K_MESSAGE_SIZE, 13, 1, 0, 0, 9), 0);

  // NEXT without a buffer only asks who speaks next, and does not advance.
  assert.equal(message(K_MESSAGE_NEXT), 99);
  assert.equal(message(K_MESSAGE_NEXT, buf), 99);
  assert.equal(s.heap.getString(buf), 'These are some more.');

  const last = s.buf(10);
  assert.equal(message(K_MESSAGE_LASTMESSAGE, last), 0);
  assert.deepEqual([0, 2, 4, 6, 8].map((o) => s.heap.r16(last + o)), [13, 1, 0, 0, 2]);

  // The sequence is over.
  assert.equal(message(K_MESSAGE_NEXT), 0);
  assert.equal(message(K_MESSAGE_NEXT, buf), 0);
  assert.equal(s.heap.getString(buf), 'Msg 13: noun 1, verb 0, cond 0, seq 3 not found');

  // GET without a buffer: just the talker.
  assert.equal(message(K_MESSAGE_GET, 0, 0, 7, 0, 2), 99);
  assert.equal(message(K_MESSAGE_GET, 0, 0, 7, 0, 2, buf), 99);
  assert.equal(s.heap.getString(buf), "That's an interesting idea. ");

  // A message or a resource that does not exist.
  assert.equal(message(K_MESSAGE_GET, 13, 9, 9, 9, 1, buf), 0);
  assert.equal(s.heap.getString(buf), 'Msg 13: noun 9, verb 9, cond 9, seq 1 not found');
  assert.equal(message(K_MESSAGE_GET, 777, 1, 0, 0, 1, buf), 0);
  assert.equal(s.heap.getString(buf), 'Msg 777: noun 1, verb 0, cond 0, seq 1 not found');

  // The template game's messages refer to nothing; a missing message has no reference at all.
  assert.equal(message(K_MESSAGE_REFNOUN, 13, 1, 0, 0, 1), 0);
  assert.equal(message(K_MESSAGE_REFVERB, 13, 1, 0, 0, 1), 0);
  assert.equal(message(K_MESSAGE_REFCOND, 13, 1, 0, 0, 1), 0);
  assert.equal(message(K_MESSAGE_REFNOUN, 13, 9, 9, 9, 1), SIGNAL);
});

test('Message: PUSH and POP keep a sequence across another lookup', () => {
  const s = makeState({ game: loadTemplateGame('sci11') });
  const buf = s.buf(400);
  const message = (...args) => stringKernels.Message(s, args);

  assert.equal(message(K_MESSAGE_GET, 0, 0, 7, 0, 1, buf), 99);
  assert.equal(s.heap.getString(buf), "Those items won't work together. ");
  assert.equal(message(K_MESSAGE_PUSH), 0);
  message(K_MESSAGE_GET, 13, 1, 0, 0, 1, buf);
  assert.equal(s.heap.getString(buf), 'These are some credits for your game.');
  assert.equal(message(K_MESSAGE_POP), 0);
  message(K_MESSAGE_NEXT, buf);
  assert.equal(s.heap.getString(buf), "That's an interesting idea. ");
  assert.throws(() => message(K_MESSAGE_POP), /empty stack/);

  // The state survives a save.
  const state = structuredClone(s.msgState.saveState());
  message(K_MESSAGE_GET, 13, 1, 0, 0, 1, buf);
  s.msgState.loadState(state);
  message(K_MESSAGE_NEXT, buf);
  assert.equal(s.heap.getString(buf), "That's not necessary.  ");
});

test('Message: references are followed and returned from', () => {
  const resources = messageResources({
    50: buildMessage(4000, [
      { noun: 1, verb: 1, talker: 5, ref: [2, 2, 0], text: 'never shown' },
      { noun: 1, verb: 1, seq: 2, talker: 5, text: 'After the reference' },
      { noun: 2, verb: 2, talker: 7, text: 'Referenced one' },
      { noun: 2, verb: 2, seq: 2, talker: 8, text: 'Referenced two' },
    ]),
  });
  const s = makeState({ resources });
  const buf = s.buf();
  const message = (...args) => stringKernels.Message(s, args);

  assert.equal(message(K_MESSAGE_REFNOUN, 50, 1, 1, 0, 1), 2);
  assert.equal(message(K_MESSAGE_REFVERB, 50, 1, 1, 0, 1), 2);
  assert.equal(message(K_MESSAGE_REFCOND, 50, 1, 1, 0, 1), 0);
  assert.equal(message(K_MESSAGE_SIZE, 50, 1, 1, 0, 1), 'Referenced one'.length + 1);

  assert.equal(message(K_MESSAGE_GET, 50, 1, 1, 0, 1, buf), 7);
  assert.equal(s.heap.getString(buf), 'Referenced one');
  const last = s.buf(10);
  message(K_MESSAGE_LASTMESSAGE, last);
  assert.deepEqual([0, 2, 4, 6, 8].map((o) => s.heap.r16(last + o)), [50, 2, 2, 0, 1]);
  assert.equal(message(K_MESSAGE_NEXT, buf), 8);
  assert.equal(s.heap.getString(buf), 'Referenced two');
  assert.equal(message(K_MESSAGE_NEXT, buf), 5);
  assert.equal(s.heap.getString(buf), 'After the reference');
  assert.equal(message(K_MESSAGE_NEXT, buf), 0);

  // Two messages that refer to each other do not hang the interpreter.
  const circle = messageResources({
    51: buildMessage(4000, [{ noun: 1, verb: 1, ref: [2, 2, 0], text: 'a' }, { noun: 2, verb: 2, ref: [1, 1, 0], text: 'b' }]),
  });
  const s2 = makeState({ resources: circle });
  assert.equal(stringKernels.Message(s2, [K_MESSAGE_GET, 51, 1, 1, 0, 1, s2.buf()]), 0);
  assert.ok(s2.warnings.some((w) => /never end/.test(w)));
});

test('Message: escapes and stage directions', () => {
  const s = makeState();
  const process = (text) => s.msgState.processString(text);
  assert.equal(process('(SIGHS)  Well (oh).'), 'Well (oh).');
  assert.equal(process('One. (PAUSE)\r\nTwo.'), 'One. Two.');
  assert.equal(process('(Not a direction)'), '(Not a direction)');
  assert.equal(process('(ROOM 12)'), '(ROOM 12)');
  assert.equal(process('(UNFINISHED'), '(UNFINISHED');
  assert.equal(process('()x'), 'x');
  // \nn is a character code in hexadecimal; Sierra's reading of the digits A-F is off by one.
  assert.equal(process('\\41\\42'), 'AB');
  assert.equal(process('\\0A'), '\x0b');
  assert.equal(process('\\0a'), '\x0b');
  // Otherwise the backslash makes the next character literal.
  assert.equal(process('\\(KEEP)'), '(KEEP)');
  assert.equal(process('a\\\\b'), 'a\\b');
  assert.equal(process('\\nX'), 'nX');
  assert.equal(process('end\\'), 'end\\');
  assert.equal(process('\\4'), '4');
  assert.equal(s.msgState.processString('abcdef', 3), 'abc');
  // SQ4 predates the hex escapes.
  assert.equal(makeState({ gameId: 'sq4' }).msgState.processString('\\41'), '41');

  // Through the kernel: the size is that of the raw text.
  const resources = messageResources({ 60: buildMessage(4000, [{ noun: 3, verb: 4, talker: 2, text: '(LOUDLY) Hi \\21' }]) });
  const s2 = makeState({ resources });
  const buf = s2.buf();
  assert.equal(stringKernels.Message(s2, [K_MESSAGE_GET, 60, 3, 4, 0, 1, buf]), 2);
  assert.equal(s2.heap.getString(buf), 'Hi !');
  assert.equal(stringKernels.Message(s2, [K_MESSAGE_SIZE, 60, 3, 4, 0, 1]), '(LOUDLY) Hi \\21'.length + 1);
});

test('GetMessage and the older resource formats', () => {
  const resources = messageResources({
    // SCI1 late: noun and verb only.
    30: buildMessage(2101, [{ noun: 1, verb: 2, text: 'Version two' }, { noun: 3, verb: 4, text: 'Second (ASIDE) record' }]),
    31: buildMessage(3411, [
      { noun: 1, verb: 2, cond: 3, seq: 1, talker: 9, text: 'Version three' },
      { noun: 1, verb: 2, cond: 3, seq: 2, talker: 10, text: 'Three, part two' },
    ]),
    32: Uint8Array.of(0x88, 0x13, 0, 0, 0, 0, 0, 0, 0, 0), // version 5000
    33: buildMessage(4000, [{ noun: 1, verb: 1, text: 'x' }]).subarray(0, 12), // a record table cut short
  });
  const s = makeState({ sciVersion: SciVersion.V1_LATE, resources });
  const buf = s.buf();

  // GetMessage(noun module verb buffer) returns the buffer.
  assert.equal(stringKernels.GetMessage(s, [3, 30, 4, buf]), buf);
  assert.equal(s.heap.getString(buf), 'Second record');
  stringKernels.GetMessage(s, [1, 30, 2, buf]);
  assert.equal(s.heap.getString(buf), 'Version two');
  stringKernels.GetMessage(s, [9, 30, 9, buf]);
  assert.equal(s.heap.getString(buf), 'Msg 30: noun 9, verb 9, cond 0, seq 1 not found');

  assert.equal(s.msgState.getMessage(31, { noun: 1, verb: 2, cond: 3, seq: 1 }, buf), 9);
  assert.equal(s.heap.getString(buf), 'Version three');
  assert.equal(s.msgState.nextMessage(buf), 10);
  assert.equal(s.heap.getString(buf), 'Three, part two');
  assert.deepEqual(s.msgState.messageRef(31, { noun: 1, verb: 2, cond: 3, seq: 1 }), { noun: 0, verb: 0, cond: 0, seq: 1 });

  assert.equal(s.msgState.getMessage(32, { noun: 1, verb: 1, cond: 0, seq: 1 }, buf), 0);
  assert.ok(s.warnings.some((w) => /unsupported resource version 5/.test(w)));
  assert.equal(s.msgState.getMessage(33, { noun: 1, verb: 1, cond: 0, seq: 1 }, buf), 0);
  assert.ok(s.warnings.some((w) => /failed to read resource header/.test(w)));
});

test('Message: the fixes for known broken messages', () => {
  // QFG1 VGA, talking to Kaspar: the script asks for the wrong verb.
  const kaspar = messageResources({ 322: buildMessage(4000, [{ noun: 14, verb: 2, cond: 19, talker: 3, text: 'Kaspar speaks' }]) });
  let s = makeState({ gameId: 'qfg1vga', resources: kaspar });
  let buf = s.buf();
  assert.equal(s.msgState.getMessage(322, { noun: 14, verb: 1, cond: 19, seq: 1 }, buf), 3);
  assert.equal(s.heap.getString(buf), 'Kaspar speaks');
  assert.deepEqual(s.msgState.lastQuery(), { module: 322, tuple: { noun: 14, verb: 2, cond: 19, seq: 1 } });
  // Another game has no such fix.
  s = makeState({ gameId: 'sci-fanmade', resources: kaspar });
  buf = s.buf();
  assert.equal(s.msgState.getMessage(322, { noun: 14, verb: 1, cond: 19, seq: 1 }, buf), 0);

  // PQ1: the text of another record, with the talker corrected.
  const keith = messageResources({ 38: buildMessage(4000, [{ noun: 10, verb: 1, cond: 13, talker: 1, text: 'Keith looks busy.' }]) });
  s = makeState({ gameId: 'pq1sci', resources: keith });
  buf = s.buf();
  assert.equal(s.msgState.getMessage(38, { noun: 10, verb: 1, cond: 0, seq: 1 }, buf), 99);
  assert.equal(s.heap.getString(buf), 'Keith looks busy.');

  // SQ4 CD: a message that is missing is an empty text, on CD only.
  const sq4 = messageResources({ 16: buildMessage(4000, [{ noun: 1, verb: 1, text: 'unrelated' }]) });
  s = makeState({ gameId: 'sq4', isCD: true, resources: sq4 });
  buf = s.str('before');
  assert.equal(s.msgState.getMessage(16, { noun: 7, verb: 0, cond: 3, seq: 1 }, buf), 7);
  assert.equal(s.heap.getString(buf), '');
  s = makeState({ gameId: 'sq4', isCD: false, resources: sq4 });
  buf = s.buf();
  assert.equal(s.msgState.getMessage(16, { noun: 7, verb: 0, cond: 3, seq: 1 }, buf), 0);

  // Laura Bow 2: only in the rooms of act 2.
  const yvette = messageResources({
    1885: buildMessage(4000, [
      { noun: 1, verb: 6, cond: 16, seq: 4, talker: 20, text: 'The spoiler' },
      { noun: 1, verb: 6, cond: 16, seq: 6, talker: 20, text: 'unused' },
    ]),
  });
  s = makeState({ gameId: 'laurabow2', room: 350, resources: yvette });
  buf = s.buf();
  assert.equal(s.msgState.getMessage(1885, { noun: 1, verb: 6, cond: 16, seq: 4 }, buf), 20);
  assert.equal(s.heap.getString(buf), 'unused');
  s = makeState({ gameId: 'laurabow2', room: 500, resources: yvette });
  buf = s.buf();
  s.msgState.getMessage(1885, { noun: 1, verb: 6, cond: 16, seq: 4 }, buf);
  assert.equal(s.heap.getString(buf), 'The spoiler');
});

// ---- numbers -------------------------------------------------------------------------------------

/** Sierra's generator, written out with big integers. */
function lcgReference(seed) {
  return Number((BigInt(seed) * 0x015a7c4dn + 1n) & 0xffffffffn);
}

test('Random: the range, the generator and its determinism', () => {
  const s = makeState({ seed: 1 });
  // seed 1 -> $015A7C4E; bits 8..23 are $5A7C; $5A7C * 100 >> 16 = 35
  assert.equal(mathKernels.Random(s, [0, 99]), 35);
  assert.equal(s.rng.seed, 0x015a7c4e);

  // The same seed gives the same numbers; they follow the reference generator and stay in range.
  const a = makeState({ seed: 0x12345678 });
  const b = makeState({ seed: 0x12345678 });
  let seed = 0x12345678;
  for (let i = 0; i < 2000; i++) {
    const low = i % 7;
    const high = low + (i % 50);
    const value = mathKernels.Random(a, [low, high]);
    assert.equal(mathKernels.Random(b, [low, high]), value);
    seed = lcgReference(seed);
    assert.equal(value, low + Math.floor((((seed & 0x00ffff00) >>> 8) * (high - low + 1)) / 65536));
    assert.ok(value >= low && value <= high);
  }
  assert.equal(a.rng.seed, seed);

  // Every value of a small range turns up.
  const seen = new Set();
  for (let i = 0; i < 200; i++) seen.add(mathKernels.Random(a, [3, 6]));
  assert.deepEqual([...seen].sort(), [3, 4, 5, 6]);

  assert.equal(mathKernels.Random(a, [5, 5]), 5);
  // Unsigned numbers: LSL5 asks for 10000..65000.
  for (let i = 0; i < 50; i++) {
    const value = mathKernels.Random(a, [10000, 65000]);
    assert.ok(value >= 10000 && value <= 65000);
  }
  // A reversed range gives its second number (Longbow); Random(0, -1) gives 0 (Hoyle 4).
  assert.equal(mathKernels.Random(a, [119, 83]), 83);
  assert.equal(mathKernels.Random(a, [0, 0xffff]), 0);
  assert.equal(getRandomNumber(a, 7, 6), 7);
});

test('Random: the seed forms', () => {
  // SCI1 late and later: one argument points at the seed to set, a third one at where to store it.
  const s = makeState({ sciVersion: SciVersion.V1_1, seed: 0xdeadbeef });
  assert.equal(mathKernels.Random(s, []), 0xbeef);
  const long = s.buf(4);
  s.heap.w16(long, 0x5678);
  s.heap.w16(long + 2, 0x1234);
  assert.equal(mathKernels.Random(s, [long]), 0);
  assert.equal(s.rng.seed, 0x12345678);
  const first = mathKernels.Random(s, [0, 1000]);
  const out = s.buf(4);
  assert.equal(mathKernels.Random(s, [0, 0, out]), 0);
  assert.equal((s.heap.r16(out) | (s.heap.r16(out + 2) << 16)) >>> 0, lcgReference(0x12345678));
  // Setting the same seed again replays the numbers.
  mathKernels.Random(s, [long]);
  assert.equal(mathKernels.Random(s, [0, 1000]), first);

  // Before SCI1 late anything but two arguments asks for the seed.
  const old = makeState({ sciVersion: SciVersion.V0_LATE, seed: 0x00011234 });
  assert.equal(mathKernels.Random(old, [77]), 0x1234);
  assert.equal(old.rng.seed, 0x00011234);

  // A seed whose words cancel out is replaced from the clock (1:02:03.45 -> CX=$0102, DX=$032D).
  const zero = makeState({ seed: 0 });
  zero.millis = ((1 * 60 + 2) * 60 + 3) * 1000 + 450;
  LCGRandom(zero);
  assert.equal(zero.rng.seed, lcgReference(0x0102032d));
  const cancel = makeState({ seed: 0x0001ffff });
  LCGRandom(cancel);
  assert.equal(cancel.rng.seed, lcgReference(1), 'at 0:00:00.00 the seed is 1');
});

test('Abs and Sqrt', () => {
  const s = makeState();
  assert.equal(mathKernels.Abs(s, [5]), 5);
  assert.equal(mathKernels.Abs(s, [u16(-5)]), 5);
  assert.equal(mathKernels.Abs(s, [0x8000]), 0x8000);
  assert.equal(mathKernels.Sqrt(s, [0]), 0);
  assert.equal(mathKernels.Sqrt(s, [16]), 4);
  assert.equal(mathKernels.Sqrt(s, [17]), 4);
  assert.equal(mathKernels.Sqrt(s, [24]), 4);
  assert.equal(mathKernels.Sqrt(s, [u16(-25)]), 5);
  assert.equal(mathKernels.Sqrt(s, [32767]), 181);
});

const compass = [
  // direction, target, angle
  ['N', [100, 50], 0], ['NE', [150, 50], 45], ['E', [150, 100], 90], ['SE', [150, 150], 135],
  ['S', [100, 150], 180], ['SW', [50, 150], 225], ['W', [50, 100], 270], ['NW', [50, 50], 315],
];

test('GetAngle: SCI0', () => {
  const s = makeState({ sciVersion: SciVersion.V0_LATE });
  for (const [name, [x, y], angle] of compass) {
    assert.equal(mathKernels.GetAngle(s, [100, 100, x, y]), angle, name);
  }
  assert.equal(mathKernels.GetAngle(s, [100, 100, 100, 100]), 0);
  // 100 * xRel / (xRel + yRel) grads, mirrored into the quadrant, then 10 grads make 9 degrees.
  const cases = [
    [[10, 10, 13, 1], 22], // 300 / 12 = 25; 25 - 34 / 10
    [[0, 0, 7, u16(-1)], 78], // 700 / 8 = 87; 87 - 96 / 10
    [[0, 0, u16(-1), u16(-7)], 349], // 100 / 8 = 12; 400 - 12 = 388; 388 - 397 / 10
    [[0, 0, u16(-3), 5], 213], // 300 / 8 = 37; 200 - 37 = 163; 400 - 163 = 237; 237 - 246 / 10
    [[0, 0, 1, 100], 180], // 100 / 101 = 0; 200 - 0; 200 - 209 / 10
    [[0, 0, 100, u16(-1)], 89], // 10000 / 101 = 99; 99 - 108 / 10
    [[0, 0, 1, u16(-1)], 45],
    [[0, 0, 1, u16(-2)], 29], // 100 / 3 = 33; 33 - 42 / 10
    [[0, 0, 2, u16(-1)], 59], // 200 / 3 = 66; 66 - 75 / 10
  ];
  for (const [args, angle] of cases) assert.equal(mathKernels.GetAngle(s, args), angle, args.join(','));
  assert.equal(kGetAngle_SCI0(0, 0, 2, -1), 59);
  // SCI01 still uses the old arithmetic.
  assert.equal(mathKernels.GetAngle(makeState({ sciVersion: SciVersion.V01 }), [0, 0, 1, u16(-2)]), 29);
});

test('GetAngle: SCI1 and later', () => {
  for (const sciVersion of [SciVersion.V1_EGA_ONLY, SciVersion.V1_LATE, SciVersion.V1_1]) {
    const s = makeState({ sciVersion });
    for (const [name, [x, y], angle] of compass) {
      assert.equal(mathKernels.GetAngle(s, [100, 100, x, y]), angle, name);
    }
    assert.equal(mathKernels.GetAngle(s, [100, 100, 100, 100]), 0);
  }
  const s = makeState({ sciVersion: SciVersion.V1_1 });
  const cases = [
    [[0, 0, 1, u16(-20)], 3], // tan = 0.05: (57 * 1 + 10) / 20
    [[0, 0, 3, u16(-10)], 17], // tan = 0.3: 15 + (5 * 321 + 480) / 961
    [[0, 0, 10, u16(-3)], 73], // the mirror image: 90 - 17
    [[0, 0, u16(-1), 0], 270],
    [[0, 0, 0, 1], 180],
    [[0, 0, u16(-7), u16(-1)], 278], // 180 + 90 + atan(1 / 7) = 270 + 5 + (5 * 553 + 444) / 888
    [[0, 200, u16(-1), 0], 0], // just left of north: 180 + 180 wraps to 0
    [[0, 0, 1, u16(-1)], 45],
    [[0, 0, 1, u16(-2)], 27], // tan = 0.5: 25 + (5 * 337 + 555) / 1111
    [[0, 0, 2, u16(-1)], 63],
    [[0, 0, 20, 1], 93],
  ];
  for (const [args, angle] of cases) assert.equal(mathKernels.GetAngle(s, args), angle, args.join(','));
  assert.equal(kGetAngle_SCI1(0, 0, 2, -1), 63);
});

test('ATan (Sierra): headings with east at 0 and south at 90', () => {
  const s = makeState();
  const atan = (x, y) => mathKernels.ATan(s, [0, 0, u16(x), u16(y)]);
  assert.equal(atan(10, 0), 0);
  assert.equal(atan(10, 10), 45);
  assert.equal(atan(0, 10), 90);
  assert.equal(atan(-10, 10), 135);
  assert.equal(atan(-10, 0), 180);
  assert.equal(atan(-10, -10), 225);
  assert.equal(atan(0, -10), 270);
  assert.equal(atan(10, -10), 315);
  assert.equal(atan(0, 0), 0);
  assert.equal(atan(10, 3), 17);
  assert.equal(atan(3, 10), 73);
  assert.equal(atan(20, -1), 357);
  assert.equal(ATan(5, 5, 25, 4), 357);
});

test('GetDistance', () => {
  const s = makeState();
  assert.equal(mathKernels.GetDistance(s, [0, 0, 3, 4]), 5);
  assert.equal(mathKernels.GetDistance(s, [10, 10, 13, 14]), 5);
  assert.equal(mathKernels.GetDistance(s, [13, 14, 10, 10]), 5);
  assert.equal(mathKernels.GetDistance(s, [100, 100, 100, 100]), 0);
  assert.equal(mathKernels.GetDistance(s, [0, 0, 10, 10]), 14);
  assert.equal(mathKernels.GetDistance(s, [u16(-30), 0, 30, 0]), 60);
  // Only the two differences.
  assert.equal(mathKernels.GetDistance(s, [3, 4]), 5);
  // With the room's viewing angle the vertical distance counts for more: 10 / cos(60) is just under 20.
  assert.equal(mathKernels.GetDistance(s, [0, 0, 0, 10, 0]), 10);
  assert.equal(mathKernels.GetDistance(s, [0, 0, 0, 10, 60]), 19);
  assert.equal(mathKernels.GetDistance(s, [0, 0, 30, 10, 60]), 35); // sqrt(30^2 + 19^2) = 35.5
});

test('SinMult, CosMult, SinDiv, CosDiv', () => {
  const s = makeState();
  const k = mathKernels;
  assert.equal(k.SinMult(s, [0, 100]), 0);
  assert.equal(k.SinMult(s, [90, 100]), 100);
  assert.equal(k.SinMult(s, [45, 100]), 70);
  // sin(30) is a hair under one half in floating point, and the result is cut off, not rounded.
  assert.equal(k.SinMult(s, [30, 100]), 49);
  assert.equal(k.SinMult(s, [u16(-30), 100]), u16(-49));
  assert.equal(k.SinMult(s, [270, 50]), u16(-50));
  assert.equal(k.SinMult(s, [90, u16(-7)]), u16(-7));
  assert.equal(k.CosMult(s, [0, 100]), 100);
  assert.equal(k.CosMult(s, [60, 100]), 50);
  assert.equal(k.CosMult(s, [90, 1000]), 0);
  assert.equal(k.CosMult(s, [180, 100]), u16(-100));
  assert.equal(k.CosMult(s, [45, 100]), 70);
  assert.equal(k.TimesSin, k.SinMult);
  assert.equal(k.TimesCos, k.CosMult);

  assert.equal(k.SinDiv(s, [90, 50]), 50);
  assert.equal(k.SinDiv(s, [30, 50]), 100);
  assert.equal(k.CosDiv(s, [0, 50]), 50);
  assert.equal(k.CosDiv(s, [60, 50]), 99);
  assert.equal(k.CosDiv(s, [180, 50]), u16(-50));
  assert.equal(k.CosDiv(s, [90, 5]), SIGNAL);
  assert.equal(k.SinDiv(s, [0, 5]), SIGNAL);
  assert.equal(k.TimesTan(s, [135, 100]), u16(-99)); // tan(45) is a hair under 1 as well
  assert.equal(k.TimesCot(s, [45, 200]), 199);
  assert.equal(k.TimesCot(s, [90, 200]), SIGNAL);
});

// ---- movement ------------------------------------------------------------------------------------

function makeMover(s, from, to, { xStep = 3, yStep = 2, moveSpeed = 0, extra = {} } = {}) {
  const client = s.newObject({ x: u16(from[0]), y: u16(from[1]), xStep, yStep, moveSpeed, ...extra });
  const mover = s.newObject({ client, x: u16(to[0]), y: u16(to[1]) });
  s.writeSelector(client, s.sel.mover, mover);
  return { client, mover };
}

/** Calls DoBresen until moveDone is invoked (or `limit` calls); returns the client's positions. */
function walk(s, client, mover, { blockedAt = null, limit = 50 } = {}) {
  const points = [];
  let done = false;
  const collisionSelector = s.sel.cantBeHere !== -1 ? s.sel.cantBeHere : s.sel.canBeHere;
  for (let i = 0; i < limit && !done; i++) {
    const { calls } = drive(s, movementKernels.DoBresen, [mover], (request) => {
      if (request.selector === s.sel.moveDone) {
        assert.equal(request.obj, mover);
        done = true;
        return 0;
      }
      assert.equal(request.obj, client);
      assert.equal(request.selector, collisionSelector);
      assert.deepEqual(request.args, []);
      const blocked = blockedAt !== null && s.prop(client, 'x') === blockedAt[0] && s.prop(client, 'y') === blockedAt[1];
      return (collisionSelector === s.sel.cantBeHere) === blocked ? 1 : 0;
    });
    assert.ok(calls.length >= 1);
    points.push([s.prop(client, 'x'), s.prop(client, 'y')]);
  }
  return { points, done };
}

test('InitBresen sets up the line stepping', () => {
  const s = makeState();
  const props = (mover) => ['dx', 'dy', 'b_i1', 'b_i2', 'b_di', 'b_incr', 'b_xAxis'].map((name) => s.prop(mover, name));

  let { mover } = makeMover(s, [0, 0], [10, 5]);
  assert.equal(movementKernels.InitBresen(s, [mover]), undefined);
  assert.deepEqual(props(mover), [3, 1, 10, -10, 0, 1, 1]);

  // Mostly vertical, up and to the left.
  ({ mover } = makeMover(s, [20, 20], [17, 5]));
  movementKernels.InitBresen(s, [mover]);
  assert.deepEqual(props(mover), [0, -2, 12, -18, -3, -1, 0]);

  // The x step is cut down until one step does not climb more than the y step allows.
  ({ mover } = makeMover(s, [0, 0], [10, 8], { xStep: 6, yStep: 2 }));
  movementKernels.InitBresen(s, [mover]);
  assert.deepEqual(props(mover), [2, 1, 12, -8, 2, 1, 1]);

  // A step factor multiplies both steps.
  ({ mover } = makeMover(s, [0, 0], [100, 0], { xStep: 3, yStep: 2 }));
  movementKernels.InitBresen(s, [mover, 2]);
  assert.deepEqual(props(mover), [6, 0, 0, -200, -100, 1, 1]);

  // Nowhere to go.
  ({ mover } = makeMover(s, [50, 50], [50, 50]));
  movementKernels.InitBresen(s, [mover]);
  assert.deepEqual(props(mover), [3, 0, 0, 0, 0, 1, 1]);
});

test('InitBresen + DoBresen walk the Bresenham points and report the end of the move', () => {
  const walks = [
    { from: [0, 0], to: [10, 0], points: [[3, 0], [6, 0], [9, 0], [10, 0]] },
    { from: [0, 0], to: [10, 5], points: [[3, 2], [6, 3], [9, 5], [10, 5]] },
    {
      from: [20, 20], to: [17, 5],
      points: [[20, 18], [19, 16], [19, 14], [18, 12], [18, 10], [18, 8], [17, 6], [17, 5]],
    },
    { from: [0, 0], to: [10, 8], steps: { xStep: 6, yStep: 2 }, points: [[2, 2], [4, 3], [6, 5], [8, 6], [10, 8]] },
    { from: [9, 0], to: [0, 0], points: [[6, 0], [3, 0], [0, 0]] },
    { from: [0, 0], to: [0, -7], steps: { xStep: 1, yStep: 3 }, points: [[0, -3], [0, -6], [0, -7]] },
    { from: [5, 5], to: [-5, 15], steps: { xStep: 4, yStep: 4 }, points: [[1, 9], [-3, 13], [-5, 15]] },
    { from: [0, 0], to: [12, 3], steps: { xStep: 1, yStep: 1 }, factor: 4, points: [[4, 1], [8, 2], [12, 3]] },
  ];
  for (const { from, to, steps, factor, points } of walks) {
    const s = makeState({ sciVersion: SciVersion.V1_1 });
    const { client, mover } = makeMover(s, from, to, steps);
    movementKernels.InitBresen(s, factor ? [mover, factor] : [mover]);
    const result = walk(s, client, mover);
    assert.deepEqual(result.points, points, `${from} -> ${to}`);
    assert.ok(result.done, 'moveDone was called');
    // The position before the last step is remembered.
    const before = points.length > 1 ? points[points.length - 2] : from;
    assert.deepEqual([s.prop(mover, 'xLast'), s.prop(mover, 'yLast')], before);
  }
});

test('DoBresen: a blocked step is undone and marks the actor', () => {
  const s = makeState({ sciVersion: SciVersion.V1_1 });
  const { client, mover } = makeMover(s, [0, 0], [10, 5], { extra: { spare: 111 } });
  movementKernels.InitBresen(s, [mover]);
  walk(s, client, mover, { limit: 1 });
  assert.deepEqual([s.prop(client, 'x'), s.prop(client, 'y')], [3, 2]);
  const di = s.prop(mover, 'b_di');

  // cantBeHere says no at (6, 3); whatever it did to the actor meanwhile is undone as well.
  s.acc = 1234;
  const { result, calls } = drive(s, movementKernels.DoBresen, [mover], (request) => {
    assert.equal(s.acc, 0, 'the accumulator is cleared before cantBeHere runs');
    assert.deepEqual([s.prop(client, 'x'), s.prop(client, 'y')], [6, 3]);
    s.writeSelector(request.obj, s.sel.spare, 999);
    return 5;
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].selector, s.sel.cantBeHere);
  assert.equal(result, 5, 'the accumulator keeps what cantBeHere returned');
  assert.deepEqual([s.prop(client, 'x'), s.prop(client, 'y')], [3, 2]);
  assert.equal(s.prop(client, 'spare'), 111);
  assert.equal(s.prop(client, 'signal') & kSignalHitObstacle, kSignalHitObstacle);
  assert.equal(s.prop(mover, 'b_di'), di);

  // The next call clears the mark and carries on along the same line.
  const rest = walk(s, client, mover);
  assert.equal(s.prop(client, 'signal') & kSignalHitObstacle, 0);
  assert.deepEqual(rest.points, [[6, 3], [9, 5], [10, 5]]);
  assert.ok(rest.done);

  // Blocked on the way: the walk stops there.
  const s2 = makeState({ sciVersion: SciVersion.V1_1 });
  const second = makeMover(s2, [0, 0], [10, 5]);
  movementKernels.InitBresen(s2, [second.mover]);
  const stuck = walk(s2, second.client, second.mover, { blockedAt: [9, 5], limit: 6 });
  assert.deepEqual(stuck.points, [[3, 2], [6, 3], [6, 3], [6, 3], [6, 3], [6, 3]]);
  assert.ok(!stuck.done);
});

test('DoBresen: games without cantBeHere ask canBeHere', () => {
  const s = makeState({ sciVersion: SciVersion.V0_LATE, hasCantBeHere: false, handleMoveCount: true });
  const { client, mover } = makeMover(s, [0, 0], [9, 0]);
  movementKernels.InitBresen(s, [mover]);
  const result = walk(s, client, mover, { blockedAt: [6, 0], limit: 4 });
  assert.deepEqual(result.points, [[3, 0], [3, 0], [3, 0], [3, 0]]);
  // SCI0 has no "hit an obstacle" flag handling before the move, but the flag is set.
  assert.equal(s.prop(client, 'signal') & kSignalHitObstacle, kSignalHitObstacle);
  assert.equal(s.prop(mover, 'xLast'), 0, 'xLast is an SCI1 thing');
});

test('DoBresen: the old completion rule and the move counter', () => {
  // Up to SCI1 EGA the move is complete when less than one step is left, and the script calls moveDone.
  const s = makeState({ sciVersion: SciVersion.V0_LATE, handleMoveCount: true });
  const { client, mover } = makeMover(s, [0, 0], [9, 0]);
  movementKernels.InitBresen(s, [mover]);
  const old = walk(s, client, mover, { limit: 5 });
  assert.deepEqual(old.points, [[3, 0], [6, 0], [9, 0], [9, 0], [9, 0]]);
  assert.ok(!old.done, 'moveDone is left to Motion::doit');
  assert.equal(s.prop(mover, 'b_di'), -9, 'the third step was an ordinary one');

  // The new rule finishes when exactly one step is left, without stepping.
  const s11 = makeState({ sciVersion: SciVersion.V1_1 });
  const next = makeMover(s11, [0, 0], [9, 0]);
  movementKernels.InitBresen(s11, [next.mover]);
  assert.deepEqual(walk(s11, next.client, next.mover).points, [[3, 0], [6, 0], [9, 0]]);
  assert.equal(s11.prop(next.mover, 'b_di'), -9, 'the last step set the position directly');
  assert.equal(s11.prop(next.mover, 'b_movCnt'), 0, 'the move counter is the script\'s business');

  // SCI1 EGA: the old rule, but the kernel calls moveDone.
  const ega = makeState({ sciVersion: SciVersion.V1_EGA_ONLY, handleMoveCount: true });
  const third = makeMover(ega, [0, 0], [9, 0]);
  movementKernels.InitBresen(ega, [third.mover]);
  const egaWalk = walk(ega, third.client, third.mover);
  assert.deepEqual(egaWalk.points, [[3, 0], [6, 0], [9, 0]]);
  assert.ok(egaWalk.done);

  // With a moveSpeed of 2 the kernel moves the actor on every third call.
  const slow = makeState({ sciVersion: SciVersion.V0_LATE, handleMoveCount: true });
  const fourth = makeMover(slow, [0, 0], [30, 0], { moveSpeed: 2 });
  movementKernels.InitBresen(slow, [fourth.mover]);
  const xs = [];
  const counts = [];
  for (let i = 0; i < 7; i++) {
    const { calls, result } = drive(slow, movementKernels.DoBresen, [fourth.mover], () => 0);
    xs.push(slow.prop(fourth.client, 'x'));
    counts.push(slow.prop(fourth.mover, 'b_movCnt'));
    assert.equal(calls.length, i % 3 === 2 ? 1 : 0);
    assert.equal(result, i % 3 === 2 ? 0 : undefined, 'the accumulator is untouched when nothing moved');
  }
  assert.deepEqual(xs, [0, 0, 3, 3, 3, 6, 6]);
  assert.deepEqual(counts, [1, 2, 0, 1, 2, 0, 1]);
});

test('SetJump', () => {
  const s = makeState();
  const jump = (dx, dy, gy) => {
    const obj = s.newObject();
    assert.equal(movementKernels.SetJump(s, [obj, u16(dx), u16(dy), gy]), undefined);
    return [s.prop(obj, 'xStep'), s.prop(obj, 'yStep')];
  };
  // c = (60 + 20) / 40 = 2; tmp = 60; vx = 40 * sqrt(3 / 120) = 6.3; vy = -(2 * 6)
  assert.deepEqual(jump(40, -20, 3), [6, -12]);
  assert.deepEqual(jump(-40, -20, 3), [-6, -12]);
  // Straight up: vy = -(sqrt(3 * 100) + 1)
  assert.deepEqual(jump(0, -50, 3), [0, -18]);
  // Steeply up: c = 200 / 10 = 20; tmp = 100; vx = 10 * sqrt(3 / 200) = 1.2
  assert.deepEqual(jump(10, -100, 3), [1, -20]);
  // Down: c = 1; tmp = 55; vx = 5 * sqrt(2 / 110) = 0.7
  assert.deepEqual(jump(5, 50, 2), [0, 0]);
  assert.deepEqual(jump(100, 20, 3), [11, -11]); // c = 1; tmp = 120; vx = 100 * sqrt(3 / 240) = 11.2
  assert.deepEqual(jump(0, 0, 3), [0, 0]);
  assert.throws(() => jump(10, 10, u16(-1)), /gravity/);
});

test('DoAvoider', () => {
  const setup = (options = {}) => {
    const s = makeState({ sciVersion: SciVersion.V0_LATE, hasCantBeHere: false, ...options });
    const { client, mover } = makeMover(s, [100, 100], [150, 100]);
    const avoider = s.newObject({ client, heading: SIGNAL });
    return { s, client, mover, avoider };
  };
  const answers = (s, table) => (request) => {
    for (const [name, value] of Object.entries(table)) {
      if (request.selector === s.sel[name]) return typeof value === 'function' ? value(request) : value;
    }
    throw new Error(`unexpected selector ${request.selector}`);
  };

  // No mover: nothing to do.
  let { s, client, mover, avoider } = setup();
  s.writeSelector(client, s.sel.mover, 0);
  assert.deepEqual(drive(s, movementKernels.DoAvoider, [avoider]), { result: SIGNAL, calls: [] });
  assert.throws(() => drive(s, movementKernels.DoAvoider, [0x7000]), /not an object/);

  // Not blocked and not avoiding: the mover moves, that is all.
  ({ s, client, mover, avoider } = setup());
  let run = drive(s, movementKernels.DoAvoider, [avoider], answers(s, { doit: 0, isBlocked: 0 }));
  assert.equal(run.result, SIGNAL);
  assert.deepEqual(run.calls.map((c) => [c.obj, c.selector]), [[mover, s.sel.doit], [client, s.sel.isBlocked]]);

  // The mover finished during its doit.
  ({ s, client, mover, avoider } = setup());
  run = drive(s, movementKernels.DoAvoider, [avoider], answers(s, { doit: () => { s.writeSelector(client, s.sel.mover, 0); return 0; } }));
  assert.equal(run.result, SIGNAL);
  assert.equal(run.calls.length, 1);

  // No longer blocked: the avoider lets go and the actor turns towards its target (east: loop 0).
  ({ s, client, mover, avoider } = setup());
  s.writeSelector(avoider, s.sel.heading, 45);
  s.writeSelector(client, s.sel.loop, 3);
  run = drive(s, movementKernels.DoAvoider, [avoider], answers(s, { doit: 0, isBlocked: 0 }));
  assert.equal(run.result, SIGNAL);
  assert.equal(s.prop(avoider, 'heading'), -1);
  assert.equal(s.prop(client, 'loop'), 0);

  // ...or its looper is asked to turn it: doit(angle, client).
  ({ s, client, mover, avoider } = setup());
  const looper = s.newObject();
  s.writeSelector(avoider, s.sel.heading, u16(-45));
  s.writeSelector(client, s.sel.looper, looper);
  run = drive(s, movementKernels.DoAvoider, [avoider], answers(s, { doit: 0, isBlocked: 0 }));
  assert.deepEqual(run.calls[2], { op: 'invoke', obj: looper, selector: s.sel.doit, args: [90, client] });
  assert.equal(run.result, SIGNAL);

  // Blocked: try the directions in turn, starting from the actor's heading rounded to 45 degrees.
  ({ s, client, mover, avoider } = setup());
  s.writeSelector(avoider, s.sel.heading, 45);
  s.writeSelector(client, s.sel.heading, 100);
  const tried = [];
  run = drive(s, movementKernels.DoAvoider, [avoider], answers(s, {
    doit: 0,
    isBlocked: 1,
    canBeHere: () => {
      tried.push([s.prop(client, 'x'), s.prop(client, 'y')]);
      return tried.length === 2 ? 1 : 0;
    },
  }));
  assert.deepEqual(tried, [[103, 100], [103, 102]]); // east, then south-east
  assert.equal(run.result, 135);
  assert.deepEqual([s.prop(client, 'x'), s.prop(client, 'y')], [103, 102]);
  assert.equal(s.prop(avoider, 'heading'), 45);

  // Blocked on all sides: back where it was. The step factor scales the probing distance.
  ({ s, client, mover, avoider } = setup());
  s.writeSelector(avoider, s.sel.heading, u16(-45));
  s.writeSelector(client, s.sel.heading, 0);
  tried.length = 0;
  run = drive(s, movementKernels.DoAvoider, [avoider, 2], answers(s, {
    doit: 0, isBlocked: 1, canBeHere: () => { tried.push([s.prop(client, 'x'), s.prop(client, 'y')]); return 0; },
  }));
  assert.deepEqual(tried, [[100, 96], [94, 96], [94, 100], [94, 104], [100, 104], [106, 104], [106, 100], [106, 96]]);
  assert.equal(run.result, SIGNAL);
  assert.deepEqual([s.prop(client, 'x'), s.prop(client, 'y')], [100, 100]);

  // Newly blocked: the side to try is random, and repeatable.
  const sides = [];
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 1]) {
    ({ s, client, mover, avoider } = setup({ seed }));
    drive(s, movementKernels.DoAvoider, [avoider], answers(s, { doit: 0, isBlocked: 1, canBeHere: 1 }));
    sides.push(s.prop(avoider, 'heading'));
  }
  assert.ok(sides.every((h) => h === 45 || h === -45));
  assert.ok(sides.includes(45) && sides.includes(-45));
  assert.equal(sides[0], sides[8]);
});

// ---- files ---------------------------------------------------------------------------------------

test('wrapFilename drops DOS drives and directories', () => {
  assert.equal(wrapFilename('TEST.TXT'), 'test.txt');
  assert.equal(wrapFilename('C:\\SIERRA\\KQ4\\Kq4sg.dir'), 'kq4sg.dir');
  assert.equal(wrapFilename('a:hero.sav'), 'hero.sav');
  assert.equal(wrapFilename('/hero.sav'), 'hero.sav');
  assert.equal(wrapFilename('saves/*.sav'), '*.sav');
  assert.equal(wrapFilename('/'), '');
  assert.equal(isSaveCatalogue('kq4sg.dir'), false);
});

test('FOpen, FPuts, FGets, FClose (SCI0)', () => {
  const s = makeState({ sciVersion: SciVersion.V0_LATE });
  const k = fileKernels;
  const buf = s.buf(80);

  // Create a file and write two lines.
  const h = k.FOpen(s, [s.str('TEST.TXT'), 2]);
  assert.equal(h, 1);
  assert.equal(s.files.text('test.txt'), '', 'the file exists as soon as it is created');
  assert.equal(k.FPuts(s, [h, s.str('line one\r\n')]), 10);
  k.FPuts(s, [h, s.str('line two\n')]);
  assert.equal(s.files.text('test.txt'), '', 'writes are kept until the file is closed');
  assert.equal(k.FClose(s, [h]), undefined, 'SCI0: FClose returns nothing');
  assert.equal(s.files.text('test.txt'), 'line one\r\nline two\n');

  // Read it back, whatever the path says.
  const r = k.FOpen(s, [s.str('C:\\GAMES\\Test.txt'), 1]);
  assert.equal(r, 1, 'the handle is free again');
  assert.equal(k.FGets(s, [buf, 80, r]), buf);
  assert.equal(s.heap.getString(buf), 'line one');
  assert.equal(k.FGets(s, [buf, 80, r]), buf);
  assert.equal(s.heap.getString(buf), 'line two');
  assert.equal(k.FGets(s, [buf, 80, r]), 0, 'the end of the file');
  assert.equal(s.heap.getString(buf), '');
  k.FClose(s, [r]);

  // Mode 0 appends, creating the file if need be.
  const a = k.FOpen(s, [s.str('a:test.txt'), 0]);
  k.FPuts(s, [a, s.str('line three')]);
  k.FClose(s, [a]);
  assert.equal(s.files.text('test.txt'), 'line one\r\nline two\nline three');
  const n = k.FOpen(s, [s.str('new.log'), 0]);
  k.FPuts(s, [n, s.str('x')]);
  k.FClose(s, [n]);
  assert.equal(s.files.text('new.log'), 'x');

  // A line longer than the buffer comes in pieces; empty lines are lines.
  s.files.write('long.txt', strBytes('abcdefghij\n\nlast'));
  const l = k.FOpen(s, [s.str('long.txt'), 1]);
  const pieces = [];
  while (k.FGets(s, [buf, 5, l])) pieces.push(s.heap.getString(buf));
  assert.deepEqual(pieces, ['abcd', 'efgh', 'ij', '', 'last']);
  k.FClose(s, [l]);

  // Failures.
  assert.equal(k.FOpen(s, [s.str('missing.txt'), 1]), SIGNAL);
  assert.equal(k.FOpen(s, [s.str(''), 2]), SIGNAL);
  assert.equal(k.FClose(s, [SIGNAL]), undefined);
  assert.equal(k.FGets(s, [buf, 80, 4]), 0);
  assert.equal(s.heap.getString(buf), '', 'a bad handle still leaves a string');
  assert.equal(k.FPuts(s, [4, s.str('lost')]), 0);
  assert.throws(() => k.FOpen(s, [s.str('test.txt'), 7]), /unsupported mode/);

  // Several files at once get their own handles; the table grows past its five entries.
  const handles = [];
  for (let i = 0; i < 7; i++) handles.push(k.FOpen(s, [s.str(`file${i}.txt`), 2]));
  assert.deepEqual(handles, [1, 2, 3, 4, 5, 6, 7]);
  k.FClose(s, [3]);
  assert.equal(k.FOpen(s, [s.str('again.txt'), 2]), 3);
  k.FPuts(s, [3, s.str('pending')]);
  flushFileHandles(s);
  assert.equal(s.files.text('again.txt'), 'pending');
  k.FPuts(s, [5, s.str('unsaved')]);
  closeAllFileHandles(s);
  assert.equal(s.files.text('file4.txt'), 'unsaved');
  assert.equal(k.FOpen(s, [s.str('test.txt'), 1]), 1);
});

test('FileIO: open, raw read and write, seek, close', () => {
  const s = makeState({ sciVersion: SciVersion.V1_1 });
  const io = (...args) => fileKernels.FileIO(s, args);
  const [OPEN, CLOSE, READ, WRITE, UNLINK, GETS, PUTS, SEEK, , , EXISTS] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const data = s.buf(16);
  s.heap.bytes.set([10, 20, 0, 30, 40, 50, 60, 70], data);

  const h = io(OPEN, s.str('DATA.BIN'), 2);
  assert.equal(h, 1);
  assert.equal(io(WRITE, h, data, 8), 8);
  assert.equal(io(PUTS, h, s.str('tail')), 4);
  assert.equal(io(CLOSE, h), 1);
  assert.deepEqual([...s.files.read('data.bin')], [10, 20, 0, 30, 40, 50, 60, 70, 0x74, 0x61, 0x69, 0x6c]);
  assert.equal(io(CLOSE, h), 0, 'closing twice');
  assert.equal(io(CLOSE, 32300), 1, 'a virtual handle');

  const r = io(OPEN, s.str('data.bin'), 1);
  const dest = s.buf(16);
  s.heap.bytes.fill(0xee, dest, dest + 16);
  assert.equal(io(READ, r, dest, 4), 4);
  assert.deepEqual([...s.heap.bytes.subarray(dest, dest + 5)], [10, 20, 0, 30, 0xee]);
  // seek(handle, offset, whence) returns the new position.
  assert.equal(io(SEEK, r, 6, 0), 6);
  assert.equal(io(READ, r, dest, 2), 2);
  assert.deepEqual([...s.heap.bytes.subarray(dest, dest + 2)], [60, 70]);
  assert.equal(io(SEEK, r, u16(-3), 1), 5);
  assert.equal(io(SEEK, r, u16(-4), 2), 8);
  assert.equal(io(GETS, dest, 16, r), dest);
  assert.equal(s.heap.getString(dest), 'tail');
  assert.equal(io(READ, r, dest, 4), 0, 'nothing left');
  assert.equal(io(SEEK, r, 0, 2), 12);
  assert.equal(io(SEEK, r, u16(-1), 0), SIGNAL);
  assert.equal(io(SEEK, r, 0, 9), SIGNAL);
  assert.equal(io(SEEK, 4, 0, 0), SIGNAL);
  assert.equal(io(READ, r, dest, 100), 0);
  assert.equal(io(SEEK, r, 10, 0), 10);
  assert.equal(io(READ, r, dest, 100), 2, 'a short read at the end');
  assert.equal(io(CLOSE, r), 1);
  assert.deepEqual([...s.files.read('data.bin')].length, 12, 'reading changes nothing');

  // An open file can be changed in place.
  const w = io(OPEN, s.str('data.bin'), 1);
  io(SEEK, w, 1, 0);
  s.heap.w8(data, 99);
  assert.equal(io(WRITE, w, data, 1), 1);
  io(CLOSE, w);
  assert.deepEqual([...s.files.read('data.bin')].slice(0, 3), [10, 99, 0]);

  // exists and unlink
  assert.equal(io(EXISTS, s.str('DATA.BIN')), 1);
  assert.equal(io(EXISTS, s.str('nothing.here')), 0);
  assert.equal(io(UNLINK, s.str('/\\data.bin')), 1);
  assert.equal(io(EXISTS, s.str('data.bin')), 0);
  assert.equal(io(UNLINK, s.str('data.bin')), 0);
  assert.equal(io(OPEN, s.str('data.bin'), 1), SIGNAL);

  // LSL5's password file is made up when a game asks whether it exists.
  assert.equal(io(EXISTS, s.str('memory.drv')), 1);
  assert.equal(s.files.read('memory.drv').length, 10);

  // Names the kernel refuses.
  assert.equal(io(OPEN, s.str('sq4sg.dir'), 2), SIGNAL);
  assert.equal(io(OPEN, s.str('sciAudio\\command.con'), 2), 32300);
  assert.equal(io(PUTS, 32300, s.str('play')), 0);
  assert.equal(s.files.exists('command.con'), false);
  assert.throws(() => io(99), /subfunction 99/);
});

test('FileIO: find first / next, rename, copy', () => {
  const files = makeFiles({ 'hero.sav': 'h', 'thief.sav': 't', 'mage.sav': 'm', 'notes.txt': 'n', 'averyveryverylongname.sav': 'l' });
  const s = makeState({ sciVersion: SciVersion.V1_1, files });
  const io = (...args) => fileKernels.FileIO(s, args);
  const [FIRST, NEXT, RENAME, COPY] = [8, 9, 11, 12];
  const buf = s.buf(16);

  const found = [];
  let r = io(FIRST, s.str('A:\\*.SAV'), buf, 0);
  while (r) {
    assert.equal(r, buf);
    found.push(s.heap.getString(buf));
    r = io(NEXT, buf);
  }
  assert.deepEqual(found, ['averyveryver', 'hero.sav', 'mage.sav', 'thief.sav'], 'names are cut to 12 characters');
  assert.equal(io(NEXT, buf), 0);

  assert.equal(io(FIRST, s.str('*.xyz'), buf, 0), 0);
  // "*.*" means every file.
  let count = 0;
  for (r = io(FIRST, s.str('*.*'), buf, 0); r; r = io(NEXT, buf)) count++;
  assert.equal(count, 5);
  assert.equal(io(FIRST, s.str('?ero.sav'), buf, 0), buf);
  assert.equal(s.heap.getString(buf), 'hero.sav');

  // rename and copy return 0 when they worked, -1 when not.
  assert.equal(io(RENAME, s.str('hero.sav'), s.str('HERO2.SAV')), 0);
  assert.equal(files.exists('hero.sav'), false);
  assert.equal(files.text('hero2.sav'), 'h');
  assert.equal(io(RENAME, s.str('hero.sav'), s.str('x.sav')), SIGNAL);
  assert.equal(io(COPY, s.str('notes.txt'), s.str('notes.bak')), 0);
  assert.equal(files.text('notes.bak'), 'n');
  assert.equal(files.text('notes.txt'), 'n');
  assert.equal(io(COPY, s.str('gone.txt'), s.str('gone.bak')), SIGNAL);

  // Before SCI1.1 FileIO ends at "exists".
  const old = makeState({ sciVersion: SciVersion.V1_LATE, files: makeFiles({ 'a.txt': 'a' }) });
  assert.throws(() => fileKernels.FileIO(old, [RENAME, old.str('a.txt'), old.str('b.txt')]), /subfunction 11/);
  assert.equal(fileKernels.FileIO(old, [10, old.str('a.txt')]), 1);
  // FileIO close has a result there, unlike SCI0's FClose.
  const h = fileKernels.FileIO(old, [0, old.str('a.txt'), 1]);
  assert.equal(fileKernels.FileIO(old, [1, h]), 1);
});

test('files: the handle table can be saved and restored', () => {
  const s = makeState({ sciVersion: SciVersion.V1_1, files: makeFiles({ 'in.txt': 'one\ntwo\nthree\n' }) });
  const k = fileKernels;
  const buf = s.buf(32);
  const r = k.FOpen(s, [s.str('in.txt'), 1]);
  const w = k.FOpen(s, [s.str('out.txt'), 2]);
  k.FGets(s, [buf, 32, r]);
  k.FPuts(s, [w, s.str('partial')]);
  k.FileIO(s, [8, s.str('*.txt'), buf, 0]);

  const state = structuredClone(saveState(s));
  k.FGets(s, [buf, 32, r]);
  k.FPuts(s, [w, s.str(' and more')]);
  k.FClose(s, [r]);
  k.FileIO(s, [9, buf]);

  loadState(s, state);
  assert.equal(k.FGets(s, [buf, 32, r]), buf);
  assert.equal(s.heap.getString(buf), 'two');
  assert.equal(k.FileIO(s, [9, buf]), buf);
  assert.equal(s.heap.getString(buf), 'out.txt');
  k.FClose(s, [w]);
  assert.equal(s.files.text('out.txt'), 'partial');

  // Without a file system nothing can be opened.
  const none = makeState({ files: null });
  assert.equal(k.FOpen(none, [none.str('x.txt'), 2]), SIGNAL);
  assert.equal(k.FileIO(none, [10, none.str('x.txt')]), 0);
  assert.equal(k.FileIO(none, [8, none.str('*.*'), none.buf(16), 0]), 0);
});

test('GetCWD, ValidPath, CheckFreeSpace, DeviceInfo, GetSaveDir', () => {
  const s = makeState({ sciVersion: SciVersion.V1_1, gameId: 'kq5' });
  const k = fileKernels;
  const buf = s.buf(64);
  assert.equal(k.GetCWD(s, [buf]), buf);
  assert.equal(s.heap.getString(buf), '/');
  assert.equal(k.ValidPath(s, [s.str('c:\\anything')]), 1);
  assert.equal(k.CheckFreeSpace(s, [buf]), 1);
  assert.equal(k.CheckFreeSpace(s, [buf, 0]), 0);
  assert.equal(k.CheckFreeSpace(s, [buf, 1]), 0x7fff);
  assert.equal(k.CheckFreeSpace(s, [buf, 2]), 1);
  assert.throws(() => k.CheckFreeSpace(s, [buf, 3]), /sub-op 3/);

  const out = s.buf(64);
  assert.equal(k.DeviceInfo(s, [0, s.str('c:\\sierra'), out]), undefined);
  assert.equal(s.heap.getString(out), '/');
  s.heap.setString(out, '');
  k.DeviceInfo(s, [1, out]);
  assert.equal(s.heap.getString(out), '/');
  assert.equal(k.DeviceInfo(s, [2, s.str('/'), s.str('/')]), 1);
  assert.equal(k.DeviceInfo(s, [2, s.str('a:'), s.str('c:')]), 0);
  assert.equal(k.DeviceInfo(s, [3, s.str('a:')]), 0);
  assert.equal(k.DeviceInfo(s, [4, s.str('a:')]), undefined);
  assert.equal(k.DeviceInfo(s, [5]), 0);
  assert.equal(k.DeviceInfo(s, [6, s.str('a:')]), 1);
  // The names of a game's save catalogue and of one of its saved games.
  assert.equal(k.DeviceInfo(s, [7, out, s.str('KQ5')]), out);
  assert.equal(s.heap.getString(out), 'kq5sg.dir');
  assert.equal(k.DeviceInfo(s, [8, out, s.str('KQ5'), 7]), out);
  assert.equal(s.heap.getString(out), 'kq5sg.007');
  assert.throws(() => k.DeviceInfo(s, [9]), /sub-command: 9/);

  // The game deletes a saved game by unlinking that name.
  s.files.write('kq5sg.007', strBytes('saved'));
  assert.equal(k.FileIO(s, [4, out]), 1);
  assert.equal(s.files.exists('kq5sg.007'), false);

  // Fan-made games call DeviceInfo with just a buffer, meaning "current device".
  const fan = makeState({ gameId: 'sci-fanmade' });
  const dev = fan.buf(16);
  assert.equal(k.DeviceInfo(fan, [dev]), undefined);
  assert.equal(fan.heap.getString(dev), '/');

  const dir = k.GetSaveDir(s, []);
  assert.ok(dir >= 1000);
  assert.equal(k.GetSaveDir(s, []), dir);
  s.saveDirAddr = 0x1234;
  assert.equal(k.GetSaveDir(s, []), 0x1234);
});
