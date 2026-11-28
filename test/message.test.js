import test from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import {
  readMessage, writeMessage, createMessage, createMessageEntry, checkMessageVersion, getMessageFormat,
  getMessageProperties, MessageFormat, getMessageTuple, setMessageTuple, findMessageEntry, validateMessage,
  exportMessageToText, importMessageFromText, DEFAULT_MESSAGE_VERSION,
} from '../src/lib/resources/message.js';

/** Round-trips every message resource of a game; returns the format versions seen. */
function roundTripMessages(game, label, versions = new Map()) {
  for (const r of game.list(ResourceType.Message)) {
    const data = r.data;
    const model = readMessage(data, game.version);
    assert.equal(model.version, checkMessageVersion(data));
    assert.deepEqual(writeMessage(model, game.version), data, `${label} ${r.id} (version ${model.version})`);
    assert.deepEqual(readMessage(writeMessage(model, game.version), game.version), model);
    versions.set(model.version, (versions.get(model.version) ?? 0) + 1);
  }
  return versions;
}

test('sci11 template: every message resource round-trips byte-exact', () => {
  const game = loadTemplateGame('sci11');
  const versions = roundTripMessages(game, 'sci11');
  assert.deepEqual([...versions.keys()].sort(), [4000, 4110, 4210, 4211]);
  assert.equal([...versions.values()].reduce((a, b) => a + b), 7);
});

test('sci11 template: message contents', () => {
  const game = loadTemplateGame('sci11');
  const model = readMessage(game.getData(ResourceType.Message, 110), game.version);
  assert.deepEqual(model, {
    version: 4110,
    mysteryNumber: 3,
    entries: [{
      noun: 2, verb: 1, condition: 0, sequence: 1, talker: 99, text: 'You are in an empty room.',
      refNoun: 0, refVerb: 0, refCondition: 0, refSequence: 0, unknown: 0,
    }],
  });
  const main = readMessage(game.getData(ResourceType.Message, 0), game.version);
  assert.equal(main.entries.length, 56);
  assert.equal(main.mysteryNumber, 74);
  assert.deepEqual(validateMessage(main), { errors: [], warnings: [] });
  assert.equal(main.entries[1].text, 'Your game name. Version: %s ');
  assert.equal(findMessageEntry(main, main.entries[5].noun, main.entries[5].verb, main.entries[5].condition, main.entries[5].sequence), 5);
});

test('format selection by version number', () => {
  assert.equal(getMessageFormat(2101), MessageFormat.V2);
  assert.equal(getMessageFormat(2102), MessageFormat.V3);
  assert.equal(getMessageFormat(3340), MessageFormat.V3);
  assert.equal(getMessageFormat(3411), MessageFormat.V3);
  assert.equal(getMessageFormat(3412), MessageFormat.V4);
  assert.equal(getMessageFormat(4000), MessageFormat.V4);
  assert.equal(getMessageFormat(5001), MessageFormat.V4);
  assert.deepEqual(getMessageProperties(2101), { noun: true, verb: true, condition: false, sequence: false, talker: false, refs: false });
  assert.deepEqual(getMessageProperties(3340), { noun: true, verb: true, condition: true, sequence: true, talker: true, refs: false });
  assert.deepEqual(getMessageProperties(4211), { noun: true, verb: true, condition: true, sequence: true, talker: true, refs: true });
});

test('4.x layout is what SCICompanion writes', () => {
  const model = createMessage();
  assert.equal(model.version, DEFAULT_MESSAGE_VERSION);
  model.mysteryNumber = 0x1234;
  model.entries.push(createMessageEntry({ noun: 1, verb: 2, condition: 3, text: 'Hi' }));
  model.entries.push(createMessageEntry({ noun: 1, verb: 2, condition: 3, sequence: 2, talker: 7, text: '', refNoun: 9, refVerb: 8, refCondition: 7, refSequence: 6 }));
  const bytes = writeMessage(model);
  assert.deepEqual([...bytes], [
    0xa0, 0x0f, 0, 0, // version 4000
    30, 0, // offset past the text, relative to offset 6
    0x34, 0x12, // mystery number
    2, 0, // count
    1, 2, 3, 1, 99, 32, 0, 0, 0, 0, 0,
    1, 2, 3, 2, 7, 35, 0, 9, 8, 7, 6,
    0x48, 0x69, 0,
    0,
  ]);
  assert.deepEqual(readMessage(bytes), model);
});

test('3.x layout: header end pointer, 3 unknown bytes per record', () => {
  const model = createMessage(3340);
  model.entries.push(createMessageEntry({ noun: 5, verb: 4, condition: 3, sequence: 1, talker: 2, text: 'abc', unknown: 0x030201 }));
  model.entries.push(createMessageEntry({ noun: 6, verb: 4, condition: 3, sequence: 1, talker: 2, text: 'de' }));
  const bytes = writeMessage(model);
  assert.deepEqual([...bytes], [
    0x0c, 0x0d, 0, 0,
    29, 0, // 35 bytes total - 6
    2, 0,
    5, 4, 3, 1, 2, 28, 0, 1, 2, 3,
    6, 4, 3, 1, 2, 32, 0, 0, 0, 0,
    0x61, 0x62, 0x63, 0,
    0x64, 0x65, 0,
  ]);
  assert.deepEqual(readMessage(bytes), model);
});

test('2.x layout: noun, verb and text only', () => {
  const model = createMessage(2101);
  model.entries.push(createMessageEntry({ noun: 5, verb: 4, sequence: 0, talker: 0, text: 'abc' }));
  model.entries.push(createMessageEntry({ noun: 6, verb: 1, sequence: 0, talker: 0, text: '' }));
  const bytes = writeMessage(model);
  assert.deepEqual([...bytes], [
    0x35, 0x08, 0, 0,
    2, 0,
    5, 4, 14, 0,
    6, 1, 18, 0,
    0x61, 0x62, 0x63, 0,
    0,
  ]);
  assert.deepEqual(readMessage(bytes), model);
});

test('trailing bytes after the text are preserved', () => {
  const model = createMessage(4211);
  model.entries.push(createMessageEntry({ noun: 1, text: 'x' }));
  model.trailing = Uint8Array.from([1, 2, 3, 0, 5]);
  const bytes = writeMessage(model);
  assert.equal(bytes[4] | (bytes[5] << 8), bytes.length - 5 - 6);
  assert.deepEqual(readMessage(bytes), model);
});

test('tolerates damaged resources', () => {
  assert.throws(() => readMessage(new Uint8Array(3)), /too small/);
  // Count says 5 records but there is only room for one; its text offset points outside the data.
  const bytes = Uint8Array.from([0xa0, 0x0f, 0, 0, 0, 0, 0, 0, 5, 0, 1, 2, 3, 4, 5, 0xff, 0xff, 0, 0, 0, 0, 9, 9]);
  const model = readMessage(bytes);
  assert.equal(model.entries.length, 1);
  assert.equal(model.entries[0].text, '');
  assert.equal(model.entries[0].talker, 5);
  // An unterminated final string is read to the end of the data.
  const good = writeMessage({ version: 4000, mysteryNumber: 0, entries: [createMessageEntry({ text: 'hello' })] });
  assert.equal(readMessage(good.subarray(0, good.length - 1)).entries[0].text, 'hello');
});

test('write validation', () => {
  assert.throws(() => writeMessage({ version: 4000, entries: [createMessageEntry({ text: 'a\0b' })] }), /NUL/);
  const big = createMessage();
  for (let i = 0; i < 70; i++) big.entries.push(createMessageEntry({ noun: i, text: 'x'.repeat(1000) }));
  assert.throws(() => writeMessage(big), /too large/);
});

test('tuples', () => {
  const entry = createMessageEntry({ noun: 0x12, verb: 0x34, condition: 0x56, sequence: 0xf8 });
  assert.equal(getMessageTuple(entry), 0xf8341256);
  const other = setMessageTuple(createMessageEntry(), 0xf8341256);
  assert.deepEqual(other, entry);
});

test('validateMessage', () => {
  const model = createMessage();
  model.entries.push(createMessageEntry({ noun: 1, verb: 1, text: 'first' }));
  model.entries.push(createMessageEntry({ noun: 1, verb: 1, sequence: 2, text: 'second' }));
  assert.deepEqual(validateMessage(model), { errors: [], warnings: [] });
  model.entries.push(createMessageEntry({ noun: 2, verb: 1, sequence: 2, text: 'orphan' }));
  let result = validateMessage(model);
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual([result.warnings[0].noun, result.warnings[0].verb, result.warnings[0].condition], [2, 1, 0]);
  assert.match(result.warnings[0].message, /noun:2, verb:1, cond:0/);
  model.entries.push(createMessageEntry({ noun: 1, verb: 1, sequence: 2, text: 'dupe' }));
  result = validateMessage(model);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(result.errors[0].entries, [1, 3]);
  assert.match(result.errors[0].message, /dupe\nsecond$/);
});

test('tab-separated export / import', () => {
  const model = createMessage();
  model.entries.push(createMessageEntry({ noun: 1, verb: 2, condition: 3, sequence: 1, talker: 99, text: 'One line' }));
  model.entries.push(createMessageEntry({ noun: 4, verb: 5, condition: 0, sequence: 2, talker: 7, text: 'Two\nlines\twith a tab\n' }));
  model.entries.push(createMessageEntry({ noun: 9, text: '' }));
  const text = exportMessageToText(model);
  assert.equal(text, '1\t2\t3\t1\t99\tOne line\n'
    + '4\t5\t0\t2\t7\tTwo\n\t\t\t\t\tlines\twith a tab\n\t\t\t\t\t\n'
    + '9\t0\t0\t1\t99\t\n');
  assert.deepEqual(importMessageFromText(text), model.entries);
  assert.deepEqual(importMessageFromText(exportMessageToText(model, { eol: '\r\n' })), model.entries);
  assert.deepEqual(importMessageFromText('garbage\n1\t2\n\t\t\t\t\tignored continuation\nx\t1\t1\t1\t1\tbad number\n'), []);

  const game = loadTemplateGame('sci11');
  for (const r of game.list(ResourceType.Message)) {
    const original = readMessage(r.data, game.version);
    const imported = importMessageFromText(exportMessageToText(original));
    assert.deepEqual(imported.map((e) => [e.noun, e.verb, e.condition, e.sequence, e.talker, e.text]),
      original.entries.map((e) => [e.noun, e.verb, e.condition, e.sequence, e.talker, e.text]), r.id);
  }
});

const extraFolders = listExtraGameFolders();
test('extra games: every message resource round-trips byte-exact', { skip: !extraFolders.length }, (t) => {
  const versions = new Map();
  for (const folder of extraFolders) {
    roundTripMessages(new Game(readFolder(folder)), basename(folder), versions);
  }
  const summary = [...versions].sort((a, b) => a[0] - b[0]).map(([v, n]) => `${v}: ${n}`).join(', ');
  t.diagnostic(`message format versions seen (version: count) - ${summary || 'none'}`);
});
