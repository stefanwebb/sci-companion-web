// The parser vocabulary of an SCI0 / SCI01 / SCI1 EGA game: the words the player may type, the suffixes
// that inflect them, the grammar, the synonyms the scripts set, and the parse tree of the last sentence.
//
// Ports ScummVM's engines/sci/parser/vocabulary.cpp and vocabulary.h (class Vocabulary), with
// SciEngine::hasParser (sci.cpp), SciEngine::checkVocabularySwitch (engine/state.cpp) and
// Vocabulary::saveLoadWithSerializer (engine/savegame.cpp). The grammar itself is in grammar.js, the
// matching of said specs in said.js.
//
// Differences that come with the language:
// - Functions with out-parameters return their results: `lookupWord(word)` returns the list,
//   `tokenizeString(sentence)` returns `{ result, words, error }`, `checkAltInput(text, cursorPos)` returns
//   `{ changed, text, cursorPos }`.
// - The functions that print to ScummVM's debug console return the text.
// - Strings are JS strings with one character per byte (as `s.heap.getString` gives them).
//
// Left out: the fan-made Russian (vocab.001, code page 866 lower-casing) and Hebrew (prefix lookup)
// translations, which ScummVM added for itself and the original interpreter never had.

import { ResourceType } from '../../core/resource-types.js';
import { SciVersion } from '../sci-version.js';
import {
  VOCAB_TREE_NODES, VOCAB_TREE_NODE_LAST_WORD_STORAGE, VOCAB_TREE_NODE_COMPARE_TYPE, VOCAB_TREE_NODE_COMPARE_GROUP,
  VOCAB_TREE_NODE_FORCE_STORAGE, kParseTreeWordNode, kParseTreeLeafNode, kParseTreeBranchNode,
  createParseTreeNodes, buildGNF, parseGNF,
} from './grammar.js';

export {
  VOCAB_TREE_NODES, VOCAB_TREE_NODE_LAST_WORD_STORAGE, VOCAB_TREE_NODE_COMPARE_TYPE, VOCAB_TREE_NODE_COMPARE_GROUP,
  VOCAB_TREE_NODE_FORCE_STORAGE, kParseTreeWordNode, kParseTreeLeafNode, kParseTreeBranchNode,
};

export const VOCAB_RESOURCE_SELECTORS = 997;

export const VOCAB_RESOURCE_SCI0_MAIN_VOCAB = 0;
export const VOCAB_RESOURCE_SCI0_PARSE_TREE_BRANCHES = 900;
export const VOCAB_RESOURCE_SCI0_SUFFIX_VOCAB = 901;

export const VOCAB_RESOURCE_SCI1_MAIN_VOCAB = 900;
export const VOCAB_RESOURCE_SCI1_PARSE_TREE_BRANCHES = 901;
export const VOCAB_RESOURCE_SCI1_SUFFIX_VOCAB = 902;

export const VOCAB_RESOURCE_ALT_INPUTS = 913;

export const VOCAB_CLASS_PREPOSITION = 0x01;
export const VOCAB_CLASS_ARTICLE = 0x02;
export const VOCAB_CLASS_ADJECTIVE = 0x04;
export const VOCAB_CLASS_PRONOUN = 0x08;
export const VOCAB_CLASS_NOUN = 0x10;
export const VOCAB_CLASS_INDICATIVE_VERB = 0x20;
export const VOCAB_CLASS_ADVERB = 0x40;
export const VOCAB_CLASS_IMPERATIVE_VERB = 0x80;

export const kParseEndOfInput = 0;
export const kParseOpeningParenthesis = 1;
export const kParseClosingParenthesis = 2;
export const kParseNil = 3;
export const kParseNumber = 4;

export const VOCAB_MAX_WORDLENGTH = 256;

/* Anywords are ignored by the parser */
export const VOCAB_CLASS_ANYWORD = 0xff;

/* This word class is used for numbers */
export const VOCAB_MAGIC_NUMBER_GROUP = 0xffd; /* 0xffe ? */
export const VOCAB_MAGIC_NOTHING_GROUP = 0xffe;

export const SAID_COMMA = 0xf0;
export const SAID_AMP = 0xf1;
export const SAID_SLASH = 0xf2;
export const SAID_PARENO = 0xf3;
export const SAID_PARENC = 0xf4;
export const SAID_BRACKO = 0xf5;
export const SAID_BRACKC = 0xf6;
export const SAID_HASH = 0xf7;
export const SAID_LT = 0xf8;
export const SAID_GT = 0xf9;
export const SAID_TERM = 0xff;

export const SAID_FIRST = SAID_COMMA;

/* There was no 'last matching word': */
export const SAID_FULL_MATCH = 0xffff;
export const SAID_NO_MATCH = 0xfffe;
export const SAID_PARTIAL_MATCH = 0xfffd;

/** VocabularyVersions */
export const kVocabularySCI0 = 0;
export const kVocabularySCI1 = 1;

/**
 * @typedef {import('./grammar.js').ResultWord} ResultWord
 * @typedef {import('./grammar.js').ParseTreeNode} ParseTreeNode
 * @typedef {import('./grammar.js').ParseTreeBranch} ParseTreeBranch
 */

/**
 * @typedef {object} Suffix suffix_t
 * @property {number} class_mask the word class this suffix applies to
 * @property {number} result_class the word class a word is morphed to if it doesn't fail this check
 * @property {number} alt_suffix_length string length of the suffix
 * @property {number} word_suffix_length string length of the other suffix
 * @property {string} alt_suffix the alternative suffix
 * @property {string} word_suffix the suffix as used in the word vocabulary
 */

/**
 * @typedef {object} Synonym synonym_t
 * @property {number} replaceant the word group to replace
 * @property {number} replacement the replacement word group for this one
 */

/**
 * @typedef {object} AltInput
 * @property {string} _input
 * @property {string} _replacement
 * @property {number} _inputLength
 * @property {number} _replacementLength
 * @property {boolean} _prefix
 */

// Upper-case letters to lower case; the accented capitals of code page 437 to their small letters.
const lowerCaseMap = new Uint8Array(256);
for (let i = 0; i < 256; i++) lowerCaseMap[i] = (i >= 0x41 && i <= 0x5a) ? i + 0x20 : i;
lowerCaseMap[0x80] = 0x87;
lowerCaseMap[0x8e] = 0x84;
lowerCaseMap[0x8f] = 0x86;
lowerCaseMap[0x90] = 0x82;
lowerCaseMap[0x92] = 0x91;
lowerCaseMap[0x99] = 0x94;
lowerCaseMap[0x9a] = 0x81;
lowerCaseMap[0xa5] = 0xa4;

function hex(value, digits) {
  return (value >>> 0).toString(16).padStart(digits, '0');
}

/** Common::isAlnum: ASCII letters and digits only. */
function isAlnum(c) {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

/** The length of the NUL-terminated string at `offset`, or -1 when no NUL follows (strnlen == maxSize). */
function cstringLength(data, offset) {
  const end = data.indexOf(0, offset);
  return end < 0 ? -1 : end - offset;
}

function bytesToString(data, start, end) {
  let out = '';
  for (let i = start; i < end; i++) out += String.fromCharCode(data[i]);
  return out;
}

/**
 * SciEngine::hasParser: only SCI0, SCI01 and SCI1 EGA games used a parser, along with multilingual LSL3 and
 * SQ3 Amiga, which are SCI1 middle.
 * @param {object} s engine state
 * @returns {boolean}
 */
export function hasParser(s) {
  return s.sciVersion <= SciVersion.V1_EGA_ONLY || s.gameId === 'lsl3' || s.gameId === 'sq3';
}

// FIXME (ScummVM): Duplicated from said.cpp
function node_major(node) {
  return node.left.value;
}

function node_is_terminal(node) {
  return !!(node.right.right && node.right.right.type !== kParseTreeBranchNode);
}

function node_terminal_value(node) {
  return node.right.right.value;
}

function scanForMajor(tree, major) {
  if (node_is_terminal(tree)) {
    if (node_major(tree) === major) return tree;
    return null;
  }

  let ptr = tree.right;

  // Scan children
  while (ptr.right) {
    ptr = ptr.right;

    if (node_major(ptr.left) === major) return ptr.left;
  }

  if (major === 0x141) return null;

  // If not found, go into a 0x141 and try again
  tree = scanForMajor(tree, 0x141);
  if (!tree) return null;
  return scanForMajor(tree, major);
}

function _vocab_recursive_ptree_dump(tree, blanks) {
  const lbranch = tree.left;
  let rbranch = tree.right;
  let out = '';

  if (tree.type === kParseTreeLeafNode) {
    return 'vocab_dump_parse_tree: Error: consp is nil\n';
  }

  if (lbranch) {
    if (lbranch.type === kParseTreeBranchNode) {
      out += '\n';
      out += '    '.repeat(blanks);
      out += '(';
      out += _vocab_recursive_ptree_dump(lbranch, blanks + 1);
      out += ')\n';
      out += '    '.repeat(blanks);
    } else {
      out += hex(lbranch.value, 1);
    }
    out += ' ';
  }/* else out += 'nil'; */

  if (rbranch) {
    if (rbranch.type === kParseTreeBranchNode) {
      out += _vocab_recursive_ptree_dump(rbranch, blanks);
    } else {
      out += hex(rbranch.value, 1);
      while (rbranch.right) {
        rbranch = rbranch.right;
        out += `/${hex(rbranch.value, 1)}`;
      }
    }
  }/* else out += 'nil'; */

  return out;
}

/**
 * A parse tree as text, in the Lisp-like notation of ScummVM's debugger.
 * @param {string} tree_name name of the tree to dump (free-form)
 * @param {ParseTreeNode[]} nodes the nodes containing the parse tree; nodes[0] is the root
 * @returns {string}
 */
export function vocab_dump_parse_tree(tree_name, nodes) {
  return `(setq ${tree_name} \n'(${_vocab_recursive_ptree_dump(nodes[0], 1)}))\n`;
}

export class Vocabulary {
  /**
   * @param {object} s the engine state (see the engine contract); used: `resMan.find`, `sciVersion`, `gameId`,
   *   `warn`, and for multilingual games `sel.parseLang`, `readSelector`, `gameObject`
   * @param {boolean} [foreign] load the second language's vocabulary (resource numbers + 10)
   */
  constructor(s, foreign = false) {
    this.s = s;
    this._resMan = s.resMan;

    /** The parse tree. Accessed by said(). @type {ParseTreeNode[]} */
    this._parserNodes = createParseTreeNodes(VOCAB_TREE_NODES);

    /** The list of synonyms @type {Synonym[]} */
    this._synonyms = [];

    /** SciEngine::_vocabularyLanguage: the language this vocabulary was loaded for (1: English, the first) */
    this._vocabularyLanguage = 1; // we load english vocabulary on startup

    this._load(foreign);

    // The resources may be edited while the game runs: read them again, keeping the synonyms and the tree.
    this._resMan.onChange?.(({ type, number }) => {
      if (type !== ResourceType.Vocab) return;
      if (number === this._resourceIdWords || number === this._resourceIdSuffixes || number === this._resourceIdBranches ||
          number === VOCAB_RESOURCE_ALT_INPUTS || number === VOCAB_RESOURCE_SCI0_MAIN_VOCAB) {
        this._loadResources();
      }
    });
  }

  /** The body of ScummVM's constructor. */
  _load(foreign) {
    this._foreign = foreign;

    // Mark parse tree as unused
    for (const node of this._parserNodes) {
      node.type = 0;
      node.value = 0;
      node.left = null;
      node.right = null;
    }
    this._parserNodes[0].type = kParseTreeLeafNode;
    this._parserNodes[0].value = 0;
    this._parserNodes[0].right = null;

    this._synonyms = []; // No synonyms

    this._loadResources();

    /** The event passed to Parse() and later used by Said() (a heap address, 0: none) */
    this.parser_event = 0;
    /** If something has been correctly parsed */
    this.parserIsValid = false;

    this._pronounReference = 0x1000; // Non-existent word
  }

  /** The part of ScummVM's constructor that reads the resources. */
  _loadResources() {
    /** GNF rules used in the parser algorithm */
    this._parserRules = null;
    /** @type {Suffix[]} */
    this._parserSuffixes = [];
    /** @type {ParseTreeBranch[]} */
    this._parserBranches = [];
    /** word -> its class / group pairs @type {Map<string, ResultWord[]>} */
    this._parserWords = new Map();
    /** By first character of the input @type {AltInput[][]} */
    this._altInputs = [];

    if (this._resMan.find(ResourceType.Vocab, VOCAB_RESOURCE_SCI0_MAIN_VOCAB)) {
      this._vocabVersion = kVocabularySCI0;
      this._resourceIdWords = VOCAB_RESOURCE_SCI0_MAIN_VOCAB;
      this._resourceIdSuffixes = VOCAB_RESOURCE_SCI0_SUFFIX_VOCAB;
      this._resourceIdBranches = VOCAB_RESOURCE_SCI0_PARSE_TREE_BRANCHES;
    } else {
      this._vocabVersion = kVocabularySCI1;
      this._resourceIdWords = VOCAB_RESOURCE_SCI1_MAIN_VOCAB;
      this._resourceIdSuffixes = VOCAB_RESOURCE_SCI1_SUFFIX_VOCAB;
      this._resourceIdBranches = VOCAB_RESOURCE_SCI1_PARSE_TREE_BRANCHES;
    }

    if (this._foreign) {
      this._resourceIdWords += 10;
      this._resourceIdSuffixes += 10;
      this._resourceIdBranches += 10;
    }

    if (hasParser(this.s) && this.loadParserWords()) {
      this.loadSuffixes();
      if (this.loadBranches()) {
        // Now build a GNF grammar out of this
        this._parserRules = this.buildGNF();
      }
    } else {
      // Assuming that this game does not use a parser.
      this._parserRules = null;
    }

    this.loadAltInputs();
  }

  _warn(message) {
    this.s.warn?.(message);
  }

  /** reset parser status */
  reset() {
    this.parserIsValid = false; // Invalidate parser
    this.parser_event = 0; // Invalidate parser event
  }

  /**
   * SciEngine::checkVocabularySwitch: multilingual games switch the vocabulary with the game object's
   * `parseLang` property. ScummVM makes a new Vocabulary; here this one loads the other language and forgets
   * everything else, which is the same thing.
   */
  checkVocabularySwitch() {
    const s = this.s;
    let parserLanguage = 1;
    if (s.sel && s.sel.parseLang !== undefined && s.sel.parseLang !== -1) {
      parserLanguage = s.readSelector(s.gameObject, s.sel.parseLang);
    }

    if (parserLanguage !== this._vocabularyLanguage) {
      this._load(parserLanguage > 1);
      this.reset();
      this._vocabularyLanguage = parserLanguage;
    }
  }

  /**
   * Loads all words from the main vocabulary.
   * @returns {boolean} true on success, false on failure
   */
  loadParserWords() {
    const currentWord = new Uint8Array(VOCAB_MAX_WORDLENGTH);

    // First try to load the SCI0 vocab resource.
    const resource = this._resMan.find(ResourceType.Vocab, this._resourceIdWords);

    if (!resource) {
      this._warn('Could not find a main vocabulary');
      return false; // NOT critical: SCI1 games and some demos don't have one!
    }

    const size = resource.length;
    let resourceType = this._vocabVersion;

    if (resourceType === kVocabularySCI0) {
      if (size < 26 * 2) {
        this._warn('Invalid main vocabulary encountered: Much too small');
        return false;
      }
      // Check the alphabet-offset table for any content
      let alphabetNr;
      for (alphabetNr = 0; alphabetNr < 26; alphabetNr++) {
        if (resource[alphabetNr * 2] | (resource[alphabetNr * 2 + 1] << 8)) break;
      }
      // If all of them were empty, we are definitely seeing SCI01 vocab in disguise (e.g. pq2 japanese)
      if (alphabetNr === 26) {
        this._warn('SCI0: Found SCI01 vocabulary in disguise');
        resourceType = kVocabularySCI1;
      }
    }

    let seeker;
    if (resourceType === kVocabularySCI1) seeker = 255 * 2; // vocab.900 starts with 255 16-bit pointers which we don't use
    else seeker = 26 * 2; // vocab.000 starts with 26 16-bit pointers which we don't use

    if (size < seeker) {
      this._warn('Invalid main vocabulary encountered: Too small');
      return false;
      // Now this ought to be critical, but it'll just cause parse() and said() not to work
    }

    this._parserWords.clear();

    while (seeker < size) {
      let c;

      let currentWordPos = resource[seeker++]; // Parts of previous words may be re-used

      if (resourceType === kVocabularySCI1) {
        c = 1;
        while (seeker < size && currentWordPos < VOCAB_MAX_WORDLENGTH - 1 && c) {
          c = resource[seeker++];
          currentWord[currentWordPos++] = c;
        }
        if (seeker === size) {
          this._warn('SCI1: Vocabulary not usable, disabling');
          this._parserWords.clear();
          return false;
        }
      } else {
        do {
          if (seeker === size || currentWordPos >= VOCAB_MAX_WORDLENGTH - 1) {
            this._warn('SCI0: Vocabulary not usable, disabling');
            return false;
          }
          c = resource[seeker++];
          currentWord[currentWordPos++] = c & 0x7f; // 0x80 is used to terminate the string
        } while (c < 0x80);
      }

      // The three bytes of class and group must follow (ScummVM stops with an error when they don't).
      if (seeker + 3 > size) {
        this._warn('Vocabulary not usable, disabling');
        return false;
      }

      currentWord[currentWordPos] = 0;
      const word = bytesToString(currentWord, 0, currentWord.indexOf(0));

      // Now decode class and group:
      c = resource[seeker + 1];
      /** @type {ResultWord} */
      const newWord = {
        _class: (resource[seeker] << 4) | ((c & 0xf0) >> 4),
        _group: resource[seeker + 2] | ((c & 0x0f) << 8),
      };

      // SCI01 was the first version to support multiple class/group pairs
      // per word, so we clear the list in earlier versions
      // in earlier versions.
      let list = this._parserWords.get(word);
      if (!list) this._parserWords.set(word, list = []);
      if (this.s.sciVersion < SciVersion.V01) list.length = 0;

      // Add this to the list of possible class,group pairs for this word
      list.push(newWord);

      seeker += 3;
    }

    return true;
  }

  /**
   * Gets any word from the specified group. For debugging only.
   * @param {number} group group number
   * @returns {string}
   */
  getAnyWordFromGroup(group) {
    if (group === VOCAB_MAGIC_NUMBER_GROUP) return '{number}';
    if (group === VOCAB_MAGIC_NOTHING_GROUP) return '{nothing}';

    for (const [key, value] of this._parserWords) {
      for (const j of value) if (j._group === group) return key;
    }

    return '{invalid}';
  }

  /**
   * Loads all suffixes from the suffix vocabulary.
   * @returns {boolean} true on success, false on failure
   */
  loadSuffixes() {
    // Determine if we can find a SCI1 suffix vocabulary first
    const resource = this._resMan.find(ResourceType.Vocab, this._resourceIdSuffixes);
    if (!resource) return false; // No vocabulary found

    const size = resource.length;
    let seeker = 1;

    while (seeker < size - 1 && resource[seeker + 1] !== 0xff) {
      const suffix = { class_mask: 0, result_class: 0, alt_suffix_length: 0, word_suffix_length: 0, alt_suffix: '', word_suffix: '' };

      suffix.alt_suffix_length = cstringLength(resource, seeker);
      // ScummVM stops with an error here; a suffix list cut short is used as far as it goes.
      if (suffix.alt_suffix_length < 0 || seeker + suffix.alt_suffix_length + 3 > size) {
        this._warn(`Vocabulary alt appears truncated for suffix ${this._parserSuffixes.length} at ${seeker}`);
        break;
      }
      suffix.alt_suffix = bytesToString(resource, seeker, seeker + suffix.alt_suffix_length);
      seeker += suffix.alt_suffix_length + 1; // Hit end of string

      suffix.result_class = ((resource[seeker] << 8) | resource[seeker + 1]) << 16 >> 16; // int16 BE
      seeker += 2;

      // Beginning of next string - skip leading '*'
      seeker++;

      // The QFG2 demo vocab is truncated at the end. Check for such cases here
      if (seeker >= size) {
        this._warn(`Vocabulary word is truncated for suffix ${this._parserSuffixes.length} at ${seeker}`);
        break;
      }

      suffix.word_suffix_length = cstringLength(resource, seeker);
      if (suffix.word_suffix_length < 0 || seeker + suffix.word_suffix_length + 3 > size) {
        this._warn(`Vocabulary word appears truncated for suffix ${this._parserSuffixes.length} at ${seeker}`);
        break;
      }
      suffix.word_suffix = bytesToString(resource, seeker, seeker + suffix.word_suffix_length);
      seeker += suffix.word_suffix_length + 1;

      suffix.class_mask = (resource[seeker] << 8) | resource[seeker + 1]; // uint16 BE
      seeker += 3; // Next entry

      this._parserSuffixes.push(suffix);
    }

    return true;
  }

  /**
   * Retrieves all grammar rules from the resource data.
   * @returns {boolean} true on success, false on error
   */
  loadBranches() {
    const resource = this._resMan.find(ResourceType.Vocab, this._resourceIdBranches);

    this._parserBranches = [];

    if (!resource) return false; // No parser tree data found

    const branches_nr = Math.floor(resource.length / 20);

    if (branches_nr === 0) {
      this._warn('Parser tree data is empty');
      return false;
    }

    for (let i = 0; i < branches_nr; i++) {
      const base = i * 20;
      const branch = { id: 0, data: new Array(10).fill(0) };

      branch.id = (resource[base] | (resource[base + 1] << 8)) << 16 >> 16; // int16 LE

      for (let k = 0; k < 9; k++) branch.data[k] = resource[base + 2 + 2 * k] | (resource[base + 3 + 2 * k] << 8);

      branch.data[9] = 0; // Always terminate

      this._parserBranches.push(branch);
    }

    if (!this._parserBranches[branches_nr - 1].id) { // branch lists may be terminated by empty rules
      this._parserBranches.pop();
    }

    return true;
  }

  /**
   * Retrieves all alternative input combinations from vocab 913.
   * @returns {boolean} true on success, false on error
   */
  loadAltInputs() {
    const resource = this._resMan.find(ResourceType.Vocab, VOCAB_RESOURCE_ALT_INPUTS);

    if (!resource) return true; // it's not a problem if this resource doesn't exist

    let it = 0;
    const end = resource.length;

    this._altInputs = [];
    for (let i = 0; i < 256; i++) this._altInputs.push([]);

    while (it !== end && resource[it]) {
      const t = { _input: '', _replacement: '', _inputLength: 0, _replacementLength: 0, _prefix: false };

      let l = cstringLength(resource, it);
      // ScummVM stops with an error here and below; a list cut short is used as far as it goes.
      if (l < 0) {
        this._warn(`Alt input appears truncated at ${it}`);
        break;
      }
      t._input = bytesToString(resource, it, it + l);
      t._inputLength = l;
      it += l + 1;

      l = cstringLength(resource, it);
      if (l < 0) {
        this._warn(`Alt input replacement appears truncated at ${it}`);
        break;
      }
      t._replacement = bytesToString(resource, it, it + l);
      t._replacementLength = l;
      it += l + 1;

      // The next input starts with this one (strncmp over this input's length).
      if (it + t._inputLength <= end && bytesToString(resource, it, it + t._inputLength) === t._input) {
        t._prefix = true;
      } else {
        t._prefix = false;
      }

      const firstChar = t._input.charCodeAt(0);
      this._altInputs[firstChar].unshift(t);
    }

    return true;
  }

  /**
   * Check text input against alternative inputs.
   * @param {string} text the text to process
   * @param {number} cursorPos the cursor position
   * @returns {{changed: boolean, text: string, cursorPos: number}} `changed` is true if anything changed;
   *   `text` and `cursorPos` are the new values
   */
  checkAltInput(text, cursorPos) {
    const s = this.s;
    const unchanged = { changed: false, text, cursorPos };
    if (!this._altInputs.length) return unchanged;
    if (!s.sel || s.sel.parseLang === undefined || s.sel.parseLang === -1) return unchanged;
    if (s.readSelector(s.gameObject, s.sel.parseLang) === 1) return unchanged;

    let ret = false;
    let loopCount = 0;
    let changed;
    do {
      changed = false;

      const t = text;
      const tlen = text.length;

      for (let p = 0; p < tlen && !changed; ++p) {
        const c = t.charCodeAt(p) & 0xff;
        if (c >= this._altInputs.length || !this._altInputs[c].length) continue;
        for (const i of this._altInputs[c]) {
          if (p + i._inputLength > tlen) continue;
          if (i._prefix && cursorPos > p && cursorPos <= p + i._inputLength) continue;
          if (t.startsWith(i._input, p)) {
            // replace
            if (cursorPos > p + i._inputLength) {
              cursorPos += i._replacementLength - i._inputLength;
            } else if (cursorPos > p) {
              cursorPos = p + i._replacementLength;
            }

            text = text.slice(0, p) + i._replacement + text.slice(p + i._inputLength);

            changed = true;
            ret = true;
            break;
          }
        }
      }
    } while (changed && loopCount++ < 10);

    return { changed: ret, text, cursorPos };
  }

  /**
   * Looks up a single word in the words and suffixes list.
   * We assume that `word` is an already lowercased word.
   * @param {string} word the word to look up
   * @returns {ResultWord[]} the list of matches (copies: the caller may change them)
   */
  lookupWord(word) {
    /** @type {ResultWord[]} */
    const retval = [];
    const word_len = word.length;

    // Remove all dashes from tempword
    const tempword = word.replaceAll('-', '');

    // Look it up:
    let dict_words = this._parserWords.get(tempword);

    // Match found? Return it!
    if (dict_words) {
      // SCI01 was the first version to support
      // multiple matches, so no need to look further
      // in earlier versions.

      // In versions that do support multiple matches, it seems
      // that SSCI also aborts early when it finds an exact match in the
      // dictionary.
      return dict_words.map((w) => ({ _class: w._class, _group: w._group }));
    }

    // Now try all suffixes
    for (const suffix of this._parserSuffixes) {
      if (suffix.alt_suffix_length <= word_len) {
        const suff_index = word_len - suffix.alt_suffix_length;
        // Offset of the start of the suffix

        if (word.startsWith(suffix.alt_suffix, suff_index)) { // Suffix matched!
          // Terminate word at suffix start position...:
          // ...and append "correct" suffix
          const tempword2 = word.slice(0, Math.min(word_len, suff_index)) + suffix.word_suffix;

          dict_words = this._parserWords.get(tempword2);

          if (dict_words) {
            for (const j of dict_words) {
              if (j._class & suffix.class_mask) { // Found it?
                // Use suffix class
                retval.push({ _class: suffix.result_class, _group: j._group });

                // SCI01 was the first version to support
                // multiple matches, so no need to look further
                // in earlier versions.
                if (this.s.sciVersion < SciVersion.V01) return retval;
              }
            }
          }
        }
      }
    }

    if (retval.length) return retval;

    // No match so far? Check if it's a number.
    if (this.s.sciVersion > SciVersion.V0_EARLY) {
      // strtol(tempword) >= 0 with nothing left over: do we have a complete number here?
      if (/^[0-9]+$/.test(tempword)) {
        retval.push({ _class: VOCAB_CLASS_NOUN << 4, _group: VOCAB_MAGIC_NUMBER_GROUP });
      }
    }

    return retval;
  }

  /**
   * Tokenizes a string and compiles it into word lists.
   * @param {string} sentence the sentence to examine
   * @returns {{result: boolean, words: ResultWord[][], error: ?string}} `result` is true on success, with
   *   `words` holding the readings of each word (it may be empty: the sentence had no useful words). On
   *   failure `result` is false, `words` is empty and `error` is the offending word.
   */
  tokenizeString(sentence) {
    /** @type {ResultWord[][]} */
    const retval = [];
    let currentWord = '';
    let pos_in_sentence = 0;
    let c;
    const lcMap = lowerCaseMap;

    do {
      // A JS string has no terminator: the end reads as NUL.
      c = pos_in_sentence < sentence.length ? sentence.charCodeAt(pos_in_sentence) & 0xff : 0;
      pos_in_sentence++;

      if (isAlnum(c) || (c === 0x2d && currentWord.length) || (c >= 0x80)) {
        currentWord += String.fromCharCode(lcMap[c]);
      } else if (c === 0x20 || c === 0) {
        // Continue on this word. Words may contain a '-', but may not start with
        // one.

        if (currentWord.length) { // Finished a word?
          // Look it up
          const lookup_result = this.lookupWord(currentWord);

          if (!lookup_result.length) { // Not found?
            // Set the offending word
            // And return with error
            return { result: false, words: [], error: currentWord };
          }

          // Copy into list
          retval.push(lookup_result);
        }

        currentWord = '';
      }
    } while (c); // Until terminator is hit

    return { result: true, words: retval, error: null };
  }

  /**
   * Builds a parse tree from a list of words, using a set of Greibach Normal Form rules.
   * @param {ResultWord[][]} words the words to build the tree from
   * @param {?function(string): void} [verbose] set for debugging: receives the text ScummVM prints
   * @returns {number} 0 on success, 1 if the tree couldn't be built in VOCAB_TREE_NODES nodes or if the
   *   sentence structure in 'words' is not part of the language described by the grammar
   */
  parseGNF(words, verbose = null) {
    return parseGNF(this._parserNodes, words, this._parserBranches, this._parserRules, verbose, (m) => this._warn(m));
  }

  /**
   * Constructs the Greibach Normal Form of the grammar supplied in the branches.
   * @param {?function(string): void} [verbose] set for debugging: receives the text ScummVM prints. If set,
   *   nothing is returned
   * @returns {?object[]} the GNF rules describing the same language that was described by the branches
   */
  buildGNF(verbose = null) {
    return buildGNF(this._parserBranches, verbose, (m) => this._warn(m));
  }

  /** The grammar in strict GNF as text (ScummVM's debugger command "parse_grammar"). */
  dumpGNF() {
    let out = '';
    this.buildGNF((text) => { out += text; });
    return out;
  }

  /**
   * Find and store reference for future pronouns
   * @returns {boolean}
   */
  storePronounReference() {
    if (!this.parserIsValid) throw new Error('Parser: storePronounReference() without a valid parse tree');

    let ptr = scanForMajor(this._parserNodes[0], 0x142); // 0x142 = object?

    while (ptr && !node_is_terminal(ptr)) ptr = scanForMajor(ptr, 0x141);

    if (!ptr) return false;

    this._pronounReference = node_terminal_value(ptr);

    return true;
  }

  /**
   * Replace pronouns by stored reference
   * @param {ResultWord[][]} words
   */
  replacePronouns(words) {
    if (this._pronounReference === 0x1000) return;

    for (const i of words) {
      for (const j of i) {
        if (j._class & (VOCAB_CLASS_PRONOUN << 4)) {
          j._class = VOCAB_CLASS_NOUN << 4;
          j._group = this._pronounReference;
        }
      }
    }
  }

  /**
   * Deciphers a said block. For debugging only.
   * @param {Uint8Array} data the said spec
   * @param {number} [offset] where it starts in `data`
   * @returns {string} e.g. `look{3f8} /door{81e} [<{nothing}{ffe} ]`
   */
  debugDecipherSaidBlock(data, offset = 0) {
    let first = true;
    let nextItem;
    let addr = offset;
    let out = '';

    do {
      nextItem = data[addr++];
      if (nextItem !== 0xff) {
        if ((!first) && (nextItem !== 0xf0)) out += ' ';
        first = false;

        if (nextItem < 0xf0) {
          nextItem = (nextItem << 8) | data[addr++];
          out += `${this.getAnyWordFromGroup(nextItem)}{${hex(nextItem, 3)}}`;

          nextItem = 0; // Make sure that group 0xff doesn't abort
        } else {
          switch (nextItem) {
            case 0xf0: out += ','; break;
            case 0xf1: out += '&'; break;
            case 0xf2: out += '/'; break;
            case 0xf3: out += '('; break;
            case 0xf4: out += ')'; break;
            case 0xf5: out += '['; break;
            case 0xf6: out += ']'; break;
            case 0xf7: out += '#'; break;
            case 0xf8: out += '<'; break;
            case 0xf9: out += '>'; break;
            default: break;
          }
        }
      }
    } while (nextItem !== 0xff && addr < data.length);

    return out;
  }

  /** The parser suffixes as text. */
  printSuffixes() {
    let out = '';
    let i = 0;
    for (const suf of this._parserSuffixes) {
      out += `${String(i).padStart(4)}: (${hex(suf.class_mask, 3)}) -${suf.word_suffix.padStart(12)}  =>  -${suf.alt_suffix.padStart(12)} (${hex(suf.result_class, 3)})\n`;
      ++i;
    }
    return out;
  }

  /** The parser words as text. */
  printParserWords() {
    let out = '';
    let n = 0;
    for (const [key, value] of this._parserWords) {
      for (const j of value) {
        out += `${String(n).padStart(4)}: ${hex(j._class, 3)} [${hex(j._group, 3)}] ${key.padStart(20)} |`;
        if (n % 3 === 0) out += '\n';
        n++;
      }
    }

    return `${out}\n`;
  }

  getParserBranchesSize() { return this._parserBranches.length; }

  /** @returns {ParseTreeBranch} */
  getParseTreeBranch(number) { return this._parserBranches[number]; }

  /**
   * Adds a new synonym to the list
   * @param {Synonym} syn
   */
  addSynonym(syn) { this._synonyms.push({ replaceant: syn.replaceant & 0xffff, replacement: syn.replacement & 0xffff }); }

  /** Clears the list of synonyms */
  clearSynonyms() { this._synonyms = []; }

  /**
   * Synonymizes a token list
   * @param {ResultWord[][]} words the word list to synonymize
   */
  synonymizeTokens(words) {
    if (!this._synonyms.length) return; // No synonyms: Nothing to check

    for (const i of words) {
      for (const j of i) {
        for (const sync of this._synonyms) {
          if (j._group === sync.replaceant) j._group = sync.replacement;
        }
      }
    }
  }

  /**
   * The first `num` nodes of the parse tree as text.
   * @param {number} num
   * @returns {string}
   */
  printParserNodes(num) {
    let out = '';
    const index = (node) => (node ? hex(this._parserNodes.indexOf(node), 3) : 'nil');

    for (let i = 0; i < Math.min(num, VOCAB_TREE_NODES); i++) {
      const node = this._parserNodes[i];
      out += ` Node ${hex(i, 3)}: `;
      if (node.type === kParseTreeLeafNode) {
        out += `Leaf: ${hex(node.value, 4)}\n`;
      } else {
        // ScummVM prints the addresses of the children; their node numbers say more.
        out += `Branch: ->${index(node.left)}, ->${index(node.right)}\n`;
      }
    }
    return out;
  }

  /** The parse tree of the last sentence as text. */
  dumpParseTree() {
    return vocab_dump_parse_tree('parse-tree', this._parserNodes);
  }

  /**
   * Writes parse nodes from a token list (the worker of ScummVM's debugger command "set_parse_nodes").
   * @param {{i: number, pos: number, messages: string[]}} state `i`: the next token of argv, `pos`: the last
   *   node written; error messages are added to `messages`
   * @param {number} type the kParse... type of the token just read
   * @param {number} nr its value, for kParseNumber
   * @param {string[]} argv the tokens: "(", ")", "nil" or a number
   * @returns {number} the node written, or -1 on error
   */
  parseNodes(state, type, nr, argv) {
    let nextToken = 0;
    let nextValue = 0;
    const argc = argv.length;

    if (type === kParseNil) return 0;

    if (state.pos + 1 >= VOCAB_TREE_NODES) {
      state.messages.push(`Too many nodes (the tree has ${VOCAB_TREE_NODES})\n`);
      return -1;
    }

    if (type === kParseNumber) {
      state.pos += 1;
      this._parserNodes[state.pos].type = kParseTreeLeafNode;
      this._parserNodes[state.pos].value = nr;
      this._parserNodes[state.pos].right = null;
      return state.pos;
    }
    if (type === kParseEndOfInput) {
      state.messages.push('Unbalanced parentheses\n');
      return -1;
    }
    if (type === kParseClosingParenthesis) {
      state.messages.push(`Syntax error at token ${state.i}\n`);
      return -1;
    }

    const oldPos = ++state.pos;
    this._parserNodes[oldPos].type = kParseTreeBranchNode;

    for (let j = 0; j <= 1; j++) {
      if (state.i === argc) {
        nextToken = kParseEndOfInput;
      } else {
        const token = argv[state.i++];

        if (token === '(') {
          nextToken = kParseOpeningParenthesis;
        } else if (token === ')') {
          nextToken = kParseClosingParenthesis;
        } else if (token === 'nil') {
          nextToken = kParseNil;
        } else {
          nextValue = Number(token) | 0; // strtol(token, nullptr, 0): decimal or 0x... hex
          nextToken = kParseNumber;
        }
      }

      const newPos = this.parseNodes(state, nextToken, nextValue, argv);

      if (newPos === -1) return -1;

      if (j === 0) this._parserNodes[oldPos].left = this._parserNodes[newPos];
      else this._parserNodes[oldPos].right = this._parserNodes[newPos];
    }

    const token = argv[state.i++];
    if (token !== ')') state.messages.push(`Expected ')' at token ${state.i}\n`);

    return oldPos;
  }

  /**
   * Sets the contents of all parse nodes from a list of tokens (ScummVM's debugger command "set_parse_nodes").
   * @param {string[]} argv tokens "(", ")", "nil" or numbers, e.g. `['(', '0x141', '(', ... ')', ')']`
   * @returns {string} the dump of the new tree, or the error messages
   */
  setParseNodes(argv) {
    const state = { i: 0, pos: -1, messages: [] };
    let nextToken = 0;
    let nextValue = 0;

    const token = argv[state.i++];

    if (token === '(') {
      nextToken = kParseOpeningParenthesis;
    } else if (token === ')') {
      nextToken = kParseClosingParenthesis;
    } else if (token === 'nil') {
      nextToken = kParseNil;
    } else {
      nextValue = Number(token) | 0;
      nextToken = kParseNumber;
    }

    if (this.parseNodes(state, nextToken, nextValue, argv) === -1) return state.messages.join('');

    return state.messages.join('') + this.dumpParseTree();
  }

  /**
   * Save vocabulary data. ScummVM saves the synonyms only and keeps whatever parse was current; here the
   * parse is saved too, so that restoring a game gives the same state every time.
   * @returns {object} structured-cloneable
   */
  saveState() {
    const count = this._parserNodes.length;
    const types = new Uint8Array(count);
    const values = new Int32Array(count);
    const lefts = new Int16Array(count);
    const rights = new Int16Array(count);
    const indexOf = new Map(this._parserNodes.map((node, i) => [node, i]));
    for (let i = 0; i < count; i++) {
      const node = this._parserNodes[i];
      types[i] = node.type;
      values[i] = node.value;
      lefts[i] = node.left ? indexOf.get(node.left) : -1;
      rights[i] = node.right ? indexOf.get(node.right) : -1;
    }
    return {
      synonyms: this._synonyms.map((syn) => ({ replaceant: syn.replaceant, replacement: syn.replacement })),
      vocabularyLanguage: this._vocabularyLanguage,
      parser_event: this.parser_event,
      parserIsValid: this.parserIsValid,
      pronounReference: this._pronounReference,
      parserNodes: { types, values, lefts, rights },
    };
  }

  /**
   * Load vocabulary data.
   * @param {object} state what saveState() returned
   */
  loadState(state) {
    const language = state.vocabularyLanguage ?? 1;
    if (language !== this._vocabularyLanguage) {
      this._load(language > 1);
      this._vocabularyLanguage = language;
    }

    this._synonyms = (state.synonyms ?? []).map((syn) => ({ replaceant: syn.replaceant, replacement: syn.replacement }));
    this.parser_event = state.parser_event ?? 0;
    this.parserIsValid = !!state.parserIsValid;
    this._pronounReference = state.pronounReference ?? 0x1000;

    const saved = state.parserNodes;
    if (saved) {
      const count = Math.min(this._parserNodes.length, saved.types.length);
      const nodeAt = (i) => (i >= 0 && i < count ? this._parserNodes[i] : null);
      for (let i = 0; i < count; i++) {
        const node = this._parserNodes[i];
        node.type = saved.types[i];
        node.value = saved.values[i];
        node.left = nodeAt(saved.lefts[i]);
        node.right = nodeAt(saved.rights[i]);
      }
    } else {
      // Without a tree nothing can have been parsed.
      this.parserIsValid = false;
    }
  }
}
