import test from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion1_Late } from '../src/lib/core/version.js';
import { readVocab000, writeVocab000 } from '../src/lib/resources/vocab000.js';
import { encodeSaid } from '../src/lib/resources/said.js';
import { SciVersion } from '../src/lib/engine/sci-version.js';
import {
  Vocabulary, hasParser, vocab_dump_parse_tree, SAID_FULL_MATCH, SAID_NO_MATCH, SAID_PARTIAL_MATCH,
  VOCAB_MAGIC_NUMBER_GROUP, VOCAB_CLASS_NOUN, VOCAB_TREE_NODES, kVocabularySCI0, kVocabularySCI1,
  kParseTreeBranchNode, kParseTreeLeafNode,
} from '../src/lib/engine/parser/vocabulary.js';
import { buildGNF, parseGNF, createParseTreeNodes } from '../src/lib/engine/parser/grammar.js';
import { said, dumpSaidTree } from '../src/lib/engine/parser/said.js';
import { parserKernels } from '../src/lib/engine/kernel/parser.js';

// ---- a small engine state ----------------------------------------------------------------------

const SEL = { claimed: 10, syntaxFail: 11, wordFail: 12, parseLang: -1, elements: 13, number: 14 };
const GAME_OBJECT = 0x1000;
const PARSER_STRING = 0x2000;
const EVENT = 0x3000;
const INPUT = 0x4000;
const SPEC = 0x5000;

/** A resource manager over a Game, or over a Map of `number -> Uint8Array` vocab resources. */
function resManOf(source) {
  if (source instanceof Map) return { find: (type, number) => (type === ResourceType.Vocab ? source.get(number) ?? null : null) };
  return { find: (type, number) => source.get(type, number)?.data ?? null };
}

function makeState(source, { sciVersion = SciVersion.V0_LATE, gameId = 'sci-fanmade', vocabulary = true, sel = SEL } = {}) {
  const bytes = new Uint8Array(65536);
  const properties = new Map();
  const key = (obj, selector) => obj * 0x10000 + selector;
  const s = {
    sciVersion,
    gameId,
    sel: { ...sel },
    gameObject: GAME_OBJECT,
    parserStringAddr: PARSER_STRING,
    acc: 0,
    warnings: [],
    invocations: [],
    warn(message) { this.warnings.push(message); },
    resMan: resManOf(source),
    heap: {
      bytes,
      getString(addr) {
        let out = '';
        while (bytes[addr]) out += String.fromCharCode(bytes[addr++]);
        return out;
      },
      setString(addr, str) {
        for (let i = 0; i < str.length; i++) bytes[addr + i] = str.charCodeAt(i);
        bytes[addr + str.length] = 0;
      },
    },
    readSelector: (obj, selector) => properties.get(key(obj, selector)) ?? 0,
    writeSelector: (obj, selector, value) => { properties.set(key(obj, selector), value & 0xffff); },
    invoke: (obj, selector, args) => ({ obj, selector, args }),
    listValues: new Map(),
    lists: { values: (addr) => s.listValues.get(addr) ?? [] },
    scriptSynonyms: new Map(),
    getScriptSynonyms: (number) => s.scriptSynonyms.get(number) ?? null,
  };
  if (vocabulary) s.vocabulary = new Vocabulary(s);
  return s;
}

/** Runs a kernel function; a generator's `yield s.invoke(...)` is recorded and answered with `invokeResult`. */
function callKernel(s, name, args, invokeResult) {
  const result = parserKernels[name](s, args);
  if (!result || typeof result.next !== 'function') return result;
  let step = result.next();
  while (!step.done) {
    s.invocations.push(step.value);
    step = result.next(invokeResult);
  }
  return step.value;
}

const template = loadTemplateGame('sci0');

function templateState(options) {
  return makeState(template, options);
}

/** Compiles a said spec with the vocabulary's own word groups. */
function spec(voc, text) {
  const encoded = encodeSaid(text, (word) => voc.lookupWord(word)[0]?._group);
  assert.deepEqual(encoded.errors, [], `said spec '${text}'`);
  return encoded.bytes;
}

/** Tokenizes and parses a sentence as kParse does; returns false when either step fails. */
function parse(voc, sentence) {
  const { result, words } = voc.tokenizeString(sentence);
  voc.parserIsValid = false;
  if (!result || !words.length) return false;
  voc.synonymizeTokens(words);
  voc.replacePronouns(words);
  if (voc.parseGNF(words)) return false;
  voc.parserIsValid = true;
  voc.storePronounReference();
  return true;
}

const MATCH = { [SAID_FULL_MATCH]: 'full', [SAID_PARTIAL_MATCH]: 'partial', [SAID_NO_MATCH]: 'no' };

function saidResult(voc, text) {
  return MATCH[said(voc, spec(voc, text))];
}

const group = (voc, word) => voc.lookupWord(word)[0]._group;

// ---- loading -----------------------------------------------------------------------------------

test('hasParser: SCI0 to SCI1 EGA, and the multilingual LSL3 / SQ3', () => {
  assert.equal(hasParser({ sciVersion: SciVersion.V0_EARLY, gameId: 'kq4sci' }), true);
  assert.equal(hasParser({ sciVersion: SciVersion.V1_EGA_ONLY, gameId: 'qfg2' }), true);
  assert.equal(hasParser({ sciVersion: SciVersion.V1_EARLY, gameId: 'kq5' }), false);
  assert.equal(hasParser({ sciVersion: SciVersion.V1_1, gameId: 'qfg1vga' }), false);
  assert.equal(hasParser({ sciVersion: SciVersion.V1_MIDDLE, gameId: 'lsl3' }), true);
  assert.equal(hasParser({ sciVersion: SciVersion.V1_MIDDLE, gameId: 'sq3' }), true);
});

test('the template vocabulary loads: words, suffixes, branches, grammar', () => {
  const s = templateState();
  const voc = s.vocabulary;
  assert.deepEqual(s.warnings, []);
  assert.equal(voc._vocabVersion, kVocabularySCI0);

  // The same words as the editor's codec reads.
  const model = readVocab000(template.getData(ResourceType.Vocab, 0), template.version);
  assert.equal(voc._parserWords.size, 1390);
  assert.equal(voc._parserWords.size, new Set(model.words.map((w) => w.word)).size);
  for (const { word, group: g, classMask } of model.words) {
    assert.deepEqual(voc._parserWords.get(word), [{ _class: classMask, _group: g }], word);
  }

  assert.equal(voc._parserSuffixes.length, 47);
  assert.deepEqual(voc._parserSuffixes[0], {
    class_mask: 0x100, result_class: 0x100, alt_suffix_length: 1, word_suffix_length: 0, alt_suffix: 's', word_suffix: '',
  });
  assert.deepEqual(voc._parserSuffixes[2], {
    class_mask: 0x100, result_class: 0x100, alt_suffix_length: 3, word_suffix_length: 1, alt_suffix: 'ies', word_suffix: 'y',
  });

  // 59 records of 20 bytes, the last one an empty terminator.
  assert.equal(template.getData(ResourceType.Vocab, 900).length, 59 * 20);
  assert.equal(voc.getParserBranchesSize(), 58);
  assert.equal(voc.getParseTreeBranch(0).data.length, 10);
  assert.equal(voc.getParseTreeBranch(0).id, 0x13f);
  for (let i = 0; i < 58; i++) assert.equal(voc.getParseTreeBranch(i).data[9], 0);

  assert.equal(voc._parserRules.length, 356);
  assert.equal(voc.parserIsValid, false);
  assert.equal(voc.parser_event, 0);
  assert.equal(voc._parserNodes.length, VOCAB_TREE_NODES);
  assert.equal(voc._parserNodes[0].type, kParseTreeLeafNode);
  assert.deepEqual(voc._altInputs, []);
});

test('a game without a parser gets an empty vocabulary', () => {
  const s = templateState({ sciVersion: SciVersion.V1_1, gameId: 'qfg1vga' });
  assert.equal(s.vocabulary._parserWords.size, 0);
  assert.equal(s.vocabulary._parserRules, null);
  assert.deepEqual(s.vocabulary.tokenizeString('look'), { result: false, words: [], error: 'look' });
});

test('missing or broken vocabulary resources disable the parser without throwing', () => {
  let s = makeState(new Map());
  assert.equal(s.vocabulary._parserWords.size, 0);
  assert.equal(s.vocabulary._parserRules, null);
  assert.deepEqual(s.warnings, ['Could not find a main vocabulary']);
  assert.equal(s.vocabulary.parseGNF([[{ _class: 0x800, _group: 1 }]]), 1);

  s = makeState(new Map([[0, new Uint8Array(20)]]));
  assert.deepEqual(s.warnings, ['Invalid main vocabulary encountered: Much too small']);

  // Cut in the middle of a word: unusable, as in ScummVM.
  const words = template.getData(ResourceType.Vocab, 0);
  s = makeState(new Map([[0, words.slice(0, 26 * 2 + 2)]]));
  assert.deepEqual(s.warnings, ['SCI0: Vocabulary not usable, disabling']);
  assert.equal(s.vocabulary._parserRules, null);

  // Words but no grammar: everything tokenizes, nothing parses.
  s = makeState(new Map([[0, words]]));
  assert.equal(s.vocabulary._parserWords.size, 1390);
  assert.equal(s.vocabulary._parserSuffixes.length, 0);
  assert.equal(s.vocabulary._parserRules, null);
  assert.equal(parse(s.vocabulary, 'look'), false);

  // A truncated suffix list is used as far as it goes.
  const suffixes = template.getData(ResourceType.Vocab, 901);
  s = makeState(new Map([[0, words], [900, template.getData(ResourceType.Vocab, 900)], [901, suffixes.slice(0, 30)]]));
  assert.ok(s.vocabulary._parserSuffixes.length > 0 && s.vocabulary._parserSuffixes.length < 47);
  assert.equal(parse(s.vocabulary, 'look'), true);

  // An empty grammar.
  s = makeState(new Map([[0, words], [900, new Uint8Array(10)]]));
  assert.deepEqual(s.warnings, ['Parser tree data is empty']);
  assert.equal(s.vocabulary._parserRules, null);
});

/** The template's vocabulary in the SCI01+ layout: words 900 (NUL-terminated), branches 901, suffixes 902. */
function sci01Resources({ wordsAt = 900, extraWords = [] } = {}) {
  const model = readVocab000(template.getData(ResourceType.Vocab, 0), template.version);
  model.words = [...model.words, ...extraWords].sort((a, b) => (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
  const resources = new Map([[wordsAt, writeVocab000(model, sciVersion1_Late)]]);
  if (wordsAt === 900) {
    resources.set(901, template.getData(ResourceType.Vocab, 900));
    resources.set(902, template.getData(ResourceType.Vocab, 901));
  } else {
    resources.set(900, template.getData(ResourceType.Vocab, 900));
    resources.set(901, template.getData(ResourceType.Vocab, 901));
  }
  return resources;
}

test('the SCI01 word format (vocab.900) loads, with several readings per word', () => {
  // "open" a second time, as a noun of another group; "peek" as two verbs.
  const resources = sci01Resources({ extraWords: [
    { word: 'open', group: 0x123, classMask: 0x100 },
    { word: 'peek', group: 0x421, classMask: 0x800 },
    { word: 'peek', group: 0x40b, classMask: 0x800 },
  ] });
  const s = makeState(resources, { sciVersion: SciVersion.V01 });
  const voc = s.vocabulary;
  assert.deepEqual(s.warnings, []);
  assert.equal(voc._vocabVersion, kVocabularySCI1);
  assert.equal(voc._parserWords.size, 1391);
  assert.equal(voc._parserSuffixes.length, 47);
  assert.equal(voc._parserRules.length, 356);
  assert.deepEqual(voc.lookupWord('door'), [{ _class: 0x100, _group: 0x83e }]);
  assert.deepEqual(voc.lookupWord('open'), [{ _class: 0x800, _group: 0x40b }, { _class: 0x100, _group: 0x123 }]);

  // Both readings are in the token; the grammar picks what fits.
  assert.equal(parse(voc, 'open door'), true);
  assert.equal(saidResult(voc, 'open/door'), 'full');
  assert.equal(parse(voc, 'look at open'), true);
  assert.equal(MATCH[said(voc, Uint8Array.of(0x04, 0x21, 0xf2, 0x01, 0x23, 0xff))], 'full');

  // Two readings of the same class: the tree's leaf lists both groups, and either matches.
  assert.equal(parse(voc, 'peek at the door'), true);
  assert.match(voc.dumpParseTree(), /\(141 12f 421\/40b\)/);
  assert.equal(saidResult(voc, 'look/door'), 'full');
  assert.equal(saidResult(voc, 'open/door'), 'full');
  assert.equal(saidResult(voc, 'take/door'), 'no');
  assert.equal(saidResult(voc, '(take,open)<at/door'), 'full');

  // Before SCI01 a word has one reading: the last one listed.
  const old = makeState(resources, { sciVersion: SciVersion.V0_LATE });
  assert.deepEqual(old.vocabulary.lookupWord('open'), [{ _class: 0x100, _group: 0x123 }]);
});

test('an SCI01 vocabulary stored as vocab.000 is recognised ("in disguise")', () => {
  const s = makeState(sci01Resources({ wordsAt: 0 }), { sciVersion: SciVersion.V01 });
  assert.deepEqual(s.warnings, ['SCI0: Found SCI01 vocabulary in disguise']);
  assert.equal(s.vocabulary._vocabVersion, kVocabularySCI0);
  assert.equal(s.vocabulary._parserWords.size, 1390);
  assert.equal(s.vocabulary._parserRules.length, 356);
  assert.equal(parse(s.vocabulary, 'look at the door'), true);
});

test('an edited vocabulary resource is read again', () => {
  const resources = new Map([0, 900, 901].map((n) => [n, template.getData(ResourceType.Vocab, n)]));
  const s = makeState(resources, { vocabulary: false });
  let listener;
  s.resMan.onChange = (fn) => { listener = fn; };
  const voc = new Vocabulary(s);
  voc.addSynonym({ replaceant: 1, replacement: 2 });
  assert.deepEqual(voc.lookupWord('zork'), []);

  const model = readVocab000(resources.get(0), template.version);
  model.words.push({ word: 'zork', group: 0x321, classMask: 0x100 });
  resources.set(0, writeVocab000(model, template.version));
  listener({ type: ResourceType.View, number: 0 });
  assert.deepEqual(voc.lookupWord('zork'), []);
  listener({ type: ResourceType.Vocab, number: 0 });
  assert.deepEqual(voc.lookupWord('zork'), [{ _class: 0x100, _group: 0x321 }]);
  assert.equal(voc._synonyms.length, 1);
  assert.equal(voc._parserRules.length, 356);
});

// ---- words -------------------------------------------------------------------------------------

test('lookupWord: exact words, suffixes, dashes, numbers', () => {
  const voc = templateState().vocabulary;
  assert.deepEqual(voc.lookupWord('look'), [{ _class: 0x900, _group: 0x421 }]);
  assert.deepEqual(voc.lookupWord('door'), [{ _class: 0x100, _group: 0x83e }]);
  assert.deepEqual(voc.lookupWord('the'), [{ _class: 0x020, _group: 0x001 }]);

  // Suffixes: the word takes the class the suffix gives.
  assert.deepEqual(voc.lookupWord('doors'), [{ _class: 0x100, _group: 0x83e }]);
  assert.deepEqual(voc.lookupWord('boxes'), [{ _class: 0x100, _group: group(voc, 'box') }]);
  assert.deepEqual(voc.lookupWord('looking'), [{ _class: 0x940, _group: 0x421 }]);
  assert.deepEqual(voc.lookupWord('looked'), [{ _class: 0x140, _group: 0x421 }]);
  assert.deepEqual(voc.lookupWord('taking'), [{ _class: 0x940, _group: group(voc, 'take') }]); // -ing => -e
  assert.deepEqual(voc.lookupWord('getting'), [{ _class: 0x940, _group: group(voc, 'get') }]); // -tting => -t
  assert.deepEqual(voc.lookupWord('quickly'), voc.lookupWord('quickly'));
  // A suffix applies only to words of its class: "the" is an article, not a noun.
  assert.deepEqual(voc.lookupWord('thes'), []);
  assert.deepEqual(voc.lookupWord('ats'), []);

  // Dashes are dropped before the dictionary lookup.
  assert.deepEqual(voc.lookupWord('do-or'), [{ _class: 0x100, _group: 0x83e }]);

  // Unknown.
  assert.deepEqual(voc.lookupWord('xyzzy'), []);
  assert.deepEqual(voc.lookupWord('ladder'), []);

  // Numbers the vocabulary does not list are nouns of the magic number group (not in SCI0 early).
  assert.deepEqual(voc.lookupWord('99999'), [{ _class: VOCAB_CLASS_NOUN << 4, _group: VOCAB_MAGIC_NUMBER_GROUP }]);
  assert.deepEqual(voc.lookupWord('12'), [{ _class: 0x100, _group: 0xfac }]); // listed
  assert.deepEqual(voc.lookupWord('99x'), []);
  assert.deepEqual(templateState({ sciVersion: SciVersion.V0_EARLY }).vocabulary.lookupWord('99999'), []);

  // The result is a copy: changing it (synonyms, pronouns) leaves the dictionary alone.
  voc.lookupWord('door')[0]._group = 0;
  assert.deepEqual(voc.lookupWord('door'), [{ _class: 0x100, _group: 0x83e }]);

  assert.equal(voc.getAnyWordFromGroup(0x83e), 'door');
  assert.equal(voc.getAnyWordFromGroup(0xffd), '{number}');
  assert.equal(voc.getAnyWordFromGroup(0xffe), '{nothing}');
  assert.equal(voc.getAnyWordFromGroup(0xabc), '{invalid}');
});

test('tokenizeString: words, case, punctuation, unknown words', () => {
  const voc = templateState().vocabulary;
  assert.deepEqual(voc.tokenizeString('look'), { result: true, words: [[{ _class: 0x900, _group: 0x421 }]], error: null });
  assert.deepEqual(voc.tokenizeString('Look at THE doors').words.map((w) => w[0]._group), [0x421, 0x0ca, 0x001, 0x83e]);
  // Only spaces separate words; other punctuation is skipped, even inside a word.
  assert.deepEqual(voc.tokenizeString('  look,   at the "door"!  ').words.map((w) => w[0]._group), [0x421, 0x0ca, 0x001, 0x83e]);
  assert.deepEqual(voc.tokenizeString("lo'ok").words.map((w) => w[0]._group), [0x421]);
  // A dash may be inside a word but cannot start one.
  assert.deepEqual(voc.tokenizeString('-look do-or').words.map((w) => w[0]._group), [0x421, 0x83e]);

  // The first unknown word stops the sentence and is reported, lower-cased.
  assert.deepEqual(voc.tokenizeString('look at the Xyzzy door'), { result: false, words: [], error: 'xyzzy' });
  assert.deepEqual(voc.tokenizeString('frobnicate'), { result: false, words: [], error: 'frobnicate' });
  // Characters above 0x7f are word characters; accented capitals are lower-cased the code page 437 way.
  assert.deepEqual(voc.tokenizeString('\x8eb'), { result: false, words: [], error: '\x84b' });

  // Nothing useful: success, no words.
  assert.deepEqual(voc.tokenizeString(''), { result: true, words: [], error: null });
  assert.deepEqual(voc.tokenizeString(' ?! '), { result: true, words: [], error: null });
});

// ---- grammar -----------------------------------------------------------------------------------

test('buildGNF: the grammar in Greibach normal form', () => {
  const voc = templateState().vocabulary;
  const rules = voc._parserRules;
  assert.equal(rules.length, 356);
  // Every rule can start a match: its first special is a terminal (a word class or word group).
  for (const { terminal, rule } of rules) {
    assert.notEqual(terminal, 0);
    assert.equal(rule._data[rule._firstSpecial], terminal);
    assert.ok(rule._numSpecials >= 1);
  }
  // The start symbol has rules.
  const start = voc.getParseTreeBranch(0).data[1];
  assert.ok(rules.some(({ rule }) => rule._id === start));

  // The verbose build reports instead of returning rules.
  const lines = [];
  assert.equal(voc.buildGNF((text) => lines.push(text)), null);
  assert.deepEqual(lines.slice(0, 6), [
    'Starting with 46 rules\n',
    'After iteration #1: 35 new term rules\n',
    'After iteration #2: 289 new term rules\n',
    'After iteration #3: 21 new term rules\n',
    'After iteration #4: 0 new term rules\n',
    '\nGNF rules:\n',
  ]);
  const dump = voc.dumpGNF();
  assert.match(dump, /^R000: \[137\] -> _C\(0400\)_ \[1 specials\]$/m);
  assert.match(dump, /^356 rules total\.$/m);

  // The functions of grammar.js work on plain data.
  assert.equal(buildGNF(voc._parserBranches).length, 356);
  assert.equal(buildGNF([]).length, 0);
  // A branch with a type below the grammar's node numbers is invalid.
  assert.equal(buildGNF([voc._parserBranches[0], { id: 0x12f, data: [0x100, 0x12f, 0, 0, 0, 0, 0, 0, 0, 0] }]), null);
});

test('buildGNF refuses a left-recursive grammar instead of looping forever', () => {
  // [200] -> [200] C(0100), with one terminal rule [200] -> C(0100): every round makes a longer rule.
  const branches = [
    { id: 0x13f, data: [0x141, 0x200, 0, 0, 0, 0, 0, 0, 0, 0] },
    { id: 0x200, data: [0x141, 0x200, 0x146, 0x100, 0, 0, 0, 0, 0, 0] },
    { id: 0x200, data: [0x146, 0x100, 0, 0, 0, 0, 0, 0, 0, 0] },
  ];
  assert.throws(() => buildGNF(branches), /left-recursive/);
});

test('parseGNF: sentences become parse trees', () => {
  const voc = templateState().vocabulary;

  assert.equal(parse(voc, 'look'), true);
  assert.equal(voc.dumpParseTree(), [
    '(setq parse-tree ',
    "'(141 13f ",
    '    (141 13b ',
    '        (141 12f 421)',
    '         )',
    '     ))',
    '',
  ].join('\n'));
  assert.equal(voc._parserNodes[0].type, kParseTreeBranchNode);
  assert.equal(voc._parserNodes[0].left, voc._parserNodes[1]);
  assert.equal(voc._parserNodes[1].value, 0x141);

  assert.equal(parse(voc, 'look at the door'), true);
  assert.equal(voc.dumpParseTree(), [
    '(setq parse-tree ',
    "'(141 13f ",
    '    (141 13b ',
    '        (141 12f 421)',
    '         ',
    '        (144 133 ca)',
    '         )',
    '     ',
    '    (142 13d ',
    '        (145 131 1)',
    '         ',
    '        (141 139 ',
    '            (141 130 83e)',
    '             )',
    '         )',
    '     ))',
    '',
  ].join('\n'));

  assert.equal(parse(voc, 'open door with key'), true);
  assert.equal(voc.dumpParseTree(), [
    '(setq parse-tree ',
    "'(141 13f ",
    '    (141 13b ',
    '        (141 12f 40b)',
    '         )',
    '     ',
    '    (142 13d ',
    '        (141 139 ',
    '            (141 130 83e)',
    '             )',
    '         )',
    '     ',
    '    (143 13e ',
    '        (144 138 98)',
    '         ',
    '        (141 13d ',
    '            (141 139 ',
    '                (141 130 7e7)',
    '                 )',
    '             )',
    '         )',
    '     ))',
    '',
  ].join('\n'));

  for (const sentence of ['take the green key', 'look around', 'take 12 keys', 'look at it', 'give the key to the man', 'climb up']) {
    assert.equal(parse(voc, sentence), true, sentence);
  }
  // Known words in an order the grammar does not have.
  for (const sentence of ['door look the', 'the', 'at with', 'the the door', 'at at']) {
    const { result, words } = voc.tokenizeString(sentence);
    assert.equal(result, true, sentence);
    assert.equal(voc.parseGNF(words), 1, sentence);
  }
  // Verbose parsing reports its progress.
  const lines = [];
  assert.equal(voc.parseGNF(voc.tokenizeString('look at the door').words, (text) => lines.push(text)), 0);
  assert.equal(lines[0], 'Adding word 0...\n');
  assert.ok(lines.some((line) => line.startsWith("All results (excluding the surrounding '(141 13f' and ')'):")));

  // A sentence too long for the node array fails as a syntax error and leaves no half-written tree in use.
  const nodes = createParseTreeNodes(20);
  assert.equal(parseGNF(nodes, voc.tokenizeString('look at the door').words, voc._parserBranches, voc._parserRules), 1);
  assert.equal(nodes[0].type, kParseTreeLeafNode);
  assert.equal(parseGNF(nodes, voc.tokenizeString('look').words, voc._parserBranches, voc._parserRules), 0);
  assert.equal(vocab_dump_parse_tree('small', nodes), "(setq small \n'(141 13f \n    (141 13b \n        (141 12f 421)\n         )\n     ))\n");
});

test('the debug dumps return text', () => {
  const voc = templateState().vocabulary;
  assert.match(voc.printSuffixes(), /^ {3}0: \(100\) - {12} {2}=> {2}- {11}s \(100\)\n/);
  assert.equal(voc.printSuffixes().split('\n').length, 48);
  assert.match(voc.printParserWords(), /\d+: 100 \[83e\] {17}door \|/);
  assert.equal(voc.printParserNodes(2), ' Node 000: Leaf: 0000\n Node 001: Branch: ->nil, ->nil\n');
  parse(voc, 'look');
  assert.equal(voc.printParserNodes(3), ' Node 000: Branch: ->001, ->002\n Node 001: Leaf: 0141\n Node 002: Branch: ->003, ->004\n');
  assert.equal(voc.debugDecipherSaidBlock(spec(voc, 'look<at/door[/key,!*]>')), 'display{421} < at{0ca} / door{83e} [ / key{7e7}, {nothing}{ffe} ] >');
  const padded = new Uint8Array([9, 9, ...spec(voc, 'open/door')]);
  assert.equal(voc.debugDecipherSaidBlock(padded, 2), 'open{40b} / door{83e}');

  // The debugger can write a tree by hand.
  assert.equal(voc.setParseNodes(['(', '0x141', '(', '0x13f', '0x421', ')', ')']), "(setq parse-tree \n'(141 13f 421))\n");
  assert.equal(voc.setParseNodes(['(', '1']), 'Unbalanced parentheses\n');
  assert.equal(voc.setParseNodes(['(', ')', '2', ')']), 'Syntax error at token 2\n');
  assert.equal(vocab_dump_parse_tree('x', templateState().vocabulary._parserNodes), "(setq x \n'(vocab_dump_parse_tree: Error: consp is nil\n))\n");
});

// ---- said --------------------------------------------------------------------------------------

test('said: nothing matches before a sentence was parsed', () => {
  const voc = templateState().vocabulary;
  assert.equal(said(voc, spec(voc, 'look')), SAID_NO_MATCH);
  parse(voc, 'look');
  assert.equal(said(voc, spec(voc, 'look')), SAID_FULL_MATCH);
  voc.reset();
  assert.equal(said(voc, spec(voc, 'look')), SAID_NO_MATCH);
});

const saidCases = {
  look: {
    'look': 'full',
    'open': 'no',
    'look,open': 'full', // , alternatives
    'open,look': 'full',
    'open,take': 'no',
    '(look,open)': 'full', // ( ) grouping
    'look/door': 'no', // / the second part of the sentence
    'look[/door]': 'full', // [ ] optional
    'look/!*': 'no',
    'look[/!*]': 'full', // "look" and nothing else
    'look<around': 'no', // < modifier
    'look[<around]': 'full',
    'look>': 'partial', // > more to match: the event is not claimed
    '/door': 'no',
    '*': 'full', // any word
    '!*': 'no',
    'look[/*]': 'full',
  },
  'look at the door': {
    'look': 'full',
    'look/door': 'full',
    'look/key': 'no',
    'look<at/door': 'full',
    'look<in/door': 'no',
    'look[<at]/door': 'full',
    'look<(at,in)/door': 'full',
    'look<(in,on)/door': 'no',
    '(look<at)/door': 'full',
    'look/door,key': 'full',
    'look/key,door': 'full',
    'look/(door,key)': 'full',
    'look/(key,chest)': 'no',
    'open,look/door': 'full',
    'open,take/door': 'no',
    'look>': 'partial',
    'open>': 'no',
    'look/door>': 'partial',
    'look<at>': 'partial',
    '/door': 'full',
    '/key': 'no',
    '*/door': 'full',
    'look/*': 'full',
    'look[/door]': 'full',
    'look[/key]': 'no',
    'look[/!*]': 'no',
    '[look]/door': 'full',
    'look/[door]': 'full',
    'look/door/key': 'no',
    'look/door[/key]': 'full',
  },
  'open door with key': {
    'open/door/key': 'full',
    'open/door': 'full',
    'open/door/key<with': 'full',
    'open/door<with/key': 'no',
    'open/door[/key]': 'full',
    'open/door[/!*]': 'no',
    'open/door/door': 'no',
    'open/key/door': 'no',
    'open//key': 'full',
    'open/*/key': 'full',
    'open[/door]/key': 'full',
    'open>': 'partial',
    'open/door>': 'partial',
    'open/door/key>': 'partial',
  },
  'take the green key': {
    'take/key': 'full',
    'take/key<green': 'full',
    'take/key<red': 'no',
    'take/key[<green]': 'full',
    'take/key[<red]': 'no',
    'take/key<(green,red)': 'full',
    'take/key[<!*]': 'no',
    'take/door<green': 'no',
  },
  'look around': {
    'look': 'full',
    'look<around': 'full',
    'look[<around]': 'full',
    'look<at': 'no',
    'look[<around][/door]': 'full',
  },
};

for (const [sentence, cases] of Object.entries(saidCases)) {
  test(`said: "${sentence}" against specs`, () => {
    const s = templateState();
    const voc = s.vocabulary;
    assert.equal(parse(voc, sentence), true);
    for (const [text, expected] of Object.entries(cases)) {
      assert.equal(saidResult(voc, text), expected, `'${text}'`);
    }
    assert.deepEqual(s.warnings, []);
  });
}

test('said: # and & are not part of the spec grammar', () => {
  const s = templateState();
  const voc = s.vocabulary;
  parse(voc, 'look at the door');
  for (const text of ['look#door', 'look#', 'look&door', 'look&open', '#', '&look']) {
    s.warnings.length = 0;
    assert.equal(saidResult(voc, text), 'no', text);
    assert.deepEqual(s.warnings, ['Error while parsing SAID spec'], text);
  }
});

test('said: malformed specs do not match', () => {
  const s = templateState();
  const voc = s.vocabulary;
  parse(voc, 'look at the door');
  for (const text of ['look/door)', '(look', 'look[/door', ']', 'look,', 'look<']) {
    s.warnings.length = 0;
    assert.equal(saidResult(voc, text), 'no', text);
    assert.deepEqual(s.warnings, ['Error while parsing SAID spec'], text);
  }
  // No terminator within the data, or within 128 tokens.
  s.warnings.length = 0;
  assert.equal(said(voc, Uint8Array.of(0x04, 0x21)), SAID_NO_MATCH);
  assert.equal(said(voc, new Uint8Array(600).fill(0xf0)), SAID_NO_MATCH);
  assert.deepEqual(s.warnings, ['SAID spec is too long', 'SAID spec is too long']);
  // A spec deeper than the said tree has nodes.
  s.warnings.length = 0;
  const deep = [...new Array(120).fill(0xf3), 0x04, 0x21, ...new Array(120).fill(0xf4), 0xff];
  assert.equal(said(voc, Uint8Array.from(deep.slice(0, 127).concat(0xff))), SAID_NO_MATCH);
  assert.deepEqual(s.warnings, ['Error while parsing SAID spec']);
  // The next spec starts from scratch.
  assert.equal(saidResult(voc, 'look/door'), 'full');
});

test('said: the spec may start anywhere in a buffer; its tree can be dumped', () => {
  const voc = templateState().vocabulary;
  parse(voc, 'look at the door');
  const buffer = new Uint8Array(64).fill(0xf9);
  buffer.set(spec(voc, 'look/door'), 20);
  assert.equal(said(voc, buffer, false, 20), SAID_FULL_MATCH);
  assert.equal(said(voc, buffer, false, 0), SAID_NO_MATCH);

  const expected = [
    '(setq Said-tree ',
    "'(141 13f ",
    '    (141 149 ',
    '        (141 14f ',
    '            (141 153 421)',
    '             )',
    '         )',
    '     ',
    '    (142 14a ',
    '        (141 14f ',
    '            (141 153 83e)',
    '             )',
    '         )',
    '     ))',
    '',
  ].join('\n');
  assert.equal(dumpSaidTree(buffer, 20), expected);
  assert.equal(dumpSaidTree(spec(voc, 'look#')), null);
  let dumped = '';
  said(voc, buffer, (text) => { dumped += text; }, 20);
  assert.equal(dumped, expected);
});

// ---- synonyms and pronouns ---------------------------------------------------------------------

test('synonyms replace word groups in the tokens', () => {
  const voc = templateState().vocabulary;
  assert.equal(parse(voc, 'open chest'), true);
  assert.equal(saidResult(voc, 'open/door'), 'no');

  voc.addSynonym({ replaceant: group(voc, 'chest'), replacement: group(voc, 'door') });
  const { words } = voc.tokenizeString('open chest');
  voc.synonymizeTokens(words);
  assert.deepEqual(words.map((w) => w[0]._group), [0x40b, 0x83e]);
  assert.equal(parse(voc, 'open chest'), true);
  assert.equal(saidResult(voc, 'open/door'), 'full');
  assert.equal(saidResult(voc, 'open/chest'), 'no');
  assert.equal(parse(voc, 'open door'), true);
  assert.equal(saidResult(voc, 'open/door'), 'full');

  // Synonyms apply in list order, so they can chain.
  voc.addSynonym({ replaceant: group(voc, 'door'), replacement: group(voc, 'window') });
  assert.equal(parse(voc, 'open chest'), true);
  assert.equal(saidResult(voc, 'open/window'), 'full');

  voc.clearSynonyms();
  assert.equal(parse(voc, 'open chest'), true);
  assert.equal(saidResult(voc, 'open/chest'), 'full');
  assert.equal(saidResult(voc, 'open/door'), 'no');
});

test('pronouns stand for the object of the last sentence', () => {
  const voc = templateState().vocabulary;
  // Before anything was said, "it" is just a pronoun, and the grammar has no place for one.
  assert.equal(parse(voc, 'open it'), false);

  assert.equal(parse(voc, 'look at the door'), true);
  assert.equal(voc._pronounReference, 0x83e);
  assert.equal(parse(voc, 'open it'), true);
  assert.equal(saidResult(voc, 'open/door'), 'full');
  assert.equal(parse(voc, 'take the green key'), true);
  assert.equal(parse(voc, 'look at it'), true);
  assert.equal(saidResult(voc, 'look/key'), 'full');
  // A sentence without an object keeps the reference.
  assert.equal(parse(voc, 'look'), true);
  assert.equal(voc._pronounReference, 0x7e7);
});

// ---- kernel functions --------------------------------------------------------------------------

function typed(s, sentence) {
  s.heap.setString(INPUT, sentence);
  s.invocations.length = 0;
  return callKernel(s, 'Parse', [INPUT, EVENT], 0x77);
}

function kSaid(s, text) {
  s.heap.bytes.set(spec(s.vocabulary, text), SPEC);
  return callKernel(s, 'Said', [SPEC]);
}

test('kParse / kSaid: a sentence is parsed, matched and claimed', () => {
  const s = templateState();
  s.writeSelector(EVENT, SEL.claimed, 1);
  assert.equal(typed(s, 'Look at the door'), 1);
  assert.deepEqual(s.invocations, []);
  assert.equal(s.readSelector(EVENT, SEL.claimed), 0);
  assert.equal(s.vocabulary.parserIsValid, true);
  assert.equal(s.vocabulary.parser_event, EVENT);

  assert.equal(kSaid(s, 'open/door'), 0);
  assert.equal(s.readSelector(EVENT, SEL.claimed), 0);
  // A partial match ('>') answers 1 without claiming the event...
  assert.equal(kSaid(s, 'look>'), 1);
  assert.equal(s.readSelector(EVENT, SEL.claimed), 0);
  // ...so that a later spec can take it.
  assert.equal(kSaid(s, '/door'), 1);
  assert.equal(s.readSelector(EVENT, SEL.claimed), 1);
  // A claimed event matches nothing more.
  assert.equal(kSaid(s, 'look/door'), 0);
  assert.equal(kSaid(s, 'look>'), 0);

  // A null spec, and no parsed event (kGetEvent clears it).
  s.writeSelector(EVENT, SEL.claimed, 0);
  assert.equal(callKernel(s, 'Said', [0]), 0);
  assert.equal(kSaid(s, 'look/door'), 1);
  s.writeSelector(EVENT, SEL.claimed, 0);
  s.vocabulary.parser_event = 0;
  assert.equal(kSaid(s, 'look/door'), 0);
});

test('kParse: an unknown word calls wordFail with the word', () => {
  const s = templateState();
  assert.equal(typed(s, 'look at the Frobozz'), 1);
  assert.deepEqual(s.invocations, [{ obj: GAME_OBJECT, selector: SEL.wordFail, args: [PARSER_STRING, INPUT] }]);
  assert.equal(s.heap.getString(PARSER_STRING), 'frobozz');
  assert.equal(s.readSelector(EVENT, SEL.claimed), 1);
  assert.equal(s.vocabulary.parserIsValid, false);
  assert.equal(kSaid(s, 'look'), 0);
});

test('kParse: a sentence the grammar does not know calls syntaxFail', () => {
  const s = templateState();
  assert.equal(typed(s, 'look'), 1);
  // What syntaxFail leaves in the accumulator is what Parse returns.
  assert.equal(typed(s, 'door look the'), 0x77);
  assert.deepEqual(s.invocations, [{ obj: GAME_OBJECT, selector: SEL.syntaxFail, args: [PARSER_STRING, INPUT] }]);
  assert.equal(s.readSelector(EVENT, SEL.claimed), 1);
  assert.equal(s.vocabulary.parserIsValid, false);
  s.writeSelector(EVENT, SEL.claimed, 0);
  assert.equal(kSaid(s, 'look'), 0);

  // An engine whose invoke answers nothing leaves the 1 kParse had set.
  s.heap.setString(INPUT, 'the');
  assert.equal(callKernel(s, 'Parse', [INPUT, EVENT], undefined), 1);
});

test('kParse: an empty line answers 0 and claims the event', () => {
  const s = templateState();
  assert.equal(typed(s, ''), 0);
  assert.equal(typed(s, '  ... '), 0);
  assert.deepEqual(s.invocations, []);
  assert.equal(s.readSelector(EVENT, SEL.claimed), 1);
  assert.equal(s.vocabulary.parserIsValid, false);
});

test('kParse: pronouns and synonyms take part', () => {
  const s = templateState();
  const voc = s.vocabulary;
  assert.equal(typed(s, 'look at the chest'), 1);
  assert.equal(typed(s, 'open it'), 1);
  assert.equal(kSaid(s, 'open/chest'), 1);

  voc.addSynonym({ replaceant: group(voc, 'chest'), replacement: group(voc, 'door') });
  assert.equal(typed(s, 'open chest'), 1);
  assert.equal(kSaid(s, 'open/door'), 1);
});

test('kSetSynonyms: the synonyms of the scripts of a list of objects', () => {
  const s = templateState();
  const voc = s.vocabulary;
  const COLLECTION = 0x6000;
  const LIST = 0x6100;
  const [roomObj, regionObj, plainObj] = [0x6200, 0x6300, 0x6400];
  s.writeSelector(COLLECTION, SEL.elements, LIST);
  s.listValues.set(LIST, [roomObj, plainObj, regionObj]);
  s.writeSelector(roomObj, SEL.number, 10);
  s.writeSelector(plainObj, SEL.number, 11); // a script without synonyms
  s.writeSelector(regionObj, SEL.number, 301);
  const le = (...values) => Uint8Array.from(values.flatMap((v) => [v & 0xff, v >> 8]));
  s.scriptSynonyms.set(10, le(group(voc, 'chest'), group(voc, 'door')));
  // The trailing bytes of a block that is not a multiple of 4 are ignored.
  s.scriptSynonyms.set(301, Uint8Array.of(...le(group(voc, 'man'), group(voc, 'key'), 0x123, 0x456), 0, 0));

  voc.addSynonym({ replaceant: 1, replacement: 2 });
  s.acc = 0x55;
  assert.equal(callKernel(s, 'SetSynonyms', [COLLECTION]), undefined);
  assert.deepEqual(voc._synonyms, [
    { replaceant: group(voc, 'chest'), replacement: group(voc, 'door') },
    { replaceant: group(voc, 'man'), replacement: group(voc, 'key') },
    { replaceant: 0x123, replacement: 0x456 },
  ]);

  assert.equal(typed(s, 'open chest'), 1);
  assert.equal(kSaid(s, 'open/door'), 1);
  assert.equal(typed(s, 'take man'), 1);
  assert.equal(kSaid(s, 'take/key'), 1);

  // An empty list clears them.
  s.listValues.set(LIST, []);
  callKernel(s, 'SetSynonyms', [COLLECTION]);
  assert.deepEqual(voc._synonyms, []);
});

test('the kernel functions without a vocabulary', () => {
  const s = templateState({ sciVersion: SciVersion.V1_1, gameId: 'qfg1vga', vocabulary: false });
  s.heap.setString(INPUT, 'look');
  assert.equal(callKernel(s, 'Parse', [INPUT, EVENT]), 0);
  assert.equal(callKernel(s, 'Said', [SPEC]), 0);
  assert.equal(callKernel(s, 'SetSynonyms', [0x6000]), undefined);
  assert.deepEqual(s.invocations, []);
});

// ---- save / restore ----------------------------------------------------------------------------

test('saveState / loadState keep the synonyms and the parsed sentence', () => {
  const s = templateState();
  const voc = s.vocabulary;
  voc.addSynonym({ replaceant: group(voc, 'chest'), replacement: group(voc, 'door') });
  assert.equal(typed(s, 'open the green chest'), 1);
  const state = structuredClone(voc.saveState());
  const tree = voc.dumpParseTree();

  const other = templateState().vocabulary;
  other.loadState(state);
  assert.deepEqual(other._synonyms, voc._synonyms);
  assert.equal(other.parserIsValid, true);
  assert.equal(other.parser_event, EVENT);
  assert.equal(other._pronounReference, voc._pronounReference);
  assert.equal(other.dumpParseTree(), tree);
  assert.equal(saidResult(other, 'open/door<green'), 'full');
  assert.equal(parse(other, 'look at it'), true);
  assert.equal(saidResult(other, 'look/door'), 'full');

  // Restoring over a later state, in place.
  assert.equal(typed(s, 'look'), 1);
  voc.clearSynonyms();
  voc.loadState(state);
  assert.equal(voc.dumpParseTree(), tree);
  assert.equal(voc._synonyms.length, 1);

  // The state of a fresh vocabulary; and ScummVM's content (synonyms only).
  const fresh = templateState().vocabulary;
  voc.loadState(structuredClone(fresh.saveState()));
  assert.equal(voc.parserIsValid, false);
  assert.deepEqual(voc._synonyms, []);
  assert.equal(voc.dumpParseTree(), fresh.dumpParseTree());
  voc.loadState({ synonyms: [{ replaceant: 3, replacement: 4 }] });
  assert.deepEqual(voc._synonyms, [{ replaceant: 3, replacement: 4 }]);
  assert.equal(voc.parserIsValid, false);
});

// ---- multilingual games ------------------------------------------------------------------------

/** Vocabulary resources of a two-language game: the template's as language 1, a tiny second one at +10. */
function bilingualResources() {
  const resources = sci01Resources();
  const model = { words: [
    { word: 'porte', group: 0x83e, classMask: 0x100 },
    { word: 'regarde', group: 0x421, classMask: 0x800 },
  ] };
  resources.set(910, writeVocab000(model, sciVersion1_Late));
  resources.set(911, resources.get(901));
  resources.set(912, resources.get(902));
  // Alternative inputs: pairs of NUL-terminated strings, ended by an empty one.
  const alt = [];
  for (const [input, replacement] of [['a:', '\x84'], ['ss', '\xe1'], ['e', 'E'], ['e\'', '\x82']]) {
    for (const text of [input, replacement]) alt.push(...[...text].map((ch) => ch.charCodeAt(0)), 0);
  }
  alt.push(0);
  resources.set(913, Uint8Array.from(alt));
  return resources;
}

test('checkVocabularySwitch: parseLang selects the second vocabulary', () => {
  const s = makeState(bilingualResources(), { sciVersion: SciVersion.V01, sel: { ...SEL, parseLang: 20 } });
  s.writeSelector(GAME_OBJECT, 20, 1);
  const voc = s.vocabulary;
  voc.addSynonym({ replaceant: 1, replacement: 2 });
  assert.equal(typed(s, 'look at the door'), 1);
  assert.equal(voc._parserWords.size, 1390);
  assert.equal(voc._synonyms.length, 1);

  // French: kParse notices the change and loads the other vocabulary (ScummVM makes a new Vocabulary).
  s.writeSelector(GAME_OBJECT, 20, 33);
  assert.equal(typed(s, 'regarde porte'), 1);
  assert.equal(s.vocabulary, voc);
  assert.equal(voc._foreign, true);
  assert.equal(voc._parserWords.size, 2);
  assert.deepEqual(voc._synonyms, []);
  assert.equal(kSaid(s, 'regarde/porte'), 1);
  assert.equal(typed(s, 'look'), 1); // wordFail
  assert.equal(s.heap.getString(PARSER_STRING), 'look');

  // A saved state remembers the language.
  const state = structuredClone(voc.saveState());
  s.writeSelector(GAME_OBJECT, 20, 1);
  assert.equal(typed(s, 'look at the door'), 1);
  assert.equal(voc._foreign, false);
  voc.loadState(state);
  assert.equal(voc._foreign, true);
  assert.equal(voc._parserWords.size, 2);
});

test('checkAltInput: alternative inputs of multilingual games', () => {
  const s = makeState(bilingualResources(), { sciVersion: SciVersion.V01, sel: { ...SEL, parseLang: 20 } });
  const voc = s.vocabulary;
  assert.equal(voc._altInputs.length, 256);
  assert.equal(voc._altInputs['a'.charCodeAt(0)].length, 1);
  // Later entries come first; "e" is a prefix of the entry after it.
  assert.deepEqual(voc._altInputs['e'.charCodeAt(0)].map((t) => [t._input, t._prefix]), [["e'", false], ['e', true]]);

  // Not in the first language.
  s.writeSelector(GAME_OBJECT, 20, 1);
  assert.deepEqual(voc.checkAltInput('ba:r', 4), { changed: false, text: 'ba:r', cursorPos: 4 });

  s.writeSelector(GAME_OBJECT, 20, 49);
  // The cursor after the replaced text moves with it.
  assert.deepEqual(voc.checkAltInput('ba:r', 4), { changed: true, text: 'b\x84r', cursorPos: 3 });
  // The cursor inside the replaced text goes to its end.
  assert.deepEqual(voc.checkAltInput('ba:r', 3), { changed: true, text: 'b\x84r', cursorPos: 2 });
  assert.deepEqual(voc.checkAltInput('ba:r', 1), { changed: true, text: 'b\x84r', cursorPos: 1 });
  // Several replacements in one go.
  assert.deepEqual(voc.checkAltInput('a:ss', 0), { changed: true, text: '\x84\xe1', cursorPos: 0 });
  // A prefix of a longer input waits while the cursor is right behind it: the user may still type the rest.
  assert.deepEqual(voc.checkAltInput('be', 2), { changed: false, text: 'be', cursorPos: 2 });
  assert.deepEqual(voc.checkAltInput("be'", 3), { changed: true, text: 'b\x82', cursorPos: 2 });
  assert.deepEqual(voc.checkAltInput('bex', 3), { changed: true, text: 'bEx', cursorPos: 3 });
  assert.deepEqual(voc.checkAltInput('xyz', 1), { changed: false, text: 'xyz', cursorPos: 1 });

  // A game without the resource, or without the selector.
  assert.deepEqual(templateState().vocabulary.checkAltInput('a:', 2), { changed: false, text: 'a:', cursorPos: 2 });
  const noSelector = makeState(bilingualResources(), { sciVersion: SciVersion.V01 });
  assert.deepEqual(noSelector.vocabulary.checkAltInput('a:', 2), { changed: false, text: 'a:', cursorPos: 2 });
});

// ---- real games (opt-in) -----------------------------------------------------------------------

const extraFolders = listExtraGameFolders();

function extraGameState(folder) {
  const game = new Game(readFolder(folder));
  const sci0 = !!game.get(ResourceType.Vocab, 0);
  if (!sci0 && !game.get(ResourceType.Vocab, 900)) return null;
  // The parser only needs to know whether words can have several readings (SCI01 and later).
  return makeState(game, { sciVersion: sci0 ? SciVersion.V0_LATE : SciVersion.V01 });
}

test('extra games: every vocabulary loads and typical sentences parse', { skip: !extraFolders.length }, (t) => {
  let count = 0;
  for (const folder of extraFolders) {
    const name = basename(folder);
    const s = extraGameState(folder);
    // Games without a parser may still ship a stub vocabulary: no grammar, nothing to check.
    if (!s || !s.vocabulary._parserRules) continue;
    const voc = s.vocabulary;
    count++;
    assert.deepEqual(s.warnings, [], name);
    assert.ok(voc._parserWords.size > 100, `${name}: words`);
    assert.ok(voc._parserSuffixes.length > 10, `${name}: suffixes`);
    assert.ok(voc._parserBranches.length > 10, `${name}: branches`);
    assert.ok(voc._parserRules.length > 50, `${name}: rules`);

    assert.equal(parse(voc, 'look'), true, `${name}: look`);
    assert.equal(saidResult(voc, 'look'), 'full', name);
    assert.equal(saidResult(voc, 'look>'), 'partial', name);
    assert.equal(saidResult(voc, 'look[/!*]'), 'full', name);

    let parsed = 0;
    for (const sentence of ['look around', 'look at the door', 'open door', 'open the door', 'take key', 'get the key',
      'open door with key', 'look at it', 'talk to the man', 'look in the box', 'give key to man']) {
      // Not every game knows every word; a sentence of known words must parse.
      if (!voc.tokenizeString(sentence).result) continue;
      assert.equal(parse(voc, sentence), true, `${name}: ${sentence}`);
      parsed++;
    }
    assert.ok(parsed >= 4, `${name}: only ${parsed} of the typical sentences use known words`);

    if (voc.tokenizeString('look at the door').result) {
      parse(voc, 'look at the door');
      assert.equal(saidResult(voc, 'look/door'), 'full', name);
      assert.equal(saidResult(voc, 'look[/!*]'), 'no', name);
      assert.equal(saidResult(voc, '/door>'), 'partial', name);
    }
    assert.equal(parse(voc, 'door look the'), false, name);
  }
  if (!count) t.skip('no parser games among the extra games');
});

// The test expressions of ScummVM's said.cpp, written for the vocabulary of Codename: ICEMAN.
const icemanCases = [
  ['green board', '[!*] / 8af < 1f6', true],
  ['get green board', '[!*] / 8af < 1f6', false],
  ['green board', '[!*] / 8af [< 1f6 ]', true],
  ['climb up', '19b , 426 [< 142 ] [/ 81e ]', true],
  ['climb up ladder', '19b , 426 [< 142 ] [/ 81e ]', true],
  ['climb down', '19b , 426 [< 142 ] [/ 81e ]', false],
  ['climb up tree', '19b , 426 [< 142 ] [/ 81e ]', false],
  ['climb up', '19b , 446 , 426 [< 143 ] [/ 81e ]', false],
  ['climb down', '19b , 446 , 426 [< 143 ] [/ 81e ]', true],
  ['use green device', '1a5 / 8c1 [< 21d ]', false],
  ['use electronic device', '1a5 / 8c1 [< 21d ]', true],
  ['use device', '1a5 / 8c1 [< 21d ]', true],
  ['eat', '429 [/ !* ]', true],
  ['eat ladder', '429 [/ !* ]', false],
  ['look at the ladder', '3f8 / 81e [< !* ]', true],
  ['look at the green ladder', '3f8 / 81e [< !* ]', false],
  ['look green book', '/ 7f6 [< 8d2 ]', false],
  ['look green book', '3f8 [< ca ]', true],
  ['get a blue board for the green ladder', '3f9 / 8af [ < 1f6 ] / 81e < 1f6', false],
  ['get a board for the green ladder', '3f9 / 8af [ < 1f6 ] / 81e < 1f6', true],
  ['get a blue board', '3f9 / 8af [ < 1f6 ]', false],
  ['get up', '( 3f8 , 3f9 ) [ < ( 142 , 143 ) ]', true],
  ['get left', '( 3f8 , 3f9 ) [ < ( 142 , 143 ) ]', false],
  ['look down', '( 3f8 , 3f9 ) [ < ( 142 , 143 ) ]', true],
  ['get', '( 3f8 , 3f9 ) [ < ( 142 , 143 ) ]', true],
  ['put washer on shaft', '455 , ( 3fa < cb ) / 8c6', true],
  ['depth correct', '[!*] < 8b1 / 22b', true],
  ['depth acknowledged', '/ 46d , 460 , 44d < 8b1', true],
  ['depth confirmed', '/ 46d , 460 , 44d < 8b1', true],
  ['depth attained', '/ 46d , 460 , 44d < 8b1', true],
];

/** The spec notation of ScummVM's debugger command "said": operators and hexadecimal word groups. */
function consoleSpec(text) {
  const operators = {
    ',': [0xf0], '&': [0xf1], '/': [0xf2], '(': [0xf3], ')': [0xf4], '[': [0xf5], ']': [0xf6], '#': [0xf7], '<': [0xf8], '>': [0xf9],
    '[<': [0xf5, 0xf8], '[/': [0xf5, 0xf2], '!*': [0x0f, 0xfe], '[!*]': [0xf5, 0x0f, 0xfe, 0xf6],
  };
  const out = [];
  for (const token of text.trim().split(/\s+/)) {
    if (operators[token]) {
      out.push(...operators[token]);
    } else {
      const value = parseInt(token, 16);
      out.push(value >> 8, value & 0xff);
    }
  }
  out.push(0xff);
  return Uint8Array.from(out);
}

test("extra games: ScummVM's said test expressions for Codename: ICEMAN", { skip: !extraFolders.length }, (t) => {
  let voc;
  for (const folder of extraFolders) {
    const s = extraGameState(folder);
    const candidate = s?.vocabulary;
    // Recognise the game by the word groups the expressions rely on.
    if (candidate?.lookupWord('ladder')[0]?._group === 0x81e && candidate.lookupWord('board')[0]?._group === 0x8af &&
        candidate.lookupWord('washer').length) {
      voc = candidate;
      break;
    }
  }
  if (!voc) {
    t.skip('Codename: ICEMAN is not among the extra games');
    return;
  }
  for (const [sentence, text, expected] of icemanCases) {
    assert.equal(parse(voc, sentence), true, sentence);
    assert.equal(said(voc, consoleSpec(text)) !== SAID_NO_MATCH, expected, `"${sentence}" & ${text}`);
  }
});
