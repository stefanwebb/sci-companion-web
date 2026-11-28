// The parser vocabulary: vocab.000 in SCI0 games, vocab.900 in SCI1 parser games
// (`version.MainVocabResource`). Port of SCICompanion's Resources/Vocab000.cpp plus the
// editing rules of its vocabulary editor (MFCViews/VocabView.cpp).
//
// File layout:
//   index of u16 offsets to the first word starting with each letter
//     vocab.000: 26 entries ('a'..'z');  vocab.900: 255 entries (first byte 0..254)
//   then, for each word in alphabetical order:
//     u8  number of leading characters shared with the previous word
//     the remaining characters   (000: 7-bit, last one has bit 7 set;  900: NUL terminated)
//     3 bytes, big-endian: 12-bit class mask << 12 | 12-bit group
//
// Words that share a group are synonyms; said specs in scripts refer to group numbers.
// The model keeps one record per word, in file order, so that Sierra's vocabularies (which contain
// duplicate words and synonyms with differing classes) are written back byte-for-byte.

import { ByteWriter } from '../core/stream.js';

/** Word class bits (a word/group can have several). */
export const WordClass = Object.freeze({
  Unknown: 0x000,
  Number: 0x001,
  Punctuation: 0x002,
  Conjunction: 0x004,
  Association: 0x008,
  Preposition: 0x010,
  /** SCICompanion's (misspelled) name for Preposition. */
  Proposition: 0x010,
  Article: 0x020,
  QualifyingAdjective: 0x040,
  RelativePronoun: 0x080,
  Noun: 0x100,
  IndicativeVerb: 0x200,
  Adverb: 0x400,
  ImperativeVerb: 0x800,
});

/** Class bit <-> display name, in bit order. `key` is the WordClass property name. */
export const wordClassInfo = Object.freeze([
  { bit: 0x001, key: 'Number', name: 'Number' },
  { bit: 0x002, key: 'Punctuation', name: 'Punctuation' },
  { bit: 0x004, key: 'Conjunction', name: 'Conjunction' },
  { bit: 0x008, key: 'Association', name: 'Association' },
  { bit: 0x010, key: 'Preposition', name: 'Preposition' },
  { bit: 0x020, key: 'Article', name: 'Article' },
  { bit: 0x040, key: 'QualifyingAdjective', name: 'Qualifying Adjective' },
  { bit: 0x080, key: 'RelativePronoun', name: 'Relative Pronoun' },
  { bit: 0x100, key: 'Noun', name: 'Noun' },
  { bit: 0x200, key: 'IndicativeVerb', name: 'Indicative Verb' },
  { bit: 0x400, key: 'Adverb', name: 'Adverb' },
  { bit: 0x800, key: 'ImperativeVerb', name: 'Imperative Verb' },
].map(Object.freeze));

export const WORD_CLASS_SEPARATOR = ' | ';
export const GROUP_WORD_SEPARATOR = ' | ';
export const MAX_WORD_GROUP = 0xfff;
export const MAX_WORD_CLASS_MASK = 0xfff;
export const VOCAB_INVALID_GROUP_NAME = '--invalid--';

const ALPHA_INDEX_ENTRIES_000 = 26;
const ALPHA_INDEX_ENTRIES_900 = 255;

/**
 * @typedef {object} VocabWord
 * @property {string} word lower-case word (bytes map 1:1 to code units)
 * @property {number} group 0-0xfff; words with the same group are synonyms
 * @property {number} classMask WordClass bits, 0-0xfff
 *
 * @typedef {object} Vocab000Model
 * @property {VocabWord[]} words in file (alphabetical) order
 * @property {Uint8Array} [trailing] undecodable bytes at the end of a damaged resource, preserved verbatim
 *
 * @typedef {object} VocabIndex lookup tables built by buildVocabIndex()
 * @property {string[]} words unique words in file order
 * @property {Map<string, number>} wordToGroup
 * @property {Map<number, string[]>} groupToWords each group's words in file order
 * @property {Map<number, number>} groupToClass class mask of each group
 * @property {Map<number, string>} duplicateGroupToWord groups of repeated ("duplicate") words -> that word
 *
 * @typedef {object} VocabEditResult
 * @property {boolean} ok false when nothing changed
 * @property {string} [error] why not (a message to show the user)
 * @property {number} [group] the group that was added to / edited / removed from
 * @property {boolean} [groupAdded] a new group was created
 * @property {boolean} [groupRemoved] the group lost its last word
 */

/** True when the game's vocabulary uses the SCI1 ("vocab.900") encoding. */
export function isVocab900(version) {
  return !!version && version.MainVocabResource !== 0;
}

/** @returns {Vocab000Model} */
export function createVocab000() {
  return { words: [] };
}

// ---- class names -------------------------------------------------------------------------------

/** "Noun | Imperative Verb" for a class mask; '' for no class. */
export function getWordClassString(classMask) {
  return wordClassInfo.filter((c) => classMask & c.bit).map((c) => c.name).join(WORD_CLASS_SEPARATOR);
}

/** Display names of the bits set in a mask. */
export function getWordClassNames(classMask) {
  return wordClassInfo.filter((c) => classMask & c.bit).map((c) => c.name);
}

/**
 * Parses "Noun | Adverb" (display names or WordClass keys, case-insensitive) back into a mask.
 * @returns {number|null} null when a name isn't recognised
 */
export function parseWordClassString(text) {
  let mask = 0;
  for (const part of text.split('|')) {
    const name = part.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!name || name === 'unknown') continue;
    const info = wordClassInfo.find((c) => c.name.toLowerCase() === name || c.key.toLowerCase() === name.replace(/ /g, ''));
    if (!info) {
      if (name === 'proposition') { mask |= WordClass.Preposition; continue; }
      return null;
    }
    mask |= info.bit;
  }
  return mask;
}

// ---- word validation ---------------------------------------------------------------------------

/** Vocabulary words may only contain ASCII letters and digits. */
export function isValidVocabChar(ch) {
  return /^[a-zA-Z0-9]$/.test(ch);
}

/** True when every character is a letter or digit (the editor's rule for new words). Empty words are not valid. */
export function isValidVocabString(word) {
  return /^[a-zA-Z0-9]+$/.test(word);
}

export function invalidWordMessage(word) {
  return `Invalid word: ${word}.\nWords must contain only letters or numbers.`;
}

/**
 * The run of valid vocabulary characters at the end of a string (used to pick the word under the caret
 * inside a said string). Returns '' when the last character isn't a valid one.
 */
export function findValidVocabStringFromRight(text) {
  let i = text.length;
  while (i > 0 && isValidVocabChar(text[i - 1])) i--;
  return text.slice(i);
}

/** Splits the editor's "word | word | word" string (separators: space, tab, newline, '|') into words. */
export function parseGroupWordString(text) {
  return text.split(/[\t\n |]+/).filter((w) => w.length > 0);
}

// ---- reading / writing -------------------------------------------------------------------------

/**
 * @param {Uint8Array} bytes
 * @param {object} version SCIVersion; `MainVocabResource` selects the encoding (0: SCI0, otherwise SCI1)
 * @returns {Vocab000Model}
 */
export function readVocab000(bytes, version) {
  const is900 = isVocab900(version);
  const indexSize = 2 * (is900 ? ALPHA_INDEX_ENTRIES_900 : ALPHA_INDEX_ENTRIES_000);
  const words = [];
  let pos = Math.min(indexSize, bytes.length);
  let consumed = pos;
  let previous = '';
  while (pos < bytes.length) {
    const copyCount = bytes[pos++];
    if (copyCount > previous.length) break; // Bad data: nothing to copy that many characters from.
    let word = previous.slice(0, copyCount);
    while (pos < bytes.length) {
      const c = bytes[pos++];
      if (is900) {
        if (c === 0) break;
        word += String.fromCharCode(c);
      } else {
        word += String.fromCharCode(c & 0x7f);
        if (c & 0x80) break;
      }
    }
    if (pos + 3 > bytes.length) break;
    const info = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
    pos += 3;
    words.push({ word, group: info & 0xfff, classMask: (info >> 12) & 0xfff });
    previous = word;
    consumed = pos;
  }
  const model = { words };
  if (consumed < bytes.length) model.trailing = bytes.slice(consumed);
  return model;
}

/**
 * @param {Vocab000Model} model
 * @param {object} version SCIVersion
 * @returns {Uint8Array}
 */
export function writeVocab000(model, version) {
  const is900 = isVocab900(version);
  const entries = is900 ? ALPHA_INDEX_ENTRIES_900 : ALPHA_INDEX_ENTRIES_000;
  const out = new ByteWriter(entries * 2 + model.words.length * 8);
  out.fill(0, entries * 2);
  let previous = '';
  for (const { word, group, classMask } of model.words) {
    if (group < 0 || group > MAX_WORD_GROUP) throw new Error(`Word group ${group} of "${word}" is out of range (0-4095)`);
    const first = word.length ? word.charCodeAt(0) : 0;
    if (first !== (previous.length ? previous.charCodeAt(0) : 0)) {
      // The start of a new initial letter: note its offset.
      const slot = is900 ? (first < 255 ? first : -1) : (first >= 0x61 && first <= 0x7a ? first - 0x61 : -1);
      if (slot >= 0) {
        if (out.tell() > 0xffff) throw new Error('The vocabulary is too large (over 64K)');
        out.setU16(slot * 2, out.tell());
      }
    }

    let same = 0;
    while (same < previous.length && same < word.length && same < 255 && previous[same] === word[same]) same++;
    if (is900) {
      if (word.includes('\0')) throw new Error('A vocabulary word cannot contain a NUL character');
      out.u8(same).cstring(word.slice(same));
    } else {
      if (!word.length) throw new Error('An SCI0 vocabulary cannot contain an empty word');
      // At least one character must be stored to carry the end-of-word bit (a repeated word, or a prefix
      // of the previous one).
      if (same === word.length) same--;
      out.u8(same);
      for (let i = same; i < word.length; i++) {
        const c = word.charCodeAt(i);
        if (c > 0x7f) throw new Error(`"${word}" has a character that an SCI0 vocabulary cannot store`);
        out.u8(i === word.length - 1 ? c | 0x80 : c);
      }
    }
    const info = ((classMask & 0xfff) << 12) | (group & 0xfff);
    out.u8(info >> 16).u8(info >> 8).u8(info);
    previous = word;
  }
  if (model.trailing?.length) out.bytes(model.trailing);
  return out.toUint8Array();
}

// ---- queries -----------------------------------------------------------------------------------

/**
 * Builds the lookup tables SCICompanion keeps for a vocabulary. When a word appears more than once only
 * its first occurrence counts; later ones are recorded in `duplicateGroupToWord` (used by the
 * disassembler to name groups that are otherwise empty). A group's class is that of its last word.
 * Build once and pass the index to the query functions when making many lookups.
 * @param {Vocab000Model} model
 * @returns {VocabIndex}
 */
export function buildVocabIndex(model) {
  const index = {
    words: [],
    wordToGroup: new Map(),
    groupToWords: new Map(),
    groupToClass: new Map(),
    duplicateGroupToWord: new Map(),
  };
  for (const { word, group, classMask } of model.words) {
    if (index.wordToGroup.has(word)) {
      index.duplicateGroupToWord.set(group, word);
      continue;
    }
    index.words.push(word);
    index.wordToGroup.set(word, group);
    index.groupToClass.set(group, classMask);
    const list = index.groupToWords.get(group);
    if (list) list.push(word);
    else index.groupToWords.set(group, [word]);
  }
  return index;
}

/** Accepts a model or an index built from one. */
function asIndex(vocab) {
  return vocab.wordToGroup instanceof Map ? vocab : buildVocabIndex(vocab);
}

/**
 * Exact (case-sensitive; vocabulary words are lower case) word -> group lookup.
 * @param {Vocab000Model|VocabIndex} vocab
 * @returns {number|undefined}
 */
export function lookupWord(vocab, word) {
  return asIndex(vocab).wordToGroup.get(word);
}

/**
 * Every record of a word. Usually one; SCI01+ vocabularies may list a word several times with different
 * group / class pairs (lookupWord and the group tables only use the first).
 * @param {Vocab000Model} model
 * @returns {VocabWord[]}
 */
export function getWordEntries(model, word) {
  return model.words.filter((w) => w.word === word);
}

/** The words of a group in file order ([] for an unused group). */
export function getGroupWords(vocab, group) {
  return asIndex(vocab).groupToWords.get(group) ?? [];
}

/** "word | word | word" for a group ('' for an unused group). */
export function getGroupWordString(vocab, group) {
  return getGroupWords(vocab, group).join(GROUP_WORD_SEPARATOR);
}

/** @returns {number|undefined} the group's class mask, undefined for an unused group */
export function getGroupClass(vocab, group) {
  return asIndex(vocab).groupToClass.get(group);
}

/**
 * The name shown for a group in disassembly: its word string, or (with includeDuplicates) the duplicate
 * word that maps to it, or '--invalid--'.
 */
export function lookupGroupName(vocab, group, { includeDuplicates = false } = {}) {
  const index = asIndex(vocab);
  const words = index.groupToWords.get(group);
  if (words) return words.join(GROUP_WORD_SEPARATOR);
  if (includeDuplicates && index.duplicateGroupToWord.has(group)) return index.duplicateGroupToWord.get(group);
  return VOCAB_INVALID_GROUP_NAME;
}

/**
 * Every group, sorted by group number, as rows for the vocabulary editor.
 * @returns {{group:number, classMask:number, className:string, words:string[], wordString:string}[]}
 */
export function listGroups(vocab) {
  const index = asIndex(vocab);
  return [...index.groupToWords.keys()].sort((a, b) => a - b).map((group) => {
    const words = index.groupToWords.get(group);
    const classMask = index.groupToClass.get(group);
    return { group, classMask, className: getWordClassString(classMask), words, wordString: words.join(GROUP_WORD_SEPARATOR) };
  });
}

export function getNumberOfGroups(vocab) {
  return asIndex(vocab).groupToWords.size;
}

/** The lowest unused group number, starting at 1 (group 0 is never handed out); -1 when all 4095 are taken. */
export function findFreeGroup(model) {
  const used = new Set();
  for (const w of model.words) used.add(w.group);
  for (let g = 1; g <= MAX_WORD_GROUP; g++) if (!used.has(g)) return g;
  return -1;
}

function compareWords(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function countMatchingCharacters(a, b) {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return n;
}

/**
 * The group of the word that best matches a (possibly incomplete) string: an exact match if there is one,
 * otherwise the word sharing the longest prefix found by a binary search (type-to-select in the editor).
 * @returns {number} a group number; 0 when the vocabulary is empty
 */
export function groupFromString(vocab, text) {
  const index = asIndex(vocab);
  const lower = text.toLowerCase();
  const exact = index.wordToGroup.get(lower);
  if (exact !== undefined) return exact;
  const words = index.words;
  if (!words.length) return 0;
  let low = 0;
  let high = words.length;
  let current = 0;
  let best = -1;
  let bestMatched = 0;
  let matched = 0;
  while (low < high) {
    current = (low + high) >> 1;
    const cmp = compareWords(lower, words[current]);
    matched = countMatchingCharacters(lower, words[current]);
    if (matched > bestMatched) {
      best = current;
      bestMatched = matched;
    }
    if (cmp > 0) low = current + 1;
    else if (cmp < 0) high = current;
    else break;
  }
  if (bestMatched > matched) current = best;
  return index.wordToGroup.get(words[current]);
}

// ---- editing -----------------------------------------------------------------------------------
// These mutate `model` in place and return a VocabEditResult. Words are lower-cased, must be made of
// letters and digits, and must not already be in the vocabulary.

function fail(error, extra = {}) {
  return { ok: false, error, ...extra };
}

function checkNewWord(model, wordIn) {
  const word = wordIn.toLowerCase();
  if (!isValidVocabString(word)) return { word, error: invalidWordMessage(wordIn) };
  if (model.words.some((w) => w.word === word)) return { word, error: `Failed to add "${wordIn}": Word already exists!` };
  return { word };
}

function insertWord(model, word, group, classMask) {
  const words = model.words;
  let i = 0;
  while (i < words.length && compareWords(word, words[i].word) >= 0) i++;
  words.splice(i, 0, { word, group, classMask });
}

/**
 * Adds a word in a new group of its own.
 * @param {Vocab000Model} model
 * @param {string} word
 * @param {number} [classMask] WordClass bits (the editor starts new words as Unknown and lets the user set it)
 * @returns {VocabEditResult}
 */
export function addNewWord(model, word, classMask = WordClass.Unknown) {
  const check = checkNewWord(model, word);
  if (check.error) return fail(check.error);
  const group = findFreeGroup(model);
  if (group < 0) return fail(`Failed to add "${word}": there are no free word groups left.`);
  insertWord(model, check.word, group, classMask & MAX_WORD_CLASS_MASK);
  return { ok: true, group, groupAdded: true };
}

/**
 * Adds a word to an existing group (it takes the group's class).
 * @returns {VocabEditResult}
 */
export function addWordToGroup(model, word, group) {
  const classMask = getGroupClass(model, group);
  if (classMask === undefined) return fail(`Failed to add "${word}": there is no word group ${group}.`);
  const check = checkNewWord(model, word);
  if (check.error) return fail(check.error, { group });
  insertWord(model, check.word, group, classMask);
  return { ok: true, group };
}

/**
 * Adds `word` as a synonym of `originalWord` (i.e. to the same group).
 * @returns {VocabEditResult}
 */
export function addSynonym(model, word, originalWord) {
  const group = lookupWord(model, originalWord.toLowerCase());
  if (group === undefined) return fail(`Failed to add "${word}": "${originalWord}" is not in the vocabulary.`);
  return addWordToGroup(model, word, group);
}

/**
 * Removes a word (every occurrence of it). The group disappears with its last word.
 * @returns {VocabEditResult}
 */
export function removeWord(model, word) {
  const lower = word.toLowerCase();
  const group = lookupWord(model, lower);
  if (group === undefined) return fail(`"${word}" is not in the vocabulary.`);
  model.words = model.words.filter((w) => w.word !== lower);
  return { ok: true, group, groupRemoved: getGroupClass(model, group) === undefined };
}

/**
 * Renames a word, keeping its group and class.
 * @returns {VocabEditResult}
 */
export function renameWord(model, oldWord, newWord) {
  const group = lookupWord(model, oldWord.toLowerCase());
  if (group === undefined) return fail(`"${oldWord}" is not in the vocabulary.`);
  if (oldWord.toLowerCase() === newWord.toLowerCase()) return { ok: false, group };
  const added = addWordToGroup(model, newWord, group);
  if (!added.ok) return added;
  model.words = model.words.filter((w) => w.word !== oldWord.toLowerCase());
  return { ok: true, group };
}

/**
 * Sets the class mask of every word in a group.
 * @returns {VocabEditResult}
 */
export function setGroupClass(model, group, classMask) {
  let found = false;
  for (const w of model.words) {
    if (w.group !== group) continue;
    w.classMask = classMask & MAX_WORD_CLASS_MASK;
    found = true;
  }
  return found ? { ok: true, group } : fail(`There is no word group ${group}.`);
}

/**
 * Flips one class bit of a group (the editor's class menu items are toggles).
 * @returns {VocabEditResult}
 */
export function toggleGroupClass(model, group, classBit) {
  const current = getGroupClass(model, group);
  if (current === undefined) return fail(`There is no word group ${group}.`);
  return setGroupClass(model, group, current ^ classBit);
}

/**
 * Creates a new group from the words typed into the editor's "new word" row: the first word starts the
 * group (class Unknown), the others become its synonyms. Stops at the first invalid word.
 * @param {Vocab000Model} model
 * @param {string|string[]} words "word | word" text or a list
 * @returns {VocabEditResult & {added: string[], errors: string[]}}
 */
export function addWordGroup(model, words, classMask = WordClass.Unknown) {
  const list = (typeof words === 'string' ? parseGroupWordString(words) : words).map((w) => w.toLowerCase());
  const added = [];
  const errors = [];
  let group;
  for (const word of list) {
    if (!isValidVocabString(word)) {
      errors.push(invalidWordMessage(word));
      break;
    }
    const result = group === undefined ? addNewWord(model, word, classMask) : addWordToGroup(model, word, group);
    if (result.ok) {
      group = result.group;
      added.push(word);
    } else {
      errors.push(result.error);
    }
  }
  const out = { ok: added.length > 0, added, errors };
  if (group !== undefined) Object.assign(out, { group, groupAdded: true });
  if (errors.length) out.error = errors[0];
  return out;
}

/**
 * Applies an edit of a group's word list (the editor's in-place rename): words that are new are added to
 * the group, words that are gone are removed. If a new word is invalid nothing is removed.
 * @param {Vocab000Model} model
 * @param {number} group
 * @param {string|string[]} words the edited "word | word" text or list
 * @returns {VocabEditResult & {added: string[], removed: string[], errors: string[]}}
 */
export function setGroupWords(model, group, words) {
  const before = getGroupWords(model, group);
  const after = (typeof words === 'string' ? parseGroupWordString(words) : words).map((w) => w.toLowerCase());
  const added = [];
  const removed = [];
  const errors = [];
  if (!before.length) {
    const error = `There is no word group ${group}.`;
    return { ok: false, error, group, added, removed, errors: [error] };
  }
  let bail = false;
  for (const word of after) {
    if (before.includes(word) || added.includes(word)) continue;
    if (!isValidVocabString(word)) {
      errors.push(invalidWordMessage(word));
      bail = true;
      continue;
    }
    const result = addWordToGroup(model, word, group);
    if (result.ok) added.push(word);
    else errors.push(result.error);
  }
  if (!bail) {
    for (const word of before) {
      if (after.includes(word)) continue;
      if (removeWord(model, word).ok) removed.push(word);
    }
  }
  const out = { ok: added.length + removed.length > 0, group, added, removed, errors };
  if (getGroupClass(model, group) === undefined) out.groupRemoved = true;
  if (errors.length) out.error = errors[0];
  return out;
}

/**
 * Deletes a group, i.e. all of its words.
 * @returns {VocabEditResult & {removed: string[]}}
 */
export function removeGroup(model, group) {
  const removed = getGroupWords(model, group);
  if (!removed.length) return { ...fail(`There is no word group ${group}.`), removed };
  const gone = new Set(removed);
  model.words = model.words.filter((w) => !gone.has(w.word));
  return { ok: true, group, groupRemoved: true, removed };
}
