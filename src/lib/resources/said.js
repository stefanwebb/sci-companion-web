// Said specifications: the 'look/tree' strings SCI0 parser games match player input against.
//
// In source a said spec is a string of vocabulary words separated by operator characters. Compiled, it
// is a byte string: each word becomes its 12-bit vocabulary group as two bytes (big-endian, so the first
// byte is always below 0xF0), each operator one byte 0xF0-0xF9, and 0xFF terminates the spec.
//
// Ports SCICompanion's ParseSaidString (Compile/GenerateScriptResource.cpp), SaidSequenceToString
// (Compile/DisassembleHelper.cpp), CompiledScript::_ReadSaids and the checks of Compile/ValidateSaid.cpp.
// The compiler and the disassembler should both use the tables and functions here.

import { buildVocabIndex, getWordClassString, WordClass, GROUP_WORD_SEPARATOR, VOCAB_INVALID_GROUP_NAME } from './vocab000.js';

export const SAID_FIRST_OPERATOR = 0xf0;
export const SAID_LAST_OPERATOR = 0xf9;
export const SAID_TERMINATOR = 0xff;

/** The operator characters in byte-code order: SAID_OPERATOR_CHARS[code - 0xF0]. */
export const SAID_OPERATOR_CHARS = ',&/()[]#<>';

/** Said operator table (PMachine.cpp SaidArgs). */
export const saidOperators = Object.freeze([
  { char: ',', code: 0xf0, name: 'or', description: '"OR". Used to specify alternatives to words, such as "take , get".' },
  { char: '&', code: 0xf1, name: 'and', description: 'Unknown. Probably used for debugging.' },
  { char: '/', code: 0xf2, name: 'separator', description: 'Sentence part separator. Only two of these may be used, since sentences are split into a maximum of three parts.' },
  { char: '(', code: 0xf3, name: 'open-group', description: 'Used together with ")" for grouping.' },
  { char: ')', code: 0xf4, name: 'close-group', description: 'See "(".' },
  { char: '[', code: 0xf5, name: 'open-optional', description: 'Used together with "]" for optional grouping. "[ a ]" means "either a or nothing".' },
  { char: ']', code: 0xf6, name: 'close-optional', description: 'See "[".' },
  { char: '#', code: 0xf7, name: 'hash', description: 'Unknown. Assumed to have been used exclusively for debugging, if at all.' },
  { char: '<', code: 0xf8, name: 'modifier', description: 'Semantic reference operator (as in "get < up").' },
  { char: '>', code: 0xf9, name: 'more', description: 'Instructs Said() not to claim the event passed to the previous Parse() call on a match. Used for successive matching.' },
].map(Object.freeze));

/** The byte code of an operator character, or undefined if the character is not an operator. */
export function saidOperatorCode(char) {
  const i = char.length === 1 ? SAID_OPERATOR_CHARS.indexOf(char) : -1;
  return i < 0 ? undefined : SAID_FIRST_OPERATOR + i;
}

/** The character of an operator byte code (0xF0-0xF9), or undefined. */
export function saidOperatorChar(code) {
  return isSaidOperator(code) ? SAID_OPERATOR_CHARS[code - SAID_FIRST_OPERATOR] : undefined;
}

/** True for the operator codes 0xF0-0xF9 (as bytes, or as elements of a said sequence). */
export function isSaidOperator(code) {
  return code >= SAID_FIRST_OPERATOR && code <= SAID_LAST_OPERATOR;
}

/** Removes all whitespace, as the compiler does before encoding ('green towel' becomes 'greentowel'). */
export function sanitizeSaid(spec) {
  return spec.replace(/[ \t\n\v\f\r]/g, '');
}

/**
 * @typedef {object} SaidToken
 * @property {'word'|'operator'} type
 * @property {string} text the word (trimmed) or the operator character
 * @property {number} [code] operators: byte code 0xF0-0xF9
 * @property {number} start index of the token in the spec string
 * @property {number} end index just past it
 */

/**
 * Splits a said spec into words and operators. Anything that is not an operator character is part of a
 * word; spaces, tabs and newlines around a word are dropped.
 * @param {string} spec
 * @returns {SaidToken[]}
 */
export function tokenizeSaid(spec) {
  const tokens = [];
  let wordStart = -1;
  const flush = (end) => {
    if (wordStart < 0) return;
    let a = wordStart;
    let b = end;
    while (a < b && ' \t\n'.includes(spec[a])) a++;
    while (b > a && ' \t\n'.includes(spec[b - 1])) b--;
    if (b > a) tokens.push({ type: 'word', text: spec.slice(a, b), start: a, end: b });
    wordStart = -1;
  };
  for (let i = 0; i < spec.length; i++) {
    const x = SAID_OPERATOR_CHARS.indexOf(spec[i]);
    if (x >= 0) {
      flush(i);
      tokens.push({ type: 'operator', text: spec[i], code: SAID_FIRST_OPERATOR + x, start: i, end: i + 1 });
    } else if (wordStart < 0) {
      wordStart = i;
    }
  }
  flush(spec.length);
  return tokens;
}

function wordLookup(vocab) {
  if (typeof vocab === 'function') return vocab;
  if (vocab instanceof Map) return (word) => vocab.get(word);
  const index = vocab.wordToGroup instanceof Map ? vocab : buildVocabIndex(vocab);
  return (word) => index.wordToGroup.get(word);
}

function groupLookup(vocab) {
  if (typeof vocab === 'function') return vocab;
  if (vocab instanceof Map) return (group) => vocab.get(group);
  const index = vocab.wordToGroup instanceof Map ? vocab : buildVocabIndex(vocab);
  return (group) => index.groupToWords.get(group) ?? index.duplicateGroupToWord.get(group);
}

function asVocabIndex(vocab) {
  return vocab.wordToGroup instanceof Map ? vocab : buildVocabIndex(vocab);
}

export function notInVocabularyMessage(word) {
  return `'${word}' is not in the vocabulary.`;
}

/**
 * Compiles a said spec to bytes (including the 0xFF terminator).
 * @param {string} spec e.g. "look/tree"
 * @param {object|Map<string, number>|function(string): (number|undefined)} vocab word -> group lookup:
 *   a Vocab000 model, a VocabIndex, a Map, or a function
 * @param {{sanitize?: boolean}} [options] strip all whitespace first, as the compiler does (default true)
 * @returns {{bytes: Uint8Array, words: {word: string, group: (number|undefined), start: number, end: number}[],
 *   errors: {word: string, start: number, end: number, message: string}[]}}
 *   Words missing from the vocabulary are reported in `errors` and left out of `bytes`.
 */
export function encodeSaid(spec, vocab, { sanitize = true } = {}) {
  const lookup = wordLookup(vocab);
  const text = sanitize ? sanitizeSaid(spec) : spec;
  const bytes = [];
  const words = [];
  const errors = [];
  for (const token of tokenizeSaid(text)) {
    if (token.type === 'operator') {
      bytes.push(token.code);
      continue;
    }
    const group = lookup(token.text);
    words.push({ word: token.text, group, start: token.start, end: token.end });
    if (group === undefined || group === null) {
      errors.push({ word: token.text, start: token.start, end: token.end, message: notInVocabularyMessage(token.text) });
    } else {
      // A first byte of 0xF0 or more would read back as an operator.
      if (!Number.isInteger(group) || group < 0 || group > 0xefff) throw new Error(`Word group ${group} of '${token.text}' cannot be used in a said string`);
      // Big-endian, unlike everything else in a script resource.
      bytes.push(group >> 8, group & 0xff);
    }
  }
  bytes.push(SAID_TERMINATOR);
  return { bytes: Uint8Array.from(bytes), words, errors };
}

/**
 * Reads one compiled said spec as typed items. Unlike a numeric sequence this keeps a word whose group
 * happens to be 0xF0-0xFE distinct from an operator.
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @returns {{items: ({type: 'operator', code: number}|{type: 'word', group: number})[], end: number, terminated: boolean}}
 *   `end` is the offset just past the terminator; `terminated` is false when the data ran out first.
 */
export function readSaidItems(bytes, offset = 0) {
  const items = [];
  let pos = offset;
  while (pos < bytes.length) {
    const b = bytes[pos++];
    if (b === SAID_TERMINATOR) return { items, end: pos, terminated: true };
    if (b >= SAID_FIRST_OPERATOR) {
      items.push({ type: 'operator', code: b });
    } else {
      if (pos >= bytes.length) break;
      items.push({ type: 'word', group: (b << 8) | bytes[pos++] });
    }
  }
  return { items, end: pos, terminated: false };
}

/**
 * Reads one compiled said spec as the flat number list SCICompanion (and script/compiled-script.js) use.
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @returns {{sequence: number[], end: number, terminated: boolean}} `sequence` holds operator codes
 *   (0xF0-0xFE) and word groups (0x0000-0xEFFF); `end` is the offset just past the terminator;
 *   `terminated` is false when the data ran out first. Note that a word in group 0xF0-0xFE is
 *   indistinguishable from an operator in this form (use readSaidItems if that matters).
 */
export function readSaidSequence(bytes, offset = 0) {
  const { items, end, terminated } = readSaidItems(bytes, offset);
  return { sequence: items.map((item) => (item.type === 'operator' ? item.code : item.group)), end, terminated };
}

/**
 * The inverse of readSaidSequence: the bytes of a said sequence, including the 0xFF terminator.
 * @param {number[]} sequence operator codes (0xF0-0xFE) and word groups
 * @returns {Uint8Array}
 */
export function encodeSaidSequence(sequence) {
  const bytes = [];
  for (const item of sequence) {
    if (item >= SAID_FIRST_OPERATOR && item < SAID_TERMINATOR) bytes.push(item);
    else if (item >= 0 && item <= 0xefff) bytes.push(item >> 8, item & 0xff);
    else throw new Error(`Invalid said sequence element 0x${item.toString(16)}`);
  }
  bytes.push(SAID_TERMINATOR);
  return Uint8Array.from(bytes);
}

/**
 * Reads every said spec of a script's said block (SCI0 script section type 4).
 * @param {Uint8Array} bytes the script resource
 * @param {number} offset where the block's data starts
 * @param {number} length size of the block's data
 * @returns {{offset: number, sequence: number[]}[]} `offset` is how the rest of the script refers to the spec
 */
export function readSaids(bytes, offset, length) {
  const saids = [];
  const max = Math.min(offset + length, bytes.length);
  const data = bytes.subarray(0, max);
  let pos = offset;
  // -1: a spec needs at least a little more data than a lone padding byte.
  while (pos < max - 1) {
    const said = readSaidSequence(data, pos);
    if (!said.terminated) break;
    saids.push({ offset: pos, sequence: said.sequence });
    pos = said.end;
  }
  return saids;
}

const PREFERRED_WORDS = new Set(['look', 'get', 'talk', 'climb', 'man']);

/**
 * Picks the word used to show a group in decompiled said strings. Same choice as SCICompanion: the first
 * of look/get/talk/climb/man among the group's words, otherwise the first word (the group's last word is
 * never considered for the preferred test).
 * @param {string[]|string} words a group's words (a list, or "a | b | c")
 * @returns {string}
 */
export function findPreferredWord(words) {
  const list = typeof words === 'string' ? words.split(GROUP_WORD_SEPARATOR) : words;
  if (!list.length) return '';
  for (let i = 0; i < list.length - 1; i++) {
    if (PREFERRED_WORDS.has(list[i])) return list[i];
  }
  return list[0];
}

function groupText(lookup, group) {
  const words = lookup(group);
  return words === undefined || words === null || words.length === 0 ? VOCAB_INVALID_GROUP_NAME : findPreferredWord(words);
}

/**
 * Turns a said sequence back into source text, e.g. [look, 0xF2, tree] -> "look/tree".
 * @param {number[]} sequence as returned by readSaidSequence (0xF0-0xF9 are operators, the rest word groups)
 * @param {object|Map<number, string|string[]>|function(number): (string|string[]|undefined)} vocab
 *   group -> word(s) lookup: a Vocab000 model, a VocabIndex, a Map, or a function
 * @returns {string} unknown groups are shown as "--invalid--"
 */
export function saidSequenceToString(sequence, vocab) {
  const lookup = groupLookup(vocab);
  let out = '';
  for (const item of sequence) {
    out += isSaidOperator(item) ? SAID_OPERATOR_CHARS[item - SAID_FIRST_OPERATOR] : groupText(lookup, item);
  }
  return out;
}

/**
 * Decompiles one said spec from bytes.
 * @param {Uint8Array} bytes
 * @param {object|Map|function} vocab group -> word(s) lookup (see saidSequenceToString)
 * @param {number} [offset]
 * @returns {{text: string, sequence: number[], end: number, terminated: boolean}}
 */
export function decodeSaid(bytes, vocab, offset = 0) {
  const lookup = groupLookup(vocab);
  const { items, end, terminated } = readSaidItems(bytes, offset);
  let text = '';
  for (const item of items) {
    if (item.type === 'word') text += groupText(lookup, item.group);
    else text += saidOperatorChar(item.code) ?? VOCAB_INVALID_GROUP_NAME;
  }
  return { text, sequence: items.map((item) => (item.type === 'operator' ? item.code : item.group)), end, terminated };
}

// ---- validation (Compile/ValidateSaid.cpp) -----------------------------------------------------

const VERB_CLASSES = WordClass.IndicativeVerb | WordClass.ImperativeVerb;

/**
 * Checks the words of a said spec against the vocabulary and extracts what the said validator needs.
 * @param {string} spec
 * @param {object} vocab a Vocab000 model or a VocabIndex
 * @param {{sanitize?: boolean}} [options] see encodeSaid
 * @returns {{ok: boolean, spec: string, bytes: Uint8Array, tokens: SaidToken[],
 *   words: {word: string, group: (number|undefined), start: number, end: number}[],
 *   wordGroups: {group: number, word: string}[],
 *   errors: {word: string, start: number, end: number, message: string}[],
 *   firstWordClass: number, root: (string|null)}}
 *   `spec` is the text that was encoded (sanitized); `wordGroups` lists the words found in the vocabulary;
 *   `firstWordClass` is the class mask of the first word that has one; `root` is the part before the first
 *   '/' or '>' when the spec starts with a verb (used for the "most used verbs" report), else null.
 */
export function validateSaid(spec, vocab, { sanitize = true } = {}) {
  const index = asVocabIndex(vocab);
  const text = sanitize ? sanitizeSaid(spec) : spec;
  const { bytes, words, errors } = encodeSaid(text, index, { sanitize: false });
  const wordGroups = words.filter((w) => w.group !== undefined).map((w) => ({ group: w.group, word: w.word }));
  let firstWordClass = WordClass.Unknown;
  for (const { group } of wordGroups) {
    if (firstWordClass !== WordClass.Unknown) break;
    firstWordClass = index.groupToClass.get(group) ?? WordClass.Unknown;
  }
  let root = null;
  if (firstWordClass & VERB_CLASSES) {
    const cut = text.search(/[/>]/);
    if (cut < 0) root = text;
    else if (cut > 0) root = text.slice(0, cut);
  }
  return { ok: errors.length === 0, spec: text, bytes, tokens: tokenizeSaid(text), words, wordGroups, errors, firstWordClass, root };
}

/**
 * @typedef {object} SaidSource a said string found in a script
 * @property {string} spec
 * @property {number} [line] 1-based line, passed through to results
 * @property {number} [column]
 *
 * @typedef {object} SynonymClause one entry of a script's `synonyms` block
 * @property {string} mainWord the word the synonyms are replaced with
 * @property {string[]} synonyms
 * @property {number} [line]
 * @property {number} [column]
 *
 * @typedef {object} SaidScript what the validator needs to know about one script
 * @property {number} number script resource number (0 is the main script)
 * @property {string} name file name used in messages, e.g. "rm001.sc"
 * @property {(string|SaidSource)[]} saids every said string in the script
 * @property {SynonymClause[]} [synonyms]
 *
 * @typedef {object} SaidValidationResult
 * @property {'error'|'warning'|'info'} type
 * @property {string} message
 * @property {number} [script] number of the script the message is about
 * @property {number} [line]
 * @property {number} [column]
 * @property {number} [group] for vocabulary messages: the word group concerned
 */

function extractSaids(script, index) {
  const saids = [];
  const wordGroupCounts = new Map();
  const roots = new Map();
  const errors = [];
  for (const item of script.saids ?? []) {
    const source = typeof item === 'string' ? { spec: item } : item;
    const result = validateSaid(source.spec, index);
    saids.push({ source, wordGroups: result.wordGroups });
    for (const { group } of result.wordGroups) wordGroupCounts.set(group, (wordGroupCounts.get(group) ?? 0) + 1);
    if (result.root !== null) roots.set(result.root, (roots.get(result.root) ?? 0) + 1);
    for (const e of result.errors) errors.push({ source, ...e });
  }
  for (const clause of script.synonyms ?? []) {
    // Words named in a synonyms block count as used.
    for (const synonym of clause.synonyms) {
      const group = index.wordToGroup.get(synonym.toLowerCase());
      if (group !== undefined) wordGroupCounts.set(group, (wordGroupCounts.get(group) ?? 0) + 1);
    }
  }
  return { script, saids, wordGroupCounts, roots, errors };
}

function validateAgainst(extracted, synonymScript, index, validateSynonymClause, results) {
  const synonymToClause = new Map();
  for (const clause of synonymScript.synonyms ?? []) {
    const mainGroup = index.wordToGroup.get(clause.mainWord);
    if (mainGroup === undefined) continue;
    for (const synonym of clause.synonyms) {
      const group = index.wordToGroup.get(synonym);
      if (group === undefined) continue;
      if (group !== mainGroup) {
        synonymToClause.set(group, clause);
      } else if (validateSynonymClause) {
        // A synonym of itself can't cause trouble, but tell the user.
        results.push({
          type: 'warning',
          message: `${synonymScript.name}: '${synonym}' is already a synonym of '${clause.mainWord}': '${(index.groupToWords.get(group) ?? []).join(GROUP_WORD_SEPARATOR)}'`,
          script: extracted.script.number,
          line: clause.line,
          column: clause.column,
        });
      }
    }
  }
  for (const { source, wordGroups } of extracted.saids) {
    for (const { group, word } of wordGroups) {
      const clause = synonymToClause.get(group);
      if (!clause) continue;
      // The synonym will be substituted in the player's input, so this said can never match it.
      results.push({
        type: 'error',
        message: `${extracted.script.name}: '${word}' will be replaced with '${clause.mainWord}' in the player's input when synonyms from ${synonymScript.name} are applied. This may cause '${source.spec}' not to match.`,
        script: extracted.script.number,
        line: source.line,
        column: source.column,
      });
    }
  }
}

/**
 * Word groups of exactly one class that no said string uses, as the validator reports them
 * ("Unused Noun: tree | bush"), ordered from Imperative Verb down to Number.
 * @param {object} vocab a Vocab000 model or a VocabIndex
 * @param {Map<number, number>|Set<number>} usedGroups groups referenced by said strings
 * @returns {SaidValidationResult[]}
 */
export function listUnusedWordGroups(vocab, usedGroups) {
  const index = asVocabIndex(vocab);
  const results = [];
  const groups = [...index.groupToWords.keys()].sort((a, b) => a - b);
  for (let wordClass = WordClass.ImperativeVerb; wordClass; wordClass >>= 1) {
    const className = getWordClassString(wordClass);
    for (const group of groups) {
      if (index.groupToClass.get(group) !== wordClass || usedGroups.has(group)) continue;
      results.push({
        type: 'info',
        message: `Unused ${className}: ${index.groupToWords.get(group).join(GROUP_WORD_SEPARATOR)}`,
        group,
      });
    }
  }
  return results;
}

/**
 * The project-wide said validation ("Validate all saids"):
 *  - words in said strings that are missing from the vocabulary (errors),
 *  - said strings that use a word which a script's `synonyms` block replaces with another, so that the
 *    said can never match (errors), checked for each script with synonyms against itself and against main,
 *  - synonym clauses that are redundant because the vocabulary already groups the words (warnings),
 *  - word groups never used by any said (info), and how often each verb phrase is used (info).
 * Like the original, the per-script checks only run when there is a main script (number 0).
 * @param {SaidScript[]} scripts
 * @param {object} vocab a Vocab000 model or a VocabIndex
 * @returns {{results: SaidValidationResult[], usedGroups: Map<number, number>, roots: Map<string, number>}}
 */
export function validateSaids(scripts, vocab) {
  const index = asVocabIndex(vocab);
  const results = [];
  const usedGroups = new Map();
  const roots = new Map();
  const grab = (extracted) => {
    for (const [group, count] of extracted.wordGroupCounts) usedGroups.set(group, (usedGroups.get(group) ?? 0) + count);
    for (const [root, count] of extracted.roots) roots.set(root, (roots.get(root) ?? 0) + count);
    for (const e of extracted.errors) {
      results.push({
        type: 'error',
        message: `${extracted.script.name}: ${e.message}`,
        script: extracted.script.number,
        line: e.source.line,
        column: e.source.column,
      });
    }
  };

  const main = scripts.find((s) => s.number === 0);
  if (main) {
    const mainSaids = extractSaids(main, index);
    grab(mainSaids);
    for (const script of scripts) {
      if (script.number === 0) continue;
      const scriptSaids = extractSaids(script, index);
      grab(scriptSaids);
      if (script.synonyms?.length) {
        validateAgainst(scriptSaids, script, index, true, results);
        validateAgainst(mainSaids, script, index, false, results);
      }
    }
  }

  results.push(...listUnusedWordGroups(index, usedGroups));
  for (const root of [...roots.keys()].sort()) {
    results.push({ type: 'info', message: `${root}: ${roots.get(root)} times` });
  }
  return { results, usedGroups, roots };
}
