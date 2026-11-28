import test from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion0, sciVersion1_Late } from '../src/lib/core/version.js';
import {
  readVocab000, writeVocab000, createVocab000, isVocab900, buildVocabIndex, WordClass, wordClassInfo,
  getWordClassString, getWordClassNames, parseWordClassString, isValidVocabChar, isValidVocabString,
  findValidVocabStringFromRight, parseGroupWordString, lookupWord, getGroupWords, getGroupWordString,
  getGroupClass, lookupGroupName, listGroups, getNumberOfGroups, findFreeGroup, groupFromString, addNewWord,
  addWordToGroup, addSynonym, removeWord, renameWord, setGroupClass, toggleGroupClass, addWordGroup,
  setGroupWords, removeGroup,
} from '../src/lib/resources/vocab000.js';

function loadTemplateVocab() {
  const game = loadTemplateGame('sci0');
  const data = game.getData(ResourceType.Vocab, game.version.MainVocabResource);
  return { game, data, model: readVocab000(data, game.version) };
}

const isSorted = (model) => model.words.every((w, i) => i === 0 || model.words[i - 1].word <= w.word);

test('sci0 template: vocab.000 round-trips byte-exact', () => {
  const { game, data, model } = loadTemplateVocab();
  assert.equal(game.version.MainVocabResource, 0);
  assert.equal(isVocab900(game.version), false);
  assert.equal(model.words.length, 1390);
  assert.equal(model.trailing, undefined);
  assert.ok(isSorted(model));
  assert.deepEqual(writeVocab000(model, game.version), data);
  for (const w of model.words) {
    assert.ok(w.group >= 0 && w.group <= 0xfff && w.classMask >= 0 && w.classMask <= 0xfff);
  }
});

test('sci0 template: lookups', () => {
  const { model } = loadTemplateVocab();
  const index = buildVocabIndex(model);
  assert.equal(index.words.length, 1390);
  assert.equal(getNumberOfGroups(model), 640);
  assert.equal(getNumberOfGroups(index), 640);

  const look = lookupWord(model, 'look');
  assert.equal(look, 1057);
  assert.equal(lookupWord(index, 'look'), look);
  assert.equal(lookupWord(model, 'Look'), undefined);
  assert.equal(lookupWord(model, 'xyzzy'), undefined);
  assert.deepEqual(getGroupWords(model, look), ['display', 'examine', 'inspect', 'look', 'observe', 'read', 'see', 'stare', 'view']);
  assert.equal(getGroupWordString(model, look), 'display | examine | inspect | look | observe | read | see | stare | view');
  assert.equal(getGroupClass(model, look), WordClass.Noun | WordClass.ImperativeVerb);
  assert.equal(getWordClassString(getGroupClass(model, look)), 'Noun | Imperative Verb');
  assert.equal(getGroupClass(model, lookupWord(model, 'the')), WordClass.Article);
  assert.equal(lookupGroupName(model, lookupWord(model, 'door')), 'door | doorway | gate');

  // The special "any word" / "no word" entries.
  assert.equal(lookupWord(model, '*'), 0xfff);
  assert.equal(lookupWord(model, '!*'), 0xffe);

  assert.deepEqual(getGroupWords(model, 3999), []);
  assert.equal(getGroupWordString(model, 3999), '');
  assert.equal(getGroupClass(model, 3999), undefined);
  assert.equal(lookupGroupName(model, 3999), '--invalid--');

  const groups = listGroups(model);
  assert.equal(groups.length, 640);
  assert.deepEqual(groups[0], { group: 1, classMask: WordClass.Article, className: 'Article', words: ['the'], wordString: 'the' });
  assert.ok(groups.every((g, i) => i === 0 || groups[i - 1].group < g.group));
  assert.equal(groups.reduce((n, g) => n + g.words.length, 0), 1390);

  // Type-to-select: exact match, best prefix match, and something past the end.
  assert.equal(groupFromString(model, 'LOOK'), look);
  assert.equal(groupFromString(model, 'loo'), look);
  assert.ok(getGroupWords(model, groupFromString(model, 'doo')).some((w) => w.startsWith('doo')));
  assert.equal(typeof groupFromString(model, 'zzzzzz'), 'number');
  assert.equal(groupFromString(createVocab000(), 'a'), 0);
});

test('word class names', () => {
  assert.equal(wordClassInfo.length, 12);
  wordClassInfo.forEach((c, i) => {
    assert.equal(c.bit, 1 << i);
    assert.equal(WordClass[c.key], c.bit);
    assert.equal(getWordClassString(c.bit), c.name);
    assert.equal(parseWordClassString(c.name), c.bit);
    assert.equal(parseWordClassString(c.key), c.bit);
  });
  assert.equal(WordClass.Proposition, WordClass.Preposition);
  assert.equal(getWordClassString(0), '');
  assert.equal(getWordClassString(0x801), 'Number | Imperative Verb');
  assert.deepEqual(getWordClassNames(0x140), ['Qualifying Adjective', 'Noun']);
  assert.equal(parseWordClassString('noun | imperative verb'), 0x900);
  assert.equal(parseWordClassString(''), 0);
  assert.equal(parseWordClassString('Unknown'), 0);
  assert.equal(parseWordClassString('Proposition'), 0x10);
  assert.equal(parseWordClassString('Gerund'), null);
  for (let mask = 0; mask <= 0xfff; mask += 37) assert.equal(parseWordClassString(getWordClassString(mask)), mask);
});

test('word validation rules', () => {
  assert.ok(isValidVocabChar('a') && isValidVocabChar('Z') && isValidVocabChar('7'));
  assert.ok(!isValidVocabChar('-') && !isValidVocabChar(' ') && !isValidVocabChar('\xe9') && !isValidVocabChar('ab'));
  assert.ok(isValidVocabString('tree') && isValidVocabString('R2D2'));
  assert.ok(!isValidVocabString('') && !isValidVocabString('pine tree') && !isValidVocabString("don't") && !isValidVocabString('*'));
  assert.equal(findValidVocabStringFromRight('look/tree'), 'tree');
  assert.equal(findValidVocabStringFromRight('look/'), '');
  assert.equal(findValidVocabStringFromRight('tree'), 'tree');
  assert.deepEqual(parseGroupWordString(' acquire | get|take\ttake2 \n'), ['acquire', 'get', 'take', 'take2']);
  assert.deepEqual(parseGroupWordString(' | '), []);
});

test('SCI0 encoding details', () => {
  const model = { words: [
    { word: '1', group: 4001, classMask: 0x100 },
    { word: 'a', group: 2, classMask: 0x020 },
    { word: 'an', group: 3, classMask: 0x020 },
    { word: 'ant', group: 9, classMask: 0x100 },
    { word: 'bee', group: 0xabc, classMask: 0xfed },
  ] };
  const bytes = writeVocab000(model, sciVersion0);
  const table = new Array(52).fill(0);
  table[0] = 57; // 'a': after the 52 byte index and the 5 bytes of "1"
  table[2] = 72; // 'b'
  assert.deepEqual([...bytes], [
    ...table,
    0, 0x31 | 0x80, 0x10, 0x0f, 0xa1,
    0, 0x61 | 0x80, 0x02, 0x00, 0x02,
    1, 0x6e | 0x80, 0x02, 0x00, 0x03,
    2, 0x74 | 0x80, 0x10, 0x00, 0x09,
    0, 0x62, 0x65, 0x65 | 0x80, 0xfe, 0xda, 0xbc,
  ]);
  assert.deepEqual(readVocab000(bytes, sciVersion0), model);
});

test('SCI0: repeated words and prefixes of the previous word survive a round trip', () => {
  const model = { words: [
    { word: 'bar', group: 1, classMask: 0x100 },
    { word: 'bar', group: 2, classMask: 0x800 },
    { word: 'ba', group: 3, classMask: 0x100 },
  ] };
  const bytes = writeVocab000(model, sciVersion0);
  assert.deepEqual(readVocab000(bytes, sciVersion0), model);
  const index = buildVocabIndex(model);
  assert.equal(lookupWord(index, 'bar'), 1);
  assert.deepEqual(getGroupWords(index, 2), []);
  assert.equal(lookupGroupName(index, 2), '--invalid--');
  assert.equal(lookupGroupName(index, 2, { includeDuplicates: true }), 'bar');
  assert.throws(() => writeVocab000({ words: [{ word: '', group: 1, classMask: 0 }] }, sciVersion0), /empty word/);
  assert.throws(() => writeVocab000({ words: [{ word: 'caf\xe9', group: 1, classMask: 0 }] }, sciVersion0), /cannot store/);
  assert.throws(() => writeVocab000({ words: [{ word: 'x', group: 0x1000, classMask: 0 }] }, sciVersion0), /out of range/);
});

test('SCI1 (vocab.900) encoding: 255 entry index, NUL terminated 8-bit words', () => {
  assert.equal(isVocab900(sciVersion1_Late), true);
  const model = { words: [
    { word: '1', group: 4001, classMask: 0x100 },
    { word: 'a', group: 2, classMask: 0x020 },
    { word: 'an', group: 3, classMask: 0x020 },
    { word: 'an', group: 4, classMask: 0x010 },
    { word: 'ant', group: 9, classMask: 0x100 },
    { word: '\xe9t\xe9', group: 0xabc, classMask: 0xfed },
  ] };
  const bytes = writeVocab000(model, sciVersion1_Late);
  const table = new Array(510).fill(0);
  const setOffset = (ch, offset) => { table[ch * 2] = offset & 0xff; table[ch * 2 + 1] = offset >> 8; };
  setOffset(0x31, 510);
  setOffset(0x61, 516);
  setOffset(0xe9, 539);
  assert.deepEqual([...bytes], [
    ...table,
    0, 0x31, 0, 0x10, 0x0f, 0xa1,
    0, 0x61, 0, 0x02, 0x00, 0x02,
    1, 0x6e, 0, 0x02, 0x00, 0x03,
    2, 0, 0x01, 0x00, 0x04,
    2, 0x74, 0, 0x10, 0x00, 0x09,
    0, 0xe9, 0x74, 0xe9, 0, 0xfe, 0xda, 0xbc,
  ]);
  assert.deepEqual(readVocab000(bytes, sciVersion1_Late), model);
  assert.throws(() => writeVocab000({ words: [{ word: 'a\0b', group: 1, classMask: 0 }] }, sciVersion1_Late), /NUL/);
});

test('both encodings round-trip the template vocabulary', () => {
  const { model } = loadTemplateVocab();
  const as900 = writeVocab000(model, sciVersion1_Late);
  assert.deepEqual(readVocab000(as900, sciVersion1_Late), model);
  assert.deepEqual(writeVocab000(readVocab000(as900, sciVersion1_Late), sciVersion1_Late), as900);
});

test('damaged data: undecodable tail is preserved', () => {
  const good = writeVocab000({ words: [{ word: 'a', group: 1, classMask: 1 }, { word: 'ab', group: 2, classMask: 2 }] }, sciVersion0);
  // A truncated entry.
  let bytes = Uint8Array.from([...good, 2, 0x63]);
  let model = readVocab000(bytes, sciVersion0);
  assert.equal(model.words.length, 2);
  assert.deepEqual([...model.trailing], [2, 0x63]);
  assert.deepEqual(writeVocab000(model, sciVersion0), bytes);
  // A copy count larger than the previous word.
  bytes = Uint8Array.from([...good, 9, 0x63 | 0x80, 0, 0, 1]);
  model = readVocab000(bytes, sciVersion0);
  assert.equal(model.words.length, 2);
  assert.deepEqual(writeVocab000(model, sciVersion0), bytes);
  // Shorter than the index.
  assert.deepEqual(readVocab000(new Uint8Array(10), sciVersion0), { words: [] });
  assert.equal(writeVocab000(createVocab000(), sciVersion0).length, 52);
  assert.equal(writeVocab000(createVocab000(), sciVersion1_Late).length, 510);
});

test('editing: add words, synonyms, classes', () => {
  const { game, model } = loadTemplateVocab();
  const groupsBefore = getNumberOfGroups(model);

  const used = new Set(model.words.map((w) => w.group));
  let expectedFree = 1;
  while (used.has(expectedFree)) expectedFree++;
  assert.equal(findFreeGroup(model), expectedFree);
  let r = addNewWord(model, 'Zeppelin', WordClass.Noun);
  assert.equal(r.ok, true);
  assert.equal(r.groupAdded, true);
  const group = r.group;
  assert.equal(group, expectedFree);
  assert.equal(lookupWord(model, 'zeppelin'), group);
  assert.equal(getGroupClass(model, group), WordClass.Noun);
  assert.equal(getNumberOfGroups(model), groupsBefore + 1);
  assert.ok(isSorted(model));
  assert.notEqual(findFreeGroup(model), group);

  r = addNewWord(model, 'zeppelin');
  assert.equal(r.ok, false);
  assert.match(r.error, /already exists/);
  assert.match(addNewWord(model, 'air ship').error, /Invalid word/);
  assert.match(addNewWord(model, '').error, /Invalid word/);

  r = addSynonym(model, 'Airship', 'zeppelin');
  assert.deepEqual(r, { ok: true, group });
  r = addWordToGroup(model, 'blimp', group);
  assert.deepEqual(r, { ok: true, group });
  assert.deepEqual(getGroupWords(model, group), ['airship', 'blimp', 'zeppelin']);
  assert.ok(model.words.filter((w) => w.group === group).every((w) => w.classMask === WordClass.Noun));
  assert.equal(addSynonym(model, 'dirigible', 'nosuchword').ok, false);
  assert.equal(addSynonym(model, 'look', 'zeppelin').ok, false);
  assert.equal(addWordToGroup(model, 'dirigible', 3999).ok, false);
  assert.ok(isSorted(model));

  assert.equal(setGroupClass(model, group, WordClass.Noun | WordClass.QualifyingAdjective).ok, true);
  assert.ok(model.words.filter((w) => w.group === group).every((w) => w.classMask === 0x140));
  assert.equal(toggleGroupClass(model, group, WordClass.Noun).ok, true);
  assert.equal(getGroupClass(model, group), WordClass.QualifyingAdjective);
  assert.equal(toggleGroupClass(model, group, WordClass.Adverb).ok, true);
  assert.equal(getWordClassString(getGroupClass(model, group)), 'Qualifying Adjective | Adverb');
  assert.equal(setGroupClass(model, 3999, 1).ok, false);
  assert.equal(toggleGroupClass(model, 3999, 1).ok, false);

  // Edits survive a write / read cycle.
  const reread = readVocab000(writeVocab000(model, game.version), game.version);
  assert.deepEqual(reread, model);
  assert.deepEqual(getGroupWords(reread, group), ['airship', 'blimp', 'zeppelin']);
});

test('editing: remove and rename', () => {
  const { game, data, model } = loadTemplateVocab();
  const look = lookupWord(model, 'look');
  let r = removeWord(model, 'Stare');
  assert.deepEqual(r, { ok: true, group: look, groupRemoved: false });
  assert.equal(lookupWord(model, 'stare'), undefined);
  assert.equal(removeWord(model, 'stare').ok, false);

  r = renameWord(model, 'view', 'peruse');
  assert.deepEqual(r, { ok: true, group: look });
  assert.deepEqual(getGroupWords(model, look), ['display', 'examine', 'inspect', 'look', 'observe', 'peruse', 'read', 'see']);
  assert.equal(getGroupClass(model, look), WordClass.Noun | WordClass.ImperativeVerb);
  assert.equal(renameWord(model, 'peruse', 'look').ok, false);
  assert.equal(renameWord(model, 'nosuchword', 'x').ok, false);
  assert.equal(renameWord(model, 'peruse', 'pe ruse').ok, false);
  assert.equal(lookupWord(model, 'peruse'), look);

  const the = lookupWord(model, 'the');
  r = removeWord(model, 'the');
  assert.deepEqual(r, { ok: true, group: the, groupRemoved: true });
  assert.equal(getGroupClass(model, the), undefined);
  assert.equal(findFreeGroup(model), the);
  assert.equal(addNewWord(model, 'teh').group, the);

  r = removeGroup(model, look);
  assert.equal(r.ok, true);
  assert.equal(r.removed.length, 8);
  assert.equal(lookupWord(model, 'look'), undefined);
  assert.equal(removeGroup(model, look).ok, false);
  assert.ok(isSorted(model));
  assert.deepEqual(readVocab000(writeVocab000(model, game.version), game.version), model);

  // Undoing by re-reading the original gives the original bytes back.
  assert.deepEqual(writeVocab000(readVocab000(data, game.version), game.version), data);
});

test('editing: adding then removing a word restores the original bytes', () => {
  const { game, data, model } = loadTemplateVocab();
  for (const word of ['aardvark', 'mmm', 'zzz', '0000', 'loo']) {
    assert.equal(addNewWord(model, word, WordClass.Noun).ok, true, word);
    assert.notDeepEqual(writeVocab000(model, game.version), data);
    assert.equal(removeWord(model, word).ok, true);
    assert.deepEqual(writeVocab000(model, game.version), data, word);
  }
});

test('editing: the editor\'s word-list flows', () => {
  const model = createVocab000();
  let r = addWordGroup(model, 'Take | get | acquire');
  assert.equal(r.ok, true);
  assert.equal(r.group, 1);
  assert.deepEqual(r.added, ['take', 'get', 'acquire']);
  assert.deepEqual(model.words, [
    { word: 'acquire', group: 1, classMask: 0 },
    { word: 'get', group: 1, classMask: 0 },
    { word: 'take', group: 1, classMask: 0 },
  ]);
  r = addWordGroup(model, ['tree', 'pine tree', 'bush']);
  assert.equal(r.ok, true);
  assert.equal(r.group, 2);
  assert.deepEqual(r.added, ['tree']);
  assert.match(r.error, /Invalid word: pine tree/);
  r = addWordGroup(model, 'get | grab');
  assert.equal(r.ok, true);
  assert.equal(r.group, 3);
  assert.deepEqual(r.added, ['grab']);
  assert.match(r.errors[0], /already exists/);
  assert.equal(addWordGroup(model, ' | ').ok, false);

  setGroupClass(model, 1, WordClass.ImperativeVerb);
  r = setGroupWords(model, 1, 'take | get | obtain | steal');
  assert.deepEqual(r, { ok: true, group: 1, added: ['obtain', 'steal'], removed: ['acquire'], errors: [] });
  assert.deepEqual(getGroupWords(model, 1), ['get', 'obtain', 'steal', 'take']);
  assert.ok(model.words.filter((w) => w.group === 1).every((w) => w.classMask === WordClass.ImperativeVerb));

  // An invalid new word: valid additions are kept but nothing is removed.
  r = setGroupWords(model, 1, 'take | pick-up | nab');
  assert.equal(r.ok, true);
  assert.deepEqual(r.added, ['nab']);
  assert.deepEqual(r.removed, []);
  assert.match(r.error, /Invalid word: pick-up/);
  assert.deepEqual(getGroupWords(model, 1), ['get', 'nab', 'obtain', 'steal', 'take']);

  // A word that belongs to another group can't be claimed.
  r = setGroupWords(model, 1, 'get | nab | obtain | steal | take | tree');
  assert.equal(r.ok, false);
  assert.match(r.error, /already exists/);

  // Emptying the list removes the group.
  r = setGroupWords(model, 2, '');
  assert.equal(r.ok, true);
  assert.equal(r.groupRemoved, true);
  assert.deepEqual(r.removed, ['tree']);
  assert.equal(setGroupWords(model, 2, 'x').ok, false);
  assert.equal(findFreeGroup(model), 2);
});

const extraFolders = listExtraGameFolders();
test('extra games: every main vocabulary round-trips byte-exact', { skip: !extraFolders.length }, (t) => {
  let count = 0;
  for (const folder of extraFolders) {
    const game = new Game(readFolder(folder));
    const blob = game.get(ResourceType.Vocab, game.version.MainVocabResource);
    if (!blob) continue;
    const data = blob.data;
    const model = readVocab000(data, game.version);
    const index = buildVocabIndex(model);
    // Non-interactive demos (e.g. the 1988 Christmas card) ship a stub vocabulary with a single word.
    assert.ok(model.words.length > 0, `${basename(folder)}: no words`);
    assert.deepEqual(writeVocab000(model, game.version), data, basename(folder));
    t.diagnostic(`${basename(folder)}: vocab.${String(game.version.MainVocabResource).padStart(3, '0')} ${model.words.length} words, `
      + `${index.groupToWords.size} groups, ${model.words.length - index.words.length} duplicates`);
    count++;
  }
  t.diagnostic(`${count} parser vocabularies`);
});
