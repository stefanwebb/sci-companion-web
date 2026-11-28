import test from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { readVocab000, buildVocabIndex, lookupWord, WordClass, addNewWord } from '../src/lib/resources/vocab000.js';
import {
  saidOperators, SAID_OPERATOR_CHARS, SAID_TERMINATOR, SAID_FIRST_OPERATOR, SAID_LAST_OPERATOR, saidOperatorCode,
  saidOperatorChar, isSaidOperator, sanitizeSaid, tokenizeSaid, encodeSaid, encodeSaidSequence, readSaidSequence,
  readSaidItems, readSaids, saidSequenceToString, decodeSaid, findPreferredWord, validateSaid, validateSaids,
  listUnusedWordGroups,
} from '../src/lib/resources/said.js';

function templateVocab() {
  const game = loadTemplateGame('sci0');
  return readVocab000(game.getData(ResourceType.Vocab, 0), game.version);
}

/** Finds the said blocks (section type 4) of an SCI0 script resource: [dataOffset, dataLength] pairs. */
function findSaidBlocks(bytes) {
  // Very early SCI0 scripts have a 2 byte header before the first section.
  for (const start of [0, 2]) {
    const blocks = [];
    let pos = start;
    let ok = false;
    while (pos + 2 <= bytes.length) {
      const type = bytes[pos] | (bytes[pos + 1] << 8);
      if (type === 0) { ok = true; break; }
      if (pos + 4 > bytes.length) break;
      const size = bytes[pos + 2] | (bytes[pos + 3] << 8);
      if (type > 20 || size < 4 || pos + size > bytes.length) break;
      if (type === 4) blocks.push([pos + 4, size - 4]);
      pos += size;
    }
    if (ok) return blocks;
  }
  return [];
}

/**
 * Checks every said spec in a game's scripts: bytes -> sequence -> bytes, and (when the vocabulary knows
 * all its words) bytes -> text -> bytes.
 */
function roundTripGameSaids(game, label) {
  const index = buildVocabIndex(readVocab000(game.getData(ResourceType.Vocab, game.version.MainVocabResource), game.version));
  const stats = { saids: 0, decoded: 0, unknownWords: 0 };
  for (const r of game.list(ResourceType.Script)) {
    const data = r.data;
    for (const [offset, length] of findSaidBlocks(data)) {
      for (const said of readSaids(data, offset, length)) {
        stats.saids++;
        const original = data.subarray(said.offset, said.offset + encodeSaidSequence(said.sequence).length);
        assert.deepEqual(encodeSaidSequence(said.sequence), original, `${label} ${r.id} @${said.offset}`);
        assert.deepEqual(readSaidSequence(data, said.offset).sequence, said.sequence);

        const decoded = decodeSaid(data, index, said.offset);
        assert.equal(decoded.text, saidSequenceToString(said.sequence, index));
        assert.equal(decoded.terminated, true);
        const known = said.sequence.every((item) => isSaidOperator(item) || index.groupToWords.has(item) || index.duplicateGroupToWord.has(item));
        if (!known) {
          assert.match(decoded.text, /--invalid--/);
          stats.unknownWords++;
          continue;
        }
        const encoded = encodeSaid(decoded.text, index);
        assert.deepEqual(encoded.errors, [], `${label} ${r.id} '${decoded.text}'`);
        assert.deepEqual(encoded.bytes, original, `${label} ${r.id} '${decoded.text}'`);
        stats.decoded++;
      }
    }
  }
  return stats;
}

test('operator table', () => {
  assert.equal(saidOperators.length, 10);
  assert.equal(SAID_OPERATOR_CHARS, ',&/()[]#<>');
  saidOperators.forEach((op, i) => {
    assert.equal(op.code, 0xf0 + i);
    assert.equal(op.char, SAID_OPERATOR_CHARS[i]);
    assert.equal(saidOperatorCode(op.char), op.code);
    assert.equal(saidOperatorChar(op.code), op.char);
    assert.ok(isSaidOperator(op.code));
    assert.ok(op.name && op.description);
  });
  assert.deepEqual([saidOperatorCode(','), saidOperatorCode('/'), saidOperatorCode('<'), saidOperatorCode('>')], [0xf0, 0xf2, 0xf8, 0xf9]);
  assert.deepEqual([saidOperatorCode('('), saidOperatorCode(')'), saidOperatorCode('['), saidOperatorCode(']')], [0xf3, 0xf4, 0xf5, 0xf6]);
  assert.equal(saidOperatorCode('a'), undefined);
  assert.equal(saidOperatorCode(',/'), undefined);
  assert.equal(saidOperatorChar(0xfa), undefined);
  assert.equal(saidOperatorChar(0xef), undefined);
  assert.ok(!isSaidOperator(SAID_TERMINATOR) && !isSaidOperator(0x21));
  assert.deepEqual([SAID_FIRST_OPERATOR, SAID_LAST_OPERATOR, SAID_TERMINATOR], [0xf0, 0xf9, 0xff]);
});

test('tokenizing', () => {
  assert.deepEqual(tokenizeSaid('look/tree'), [
    { type: 'word', text: 'look', start: 0, end: 4 },
    { type: 'operator', text: '/', code: 0xf2, start: 4, end: 5 },
    { type: 'word', text: 'tree', start: 5, end: 9 },
  ]);
  assert.deepEqual(tokenizeSaid(' look [ <around ] ').map((t) => t.text), ['look', '[', '<', 'around', ']']);
  assert.deepEqual(tokenizeSaid('look[/!*]').map((t) => `${t.type}:${t.text}`),
    ['word:look', 'operator:[', 'operator:/', 'word:!*', 'operator:]']);
  assert.deepEqual(tokenizeSaid(''), []);
  assert.deepEqual(tokenizeSaid('  '), []);
  // Inner whitespace stays part of the word unless the spec is sanitized first, as the compiler does.
  assert.deepEqual(tokenizeSaid('green towel').map((t) => t.text), ['green towel']);
  assert.equal(sanitizeSaid(' green towel /\tget\r\n'), 'greentowel/get');
});

test('encoding with the template vocabulary', () => {
  const vocab = templateVocab();
  const look = lookupWord(vocab, 'look');
  const door = lookupWord(vocab, 'door');
  assert.deepEqual([look, door], [1057, 2110]);

  const result = encodeSaid('look/door', vocab);
  assert.deepEqual([...result.bytes], [0x04, 0x21, 0xf2, 0x08, 0x3e, 0xff]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.words, [{ word: 'look', group: look, start: 0, end: 4 }, { word: 'door', group: door, start: 5, end: 9 }]);

  // Whitespace is stripped by default; the special words '*' and '!*' are ordinary vocabulary words.
  assert.deepEqual(encodeSaid(' look / door ', vocab).bytes, result.bytes);
  assert.deepEqual([...encodeSaid('look[<around][/!*]', vocab).bytes],
    [0x04, 0x21, 0xf5, 0xf8, 0x00, 0xd9, 0xf6, 0xf5, 0xf2, 0x0f, 0xfe, 0xf6, 0xff]);
  assert.deepEqual([...encodeSaid('', vocab).bytes], [0xff]);
  assert.deepEqual([...encodeSaid(',&/()[]#<>', vocab).bytes], [0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xff]);

  // Lookups can also be an index, a Map or a function.
  const index = buildVocabIndex(vocab);
  assert.deepEqual(encodeSaid('look/door', index).bytes, result.bytes);
  assert.deepEqual(encodeSaid('look/door', index.wordToGroup).bytes, result.bytes);
  assert.deepEqual(encodeSaid('look/door', (w) => index.wordToGroup.get(w)).bytes, result.bytes);

  // Unknown words are reported and left out; lookups are case sensitive like the original.
  const bad = encodeSaid('look/xyzzy', vocab);
  assert.deepEqual([...bad.bytes], [0x04, 0x21, 0xf2, 0xff]);
  assert.deepEqual(bad.errors, [{ word: 'xyzzy', start: 5, end: 10, message: "'xyzzy' is not in the vocabulary." }]);
  assert.equal(encodeSaid('Look', vocab).errors.length, 1);
  assert.equal(encodeSaid('look door', vocab).errors[0].word, 'lookdoor');
  assert.equal(encodeSaid('look door', vocab, { sanitize: false }).errors[0].word, 'look door');
});

test('decoding', () => {
  const vocab = templateVocab();
  const bytes = Uint8Array.from([0x99, 0x04, 0x21, 0xf2, 0x08, 0x3e, 0xff, 0x00]);
  assert.deepEqual(decodeSaid(bytes, vocab, 1), { text: 'look/door', sequence: [1057, 0xf2, 2110], end: 7, terminated: true });
  assert.deepEqual(readSaidSequence(bytes, 1), { sequence: [1057, 0xf2, 2110], end: 7, terminated: true });
  assert.deepEqual(readSaidItems(bytes, 1).items, [{ type: 'word', group: 1057 }, { type: 'operator', code: 0xf2 }, { type: 'word', group: 2110 }]);
  assert.equal(saidSequenceToString([1057, 0xf5, 0xf8, 217, 0xf6, 0xf5, 0xf2, 0xffe, 0xf6], vocab), 'look[<around][/!*]');

  // Unknown groups; running out of data.
  assert.equal(saidSequenceToString([3999, 0xf2, 2110], vocab), '--invalid--/door');
  assert.deepEqual(readSaidSequence(Uint8Array.from([0x04, 0x21, 0xf2, 0x08])), { sequence: [1057, 0xf2], end: 4, terminated: false });
  assert.deepEqual(readSaidSequence(new Uint8Array(0)), { sequence: [], end: 0, terminated: false });
  assert.deepEqual(readSaidSequence(Uint8Array.from([0xff])), { sequence: [], end: 1, terminated: true });

  // A word in group 0xF5 is not the '[' operator when decoding from bytes.
  const map = new Map([[0xf5, ['oddword']], [1, 'the']]);
  assert.equal(decodeSaid(Uint8Array.from([0x00, 0xf5, 0xf5, 0x00, 0x01, 0xff]), map).text, 'oddword[the');

  // Lookups can be a model, an index, a Map (of string or string[]) or a function.
  const index = buildVocabIndex(vocab);
  assert.equal(saidSequenceToString([2110], index), 'door');
  assert.equal(saidSequenceToString([2110], index.groupToWords), 'door');
  assert.equal(saidSequenceToString([2110], (g) => index.groupToWords.get(g)), 'door');
  assert.equal(saidSequenceToString([7], new Map([[7, 'acquire | get | obtain']])), 'get');

  assert.deepEqual(encodeSaidSequence([1057, 0xf2, 2110]), bytes.subarray(1, 7));
  assert.throws(() => encodeSaidSequence([0xffff]), /Invalid said/);
});

test('preferred word of a group (as SCICompanion chooses it)', () => {
  assert.equal(findPreferredWord(['acquire', 'get', 'obtain']), 'get');
  assert.equal(findPreferredWord('acquire | get | obtain'), 'get');
  assert.equal(findPreferredWord(['display', 'examine', 'look', 'see']), 'look');
  assert.equal(findPreferredWord(['door', 'doorway']), 'door');
  assert.equal(findPreferredWord(['tree']), 'tree');
  // The original never tests the last word of a group.
  assert.equal(findPreferredWord(['acquire', 'get']), 'acquire');
  assert.equal(findPreferredWord([]), '');
});

test('reading a said block', () => {
  const block = Uint8Array.from([
    0xaa, 0xbb, // something before the block
    0x04, 0x21, 0xf2, 0x08, 0x3e, 0xff,
    0xff, // an empty spec
    0x04, 0x21, 0xff,
    0x00, // padding
  ]);
  assert.deepEqual(readSaids(block, 2, block.length - 2), [
    { offset: 2, sequence: [1057, 0xf2, 2110] },
    { offset: 8, sequence: [] },
    { offset: 9, sequence: [1057] },
  ]);
  // An unterminated spec at the end is dropped.
  assert.deepEqual(readSaids(block, 2, 9), [{ offset: 2, sequence: [1057, 0xf2, 2110] }, { offset: 8, sequence: [] }]);
});

test('sci0 template: every said spec in the scripts decodes and re-encodes to the same bytes', (t) => {
  const stats = roundTripGameSaids(loadTemplateGame('sci0'), 'sci0');
  t.diagnostic(JSON.stringify(stats));
  assert.equal(stats.saids, 10);
  assert.equal(stats.decoded, 10);
});

test('validateSaid', () => {
  const vocab = templateVocab();
  let r = validateSaid('look / door', vocab);
  assert.equal(r.ok, true);
  assert.equal(r.spec, 'look/door');
  assert.deepEqual([...r.bytes], [0x04, 0x21, 0xf2, 0x08, 0x3e, 0xff]);
  assert.deepEqual(r.wordGroups, [{ group: 1057, word: 'look' }, { group: 2110, word: 'door' }]);
  assert.equal(r.firstWordClass, WordClass.Noun | WordClass.ImperativeVerb);
  assert.equal(r.root, 'look');
  assert.equal(r.tokens.length, 3);

  assert.equal(validateSaid('look', vocab).root, 'look');
  assert.equal(validateSaid('look<around>', vocab).root, 'look<around');
  assert.equal(validateSaid('door/look', vocab).root, null); // starts with a noun
  assert.equal(validateSaid('/door', vocab).root, null);

  r = validateSaid('look/xyzzy,door', vocab);
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.map((e) => e.message), ["'xyzzy' is not in the vocabulary."]);
  assert.deepEqual(r.wordGroups, [{ group: 1057, word: 'look' }, { group: 2110, word: 'door' }]);
  assert.deepEqual(r.words.map((w) => w.group), [1057, undefined, 2110]);
  assert.equal(validateSaid('', vocab).ok, true);
});

test('validateSaids: synonyms, unused words, verb usage', () => {
  const vocab = { words: [] };
  const add = (word, classMask) => addNewWord(vocab, word, classMask).group;
  const look = add('look', WordClass.ImperativeVerb);
  const get = add('get', WordClass.ImperativeVerb);
  const man = add('man', WordClass.Noun);
  const boy = add('boy', WordClass.Noun);
  const tree = add('tree', WordClass.Noun);
  const rock = add('rock', WordClass.Noun);
  const big = add('big', WordClass.QualifyingAdjective);
  vocab.words.push({ word: 'guy', group: man, classMask: WordClass.Noun });
  vocab.words.sort((a, b) => (a.word < b.word ? -1 : 1));

  const scripts = [
    { number: 0, name: 'Main.sc', saids: ['look/boy', { spec: 'get/tree', line: 12, column: 4 }] },
    {
      number: 5,
      name: 'rm005.sc',
      saids: [{ spec: 'look / boy', line: 40, column: 9 }, 'look/man', 'look/unicorn'],
      synonyms: [{ mainWord: 'man', synonyms: ['boy', 'guy', 'nosuchword'], line: 3, column: 1 }],
    },
    { number: 6, name: 'rm006.sc', saids: ['get/tree'] },
  ];
  const { results, usedGroups, roots } = validateSaids(scripts, vocab);

  const errors = results.filter((r) => r.type === 'error');
  assert.deepEqual(errors, [
    { type: 'error', message: "rm005.sc: 'unicorn' is not in the vocabulary.", script: 5, line: undefined, column: undefined },
    {
      type: 'error',
      message: "rm005.sc: 'boy' will be replaced with 'man' in the player's input when synonyms from rm005.sc are applied. This may cause 'look / boy' not to match.",
      script: 5,
      line: 40,
      column: 9,
    },
    {
      type: 'error',
      message: "Main.sc: 'boy' will be replaced with 'man' in the player's input when synonyms from rm005.sc are applied. This may cause 'look/boy' not to match.",
      script: 0,
      line: undefined,
      column: undefined,
    },
  ]);
  assert.deepEqual(results.filter((r) => r.type === 'warning'), [
    { type: 'warning', message: "rm005.sc: 'guy' is already a synonym of 'man': 'guy | man'", script: 5, line: 3, column: 1 },
  ]);
  const info = results.filter((r) => r.type === 'info');
  assert.deepEqual(info.map((r) => r.message), [
    'Unused Noun: rock',
    'Unused Qualifying Adjective: big',
    'get: 2 times',
    'look: 4 times',
  ]);
  assert.equal(info[0].group, rock);
  assert.equal(info[1].group, big);

  assert.equal(usedGroups.get(look), 4);
  assert.equal(usedGroups.get(get), 2);
  assert.equal(usedGroups.get(boy), 3); // two saids plus the synonyms clause
  assert.equal(usedGroups.get(man), 2); // one said plus 'guy' in the synonyms clause
  assert.equal(usedGroups.get(tree), 2);
  assert.equal(usedGroups.has(rock), false);
  assert.deepEqual([...roots], [['look', 4], ['get', 2]]);

  // Without a main script nothing is scanned, so every single-class group is reported unused.
  const noMain = validateSaids(scripts.slice(1), vocab);
  assert.equal(noMain.usedGroups.size, 0);
  assert.equal(noMain.results.filter((r) => r.type === 'error').length, 0);
  assert.equal(noMain.results.length, 7);

  assert.deepEqual(listUnusedWordGroups(vocab, new Set([look, get, man, boy, tree, rock])).map((r) => r.message), ['Unused Qualifying Adjective: big']);
});

const extraFolders = listExtraGameFolders();
test('extra games: said specs in scripts round-trip through decode / encode', { skip: !extraFolders.length }, (t) => {
  let games = 0;
  for (const folder of extraFolders) {
    const game = new Game(readFolder(folder));
    if (game.version.MainVocabResource !== 0 || !game.has(ResourceType.Vocab, 0)) continue;
    const stats = roundTripGameSaids(game, basename(folder));
    t.diagnostic(`${basename(folder)}: ${JSON.stringify(stats)}`);
    games++;
  }
  t.diagnostic(`${games} parser games`);
});
