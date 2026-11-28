import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { readMessage } from '../src/lib/resources/message.js';
import {
  parseMessageHeader, generateMessageHeader, createMessageHeader, parseNounsAndCases, parseVerbs, parseTalkers,
  getMessageSource, getDefaultMessageSource, getNouns, getCases, loadMessageSources, saveNounsAndCases, saveVerbs,
  saveTalkers, gameLanguage, determineLanguage, mandatoryPrefixFor, messageHeaderPath, messageHeaderFileName,
  indexOfDefineName, indexOfDefineValue, valueToName, nameToValue, addDefine, deleteDefine, buildDefineMaps,
  defineDisplayName, isValidDefineName, applyMandatoryPrefix, nextFreeDefineValue, addNewDefine, setDefineName,
  setDefineValue, NOUNS_AND_CASES_SOURCES, VERBS_FILE_PATH, TALKERS_FILE_PATH, LangSyntax,
} from '../src/lib/resources/message-source.js';

test('sci11 template: every .shm file round-trips textually', () => {
  const game = loadTemplateGame('sci11');
  const paths = game.listFiles('msg/', '.shm');
  assert.equal(paths.length, 6);
  for (const path of paths) {
    const text = game.readTextFile(path);
    const header = parseNounsAndCases(text);
    assert.equal(header.language, LangSyntax.Studio);
    assert.deepEqual(header.sources.map((s) => s.name), ['CASES', 'NOUNS'], path);
    assert.deepEqual(header.sources.map((s) => s.mandatoryPrefix), ['C_', 'N_']);
    assert.equal(generateMessageHeader(header, path.split('/').pop()), text, path);
    for (const source of header.sources) {
      for (const d of source.defines) assert.ok(d.name.startsWith(source.mandatoryPrefix) && d.value > 0 && d.value < 256, `${path} ${d.name}`);
    }
  }
  const header = parseNounsAndCases(game.readTextFile('msg/110.shm'));
  assert.deepEqual(header, {
    language: 'studio',
    eol: '\n',
    sources: [
      { name: 'CASES', mandatoryPrefix: 'C_', defines: [] },
      { name: 'NOUNS', mandatoryPrefix: 'N_', defines: [{ name: 'N_ANOBJECT', value: 1 }, { name: 'N_ROOM', value: 2 }] },
    ],
  });
});

test('sci11 template: Verbs.sh and Talkers.sh round-trip textually', () => {
  const game = loadTemplateGame('sci11');
  const verbsText = game.readTextFile(VERBS_FILE_PATH);
  const verbs = parseVerbs(verbsText);
  assert.deepEqual(verbs.sources, [{
    name: 'VERBS',
    mandatoryPrefix: 'V_',
    defines: [
      { name: 'V_LOOK', value: 1 }, { name: 'V_TALK', value: 2 }, { name: 'V_WALK', value: 3 },
      { name: 'V_DO', value: 4 }, { name: 'V_HELP', value: 5 }, { name: 'V_COMBINE', value: 7 },
    ],
  }]);
  assert.equal(generateMessageHeader(verbs, 'Verbs.sh'), verbsText);
  assert.equal(getDefaultMessageSource(verbs).name, 'VERBS');

  const talkersText = game.readTextFile(TALKERS_FILE_PATH);
  const talkers = parseTalkers(talkersText);
  assert.deepEqual(talkers.sources, [{
    name: '',
    mandatoryPrefix: '',
    defines: [{ name: 'NARRATOR', value: 99 }, { name: 'NOBODY', value: 1 }],
  }]);
  assert.equal(generateMessageHeader(talkers, 'Talkers.sh'), talkersText);
});

test('sci11 template: names for everything the messages use', () => {
  const game = loadTemplateGame('sci11');
  assert.equal(gameLanguage(game), LangSyntax.Studio);
  for (const r of game.list(ResourceType.Message)) {
    const sources = loadMessageSources(game, r.number);
    const message = readMessage(r.data, game.version);
    if (!game.hasFile(messageHeaderPath(r.number))) {
      assert.deepEqual(sources.nouns.defines, []);
      continue;
    }
    for (const e of message.entries) {
      if (e.noun) assert.notEqual(valueToName(sources.nouns, e.noun), '', `${r.id} noun ${e.noun}`);
      if (e.condition) assert.notEqual(valueToName(sources.cases, e.condition), '', `${r.id} case ${e.condition}`);
      if (e.verb) assert.notEqual(valueToName(sources.verbs, e.verb), '', `${r.id} verb ${e.verb}`);
      // (Talkers are not all named: message 15 uses talker 97, which Talkers.sh doesn't define.)
      assert.notEqual(defineDisplayName(sources.talkers, e.talker), 'none');
    }
  }
  const sources = loadMessageSources(game, 110);
  const entry = readMessage(game.getData(ResourceType.Message, 110), game.version).entries[0];
  assert.equal(defineDisplayName(sources.nouns, entry.noun, true), 'ROOM');
  assert.equal(defineDisplayName(sources.verbs, entry.verb, true), 'LOOK');
  assert.equal(defineDisplayName(sources.cases, entry.condition, true), 'none');
  assert.equal(defineDisplayName(sources.talkers, entry.talker, false), 'NARRATOR');
  assert.equal(defineDisplayName(sources.nouns, 77, true), '77');
  assert.equal(defineDisplayName(null, 77, true), 'none');
});

test('saving through a game', () => {
  const game = loadTemplateGame('sci11');
  const sources = loadMessageSources(game, 110);
  const original = game.readTextFile('msg/110.shm');
  assert.equal(saveNounsAndCases(game, 110, sources.nounsAndCases), original);
  assert.equal(game.readTextFile('msg/110.shm'), original);
  assert.equal(saveVerbs(game, sources.verbsHeader), game.readTextFile(VERBS_FILE_PATH));
  assert.equal(saveTalkers(game, sources.talkersHeader), game.readTextFile(TALKERS_FILE_PATH));

  // A message resource without a header file yet (what the "new room" flow does).
  const fresh = loadMessageSources(game, 777);
  assert.deepEqual(fresh.nounsAndCases.sources.map((s) => s.name), ['CASES', 'NOUNS']);
  addDefine(fresh.nouns, 'N_ROOM', 1);
  saveNounsAndCases(game, 777, fresh.nounsAndCases);
  assert.equal(game.readTextFile('msg/777.shm'),
    '// 777.shm -- Produced by SCI Companion\n'
    + '// This file should only be edited with the SCI Companion message editor\n'
    + '\n// CASES\n\n\n// NOUNS\n\n(define N_ROOM 1)\n\n');
  assert.deepEqual(loadMessageSources(game, 777).nouns.defines, [{ name: 'N_ROOM', value: 1 }]);
});

test('Sierra Script syntax and line endings', () => {
  const header = createMessageHeader(NOUNS_AND_CASES_SOURCES, { language: LangSyntax.SCI });
  addDefine(getNouns(header), 'N_DOOR', 3);
  addDefine(getCases(header), 'C_OPEN', 1);
  const text = generateMessageHeader(header, '5.shm');
  assert.equal(text,
    ';;; Sierra Script\n'
    + ';;; 5.shm -- Produced by SCI Companion\n'
    + ';;; This file should only be edited with the SCI Companion message editor\n'
    + '\n;;; CASES\n\n(define C_OPEN 1)\n\n;;; NOUNS\n\n(define N_DOOR 3)\n\n');
  assert.deepEqual(parseNounsAndCases(text), header);
  assert.equal(determineLanguage(';;; Sierra Script 1.0 - (do not remove this comment)'), LangSyntax.SCI);
  assert.equal(determineLanguage('// Sierra Script'), LangSyntax.Studio);
  assert.equal(determineLanguage('(version 2)'), LangSyntax.Studio);

  // The same content can be written in the other syntax.
  const studio = generateMessageHeader(header, '5.shm', { language: LangSyntax.Studio });
  assert.ok(studio.startsWith('// 5.shm -- Produced by SCI Companion\n'));
  assert.deepEqual(parseNounsAndCases(studio).sources, header.sources);

  // DOS line endings are detected and kept.
  const dos = text.replaceAll('\n', '\r\n');
  const parsed = parseNounsAndCases(dos);
  assert.equal(parsed.eol, '\r\n');
  assert.deepEqual(parsed.sources, header.sources);
  assert.equal(generateMessageHeader(parsed, '5.shm'), dos);
});

test('parser details', () => {
  const header = parseMessageHeader([
    '// some file',
    '(define LOOSE 4)', // before any section: goes to the unnamed one
    '  // NOUNS extra words',
    '\t(define   N_A\t12)',
    '(define N_B 70000)', // values are 16 bit
    '(define N_C)', // no value: skipped
    '(define N_D x)',
    'garbage line',
    '/ CASES', // a single slash is enough for the original, too
    '(define C_A 1) // trailing comment',
    '// something else ends the section',
    '(define LOOSE2 5)',
    '// NOUNS',
    '(define N_E -1)',
  ].join('\n'), ['NOUNS', 'CASES']);
  assert.deepEqual(header.sources, [
    { name: '', mandatoryPrefix: '', defines: [{ name: 'LOOSE', value: 4 }, { name: 'LOOSE2', value: 5 }] },
    { name: 'NOUNS', mandatoryPrefix: 'N_', defines: [{ name: 'N_A', value: 12 }, { name: 'N_B', value: 70000 & 0xffff }, { name: 'N_E', value: 65535 }] },
    { name: 'CASES', mandatoryPrefix: 'C_', defines: [{ name: 'C_A', value: 1 }] },
  ]);

  // Missing or empty file: just the requested sections.
  for (const text of [undefined, null, '']) {
    assert.deepEqual(parseMessageHeader(text, ['NOUNS', 'CASES']).sources.map((s) => s.name), ['NOUNS', 'CASES']);
  }
  assert.deepEqual(parseTalkers(undefined).sources, []);
  const empty = parseTalkers(undefined);
  assert.deepEqual(getDefaultMessageSource(empty), { name: '', mandatoryPrefix: '', defines: [] });
  assert.equal(empty.sources.length, 1);
  assert.equal(getMessageSource(empty, 'VERBS').mandatoryPrefix, 'V_');
  assert.equal(empty.sources.length, 2);
  assert.equal(getMessageSource(empty, 'VERBS'), empty.sources[1]);

  assert.equal(mandatoryPrefixFor('NOUNS'), 'N_');
  assert.equal(mandatoryPrefixFor(''), '');
  assert.equal(messageHeaderFileName(12), '12.shm');
  assert.equal(messageHeaderPath(12), 'msg/12.shm');
});

test('define list operations and the editor\'s rules', () => {
  const header = createMessageHeader(NOUNS_AND_CASES_SOURCES);
  const nouns = getNouns(header);
  assert.equal(nextFreeDefineValue(nouns), 1);
  assert.equal(addDefine(nouns, 'N_ROOM', 1), 0);
  assert.equal(addDefine(nouns, 'N_DOOR', 2), 1);
  assert.equal(addDefine(nouns, 'N_KEY', 4), 2);
  assert.equal(indexOfDefineName(nouns, 'N_DOOR'), 1);
  assert.equal(indexOfDefineName(nouns, 'N_NOPE'), -1);
  assert.equal(indexOfDefineValue(nouns, 4), 2);
  assert.equal(indexOfDefineValue(nouns, 3), -1);
  assert.equal(valueToName(nouns, 2), 'N_DOOR');
  assert.equal(valueToName(nouns, 9), '');
  assert.equal(nameToValue(nouns, 'N_KEY'), 4);
  assert.equal(nameToValue(nouns, 'N_NOPE'), 0);
  const maps = buildDefineMaps(nouns);
  assert.equal(maps.byValue.get(4), 'N_KEY');
  assert.equal(maps.byName.get('N_ROOM'), 1);

  // New item: first free value, placeholder name with the prefix.
  assert.equal(nextFreeDefineValue(nouns), 3);
  const index = addNewDefine(nouns);
  assert.deepEqual(nouns.defines[index], { name: 'N_NEWITEM', value: 3 });

  // Renaming adds the prefix, and rejects duplicates and invalid tokens.
  assert.deepEqual(setDefineName(nouns, index, 'WINDOW'), { ok: true, name: 'N_WINDOW' });
  assert.deepEqual(setDefineName(nouns, index, 'N_WINDOW'), { ok: true, name: 'N_WINDOW' });
  assert.match(setDefineName(nouns, index, 'DOOR').error, /already exists with this name/);
  assert.match(setDefineName(nouns, index, 'BAD NAME').error, /must begin with a letter/);
  assert.match(setDefineName(nouns, index, '').error ?? '', /^$/); // "N_" alone is a valid token
  assert.equal(nouns.defines[index].name, 'N_');
  setDefineName(nouns, index, 'WINDOW');
  assert.equal(setDefineName(nouns, 99, 'X').ok, false);

  assert.deepEqual(setDefineValue(nouns, index, '9'), { ok: true, value: 9 });
  assert.deepEqual(setDefineValue(nouns, index, 9), { ok: true, value: 9 });
  assert.match(setDefineValue(nouns, index, 2).error, /already exists with this value/);
  assert.match(setDefineValue(nouns, index, 0).error, /between 1 and 255/);
  assert.match(setDefineValue(nouns, index, 256).error, /between 1 and 255/);
  assert.match(setDefineValue(nouns, index, 'abc').error, /between 1 and 255/);
  assert.equal(nouns.defines[index].value, 9);

  assert.equal(deleteDefine(nouns, 0), true);
  assert.equal(deleteDefine(nouns, 10), false);
  assert.deepEqual(nouns.defines.map((d) => d.name), ['N_DOOR', 'N_KEY', 'N_WINDOW']);

  // Talkers have no prefix.
  const talkers = getDefaultMessageSource(parseTalkers(undefined));
  assert.equal(applyMandatoryPrefix(talkers, 'NARRATOR'), 'NARRATOR');
  assert.equal(applyMandatoryPrefix(nouns, 'N_X'), 'N_X');
  assert.equal(applyMandatoryPrefix(nouns, 'X'), 'N_X');
  assert.ok(isValidDefineName('_a1') && isValidDefineName('N_ROOM'));
  assert.ok(!isValidDefineName('1A') && !isValidDefineName('') && !isValidDefineName('A-B'));

  // All 255 values used.
  const full = getCases(header);
  for (let v = 1; v < 256; v++) addDefine(full, `C_${v}`, v);
  assert.equal(nextFreeDefineValue(full), -1);
  assert.equal(addNewDefine(full), -1);

  // When several defines share a value the list shows the last one, lookups return the first.
  addDefine(nouns, 'N_ALIAS', 2);
  assert.equal(defineDisplayName(nouns, 2, true), 'ALIAS');
  assert.equal(valueToName(nouns, 2), 'N_DOOR');
  assert.equal(defineDisplayName(nouns, 0, true), 'none');
});
