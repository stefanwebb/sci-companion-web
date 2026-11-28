// Character-level scanner shared by the SCI Script and SCI Studio parsers, plus a tolerant
// tokenizer for editor syntax highlighting.
//
// SCICompanion's parsers are scannerless (Compile/ParserCommon.h, StudioSyntaxParser.h): every
// grammar rule skips whitespace and comments and then matches characters directly, and several
// lexical rules only make sense in context ("-" can start a number, an identifier such as "-info-",
// or be an operator; "sci.sh" is only a single token after (include ...)). The Scanner below ports
// those primitive matchers one for one so the parsers accept exactly what the originals accept.

import {
  sciOperators, sciStatementKeywords, sciTopLevelKeywords, sciClassLevelKeywords,
  studioKeywords, studioOperators,
} from './operators.js';

/** The text SCICompanion looks for in the first line of a file to identify SCI Script. */
export const SCI_LANGUAGE_MARKER = 'Sierra Script';

// DOS alt-key scan codes, in a..z order (ParserCommon.cpp `AltKeys`).
const ALT_KEYS = [30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44];

export const isSpace = (c) => c === 32 || (c >= 9 && c <= 13);
export const isDigit = (c) => c >= 48 && c <= 57;
export const isAlpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
export const isAlnum = (c) => isAlpha(c) || isDigit(c);
export const isXDigit = (c) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const hexValue = (c) => (c <= 57 ? c - 48 : (c | 32) - 87);
const toUpper = (c) => (c >= 97 && c <= 122 ? c - 32 : c);

const sciOperatorsLongestFirst = [...sciOperators].sort((a, b) => b.length - a.length);

/**
 * Sniffs which syntax a source file is written in, the way SCICompanion does: a file is SCI Script
 * if its first line is a `;` comment containing "Sierra Script"; anything else is SCI Studio syntax.
 * @param {string} text
 * @returns {'sci'|'studio'}
 */
export function detectLanguage(text) {
  let end = text.indexOf('\n');
  if (end < 0) end = text.length;
  const firstLine = text.slice(text.charCodeAt(0) === 0xfeff ? 1 : 0, end);
  return firstLine.includes(';') && firstLine.includes(SCI_LANGUAGE_MARKER) ? 'sci' : 'studio';
}

/** @param {string} filename @returns {boolean} true for .sh / .shm (headers: only defines and includes). */
export function isHeaderFilename(filename) {
  return /\.(sh|shm)$/i.test(filename || '');
}

export class Scanner {
  /**
   * @param {string} text
   * @param {{ cppComments?: boolean }} [options] cppComments: `//` and `/* *\/` (SCI Studio) instead of `;`.
   */
  constructor(text, { cppComments = false } = {}) {
    this.text = text;
    this.len = text.length;
    this.pos = 0;
    this.cpp = cppComments;
    /** @type {object[]} Comment nodes in the order found (sort by pos.offset before use). */
    this.comments = [];
    this._commentOffsets = new Set();
    this._prevCommentEnd = -1;
    this._ws = new Int32Array(this.len + 1).fill(-1);
    this._preWs = -1;
    this._postWs = -1;
    this.lineStarts = [0];
    for (let i = 0; i < this.len; i++) if (text.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
  }

  /** @returns {{ line: number, col: number, offset: number }} 1-based line and column. */
  locate(offset) {
    const ls = this.lineStarts;
    let lo = 0;
    let hi = ls.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ls[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return { line: lo + 1, col: offset - ls[lo] + 1, offset };
  }

  /** 0-based on-screen column of an offset, expanding tabs (SCICompanion uses 4). */
  visualColumn(offset, tabSize = 4) {
    const start = this.lineStarts[this.locate(offset).line - 1];
    let col = 0;
    for (let i = start; i < offset; i++) {
      col = this.text.charCodeAt(i) === 9 ? col + tabSize - (col % tabSize) : col + 1;
    }
    return col;
  }

  get eof() { return this.pos >= this.len; }
  /** Char code at pos + i (NaN past the end). */
  code(i = 0) { return this.text.charCodeAt(this.pos + i); }
  startsWith(s) { return this.text.startsWith(s, this.pos); }

  _addComment(start, end) {
    if (this._commentOffsets.has(start)) return;
    this._commentOffsets.add(start);
    const text = this.text;
    // "Trailing" means there is code before the comment on its line (an earlier comment is not code).
    let lineStart = this.lineStarts[this.locate(start).line - 1];
    if (this._prevCommentEnd > lineStart && this._prevCommentEnd <= start) lineStart = this._prevCommentEnd;
    this._prevCommentEnd = end;
    let trailing = false;
    for (let i = lineStart; i < start; i++) {
      if (!isSpace(text.charCodeAt(i))) { trailing = true; break; }
    }
    const raw = text.slice(start, end).replace(/[ \t\r]+$/, '');
    let kind;
    if (trailing) kind = 'positioned';
    else if (this.cpp) kind = raw.startsWith('/*') ? 'leftJustified' : 'indented';
    else kind = raw.startsWith(';;;') ? 'leftJustified' : 'indented';
    this.comments.push({
      type: 'Comment', text: raw, kind,
      pos: this.locate(start), end: this.locate(start + raw.length),
      visualColumn: this.visualColumn(start),
    });
  }

  /** Skips whitespace and comments (collecting the comments). Memoized, so backtracking is cheap. */
  skipWs() {
    const from = this.pos;
    const cached = this._ws[from];
    if (cached >= 0) {
      if (cached > from) { this._preWs = from; this._postWs = cached; }
      this.pos = cached;
      return;
    }
    const text = this.text;
    const len = this.len;
    let p = from;
    for (;;) {
      while (p < len && isSpace(text.charCodeAt(p))) p++;
      const c = text.charCodeAt(p);
      if (!this.cpp) {
        if (c !== 59 /* ; */) break;
        const start = p;
        while (p < len && text.charCodeAt(p) !== 10) p++;
        this._addComment(start, p);
      } else {
        if (c !== 47 /* / */) break;
        const c2 = text.charCodeAt(p + 1);
        if (c2 === 47) {
          const start = p;
          while (p < len && text.charCodeAt(p) !== 10) p++;
          this._addComment(start, p);
        } else if (c2 === 42 /* * */) {
          const start = p;
          const close = text.indexOf('*/', p + 2);
          p = close < 0 ? len : close + 2;
          this._addComment(start, p);
        } else break;
      }
    }
    this._ws[from] = p;
    if (p > from) { this._preWs = from; this._postWs = p; }
    this.pos = p;
  }

  /**
   * The current position, or - if nothing has been consumed since the last whitespace skip - the
   * position before that whitespace. This is where the previous token ended, i.e. the end offset
   * for a node whose last token has just been read.
   */
  tightPos() {
    return this.pos === this._postWs ? this._preWs : this.pos;
  }

  /** Matches literal text at pos. */
  match(s) {
    if (this.text.startsWith(s, this.pos)) { this.pos += s.length; return true; }
    return false;
  }

  /** KeywordP: literal text that is not followed by an alphanumeric character. */
  keyword(k) {
    if (this.text.startsWith(k, this.pos) && !isAlnum(this.text.charCodeAt(this.pos + k.length))) {
      this.pos += k.length;
      return true;
    }
    return false;
  }

  peekKeyword(k) {
    return this.text.startsWith(k, this.pos) && !isAlnum(this.text.charCodeAt(this.pos + k.length));
  }

  /**
   * SelectorP: [A-Za-z_-][A-Za-z0-9_-]* containing at least one letter (SCI Script identifiers and
   * selector names: "-info-" and "b-moveCnt" are single tokens). Returns null (pos unchanged) on no match.
   */
  selector() {
    const text = this.text;
    let p = this.pos;
    let c = text.charCodeAt(p);
    let hadAlpha = isAlpha(c);
    if (!(hadAlpha || c === 95 || c === 45)) return null;
    p++;
    for (;;) {
      c = text.charCodeAt(p);
      if (isAlpha(c)) hadAlpha = true;
      else if (!(isDigit(c) || c === 95 || c === 45)) break;
      p++;
    }
    if (!hadAlpha) return null;
    const s = text.slice(this.pos, p);
    this.pos = p;
    return s;
  }

  /** AlphanumP / ExtractToken: [A-Za-z_][A-Za-z0-9_]* */
  alphanum() {
    const text = this.text;
    let p = this.pos;
    let c = text.charCodeAt(p);
    if (!(isAlpha(c) || c === 95)) return null;
    p++;
    while (isAlnum(c = text.charCodeAt(p)) || c === 95) p++;
    const s = text.slice(this.pos, p);
    this.pos = p;
    return s;
  }

  /** FilenameP: [A-Za-z0-9_][A-Za-z0-9_.]* (unquoted file names after include / use). */
  filename() {
    const text = this.text;
    let p = this.pos;
    let c = text.charCodeAt(p);
    if (!(isAlnum(c) || c === 95)) return null;
    p++;
    while (isAlnum(c = text.charCodeAt(p)) || c === 95 || c === 46) p++;
    const s = text.slice(this.pos, p);
    this.pos = p;
    return s;
  }

  /** AsmInstructionP's character rule (the caller checks the opcode table). */
  asmWord() {
    const text = this.text;
    let p = this.pos;
    let c = text.charCodeAt(p);
    if (!(isAlpha(c) || c === 95 || c === 38 || c === 45 || c === 43)) return null;
    p++;
    while (isAlnum(c = text.charCodeAt(p)) || c === 95 || c === 63) p++;
    const s = text.slice(this.pos, p);
    this.pos = p;
    return s;
  }

  /**
   * The SCI Script operator at pos, if any. Operators must be followed by whitespace: `(++ i)`,
   * never `(++i)`. Does not advance.
   * @returns {string|null}
   */
  peekSciOperator() {
    for (const op of sciOperatorsLongestFirst) {
      if (this.text.startsWith(op, this.pos) && isSpace(this.text.charCodeAt(this.pos + op.length))) return op;
    }
    return null;
  }

  /** Studio OperatorP: literal text not followed by another operator character. */
  studioOperator(op) {
    if (!this.text.startsWith(op, this.pos)) return false;
    const next = this.text[this.pos + op.length];
    if (next === '|' || next === '&' || next === '=' || next === '<' || next === '>') return false;
    this.pos += op.length;
    return true;
  }

  /**
   * Integer literal. SCI Script (extended=true): decimal, -decimal, $hex, %binary and character
   * literals (`a `^c `@x `#n). SCI Studio: decimal, -decimal, $hex.
   * @returns {null | { value: number, negative: boolean, hex: boolean, raw?: string } | { error: string }}
   *   null when there is no number here (pos unchanged). `value` is the 16-bit unsigned value.
   */
  integer(extended = true) {
    const text = this.text;
    const start = this.pos;
    let p = start;
    let i = 0;
    let neg = false;
    let hex = false;
    let ok = false;
    let special = false; // binary or character literal: remember the spelling
    const c = text.charCodeAt(p);
    if (c === 36 /* $ */) {
      hex = true;
      p++;
      while (isXDigit(text.charCodeAt(p)) && i <= 0xffff) { i = i * 16 + hexValue(text.charCodeAt(p)); ok = true; p++; }
    } else if (extended && c === 37 /* % */) {
      hex = true;
      special = true;
      p++;
      let d = text.charCodeAt(p);
      while ((d === 48 || d === 49) && i <= 0xffff) { i = i * 2 + (d - 48); ok = true; p++; d = text.charCodeAt(p); }
    } else if (extended && c === 96 /* ` */) {
      special = true;
      p++;
      const v = text.charCodeAt(p);
      if (Number.isNaN(v)) return null;
      p++;
      if (v === 64 /* @ : alt key */) {
        const index = toUpper(text.charCodeAt(p)) - 65;
        p++;
        if (index >= 0 && index < 26) { i = ALT_KEYS[index] << 8; ok = true; }
      } else if (v === 35 /* # : function key */) {
        i = toUpper(text.charCodeAt(p));
        if (Number.isNaN(i)) return null;
        p++;
        if (i === 48) i += 10; // F10 is `#0
        i = ((i - 49 + 0x3b) << 8) & 0xffff;
        ok = true;
      } else if (v === 94 /* ^ : control key */) {
        i = toUpper(text.charCodeAt(p)) - 64;
        if (Number.isNaN(i)) return null;
        p++;
        ok = true;
      } else {
        i = toUpper(v);
        ok = true;
      }
    } else {
      if (c === 45 /* - */) { neg = true; p++; }
      while (isDigit(text.charCodeAt(p)) && i <= 0xffff) { i = i * 10 + (text.charCodeAt(p) - 48); ok = true; p++; }
    }
    if (!ok) return null;
    if (i > 0xffff) {
      // Swallow the rest of the digits so the error covers the whole literal.
      while (isAlnum(text.charCodeAt(p))) p++;
      return { error: 'Number too large. Largest 16-bit number is 65535.', length: p - start };
    }
    if (isAlnum(text.charCodeAt(p))) return null; // e.g. "12abc" or "-5x" is not a number
    if (neg) i = -i;
    if (i < -32768) return { error: 'Number too small. Smallest 16-bit number is -32768.', length: p - start };
    this.pos = p;
    const value = i & 0xffff;
    const result = { value, negative: neg && value !== 0, hex };
    if (special) {
      // Remember the spelling of binary / character literals (not `<space>: that cannot be written back safely).
      const raw = text.slice(start, p);
      if (!/\s/.test(raw)) result.raw = raw;
    }
    return result;
  }

  /**
   * SCI Script string ("..." or {...}): runs of whitespace collapse to one space, `_` is a forced
   * space, and `\n \t \_ \<quote> \hh` (two hex digits) are escapes. Port of _ReadStringSCI.
   * @returns {null | { value: string } | { unterminated: true }} null if pos is not at `open`.
   */
  stringSCI(open, close) {
    const text = this.text;
    if (text[this.pos] !== open) return null;
    const q2 = close.charCodeAt(0);
    let p = this.pos;
    let str = '';
    let prev = 0;
    let escape = false;
    let addedSpace = false;
    let secondHex = false;
    let hex = 0;
    let ch;
    for (;;) {
      p++;
      ch = text.charCodeAt(p);
      if (Number.isNaN(ch)) return { unterminated: true };
      if (ch === q2 && prev !== 92) break;
      prev = ch;
      let normal = true;
      if (secondHex) {
        if (isXDigit(ch)) str += String.fromCharCode(hex * 16 + hexValue(ch));
        normal = false;
      }
      secondHex = false;
      if (escape) {
        normal = false;
        if (ch === 110) str += '\n';
        else if (ch === 116) str += '\t';
        else if (ch === 95) str += '_';
        else if (ch === q2) str += close;
        else if (isXDigit(ch)) { hex = hexValue(ch); secondHex = true; } else { str += '\\'; normal = true; }
      }
      escape = false;
      if (normal) {
        if (isSpace(ch)) {
          if (!addedSpace) str += ' ';
          addedSpace = true;
        } else {
          addedSpace = false;
          if (ch === 92) escape = true;
          else if (ch === 95) str += ' ';
          else str += text[p];
        }
      }
    }
    this.pos = p + 1;
    return { value: str };
  }

  /**
   * SCI Studio string / said string: `\n`, `\t` and `\<char>` escapes, everything else verbatim, and
   * `"a" + "b"` concatenation. Port of _ReadStringStudio. (Also used for '...' said strings in SCI Script.)
   * @returns {null | { value: string } | { unterminated: true }}
   */
  stringStudio(open, close) {
    const text = this.text;
    if (text[this.pos] !== open) return null;
    const q2 = close.charCodeAt(0);
    let p = this.pos;
    let str = '';
    while (text[p] === open) {
      let prev = 0;
      let escape = false;
      let ch;
      for (;;) {
        p++;
        ch = text.charCodeAt(p);
        if (Number.isNaN(ch)) return { unterminated: true };
        if (ch === q2 && prev !== 92) break;
        prev = ch;
        if (!escape) {
          if (ch === 92) escape = true; else str += text[p];
        } else {
          escape = false;
          str += ch === 110 ? '\n' : ch === 116 ? '\t' : text[p];
        }
      }
      p++;
      if (text[p] !== '+') { this.pos = p; return { value: str }; }
      // "abc" + "def": skip whitespace/comments and continue with the next piece.
      const save = this.pos;
      this.pos = p + 1;
      this.skipWs();
      p = this.pos;
      this.pos = save;
    }
    return null;
  }
}

// --- Highlighting tokenizer ---------------------------------------------------------------------

const sciHeadKeywords = new Set([...sciStatementKeywords, ...sciTopLevelKeywords, ...sciClassLevelKeywords]);
const sciAnywhereKeywords = new Set(['else', 'of', 'kindof', 'argc', 'self', 'super']);
const sciWordOperators = new Set(['mod', 'and', 'or', 'not']);
const studioKeywordSet = new Set(studioKeywords);
const studioWordOperators = new Set(['and', 'or', 'not', 'bnot', 'neg']);
const studioOperatorsLongestFirst = studioOperators.filter((o) => !/[a-z]/.test(o)).sort((a, b) => b.length - a.length);

/**
 * @typedef {object} Token
 * @property {'keyword'|'comment'|'string'|'said'|'number'|'selector'|'operator'|'punct'|'identifier'|'define'|'preprocessor'|'error'} type
 * @property {number} start  offset of the first character
 * @property {number} end    offset just past the last character
 */

/**
 * Splits source text into tokens for syntax highlighting. Never throws and always covers every
 * non-whitespace character: incomplete input (unterminated strings, stray characters) still yields
 * tokens. Whitespace is not reported.
 *
 * 'selector' covers `#name` literals as well as `name:` / `name?` inside send expressions; 'define'
 * is only produced for identifiers contained in `options.defines`.
 *
 * @param {string} text
 * @param {{ language?: 'sci'|'studio'|'auto', defines?: { has(name: string): boolean } }} [options]
 *   language defaults to 'sci'; 'auto' sniffs the text with detectLanguage().
 * @returns {Token[]}
 */
export function tokenize(text, options = {}) {
  let language = options.language || 'sci';
  if (language === 'auto') language = detectLanguage(text);
  return language === 'studio' ? tokenizeStudio(text, options) : tokenizeSci(text, options);
}

function tokenizeSci(text, { defines } = {}) {
  const tokens = [];
  const s = new Scanner(text);
  const len = text.length;
  let head = false; // the previous token was '('
  let fileNameNext = false; // the previous token was (include or (use
  const push = (type, start, end) => { tokens.push({ type, start, end }); };
  while (s.pos < len) {
    const c = text.charCodeAt(s.pos);
    if (isSpace(c)) { s.pos++; continue; }
    const start = s.pos;
    const wasHead = head;
    head = false;
    if (fileNameNext && c !== 59) {
      fileNameNext = false;
      if (s.filename() !== null) { push('identifier', start, s.pos); continue; }
    }
    if (c === 59 /* ; */) {
      let p = start;
      while (p < len && text.charCodeAt(p) !== 10) p++;
      if (text.charCodeAt(p - 1) === 13) p--;
      s.pos = Math.max(p, start + 1);
      push('comment', start, s.pos);
      head = wasHead;
      continue;
    }
    if (c === 40 /* ( */) { s.pos++; push('punct', start, s.pos); head = true; continue; }
    if (c === 41 || c === 91 || c === 93 || c === 44) { s.pos++; push('punct', start, s.pos); continue; }
    if (c === 34 || c === 123 || c === 39) {
      const r = c === 39 ? s.stringStudio("'", "'") : s.stringSCI(text[start], c === 34 ? '"' : '}');
      if (!r || r.unterminated) s.pos = len;
      push(c === 39 ? 'said' : 'string', start, s.pos);
      continue;
    }
    const num = s.integer(true);
    if (num) {
      if (num.error) s.pos = start + num.length;
      push(num.error ? 'error' : 'number', start, s.pos);
      continue;
    }
    if (c === 35 /* # */) {
      if (s.keyword('#ifdef') || s.keyword('#endif')) { push('preprocessor', start, s.pos); continue; }
      s.pos++;
      const name = s.selector();
      if (name !== null && text[s.pos] === ':') s.pos++;
      push(name === null ? 'error' : 'selector', start, s.pos);
      continue;
    }
    if (c === 64 /* @ */) { s.pos++; push('operator', start, s.pos); continue; }
    if (c === 38 /* & */ && (s.keyword('&tmp') || s.keyword('&rest') || s.keyword('&sizeof'))) {
      push('keyword', start, s.pos);
      continue;
    }
    // Operators (tolerate a closing paren or end of text where whitespace is required).
    let op = null;
    for (const candidate of sciOperatorsLongestFirst) {
      if (!text.startsWith(candidate, start)) continue;
      const next = text.charCodeAt(start + candidate.length);
      if (Number.isNaN(next) || isSpace(next) || next === 41) { op = candidate; break; }
    }
    if (op && (wasHead || !isAlpha(c))) {
      s.pos += op.length;
      push('operator', start, s.pos);
      continue;
    }
    const word = s.selector();
    if (word !== null) {
      const next = text[s.pos];
      if (next === ':' || next === '?') { s.pos++; push('selector', start, s.pos); continue; }
      if (next === '#' && sciHeadKeywords.has(`${word}#`)) { s.pos++; push('keyword', start, s.pos); continue; }
      if (['script', 'class', 'super', 'file'].includes(word) && next === '#') { s.pos++; push('keyword', start, s.pos); continue; }
      let type = 'identifier';
      if (wasHead && (word === 'include' || word === 'use')) fileNameNext = true;
      if (wasHead && sciHeadKeywords.has(word)) type = 'keyword';
      else if (sciAnywhereKeywords.has(word)) type = 'keyword';
      else if (wasHead && sciWordOperators.has(word)) type = 'operator';
      else if (defines && defines.has(word)) type = 'define';
      push(type, start, s.pos);
      continue;
    }
    // Anything else: a lone operator character, or something that does not belong.
    s.pos++;
    while (s.pos < len && '+-*/<>=!&|^~'.includes(text[s.pos]) && '+-*/<>=!&|^~'.includes(text[start])) s.pos++;
    push('+-*/<>=!&|^~'.includes(text[start]) ? 'operator' : 'error', start, s.pos);
  }
  return tokens;
}

function tokenizeStudio(text, { defines } = {}) {
  const tokens = [];
  const s = new Scanner(text, { cppComments: true });
  const len = text.length;
  const push = (type, start, end) => { tokens.push({ type, start, end }); };
  while (s.pos < len) {
    const c = text.charCodeAt(s.pos);
    if (isSpace(c)) { s.pos++; continue; }
    const start = s.pos;
    if (c === 47 /* / */ && (text[start + 1] === '/' || text[start + 1] === '*')) {
      let p;
      if (text[start + 1] === '/') {
        p = start;
        while (p < len && text.charCodeAt(p) !== 10) p++;
        if (text.charCodeAt(p - 1) === 13) p--;
      } else {
        const close = text.indexOf('*/', start + 2);
        p = close < 0 ? len : close + 2;
      }
      s.pos = p;
      push('comment', start, p);
      continue;
    }
    if ('()[],'.includes(text[start])) { s.pos++; push('punct', start, s.pos); continue; }
    if (c === 34 || c === 39) {
      const r = s.stringStudio(text[start], text[start]);
      if (!r || r.unterminated) s.pos = len;
      push(c === 39 ? 'said' : 'string', start, s.pos);
      continue;
    }
    if (c === 123 /* { */) {
      const close = text.indexOf('}', start);
      s.pos = close < 0 ? len : close + 1;
      push('identifier', start, s.pos);
      continue;
    }
    const num = s.integer(false);
    if (num) {
      if (num.error) s.pos = start + num.length;
      push(num.error ? 'error' : 'number', start, s.pos);
      continue;
    }
    if (c === 35 /* # */) {
      if (s.keyword('#ifdef') || s.keyword('#endif')) { push('preprocessor', start, s.pos); continue; }
      s.pos++;
      const name = s.alphanum();
      push(name === null ? 'error' : 'selector', start, s.pos);
      continue;
    }
    if (c === 64 /* @ */ || c === 58 /* : */) { s.pos++; push(c === 64 ? 'operator' : 'punct', start, s.pos); continue; }
    const word = s.alphanum();
    if (word !== null) {
      if (text[s.pos] === '?') s.pos++; // asm mnemonics such as eq? and le?
      let type = 'identifier';
      if (studioWordOperators.has(word)) type = 'operator';
      else if (studioKeywordSet.has(word)) type = 'keyword';
      else if (defines && defines.has(word)) type = 'define';
      push(type, start, s.pos);
      continue;
    }
    const op = studioOperatorsLongestFirst.find((o) => text.startsWith(o, start));
    if (op) { s.pos += op.length; push('operator', start, s.pos); continue; }
    s.pos++;
    push('error', start, s.pos);
  }
  return tokens;
}
