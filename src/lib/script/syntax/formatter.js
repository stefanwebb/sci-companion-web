// AST -> SCI Script source text.
//
// A port of Compile/SCISourceCodeFormatter.cpp: the same two-pass scheme (first measure how wide
// every node is when written on one line, then write for real and break up anything wider than a
// per-construct threshold), the same indentation style and the same comment kinds. It differs from
// the original where the original loses information or produces invalid text:
//   * It prints the tree as given. The original rewrites if / else-if chains into cond, `while 1`
//     into repeat, `if x break` into breakif while printing; here those are explicit node types
//     (Cond, Repeat, BreakIf ...) so that parse(format(tree)) reproduces the tree. convert.js
//     `sugarScript()` performs the original's rewrites for trees that come from the SCI Studio
//     parser or the decompiler.
//   * Top-level forms are written in the order they appear in Script.items.
//   * Break / continue levels, enums, switchto, &sizeof, %binary and `char literals survive.
//   * Strings are escaped so that they always read back as the same text.
//   * Comments are placed by source position, as in the original, but a construct that has a
//     comment inside it is never collapsed onto one line, comments before a closing parenthesis stay
//     inside it, and blank lines between statements are kept (at most one).

import { Scanner, SCI_LANGUAGE_MARKER } from './lexer.js';
import { sciNaryAssociativeOperators } from './operators.js';

// Widths (in characters of single-line text) above which a construct is broken over several lines.
const MAX_COLUMN_WIDTH = 60;
const MAX_SEND_PARAM_WIDTH = 75;
const MAX_CONDITION_WIDTH = 50;
const MAX_CASE_WIDTH = 35;
const FILL_WIDTH = 80; // for lists that are wrapped rather than exploded (array initializers, &tmp lists)
const FORCED = 1000;
const MAX_COMMENT_PADDING = 40;

// Constructs that always span several lines.
const ALWAYS_MULTILINE = new Set(['Switch', 'While', 'Repeat', 'DoLoop', 'For', 'Cond', 'AsmBlock', 'Comment']);
// Top-level forms that are set off by blank lines.
const BLOCK_ITEMS = new Set([
  'Enum', 'Exports', 'Synonyms', 'Locals', 'ScriptStrings', 'ProcedureDefinition', 'ClassDefinition',
  'Externs', 'Globals', 'Selectors', 'ClassDefDeclaration', 'ProcedureForwards', 'IfDef',
]);
const ASSOCIATIVE = new Set(sciNaryAssociativeOperators);

export const LANGUAGE_MARKER_COMMENT = `;;; ${SCI_LANGUAGE_MARKER} 1.0 - (do not remove this comment)`;

/**
 * @typedef {object} FormatOptions
 * @property {string} [indent='\t']        one level of indentation
 * @property {string} [newline='\n']
 * @property {boolean} [languageMarker=true]  formatScript only: start the output with the
 *   ";;; Sierra Script 1.0" comment (which is how SCICompanion - and detectLanguage() - recognise
 *   SCI Script) unless the script's first comment already contains it
 * @property {boolean} [comments=true]     write the comments in Script.comments
 * @property {number} [tabSize=4]          width of a tab when lining up end-of-line comments
 */

/**
 * Pretty-prints a script as SCI Script source text.
 *
 * For any tree the SCI Script parser produced, parsing the result gives a structurally equal tree
 * (see visitor.js astEqual) - provided the source began with the language marker comment or
 * `languageMarker` is false, since otherwise a comment is added.
 *
 * @param {import('./ast.js').Script} script
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatScript(script, options = {}) {
  const f = new Formatter(options, options.comments === false ? [] : (script.comments || []));
  const first = f.comments[0];
  const hasMarker = first && (!first.pos || first.pos.line <= 1) && first.text.includes(SCI_LANGUAGE_MARKER);
  return f.run(script, options.languageMarker !== false && !hasMarker);
}

/**
 * Formats a single node (a class, method, statement, expression ...) without a trailing newline.
 * @param {object} node
 * @param {FormatOptions & { comments?: object[] }} [options] `comments`: comments to interleave by position
 * @returns {string}
 */
export function formatNode(node, options = {}) {
  const f = new Formatter(options, Array.isArray(options.comments) ? options.comments : []);
  return f.run(node, false).replace(/\s+$/, '');
}

/** CleanTokenSCI: make a name a legal SCI Script identifier. */
export function cleanToken(name) {
  if (name === 'paramTotal') return 'argc';
  let out = /^[0-9]/.test(name) ? '_' : '';
  out += name.replace(/[^A-Za-z0-9_-]/g, '_');
  // An identifier needs at least one letter ("_12" would read as garbage).
  if (!/[A-Za-z]/.test(out)) out = `n${out}`;
  return out;
}

/**
 * Escapes text for a "..." or {...} string so that the SCI Script string reader returns exactly
 * `value`: runs of spaces become underscores, underscores and the closing quote are escaped, and
 * line breaks, tabs, backslashes and other control characters become \n, \t or two-digit hex escapes.
 */
export function escapeSciString(value, close) {
  let out = '';
  const n = value.length;
  for (let i = 0; i < n; i++) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === ' ') {
      let j = i;
      while (j < n && value[j] === ' ') j++;
      out += j - i === 1 ? ' ' : '_'.repeat(j - i);
      i = j - 1;
    } else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '_') out += '\\_';
    else if (ch === close) out += `\\${close}`;
    else if (ch === '\\' || code < 32 || code === 127) out += `\\${code.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return out;
}

function escapeSaid(value) {
  return value.replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
}

function fileText(name) {
  return /^[A-Za-z0-9_][A-Za-z0-9_.]*$/.test(name) ? name : `"${escapeSciString(name, '"')}"`;
}

/** Text of an integer literal (a PropertyValue of kind 'number' or a Define). */
export function numberText(node) {
  if (node.raw) {
    const s = new Scanner(node.raw);
    const r = s.integer(true);
    if (r && !r.error && s.pos === node.raw.length && r.value === node.value) return node.raw;
  }
  if (node.negative && node.value > 0x7fff) return `-${0x10000 - node.value}`;
  if (node.hex) return `$${node.value.toString(16).padStart(4, '0')}`;
  return String(node.value);
}

function propertyText(node) {
  switch (node.kind) {
    case 'string': return `{${escapeSciString(String(node.value), '}')}}`;
    case 'resourceString': return `"${escapeSciString(String(node.value), '"')}"`;
    case 'said': return `'${escapeSaid(String(node.value))}'`;
    case 'number': return numberText(node);
    case 'selector': return `#${cleanToken(String(node.value))}`;
    case 'pointer': return `@${cleanToken(String(node.value))}`;
    case 'arraySize': return `&sizeof ${cleanToken(String(node.value))}`;
    default: return cleanToken(String(node.value));
  }
}

/** A comment's text as SCI Script lines (`//` and block comments are rewritten with `;`). */
function commentLines(comment) {
  const text = comment.text;
  if (text.startsWith(';')) return text.split('\n');
  let body = text;
  if (body.startsWith('//')) body = body.slice(2);
  else if (body.startsWith('/*')) body = body.slice(2, body.endsWith('*/') ? -2 : undefined);
  return body.split('\n').map((line) => {
    const t = line.replace(/\s+$/, '');
    return t === '' ? ';' : `;${t.startsWith(' ') ? '' : ' '}${t}`;
  });
}

class Formatter {
  constructor(options, comments) {
    this.indentUnit = options.indent ?? '\t';
    this.newlineText = options.newline ?? '\n';
    this.tabSize = options.tabSize ?? 4;
    this.comments = comments.slice().sort((a, b) => (a.pos ? a.pos.offset : -1) - (b.pos ? b.pos.offset : -1));
    this.commentOffsets = this.comments.map((c) => (c.pos ? c.pos.offset : -1));
    this.sizes = new Map();
    this.reset(true);
  }

  reset(sizePass) {
    this.sizePass = sizePass;
    this.len = 0;
    this.stack = [];
    this.lines = [];
    this.cur = '';
    this.curHasCode = false;
    this.curHasComment = false;
    this.inline = false;
    this.indent = 0;
    this.skipNextSpace = false;
    this.wantBlank = false;
    this.prevBlock = false;
    this.pendingNode = null;
    this.capturing = 0;
    this.ci = 0;
    this.cursor = -1;
    this.lastSrcLine = 0;
    this.afterOpener = false; // just wrote an opening line that has no node of its own
  }

  run(root, marker) {
    this.reset(true);
    this.visit(root);
    this.reset(false);
    if (marker) this.lines.push(LANGUAGE_MARKER_COMMENT);
    this.visit(root);
    this.cursor = Infinity;
    this.flushComments(null);
    if (this.cur.trim() !== '') this.newLine();
    return this.lines.join(this.newlineText) + this.newlineText;
  }

  // --- writer -------------------------------------------------------------------------------------

  indentText() { return this.indentUnit.repeat(this.indent); }

  visualWidth(text) {
    let col = 0;
    for (let i = 0; i < text.length; i++) {
      col = text.charCodeAt(i) === 9 ? col + this.tabSize - (col % this.tabSize) : col + 1;
    }
    return col;
  }

  newLine() {
    this.lines.push(this.cur.replace(/[ \t]+$/, ''));
    this.cur = '';
    this.curHasCode = false;
    this.curHasComment = false;
  }

  ensureBlank() {
    if (this.lines.length > 0 && this.lines[this.lines.length - 1] !== '') this.lines.push('');
  }

  /** New line at the current indentation, without any comment or blank-line handling. */
  hardBreak() {
    this.newLine();
    this.cur = this.indentText();
  }

  write(text) {
    if (this.sizePass) { this.len += text.length; return; }
    if (this.curHasComment) this.hardBreak(); // a `;` comment runs to the end of its line
    this.cur += text;
    this.curHasCode = true;
  }

  space() {
    if (this.sizePass) { this.len += 1; return; }
    if (this.curHasComment) this.hardBreak(); else this.cur += ' ';
  }

  /** _MaybeNewLineIndent: a space when writing inline, otherwise a new, indented line. */
  nl() {
    const skip = this.skipNextSpace;
    this.skipNextSpace = false;
    if (this.inline) {
      this.pendingNode = null;
      if (!skip) this.space();
      return;
    }
    if (this.sizePass) { this.len += 1; this.pendingNode = null; return; }
    this.breakLine();
  }

  /** _MaybeNewLineIndentNoSpace */
  nlNoSpace() {
    this.skipNextSpace = false;
    if (this.inline) return;
    this.pendingNode = null;
    if (this.sizePass) { this.len += 1; return; }
    this.breakLine();
  }

  breakLine(flush = true) {
    const node = this.pendingNode;
    this.pendingNode = null;
    if (this.capturing) { this.space(); return; }
    if (flush) this.flushComments(node);
    if (this.cur.trim() !== '') this.newLine(); else this.cur = '';
    let blank = this.wantBlank;
    this.wantBlank = false;
    if (node && node.pos) {
      if (this.lastSrcLine > 0 && node.pos.line - this.lastSrcLine > 1 && !this.afterOpener) blank = true;
      if (node.pos.line > this.lastSrcLine) this.lastSrcLine = node.pos.line;
    }
    this.afterOpener = false;
    if (blank) this.ensureBlank();
    this.cur = this.indentText();
  }

  /** Writes the closing text of a construct: on its own line when the construct is multi-line. */
  close(node, text = ')') {
    this.skipNextSpace = false;
    if (this.sizePass) { this.len += text.length + (this.inline ? 0 : 1); return; }
    if (this.inline) { this.write(text); return; }
    this.pendingNode = null;
    if (node && node.end && !this.capturing) {
      // Comments before the closing parenthesis belong inside the construct; later ones follow it.
      const limit = node.end.offset - text.length;
      this.cursor = Math.max(this.cursor, limit);
      this.indent++;
      this.flushComments(null, limit);
      this.indent--;
      this.breakLine(false);
    } else {
      this.breakLine();
    }
    this.write(text);
  }

  withInline(inline, fn) {
    const old = this.inline;
    this.inline = inline;
    try { fn(); } finally { this.inline = old; }
  }

  withIndent(fn) {
    this.indent++;
    try { fn(); } finally { this.indent--; }
  }

  maybeIndent(fn) {
    if (this.inline) fn(); else this.withIndent(fn);
  }

  /** Writes space-separated pieces, wrapping onto continuation lines when the line gets long. */
  fill(parts) {
    for (const part of parts) {
      if (this.sizePass) { this.len += part.length + 1; continue; }
      if (this.curHasComment || this.visualWidth(this.cur) + 1 + part.length > FILL_WIDTH) {
        this.indent += 2;
        this.hardBreak();
        this.indent -= 2;
        this.write(part);
      } else {
        this.write(` ${part}`);
      }
    }
  }

  /** Renders a node on one line and returns the text (nothing is written). */
  inlineText(node) {
    if (this.sizePass) {
      const before = this.len;
      this.withInline(true, () => { this.skipNextSpace = true; this.visit(node); });
      const length = this.len - before;
      this.len = before;
      return 'x'.repeat(length);
    }
    const saved = [this.lines, this.cur, this.curHasCode, this.curHasComment, this.indent];
    this.lines = [];
    this.cur = '';
    this.curHasCode = false;
    this.curHasComment = false;
    this.capturing++;
    this.withInline(true, () => { this.skipNextSpace = true; this.visit(node); });
    this.capturing--;
    const text = [...this.lines, this.cur].join(' ').trim();
    [this.lines, this.cur, this.curHasCode, this.curHasComment, this.indent] = saved;
    return text;
  }

  // --- comments -----------------------------------------------------------------------------------

  hasCommentInside(node) {
    if (!node.pos || !node.end || this.commentOffsets.length === 0) return false;
    const offsets = this.commentOffsets;
    const start = node.pos.offset;
    let lo = 0;
    let hi = offsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] > start) hi = mid; else lo = mid + 1;
    }
    return lo < offsets.length && offsets[lo] < node.end.offset;
  }

  /**
   * Writes the comments that precede the current source position: those that follow code on their
   * line are appended to the current line, the others get lines of their own.
   */
  flushComments(pending, limit = Infinity) {
    if (this.sizePass || this.capturing) return;
    const comments = this.comments;
    while (this.ci < comments.length) {
      const c = comments[this.ci];
      const offset = c.pos ? c.pos.offset : -1;
      if (offset >= limit) break;
      let due = offset < this.cursor;
      if (!due && c.kind === 'positioned' && this.curHasCode && c.pos && c.pos.line === this.lastSrcLine
        && !(pending && pending.pos && pending.pos.offset < offset)) {
        due = true; // trails the source line that was just written
      }
      if (!due) break;
      this.ci++;
      this.writeComment(c);
    }
  }

  writeComment(c) {
    const lines = commentLines(c);
    if (c.kind === 'positioned' && this.curHasCode && !this.curHasComment) {
      // Keep the comment in its original column when that is close by (so columns of comments stay aligned).
      let pad = (c.visualColumn ?? 0) - this.visualWidth(this.cur);
      if (pad < 1 || pad > MAX_COMMENT_PADDING) pad = 1;
      this.cur += ' '.repeat(pad) + lines[0];
    } else {
      if (this.cur.trim() !== '') this.newLine(); else this.cur = '';
      const gap = c.pos && this.lastSrcLine > 0 && c.pos.line - this.lastSrcLine > 1 && !this.afterOpener;
      if (gap || this.wantBlank) this.ensureBlank();
      this.wantBlank = false;
      this.afterOpener = false;
      this.cur = (c.kind === 'leftJustified' ? '' : this.indentText()) + lines[0];
    }
    const prefix = c.kind === 'leftJustified' ? '' : this.indentText();
    for (let i = 1; i < lines.length; i++) {
      this.newLine();
      this.cur = prefix + lines[i];
    }
    this.curHasComment = true;
    this.curHasCode = false;
    if (c.end && c.end.line > this.lastSrcLine) this.lastSrcLine = c.end.line;
  }

  // --- traversal ----------------------------------------------------------------------------------

  enter(node) {
    if (this.sizePass) {
      this.stack.push({ start: this.len, forced: false });
      return;
    }
    if (node.pos && node.pos.offset > this.cursor) this.cursor = node.pos.offset;
    this.pendingNode = node;
  }

  leave(node) {
    if (this.sizePass) {
      const frame = this.stack.pop();
      const forced = frame.forced || ALWAYS_MULTILINE.has(node.type) || this.hasCommentInside(node);
      this.sizes.set(node, forced ? FORCED : this.len - frame.start);
      if (forced && this.stack.length) this.stack[this.stack.length - 1].forced = true;
      return;
    }
    if (node.end) {
      if (node.end.offset > this.cursor) this.cursor = node.end.offset;
      if (node.end.line > this.lastSrcLine) this.lastSrcLine = node.end.line;
    }
  }

  /** Notes that the source up to `position` has been written (for constructs that are not nodes). */
  passed(position) {
    if (position.offset > this.cursor) this.cursor = position.offset;
    if (position.line > this.lastSrcLine) this.lastSrcLine = position.line;
  }

  visit(node) {
    const fn = this[`v_${node.type}`];
    if (!fn) throw new Error(`formatScript: cannot format a node of type '${node.type}'`);
    this.enter(node);
    fn.call(this, node);
    this.leave(node);
  }

  visitAll(nodes) {
    for (const node of nodes) this.visit(node);
  }

  /** Should this node be broken over several lines? */
  multiline(node, max = MAX_COLUMN_WIDTH) {
    if (this.sizePass) return true;
    return (this.sizes.get(node) ?? 0) > max;
  }

  listMultiline(nodes, max = MAX_COLUMN_WIDTH) {
    if (this.sizePass) return true;
    let total = 0;
    for (const node of nodes) total += this.sizes.get(node) ?? 0;
    return total > max;
  }

  // --- script level -------------------------------------------------------------------------------

  v_Script(node) {
    for (const item of node.items) this.topLevelItem(item);
  }

  topLevelItem(item) {
    if (item.type === 'Version') return; // SCI Studio only
    const block = BLOCK_ITEMS.has(item.type);
    if (block || this.prevBlock) this.wantBlank = true;
    this.visit(item);
    this.prevBlock = block;
  }

  v_IfDef(node) {
    this.withIndentLevel(0, () => {
      this.nl();
      this.write(`#ifdef ${node.name}`);
      this.prevBlock = false;
      for (const item of node.items) this.topLevelItem(item);
      this.close(node, '#endif');
    });
  }

  withIndentLevel(level, fn) {
    const old = this.indent;
    this.indent = level;
    try { fn(); } finally { this.indent = old; }
  }

  v_Version() {}

  v_Include(node) { this.nl(); this.write(`(include ${fileText(node.file)})`); }

  v_Use(node) { this.nl(); this.write(`(use ${fileText(node.name)})`); }

  v_ScriptNumber(node) { this.nl(); this.write(`(script# ${propertyText(node.value)})`); }

  v_GenText(node) { this.nl(); this.write(`(text# ${propertyText(node.value)})`); }

  v_Define(node) { this.nl(); this.write(`(define ${node.name} ${numberText(node)})`); }

  /** `(keyword` + one entry per line + `)` */
  section(node, keyword, entries, entryText) {
    this.nl();
    this.write(`(${keyword}`);
    this.withInline(false, () => {
      this.withIndent(() => {
        for (const entry of entries) {
          const isNode = entry && typeof entry === 'object' && entry.type;
          if (isNode) this.enter(entry);
          this.nl();
          this.write(entryText(entry));
          if (isNode) this.leave(entry);
        }
      });
      this.close(node);
    });
  }

  v_Enum(node) {
    this.section(node, node.start ? `enum ${numberText(node.start)}` : 'enum', node.entries, (e) => e.name);
  }

  v_Exports(node) {
    this.section(node, 'public', node.entries, (e) => `${cleanToken(e.name)} ${e.slot}`);
  }

  v_Synonyms(node) {
    const word = (w) => w.replace(/[^A-Za-z0-9_]/g, '_');
    this.section(node, 'synonyms', node.entries, (e) => `(${[e.mainWord, ...e.synonyms].map(word).join(' ')})`);
  }

  v_Externs(node) {
    this.section(node, 'extern', node.entries, (e) => `${e.name} ${propertyText(e.scriptNumber)} ${e.index}`);
  }

  v_Globals(node) {
    this.section(node, 'global', node.entries, (e) => `${e.name} ${e.index}${e.initialValue ? ` = ${propertyText(e.initialValue)}` : ''}`);
  }

  v_Selectors(node) {
    this.section(node, 'selectors', node.entries, (e) => `${e.name} ${e.index}`);
  }

  v_ProcedureForwards(node) {
    this.section(node, 'procedure', node.names, (name) => name);
  }

  v_ClassDefDeclaration(node) {
    const signed = (v) => (v > 0x7fff ? `-${0x10000 - v}` : String(v));
    this.nl();
    this.write(`(classdef ${node.name}`);
    this.withInline(false, () => {
      this.withIndent(() => {
        this.nl(); this.write(`script# ${signed(node.scriptNumber)}`);
        this.nl(); this.write(`class# ${signed(node.classNumber)}`);
        this.nl(); this.write(`super# ${signed(node.superNumber)}`);
        this.nl(); this.write(`file# "${escapeSciString(node.file, '"')}"`);
        this.wantBlank = true;
        this.nl();
        this.write('(properties');
        this.withIndent(() => {
          for (const p of node.properties) { this.nl(); this.write(`${p.name} ${signed(p.value)}`); }
        });
        this.nl();
        this.write(')');
        this.wantBlank = true;
        this.nl();
        this.write('(methods');
        this.withIndent(() => {
          for (const m of node.methods) { this.nl(); this.write(m); }
        });
        this.nl();
        this.write(')');
      });
      this.close(node);
    });
  }

  v_Locals(node) {
    this.nl();
    this.write('(local');
    this.withInline(false, () => {
      this.withIndent(() => this.visitAll(node.variables));
      this.close(node);
    });
  }

  v_ScriptStrings(node) {
    // SCI Script has no string section.
    this.nl();
    this.write('; WARNING: This script contained a string section, which is not supported. It may not compile.');
    if (!this.sizePass) { this.curHasComment = true; this.curHasCode = false; }
    for (const v of node.variables) {
      this.nl();
      this.write(`; ${this.varDeclText(v)}`);
      if (!this.sizePass) { this.curHasComment = true; this.curHasCode = false; }
    }
  }

  varDeclText(v) {
    return v.unspecifiedSize ? v.name : `[${v.name} ${v.size}]`;
  }

  v_VariableDecl(node) {
    this.nl();
    this.write(this.varDeclText(node));
    const inits = node.initializers || [];
    if (inits.length === 0) return;
    const texts = inits.map((n) => this.inlineText(n));
    if (node.unspecifiedSize && inits.length === 1) {
      this.write(` = ${texts[0]}`);
      return;
    }
    this.write(' = [');
    texts[texts.length - 1] += ']';
    this.write(texts[0]);
    this.fill(texts.slice(1));
  }

  v_FunctionParameter(node) { this.nl(); this.write(node.name); }

  v_ProcedureDefinition(node) {
    this.nl();
    this.write('(procedure ');
    this.functionBase(node);
  }

  v_MethodDefinition(node) {
    this.nl();
    this.write('(method ');
    this.functionBase(node);
  }

  functionBase(node) {
    this.write(`(${node.name}`);
    const signature = node.pos && node.signatureEnd ? { pos: node.pos, end: node.signatureEnd } : null;
    if (signature && !this.sizePass && this.hasCommentInside(signature)) {
      // Comments between the parameters: one parameter per line so that each comment keeps its place.
      this.withInline(false, () => {
        this.indent += 2;
        for (const p of node.params) { this.enter(p); this.nl(); this.write(p.name); this.leave(p); }
        if (node.temps.length) {
          this.nl();
          this.write('&tmp');
          this.afterOpener = true;
          for (const t of node.temps) { this.enter(t); this.nl(); this.write(this.varDeclText(t)); this.leave(t); }
        }
        this.indent -= 2;
        this.withIndent(() => this.close(signature));
      });
    } else {
      const parts = [];
      for (const p of node.params) { this.enter(p); this.pendingNode = null; parts.push(p.name); this.leave(p); }
      if (node.temps.length) {
        parts.push('&tmp');
        for (const t of node.temps) { this.enter(t); this.pendingNode = null; parts.push(this.varDeclText(t)); this.leave(t); }
      }
      this.fill(parts);
      this.write(')');
    }
    if (signature && !this.sizePass) this.passed(signature.end);
    this.afterOpener = true;
    this.withInline(false, () => {
      this.withIndent(() => this.visitAll(node.body));
      this.close(node);
    });
  }

  v_ClassDefinition(node) {
    this.nl();
    this.write(`(${node.isInstance ? 'instance' : 'class'} ${cleanToken(node.name)}`);
    if (node.superClass) this.write(` of ${cleanToken(node.superClass)}`);
    this.withInline(false, () => {
      this.withIndent(() => {
        const block = node.propertiesPos && node.propertiesEnd ? { pos: node.propertiesPos, end: node.propertiesEnd } : null;
        if (block && !this.sizePass && block.pos.offset > this.cursor) this.cursor = block.pos.offset;
        this.nl();
        if (node.properties.length === 0 && !(block && !this.sizePass && this.hasCommentInside(block))) {
          this.write('(properties)');
        } else {
          this.write('(properties');
          this.afterOpener = true;
          this.withIndent(() => this.visitAll(node.properties));
          this.close(block);
        }
        if (block && !this.sizePass) this.passed(block.end);
        if (node.methodForwards && node.methodForwards.length) {
          this.wantBlank = true;
          this.nl();
          this.write('(methods');
          this.fill(node.methodForwards);
          this.write(')');
        }
        // Class procedures first (as SCICompanion writes them), unless source positions say otherwise.
        const members = [...(node.procedures || []), ...node.methods];
        if (members.every((m) => m.pos)) members.sort((a, b) => a.pos.offset - b.pos.offset);
        for (const member of members) { this.wantBlank = true; this.visit(member); }
      });
      this.close(node);
    });
  }

  v_ClassProperty(node) {
    this.nl();
    this.withInline(true, () => {
      this.write(cleanToken(node.name));
      this.visit(node.value);
    });
  }

  v_ExportEntry(node) { this.nl(); this.write(`${cleanToken(node.name)} ${node.slot}`); }

  v_EnumEntry(node) { this.nl(); this.write(node.name); }

  // --- statements ---------------------------------------------------------------------------------

  v_PropertyValue(node) {
    this.nl();
    if (node.indexer) {
      this.withInline(true, () => {
        this.write(`${node.kind === 'pointer' ? '@' : ''}[${cleanToken(String(node.value))}`);
        this.visit(node.indexer);
        this.write(']');
      });
    } else {
      this.write(propertyText(node));
    }
  }

  v_LValue(node) {
    this.nl();
    this.withInline(true, () => {
      if (node.indexer) {
        this.write(`[${cleanToken(node.name)}`);
        this.visit(node.indexer);
        this.write(']');
      } else {
        this.write(cleanToken(node.name));
      }
    });
  }

  v_Rest(node) {
    this.nl();
    this.write(node.name ? `&rest ${node.name}` : '&rest');
  }

  v_SendCall(node) {
    this.nl();
    this.write('(');
    this.withInline(true, () => {
      if (node.name) this.write(cleanToken(node.name));
      else if (node.target) { this.skipNextSpace = true; this.visit(node.target); } else this.write('WARNING_UNKNOWN_OBJECT');
    });
    this.withInline(!this.multiline(node), () => {
      const params = node.params;
      this.maybeIndent(() => {
        if (params.length === 1 && !params[0].isMethod && params[0].args.length === 0) {
          this.enter(params[0]);
          this.nl();
          this.write(`${cleanToken(params[0].selector)}?`);
          this.leave(params[0]);
        } else {
          this.visitAll(params);
        }
        if (node.rest) this.visit(node.rest);
      });
      this.close(node);
    });
  }

  v_SendParam(node) {
    this.nl();
    this.write(`${cleanToken(node.selector)}:`);
    if (node.args.length) {
      this.withInline(!this.multiline(node, MAX_SEND_PARAM_WIDTH), () => {
        this.maybeIndent(() => this.visitAll(node.args));
      });
    }
  }

  v_ProcedureCall(node) {
    const multi = this.multiline(node);
    this.nl();
    this.write(`(${node.name}`);
    this.withInline(!multi, () => {
      this.withIndent(() => this.visitAll(node.args));
      this.close(node);
    });
  }

  v_Return(node) {
    const multi = !!node.value && this.multiline(node.value);
    this.nl();
    this.write('(return');
    this.withInline(!multi, () => {
      if (node.value) this.withIndent(() => this.visit(node.value));
      this.close(node);
    });
  }

  /** The condition of an if / while: on the same line unless it is long. */
  condition(node) {
    this.withInline(!this.multiline(node, MAX_CONDITION_WIDTH), () => {
      this.maybeIndent(() => this.visit(node));
    });
  }

  v_If(node) {
    this.nl();
    const multi = this.multiline(node);
    this.write('(if');
    this.condition(node.condition);
    this.withInline(!multi, () => {
      this.maybeIndent(() => this.visitAll(node.thenBody));
      if (node.elseBody) {
        this.nl();
        this.write('else');
        this.afterOpener = true;
        this.maybeIndent(() => this.visitAll(node.elseBody));
      }
      this.close(node);
    });
  }

  v_Cond(node) {
    this.nl();
    this.write('(cond');
    this.withInline(false, () => {
      this.withIndent(() => {
        for (const clause of node.clauses) {
          this.enter(clause);
          this.nl();
          if (clause.isDefault || !clause.value) {
            this.withInline(!this.listMultiline(clause.body), () => {
              this.write('(else');
              this.maybeIndent(() => this.visitAll(clause.body));
              this.close(clause);
            });
          } else {
            this.write('(');
            const conditionMulti = this.multiline(clause.value);
            this.skipNextSpace = true;
            this.withInline(!conditionMulti, () => this.maybeIndent(() => this.visit(clause.value)));
            this.withInline(!(conditionMulti || this.listMultiline(clause.body)), () => {
              this.maybeIndent(() => this.visitAll(clause.body));
              this.close(clause);
            });
          }
          this.leave(clause);
        }
      });
      this.close(node);
    });
  }

  v_Switch(node) {
    this.withInline(false, () => {
      this.nl();
      this.write(node.switchTo ? '(switchto' : '(switch');
      this.withInline(!this.multiline(node.value), () => this.maybeIndent(() => this.visit(node.value)));
      this.maybeIndent(() => {
        for (const c of node.cases) this.visit(c);
      });
      this.close(node);
    });
  }

  v_Case(node) {
    this.nl();
    this.withInline(!this.multiline(node, MAX_CASE_WIDTH), () => {
      if (node.isDefault) {
        this.write('(else');
      } else {
        this.write('(');
        this.skipNextSpace = true;
        if (node.value) {
          this.withInline(!this.multiline(node.value), () => this.maybeIndent(() => this.visit(node.value)));
        }
      }
      this.maybeIndent(() => this.visitAll(node.body));
      this.close(node);
    });
  }

  v_While(node) {
    this.nl();
    this.write('(while');
    this.condition(node.condition);
    this.withInline(false, () => {
      this.maybeIndent(() => this.visitAll(node.body));
      this.close(node);
    });
  }

  v_Repeat(node) {
    this.nl();
    this.write('(repeat');
    this.withInline(false, () => {
      this.maybeIndent(() => this.visitAll(node.body));
      this.close(node);
    });
  }

  /** SCI Script has no do-loop: written as (repeat body (breakif (not condition))). */
  v_DoLoop(node) {
    this.nl();
    this.write('(repeat');
    this.withInline(false, () => {
      this.maybeIndent(() => {
        this.visitAll(node.body);
        const c = node.condition;
        const always = c.type === 'PropertyValue' && ((c.kind === 'number' && c.value === 1) || (c.kind === 'token' && c.value === 'TRUE'));
        if (!always) {
          this.nl();
          this.write('(breakif');
          this.withInline(!this.multiline(c), () => {
            if (c.type === 'UnaryOp' && c.operator === 'not') {
              this.maybeIndent(() => this.visit(c.operand));
            } else {
              this.maybeIndent(() => {
                this.nl();
                this.write('(not');
                this.maybeIndent(() => this.visit(c));
                this.close(null);
              });
            }
            this.close(null);
          });
        }
      });
      this.close(node);
    });
  }

  v_For(node) {
    this.nl();
    this.write('(for (');
    const headMulti = this.listMultiline(node.init) || this.multiline(node.condition) || this.listMultiline(node.step);
    this.withInline(!headMulti, () => {
      this.withIndent(() => {
        this.skipNextSpace = true;
        this.maybeIndent(() => this.visitAll(node.init));
        this.skipNextSpace = false;
        this.nlNoSpace();
        this.write(')');
        this.visit(node.condition);
        this.nl();
        this.write('(');
        this.skipNextSpace = true;
        this.maybeIndent(() => this.visitAll(node.step));
        this.skipNextSpace = false;
        this.nlNoSpace();
        this.write(')');
      });
    });
    this.afterOpener = true;
    this.withInline(false, () => {
      this.maybeIndent(() => this.visitAll(node.body));
      this.close(node);
    });
  }

  v_Break(node) { this.nl(); this.write(node.levels > 1 ? `(break ${node.levels})` : '(break)'); }

  v_Continue(node) { this.nl(); this.write(node.levels > 1 ? `(continue ${node.levels})` : '(continue)'); }

  breakIf(node, keyword) {
    this.nl();
    this.write(`(${keyword}`);
    this.withInline(!this.multiline(node), () => {
      this.maybeIndent(() => {
        this.visit(node.condition);
        if (node.levels > 1) { this.nl(); this.write(String(node.levels)); }
      });
      this.close(node);
    });
  }

  v_BreakIf(node) { this.breakIf(node, 'breakif'); }

  v_ContinueIf(node) { this.breakIf(node, 'contif'); }

  v_Assignment(node) {
    this.nl();
    const multi = this.multiline(node);
    this.write(`(${node.operator}`);
    this.withInline(true, () => this.visit(node.target));
    this.withInline(!multi, () => {
      this.withIndent(() => this.visit(node.value));
      this.close(node);
    });
  }

  v_BinaryOp(node) {
    this.nl();
    // (+ a (+ b c)) is written (+ a b c), which is how the parser reads the n-ary form.
    const terms = [node.left];
    let right = node.right;
    if (ASSOCIATIVE.has(node.operator)) {
      while (right.type === 'BinaryOp' && right.operator === node.operator) {
        terms.push(right.left);
        right = right.right;
      }
    }
    terms.push(right);
    this.write(`(${node.operator}`);
    this.withInline(!this.multiline(node), () => {
      this.withIndent(() => this.visitAll(terms));
      this.close(node);
    });
  }

  v_NaryOp(node) {
    this.nl();
    this.write(`(${node.operator}`);
    this.withInline(!this.multiline(node), () => {
      this.withIndent(() => this.visitAll(node.operands));
      this.close(node);
    });
  }

  v_UnaryOp(node) {
    this.nl();
    this.write(`(${node.operator}`);
    this.withInline(!this.multiline(node), () => {
      this.withIndent(() => this.visit(node.operand));
      this.close(node);
    });
  }

  /** A code block has no syntax of its own in SCI Script: its statements are written in sequence. */
  v_CodeBlock(node) {
    this.visitAll(node.statements);
  }

  v_AsmBlock(node) {
    this.withInline(false, () => {
      this.nl();
      this.write('(asm');
      this.maybeIndent(() => this.visitAll(node.statements));
      this.close(node);
    });
  }

  v_Asm(node) {
    if (node.label) {
      // Labels go in the first column, on a line of their own.
      this.withIndentLevel(0, () => { this.nl(); this.write(`${node.label}:`); });
      this.pendingNode = null;
    }
    this.nl();
    this.write(node.args.length ? node.name.padEnd(8) : node.name);
    this.withInline(true, () => {
      node.args.forEach((arg, i) => {
        if (i > 0) this.write(',');
        this.visit(arg);
      });
    });
  }

  v_Comment(node) {
    this.nl();
    const lines = commentLines(node);
    lines.forEach((line, i) => {
      if (i > 0 && !this.sizePass) this.hardBreak();
      this.write(line);
    });
    if (!this.sizePass) { this.curHasComment = true; this.curHasCode = false; }
  }
}
