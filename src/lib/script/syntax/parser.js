// Recursive-descent parser for SCI Script (SCICompanion's Sierra-style script language).
//
// The grammar is a port of Compile/SCISyntaxParser.cpp, which is the authority on what is accepted.
// Unlike the original (a backtracking PEG that stops at the first error), this parser is
// predictive, reports errors that name the construct being parsed, and recovers at member and
// top-level form boundaries so that several errors can be reported in one pass.
//
// See ast.js for the node catalogue.

import { Scanner, isSpace, isHeaderFilename } from './lexer.js';
import {
  sciReservedWords, sciStatementKeywords, sciOperators, sciAssignmentOperators,
  sciBinaryOnlyOperators, sciNaryAssociativeOperators, sciNaryCompareOperators, asmOpcodeNames,
} from './operators.js';

const RESERVED = new Set(sciReservedWords);
const OPCODES = new Set(asmOpcodeNames);
const ASSIGNMENT = new Set(sciAssignmentOperators);
const BINARY_ONLY = new Set(sciBinaryOnlyOperators);
const ASSOCIATIVE = new Set(sciNaryAssociativeOperators);
const COMPARE = new Set(sciNaryCompareOperators);
const ALL_OPERATORS = new Set(sciOperators);
const STATEMENT_KEYWORDS = new Set([...sciStatementKeywords, 'define']);
const SYMBOL_OPERATORS = sciOperators.filter((o) => !/[a-z]/.test(o)).sort((a, b) => b.length - a.length);

// Forms that can only appear at the top level of a file; seeing one inside a class means a ')' is missing.
const TOP_LEVEL_ONLY = ['instance', 'class', 'local', 'public', 'define', 'enum', 'synonyms', 'script#', 'include', 'use', 'text#'];

const MAX_ERRORS = 100;

export class ParseError {
  constructor(message, offset, length) {
    this.message = message;
    this.offset = offset;
    this.length = length;
    /** Where parsing can resume ('member' = inside the enclosing class, 'top' = top level). */
    this.resumeLevel = null;
    this.resume = null;
  }
}

/** Thrown (after the error has been recorded) to unwind to the top-level loop. */
class Resync {
  constructor(offset) { this.offset = offset; }
}

/**
 * Parses SCI Script source text.
 *
 * @param {string} text
 * @param {{ filename?: string, isHeader?: boolean }} [options]
 *   isHeader defaults to true for .sh / .shm file names: headers may only contain defines, enums and
 *   includes (plus #ifdef / #endif).
 * @returns {{ script: import('./ast.js').Script, errors: import('./ast.js').SyntaxErrorInfo[] }}
 */
export function parseSciScript(text, options = {}) {
  return new SciParser(text, options).parse();
}

class SciParser {
  constructor(text, { filename = '', isHeader } = {}) {
    this.text = text;
    this.filename = filename;
    this.isHeader = isHeader === undefined ? isHeaderFilename(filename) : !!isHeader;
    this.s = new Scanner(text);
    this.errors = [];
    this.extraKeywords = null; // opcode names, while inside (asm ...)
    this.fn = null; // function being parsed: { kind, name, open, inClass }
    this.abandoned = null; // class node dropped by error recovery, still to be added to the script
  }

  // --- infrastructure ---------------------------------------------------------------------------

  mk(type, start, props) {
    return { type, ...props, pos: this.s.locate(start), end: null };
  }

  fin(node, endOffset = this.s.tightPos()) {
    node.end = this.s.locate(endOffset);
    return node;
  }

  ws() { this.s.skipWs(); }

  /** Length of the "token" at an offset, for error underlining (ExtractSomeToken). */
  tokenLength(offset) {
    const text = this.text;
    let p = offset;
    while (p < text.length) {
      const c = text.charCodeAt(p);
      if (isSpace(c) || c === 40 || c === 41) break;
      p++;
    }
    return Math.max(p - offset, offset < text.length ? 1 : 0);
  }

  tokenAt(offset) {
    return this.text.substr(offset, Math.min(this.tokenLength(offset), 40));
  }

  /** "found 'x'" description with the hints SCICompanion appends to syntax errors. */
  foundText(offset) {
    if (offset >= this.text.length) return 'reached the end of the file';
    const tok = this.tokenAt(offset);
    let hint = '';
    if (STATEMENT_KEYWORDS.has(tok)) hint = ` (statements must begin with a parenthesis: "(${tok}")`;
    else if (ALL_OPERATORS.has(tok)) hint = ` (operator expressions must begin with a parenthesis: "(${tok}")`;
    else if (tok === 'else') hint = ' ("else" cannot appear here)';
    return `found '${tok}'${hint}`;
  }

  fail(message, offset = this.s.pos, length = this.tokenLength(offset)) {
    throw new ParseError(message, offset, length);
  }

  report(e) {
    if (this.errors.length >= MAX_ERRORS) return;
    const { line, col } = this.s.locate(e.offset);
    this.errors.push({ message: e.message, line, col, offset: e.offset, length: e.length });
  }

  /** Runs fn; on a syntax error restores the position and returns undefined. */
  attempt(fn) {
    const save = this.s.pos;
    const fnSave = this.fn;
    const extra = this.extraKeywords;
    try {
      return fn();
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      this.s.pos = save;
      this.fn = fnSave;
      this.extraKeywords = extra;
      return undefined;
    }
  }

  /** Consumes ')' or fails naming the form that is still open. */
  expectClose(open, what, expected = '') {
    this.ws();
    const s = this.s;
    if (s.code() === 41) { s.pos++; return; }
    const line = s.locate(open).line;
    if (s.eof) {
      throw new ParseError(`Missing ')': (${what}) opened here on line ${line} is never closed`, open, 1);
    }
    const alt = expected ? `${expected} or ` : '';
    this.fail(`Expected ${alt}')' to close (${what}) opened on line ${line}, ${this.foundText(s.pos)}`);
  }

  /** alphanumNK_p: an identifier that is not a keyword and is not followed by ':' or '?'. */
  nameNK(allowExtra = false) {
    const s = this.s;
    const save = s.pos;
    s.skipWs();
    const tok = s.selector();
    if (tok !== null) {
      const next = s.code();
      if (next !== 58 && next !== 63 && !RESERVED.has(tok)
        && (allowExtra || !this.extraKeywords || !this.extraKeywords.has(tok))) return tok;
    }
    s.pos = save;
    return null;
  }

  /** Skips whitespace and returns the offset of the next token. */
  next() {
    this.s.skipWs();
    return this.s.pos;
  }

  // --- top level ----------------------------------------------------------------------------------

  parse() {
    const s = this.s;
    const script = {
      type: 'Script', language: 'sci', isHeader: this.isHeader, items: [], comments: [],
      pos: s.locate(0), end: null,
    };
    let target = script.items;
    let ifdef = null;
    for (;;) {
      s.skipWs();
      if (s.eof || this.errors.length >= MAX_ERRORS) break;
      const start = s.pos;
      try {
        const c = s.code();
        if (c === 40) {
          this.topLevelForm(target);
        } else if (s.peekKeyword('#ifdef')) {
          if (!this.isHeader) this.fail('#ifdef is only allowed in header (.sh) files');
          s.pos += 6;
          if (ifdef) this.fail('Already in an #ifdef.', start, 6);
          const node = this.mk('IfDef', start, { name: '', items: [] });
          const name = this.nameNK();
          if (name === null) this.fail('Expected a name after #ifdef', this.next());
          node.name = name;
          this.fin(node);
          script.items.push(node);
          ifdef = node;
          target = node.items;
        } else if (s.peekKeyword('#endif')) {
          if (!this.isHeader) this.fail('#endif is only allowed in header (.sh) files');
          s.pos += 6;
          if (!ifdef) this.fail('Not in an #ifdef.', start, 6);
          this.fin(ifdef);
          ifdef = null;
          target = script.items;
        } else if (c === 41) {
          this.fail("Unexpected ')': there is no open parenthesis to close", start, 1);
        } else {
          this.fail(`Expected '(' to begin a top-level form such as (define ...) or (instance ...), ${this.foundText(start)}`);
        }
      } catch (e) {
        if (e instanceof Resync) {
          if (this.abandoned) target.push(this.abandoned);
          this.abandoned = null;
          s.pos = e.offset === null ? this.text.length : e.offset;
        } else if (e instanceof ParseError) {
          this.report(e);
          if (e.partial) target.push(e.partial);
          if (e.resumeLevel) s.pos = e.resume;
          else if (this.text.charCodeAt(start) === 40) {
            const r = this.skipBalanced(start, 'top');
            s.pos = r.syncTop ?? r.end ?? this.text.length;
          } else {
            s.pos = start + Math.max(1, this.tokenLength(start));
          }
        } else {
          throw e;
        }
        this.fn = null;
        this.extraKeywords = null;
        if (s.pos <= start) s.pos = start + 1; // always make progress
      }
    }
    if (ifdef) this.fin(ifdef, this.text.length);
    script.end = s.locate(this.text.length);
    script.comments = s.comments.sort((a, b) => a.pos.offset - b.pos.offset);

    // PostProcessScript: push "public" down from the export list.
    const exported = new Set();
    for (const item of script.items) {
      if (item.type === 'Exports') for (const e of item.entries) exported.add(e.name);
    }
    for (const item of script.items) {
      if (item.type === 'ProcedureDefinition') item.public = exported.has(item.name);
      else if (item.type === 'ClassDefinition') {
        item.public = exported.has(item.name);
        for (const p of item.procedures) p.public = exported.has(p.name);
      }
    }
    return { script, errors: this.errors };
  }

  topLevelForm(items) {
    const s = this.s;
    const open = s.pos;
    s.pos++;
    s.skipWs();
    const head = s.pos;
    const scriptOnly = (what) => {
      if (this.isHeader) this.fail(`(${what} ...) is not allowed in a header file: headers may only contain defines, enums and includes`, head);
    };
    let node;
    let what;
    if (s.keyword('include')) {
      node = this.mk('Include', open, { file: this.fileName('include') });
      what = 'include';
    } else if (s.keyword('use')) {
      scriptOnly('use');
      node = this.mk('Use', open, { name: this.fileName('use') });
      what = 'use';
    } else if (s.keyword('define')) {
      node = this.define(open);
      what = `define ${node.name}`;
    } else if (s.keyword('enum')) {
      node = this.enumForm(open);
      what = 'enum';
    } else if (s.keyword('instance') || s.keyword('class')) {
      const isInstance = this.text.charCodeAt(head) === 105; /* i */
      scriptOnly(isInstance ? 'instance' : 'class');
      node = this.classForm(open, isInstance);
      what = `${isInstance ? 'instance' : 'class'} ${node.name}`;
    } else if (s.keyword('procedure')) {
      s.skipWs();
      if (s.code() === 40) {
        scriptOnly('procedure');
        node = this.mk('ProcedureDefinition', open, { name: '', params: [], temps: [], body: [], public: false, class: '' });
        this.functionBase(node, open, 'procedure', false);
        what = `procedure ${node.name}`;
      } else {
        // Forward declarations (ignored by the compiler).
        node = this.mk('ProcedureForwards', open, { names: this.names() });
        what = 'procedure';
      }
    } else if (s.keyword('synonyms')) {
      scriptOnly('synonyms');
      node = this.synonyms(open);
      what = 'synonyms';
    } else if (s.keyword('public')) {
      scriptOnly('public');
      node = this.exportsForm(open);
      what = 'public';
    } else if (s.keyword('script#')) {
      scriptOnly('script#');
      node = this.mk('ScriptNumber', open, { value: this.immediateValue('Expected a script number or define after script#') });
      what = 'script#';
    } else if (s.keyword('text#')) {
      scriptOnly('text#');
      node = this.mk('GenText', open, { value: this.immediateValue('Expected a text resource number after text#') });
      what = 'text#';
    } else if (s.keyword('extern')) {
      node = this.externs(open);
      what = 'extern';
    } else if (s.keyword('global')) {
      node = this.globals(open);
      what = 'global';
    } else if (s.keyword('selectors')) {
      node = this.selectors(open);
      what = 'selectors';
    } else if (s.keyword('classdef')) {
      node = this.classDef(open);
      what = `classdef ${node.name}`;
    } else if (s.keyword('local')) {
      scriptOnly('local');
      node = this.locals(open);
      what = 'local';
    } else {
      const tok = this.tokenAt(head);
      let hint = '';
      if (tok === 'method' || tok === 'properties') hint = `: (${tok} ...) can only appear inside a (class ...) or (instance ...)`;
      else if (STATEMENT_KEYWORDS.has(tok) || ALL_OPERATORS.has(tok) || s.selector() !== null) hint = ': code must be inside a (procedure ...) or (method ...)';
      this.fail(`Expected a top-level keyword (script#, include, use, public, define, enum, local, procedure, class, instance ...), ${head >= this.text.length ? 'reached the end of the file' : `found '${tok}'`}${hint}`, head);
    }
    try {
      this.expectClose(open, what);
    } catch (e) {
      if (e instanceof ParseError && (node.type === 'ClassDefinition' || node.type === 'ProcedureDefinition')) {
        node.incomplete = true;
        e.partial = this.fin(node);
      }
      throw e;
    }
    items.push(this.fin(node));
  }

  /** quotedstring_p | filename_p */
  fileName(what) {
    const s = this.s;
    s.skipWs();
    const start = s.pos;
    const str = s.stringSCI('"', '"');
    if (str) {
      if (str.unterminated) this.fail('Unterminated string: missing closing "', start, 1);
      return str.value;
    }
    const name = s.filename();
    if (name === null) this.fail(`Expected a file name after ${what}`, start);
    return name;
  }

  /** integer_p | alphanumNK_p, as a PropertyValue node. */
  immediateValue(message) {
    const s = this.s;
    s.skipWs();
    const start = s.pos;
    const num = this.integer();
    if (num) return this.fin(this.numberNode(num, start));
    const name = this.nameNK();
    if (name === null) this.fail(message, start);
    return this.fin(this.mk('PropertyValue', start, { kind: 'token', value: name }));
  }

  integer() {
    const start = this.s.pos;
    const num = this.s.integer(true);
    if (num && num.error) this.fail(num.error, start, num.length);
    return num;
  }

  requireInteger(message) {
    const start = this.next();
    const num = this.integer();
    if (!num) this.fail(message, start);
    return num;
  }

  numberNode(num, start) {
    const node = this.mk('PropertyValue', start, { kind: 'number', value: num.value });
    if (num.hex) node.hex = true;
    if (num.negative) node.negative = true;
    if (num.raw) node.raw = num.raw;
    return node;
  }

  names() {
    const list = [];
    let n;
    while ((n = this.nameNK()) !== null) list.push(n);
    return list;
  }

  define(open) {
    const node = this.mk('Define', open, { name: '', value: 0 });
    const name = this.nameNK();
    if (name === null) this.fail('Expected define label.', this.next());
    node.name = name;
    const num = this.requireInteger(`Expected integer value for define '${name}'.`);
    node.value = num.value;
    if (num.hex) node.hex = true;
    if (num.negative) node.negative = true;
    if (num.raw) node.raw = num.raw;
    return node;
  }

  enumForm(open) {
    const node = this.mk('Enum', open, { start: null, entries: [] });
    const numStart = this.next();
    const num = this.integer();
    if (num) node.start = this.fin(this.numberNode(num, numStart));
    for (;;) {
      const start = this.next();
      const name = this.nameNK();
      if (name === null) break;
      node.entries.push(this.fin(this.mk('EnumEntry', start, { name })));
    }
    return node;
  }

  exportsForm(open) {
    const node = this.mk('Exports', open, { entries: [] });
    for (;;) {
      const start = this.next();
      const name = this.nameNK();
      if (name === null) break;
      const num = this.requireInteger(`Expected the export slot number after '${name}'`);
      node.entries.push(this.fin(this.mk('ExportEntry', start, { name, slot: num.value })));
    }
    return node;
  }

  synonyms(open) {
    const s = this.s;
    const node = this.mk('Synonyms', open, { entries: [] });
    for (;;) {
      const start = this.next();
      if (s.code() !== 40) break;
      s.pos++;
      s.skipWs();
      const main = s.alphanum();
      if (main === null) this.fail('Expected word.');
      const entry = this.mk('Synonym', start, { mainWord: main, synonyms: [] });
      for (;;) {
        s.skipWs();
        const word = s.alphanum();
        if (word === null) break;
        entry.synonyms.push(word);
      }
      this.expectClose(start, `synonym ${main}`);
      node.entries.push(this.fin(entry));
    }
    return node;
  }

  /** `name` | `[name size]` where size is an integer or a define name. Returns null if neither. */
  varDecl() {
    const s = this.s;
    const start = this.next();
    if (s.code() === 91 /* [ */) {
      s.pos++;
      const name = this.nameNK();
      if (name === null) this.fail('Expected variable name.', this.next());
      const sizeStart = this.next();
      const num = this.integer();
      let size;
      if (num) size = num.value;
      else {
        size = this.nameNK();
        if (size === null) this.fail('Expected array size.', sizeStart);
      }
      s.skipWs();
      if (s.code() !== 93) this.fail(`Expected ']' after the size of array '${name}', ${this.foundText(s.pos)}`);
      s.pos++;
      return this.fin(this.mk('VariableDecl', start, { name, size, unspecifiedSize: false, initializers: [] }));
    }
    const name = this.nameNK();
    if (name === null) return null;
    return this.fin(this.mk('VariableDecl', start, { name, size: 1, unspecifiedSize: true, initializers: [] }));
  }

  locals(open) {
    const s = this.s;
    const node = this.mk('Locals', open, { variables: [] });
    for (;;) {
      const v = this.varDecl();
      if (!v) break;
      s.skipWs();
      if (s.code() === 61 /* = */) {
        s.pos++;
        s.skipWs();
        const initStart = s.pos;
        let single;
        // `statement | array_init`: "[a b]" is tried as an indexed value first, like the original.
        if (s.code() === 91) single = this.attempt(() => this.statement());
        else {
          single = this.statementOpt();
          if (!single) this.fail('Script variables cannot be initialized with this type of value.', initStart);
        }
        if (single) {
          v.initializers.push(single);
        } else {
          s.pos = initStart + 1;
          v.initializers = this.statements();
          s.skipWs();
          if (s.code() !== 93) this.fail(`Expected ']' to close the initializer of '${v.name}', ${this.foundText(s.pos)}`);
          s.pos++;
          if (v.unspecifiedSize && v.initializers.length > 0) v.size = v.initializers.length;
        }
        this.fin(v);
      }
      node.variables.push(v);
    }
    return node;
  }

  externs(open) {
    const node = this.mk('Externs', open, { entries: [] });
    for (;;) {
      const start = this.next();
      const name = this.nameNK();
      if (name === null) break;
      const scriptNumber = this.immediateValue(`Expected the script number for extern '${name}'`);
      const num = this.requireInteger(`Expected the export index for extern '${name}'`);
      node.entries.push(this.fin(this.mk('ExternDeclaration', start, { name, scriptNumber, index: num.value })));
    }
    return node;
  }

  globals(open) {
    const s = this.s;
    const node = this.mk('Globals', open, { entries: [] });
    for (;;) {
      const start = this.next();
      const name = this.nameNK();
      if (name === null) break;
      const num = this.requireInteger(`Expected the index of global '${name}'`);
      const entry = this.mk('GlobalDeclaration', start, { name, index: num.value, initialValue: null });
      this.fin(entry);
      s.skipWs();
      if (s.code() === 61) {
        s.pos++;
        entry.initialValue = this.immediateValue(`Expected the initial value of global '${name}'`);
        this.fin(entry);
      }
      node.entries.push(entry);
    }
    return node;
  }

  selectors(open) {
    const node = this.mk('Selectors', open, { entries: [] });
    for (;;) {
      const start = this.next();
      const name = this.nameNK();
      if (name === null) break;
      const num = this.requireInteger(`Expected the number of selector '${name}'`);
      node.entries.push(this.fin(this.mk('SelectorDeclaration', start, { name, index: num.value })));
    }
    return node;
  }

  classDef(open) {
    const s = this.s;
    const node = this.mk('ClassDefDeclaration', open, {
      name: '', scriptNumber: 0xffff, classNumber: 0xffff, superNumber: 0xffff, file: '', properties: [], methods: [],
    });
    const name = this.nameNK();
    if (name === null) this.fail('Expected the class name after classdef', this.next());
    node.name = name;
    for (;;) {
      s.skipWs();
      if (s.keyword('script#')) node.scriptNumber = this.requireInteger('Expected integer literal.').value;
      else if (s.keyword('class#')) node.classNumber = this.requireInteger('Expected integer literal.').value;
      else if (s.keyword('super#')) node.superNumber = this.requireInteger('Expected integer literal.').value;
      else if (s.keyword('file#')) {
        s.skipWs();
        const start = s.pos;
        const str = s.stringSCI('"', '"');
        if (!str || str.unterminated) this.fail('Expected file name string.', start);
        node.file = str.value;
      } else break;
    }
    let sub = this.next();
    if (s.code() !== 40) this.fail(`Expected "(" to begin the properties of classdef ${name}`);
    s.pos++;
    s.skipWs();
    if (!s.keyword('properties')) this.fail(`Expected (properties ...) in classdef ${name}`);
    for (;;) {
      const pname = this.nameNK();
      if (pname === null) break;
      node.properties.push({ name: pname, value: this.requireInteger(`Expected the value of property '${pname}'`).value });
    }
    this.expectClose(sub, 'properties');
    sub = this.next();
    if (s.code() !== 40) this.fail(`Expected "(" to begin the methods of classdef ${name}`);
    s.pos++;
    s.skipWs();
    if (!s.keyword('methods')) this.fail(`Expected (methods ...) in classdef ${name}`);
    node.methods = this.names();
    this.expectClose(sub, 'methods');
    return node;
  }

  // --- classes and functions ------------------------------------------------------------------------

  classForm(open, isInstance) {
    const s = this.s;
    const kind = isInstance ? 'instance' : 'class';
    const node = this.mk('ClassDefinition', open, {
      name: '', superClass: '', isInstance, public: false, properties: [], procedures: [], methods: [], methodForwards: [],
    });
    const name = this.nameNK();
    if (name === null) this.fail(`Expected the ${kind} name`, this.next());
    node.name = name;
    s.skipWs();
    if (s.keyword('of') || s.keyword('kindof')) {
      const superClass = this.nameNK();
      if (superClass === null) this.fail(`Expected the superclass name after '${name} of'`, this.next());
      node.superClass = superClass;
    }
    let first = true;
    for (;;) {
      const mOpen = this.next();
      if (s.code() !== 40) break;
      if (this.errors.length >= MAX_ERRORS) break;
      let member = null;
      try {
        s.pos++;
        s.skipWs();
        const head = s.pos;
        if (s.keyword('properties')) {
          if (!first) this.fail(`(properties ...) must be the first thing inside (${kind} ${name} ...), and can only appear once`, head);
          node.propertiesPos = s.locate(mOpen);
          this.properties(node);
          this.expectClose(mOpen, 'properties');
          node.propertiesEnd = s.locate(s.pos);
        } else if (s.keyword('methods')) {
          node.methodForwards.push(...this.names());
          this.expectClose(mOpen, 'methods');
        } else if (s.keyword('method')) {
          member = this.mk('MethodDefinition', mOpen, { name: '', params: [], temps: [], body: [] });
          this.functionBase(member, mOpen, 'method', true);
          this.expectClose(mOpen, `method ${member.name}`);
          node.methods.push(this.fin(member));
        } else if (s.keyword('procedure')) {
          member = this.mk('ProcedureDefinition', mOpen, { name: '', params: [], temps: [], body: [], public: false, class: '' });
          this.functionBase(member, mOpen, 'procedure', true);
          this.expectClose(mOpen, `procedure ${member.name}`);
          node.procedures.push(this.fin(member));
        } else {
          const topLevel = TOP_LEVEL_ONLY.find((k) => s.peekKeyword(k));
          if (topLevel) {
            // A new top-level form: this class is missing its closing parenthesis.
            const e = new ParseError(`Expected ')' to close (${kind} ${name}) opened on line ${s.locate(open).line} before this (${topLevel} ...`, mOpen, 1 + topLevel.length);
            e.resumeLevel = 'top';
            e.resume = mOpen;
            throw e;
          }
          this.fail(`Expected (properties ...), (method ...) or (procedure ...) inside (${kind} ${name} ...), ${head >= this.text.length ? 'reached the end of the file' : `found '(${this.tokenAt(head)}'`}`, head);
        }
      } catch (e) {
        if (!(e instanceof ParseError)) throw e;
        this.report(e);
        this.fn = null;
        this.extraKeywords = null;
        node.incomplete = true;
        if (member && member.name) {
          member.incomplete = true;
          (member.type === 'MethodDefinition' ? node.methods : node.procedures).push(this.fin(member));
        }
        let resumeAt = null;
        if (e.resumeLevel === 'member') resumeAt = e.resume;
        else if (e.resumeLevel === 'top') throw this.resyncWith(node, e.resume);
        else {
          const r = this.skipBalanced(mOpen, 'member');
          if (r.syncMember != null) resumeAt = r.syncMember;
          else if (r.syncTop != null || r.end == null) throw this.resyncWith(node, r.syncTop ?? null);
          else resumeAt = r.end;
        }
        s.pos = Math.max(resumeAt, mOpen + 1);
      }
      first = false;
    }
    return node;
  }

  /** Builds the exception that abandons a class (keeping what was parsed) and resumes at top level. */
  resyncWith(node, offset) {
    this.fin(node);
    this.abandoned = node;
    return new Resync(offset);
  }

  properties(classNode) {
    for (;;) {
      const start = this.next();
      const name = this.nameNK();
      if (name === null) break;
      const prop = this.mk('ClassProperty', start, { name, value: null });
      prop.value = this.statementOpt();
      if (!prop.value) {
        this.fail(`Expected a value for property '${name}' (are you missing a property value in the list of properties?), ${this.foundText(this.next())}`);
      }
      prop.end = prop.value.end;
      classNode.properties.push(prop);
    }
  }

  /** `(name param ... &tmp temp ...) statement ...` */
  functionBase(node, open, kind, inClass) {
    const s = this.s;
    const sigOpen = this.next();
    if (s.code() !== 40) this.fail(`Expected '(' followed by the ${kind} name and its parameters, ${this.foundText(sigOpen)}`);
    s.pos++;
    const name = this.nameNK();
    if (name === null) this.fail(`Expected the ${kind} name.`, this.next());
    node.name = name;
    for (;;) {
      const start = this.next();
      const param = this.nameNK();
      if (param === null) break;
      node.params.push(this.fin(this.mk('FunctionParameter', start, { name: param })));
    }
    for (;;) {
      s.skipWs();
      if (!s.keyword('&tmp')) break;
      let count = 0;
      for (;;) {
        const v = this.varDecl();
        if (!v) break;
        node.temps.push(v);
        count++;
      }
      if (count === 0) this.fail('Expected a variable name after &tmp', this.next());
    }
    this.expectClose(sigOpen, `${kind} ${name} signature: "(${name} params... &tmp temps...)"`);
    node.signatureEnd = s.locate(s.pos);
    const outer = this.fn;
    this.fn = { kind, name, open, inClass };
    try {
      node.body = this.statements();
    } catch (e) {
      if (e instanceof ParseError && !e.partial && !inClass) {
        node.incomplete = true;
        e.partial = this.fin(node);
      }
      throw e;
    } finally {
      this.fn = outer;
    }
  }

  // --- statements -----------------------------------------------------------------------------------

  statements() {
    const list = [];
    let n;
    while ((n = this.statementOpt())) list.push(n);
    return list;
  }

  statement(message = 'Expected an expression') {
    const n = this.statementOpt();
    if (!n) {
      const at = this.next();
      this.fail(`${message}, ${this.foundText(at)}`, at);
    }
    return n;
  }

  /** A statement / expression, or null if none starts here. */
  statementOpt() {
    const s = this.s;
    s.skipWs();
    if (s.code() === 40) return this.parenStatement();
    return this.restOrValue();
  }

  restOrValue() {
    const s = this.s;
    const start = s.pos;
    if (s.keyword('&rest')) {
      const node = this.fin(this.mk('Rest', start, { name: '' }));
      const name = this.nameNK();
      if (name !== null) { node.name = name; this.fin(node); }
      return node;
    }
    return this.valueOpt();
  }

  valueOpt() {
    const s = this.s;
    const start = s.pos;
    const c = s.code();
    const num = this.integer();
    if (num) return this.fin(this.numberNode(num, start));
    if (s.keyword('argc')) return this.fin(this.mk('PropertyValue', start, { kind: 'token', value: 'paramTotal' }));
    if (c === 34 /* " */ || c === 123 /* { */) {
      const str = c === 34 ? s.stringSCI('"', '"') : s.stringSCI('{', '}');
      if (str.unterminated) this.fail(`Unterminated string: missing closing ${c === 34 ? '"' : '}'}`, start, 1);
      return this.fin(this.mk('PropertyValue', start, { kind: c === 34 ? 'resourceString' : 'string', value: str.value }));
    }
    if (c === 39 /* ' */) {
      const str = s.stringStudio("'", "'");
      if (!str || str.unterminated) this.fail("Unterminated said string: missing closing '", start, 1);
      return this.fin(this.mk('PropertyValue', start, { kind: 'said', value: str.value }));
    }
    if (c === 35 /* # */) {
      // #selector (also #selector: for backwards compatibility)
      s.pos++;
      s.skipWs();
      const nameStart = s.pos;
      let name = this.nameNK(true);
      if (name === null) {
        name = s.selector();
        if (name !== null && s.code() === 58) s.pos++;
        else { s.pos = nameStart; name = null; }
      }
      if (name === null) {
        this.fail(`Expected a selector name after '#', ${this.foundText(nameStart)}`, start, nameStart - start + this.tokenLength(nameStart));
      }
      return this.fin(this.mk('PropertyValue', start, { kind: 'selector', value: name }));
    }
    if (s.keyword('&sizeof')) {
      const name = this.nameNK();
      if (name === null) this.fail('Expected an array name after &sizeof', this.next());
      return this.fin(this.mk('PropertyValue', start, { kind: 'arraySize', value: name }));
    }
    let pointer = false;
    if (c === 64 /* @ */) {
      pointer = true;
      s.pos++;
      s.skipWs();
    }
    const kind = pointer ? 'pointer' : 'token';
    if (s.code() === 91 /* [ */) {
      const bracket = s.pos;
      s.pos++;
      const name = this.nameNK();
      if (name === null) this.fail(`Expected variable name after '[', ${this.foundText(this.next())}`, this.next());
      const node = this.mk('PropertyValue', start, { kind, value: name, indexer: null });
      node.indexer = this.statement(`Expected array index for '${name}'`);
      s.skipWs();
      if (s.code() !== 93) {
        this.fail(`Expected ']' to close [${name} ...] opened on line ${s.locate(bracket).line}, ${this.foundText(s.pos)}`);
      }
      s.pos++;
      return this.fin(node);
    }
    const name = this.nameNK();
    if (name === null) {
      if (pointer) this.fail(`Expected a variable name after '@', ${this.foundText(s.pos)}`, start);
      s.pos = start;
      return null;
    }
    return this.fin(this.mk('PropertyValue', start, { kind, value: name }));
  }

  lvalue() {
    const s = this.s;
    const start = this.next();
    if (s.code() === 91) {
      s.pos++;
      const name = this.nameNK();
      if (name === null) this.fail(`Expected variable name after '[', ${this.foundText(this.next())}`, this.next());
      const node = this.mk('LValue', start, { name, indexer: null });
      node.indexer = this.statement(`Expected array index for '${name}'`);
      s.skipWs();
      if (s.code() !== 93) this.fail(`Expected ']' to close [${name} ...], ${this.foundText(s.pos)}`);
      s.pos++;
      return this.fin(node);
    }
    if (s.keyword('argc')) return this.fin(this.mk('LValue', start, { name: 'paramTotal', indexer: null }));
    const name = this.nameNK();
    if (name === null) this.fail(`Expected a variable to assign to, ${this.foundText(start)}`, start);
    return this.fin(this.mk('LValue', start, { name, indexer: null }));
  }

  parenStatement() {
    const s = this.s;
    const open = s.pos;
    s.pos++;
    s.skipWs();
    let node;
    let what;
    const op = s.peekSciOperator();
    if (op) {
      s.pos += op.length;
      node = this.operatorForm(op, open);
      what = op;
    } else if (s.keyword('repeat')) {
      node = this.mk('Repeat', open, { body: this.statements() });
      what = 'repeat';
    } else if (s.keyword('return')) {
      node = this.mk('Return', open, { value: this.statementOpt() });
      what = 'return';
    } else if (s.keyword('if')) {
      node = this.mk('If', open, { condition: null, thenBody: null, elseBody: null });
      node.condition = this.statement('Expected a condition after "if"');
      node.thenBody = this.statements();
      s.skipWs();
      if (s.keyword('else')) node.elseBody = this.statements();
      what = 'if';
    } else if (s.keyword('while')) {
      node = this.mk('While', open, { condition: null, body: null });
      node.condition = this.statement('Expected a condition after "while"');
      node.body = this.statements();
      what = 'while';
    } else if (s.keyword('for')) {
      node = this.mk('For', open, { init: null, condition: null, step: null, body: null });
      node.init = this.wrappedBlock('the initializer of the for loop, e.g. "(for ((= i 0)) (< i 10) ((++ i)) ...)"', 'for initializer');
      node.condition = this.statement('Expected the condition of the for loop');
      node.step = this.wrappedBlock('the step of the for loop, e.g. "((++ i))"', 'for step');
      node.body = this.statements();
      what = 'for';
    } else if (s.keyword('cond')) {
      node = this.mk('Cond', open, { clauses: this.cases('cond') });
      what = 'cond';
    } else if (s.keyword('switchto')) {
      node = this.mk('Switch', open, { value: null, cases: null, switchTo: true });
      node.value = this.statement('Expected the value to switch on');
      node.cases = this.cases('switchto');
      what = 'switchto';
    } else if (s.keyword('switch')) {
      node = this.mk('Switch', open, { value: null, cases: null, switchTo: false });
      node.value = this.statement('Expected the value to switch on');
      node.cases = this.cases('switch');
      what = 'switch';
    } else if (s.keyword('breakif')) {
      node = this.mk('BreakIf', open, { condition: null, levels: 1 });
      node.condition = this.statement('Expected a condition after "breakif"');
      node.levels = this.levels();
      what = 'breakif';
    } else if (s.keyword('break')) {
      node = this.mk('Break', open, { levels: this.levels() });
      what = 'break';
    } else if (s.keyword('continue')) {
      node = this.mk('Continue', open, { levels: this.levels() });
      what = 'continue';
    } else if (s.keyword('contif')) {
      node = this.mk('ContinueIf', open, { condition: null, levels: 1 });
      node.condition = this.statement('Expected a condition after "contif"');
      node.levels = this.levels();
      what = 'contif';
    } else if (s.keyword('asm')) {
      node = this.asmBlock(open);
      what = 'asm';
    } else {
      node = this.callOrSend(open);
      what = node.type === 'ProcedureCall' ? node.name : `${node.name || '...'} ${node.params.map((p) => p.selector + (p.isMethod ? ':' : '?')).join(' ')}`;
    }
    let expected = '';
    if (node.type === 'Switch' || node.type === 'Cond') expected = "a '(' to begin another case";
    this.expectClose(open, what, expected);
    return this.fin(node);
  }

  /** Optional loop level count for break / continue. */
  levels() {
    const start = this.next();
    const num = this.integer();
    if (!num) return 1;
    if (num.value === 0) this.fail('Expected non-zero integer.', start);
    return num.value;
  }

  /** `( statement ... )` */
  wrappedBlock(description, what) {
    const s = this.s;
    const open = this.next();
    if (s.code() !== 40) this.fail(`Expected '(' to begin ${description}, ${this.foundText(open)}`);
    s.pos++;
    const list = this.statements();
    this.expectClose(open, what);
    return list;
  }

  cases(kind) {
    const s = this.s;
    const list = [];
    for (;;) {
      const open = this.next();
      if (s.code() !== 40) break;
      s.pos++;
      const node = this.mk('Case', open, { value: null, isDefault: false, body: null });
      if (kind !== 'switchto') {
        s.skipWs();
        if (s.keyword('else')) node.isDefault = true;
        else {
          node.value = this.statementOpt();
          if (!node.value) {
            const at = this.next();
            this.fail(`Expected ${kind === 'cond' ? 'a condition' : 'a case value'} or 'else' to begin a (${kind} ...) clause, ${this.foundText(at)}`, at);
          }
        }
      }
      node.body = this.statements();
      this.expectClose(open, kind === 'cond' ? 'cond clause' : `${kind} case`);
      list.push(this.fin(node));
    }
    return list;
  }

  operatorForm(op, open) {
    if (ASSIGNMENT.has(op)) {
      const node = this.mk('Assignment', open, { operator: op, target: null, value: null });
      node.target = this.lvalue();
      node.value = this.statement(`Expected the value to assign to '${node.target.name}'`);
      return node;
    }
    const operands = [];
    const starts = [];
    for (;;) {
      const start = this.next();
      const n = this.statementOpt();
      if (!n) break;
      starts.push(start);
      operands.push(n);
    }
    const n = operands.length;
    const need = (min, max, text) => {
      if (n < min) {
        const at = this.next();
        this.fail(`Operator '${op}' ${text}, but ${n === 0 ? 'none were' : `only ${n} was`} given; ${this.foundText(at)}`, at);
      }
      if (n > max) this.fail(`Operator '${op}' ${text}, but ${n} were given`, starts[max]);
    };
    if (op === '-') {
      need(1, 2, 'takes one operand (negation) or two (subtraction)');
      return n === 1
        ? this.mk('UnaryOp', open, { operator: op, operand: operands[0] })
        : this.mk('BinaryOp', open, { operator: op, left: operands[0], right: operands[1] });
    }
    if (BINARY_ONLY.has(op)) {
      need(2, 2, 'takes exactly two operands');
      return this.mk('BinaryOp', open, { operator: op, left: operands[0], right: operands[1] });
    }
    if (ASSOCIATIVE.has(op)) {
      need(2, Infinity, 'needs at least two operands');
      // (+ a b c) is (+ a (+ b c)): evaluation still proceeds left to right.
      let right = operands[n - 1];
      for (let i = n - 2; i >= 1; i--) {
        const inner = this.mk('BinaryOp', starts[i], { operator: op, left: operands[i], right });
        inner.end = right.end;
        right = inner;
      }
      return this.mk('BinaryOp', open, { operator: op, left: operands[0], right });
    }
    if (COMPARE.has(op)) {
      need(2, Infinity, 'needs at least two operands');
      return n === 2
        ? this.mk('BinaryOp', open, { operator: op, left: operands[0], right: operands[1] })
        : this.mk('NaryOp', open, { operator: op, operands });
    }
    need(1, 1, 'takes exactly one operand');
    return this.mk('UnaryOp', open, { operator: op, operand: operands[0] });
  }

  callOrSend(open) {
    const s = this.s;
    const head = s.pos;
    let name = null;
    let target = null;
    let reservedHead = null;
    const tok = s.selector();
    if (tok !== null) {
      const next = s.code();
      if (next === 58 || next === 63) {
        s.pos = head;
        this.fail(`Missing the object to send '${tok}${String.fromCharCode(next)}' to: a send looks like (object ${tok}${String.fromCharCode(next)}${next === 58 ? ' args' : ''})`, head, tok.length + 1);
      }
      if (tok === 'send' || tok === 'super' || (!RESERVED.has(tok) && !(this.extraKeywords && this.extraKeywords.has(tok)))) name = tok;
      else { reservedHead = tok; s.pos = head; }
    }
    if (reservedHead !== null) this.failReservedHead(reservedHead, open, head);
    if (name === null) {
      target = this.statementOpt();
      if (!target) {
        const at = this.next();
        if (at >= this.text.length) this.fail("Missing ')': this '(' is never closed", open, 1);
        if (s.code() === 41) this.fail("Empty parentheses '()' are not an expression", open, at - open + 1);
        const sym = SYMBOL_OPERATORS.find((o) => this.text.startsWith(o, at));
        if (sym) this.failOperatorHead(sym, at);
        this.fail(`Expected a statement keyword, operator, procedure name or send target after '(', ${this.foundText(at)}`, at);
      }
    } else if (this.fn && (name === 'instance' || name === 'class')) {
      // (instance Foo of Bar ...) inside a function body: almost certainly a missing ')'.
      const save = s.pos;
      const looksLikeClass = this.nameNK() !== null && (this.ws(), s.keyword('of') || s.keyword('kindof'));
      s.pos = save;
      if (looksLikeClass) this.failUnclosedFunction(open, name, 'top');
    }

    s.skipWs();
    const selStart = s.pos;
    let sel = s.selector();
    if (sel !== null && s.code() === 63 /* ? */) {
      s.pos++;
      const param = this.fin(this.mk('SendParam', selStart, { selector: sel, isMethod: false, args: [] }));
      return this.mk('SendCall', open, { name: name || '', target, params: [param] });
    }
    if (sel !== null && s.code() === 58 /* : */) {
      const node = this.mk('SendCall', open, { name: name || '', target, params: [] });
      let paramStart = selStart;
      for (;;) {
        s.pos++; // the colon
        const param = this.fin(this.mk('SendParam', paramStart, { selector: sel, isMethod: true, args: [] }));
        param.args = this.statements();
        if (param.args.length) param.end = param.args[param.args.length - 1].end;
        node.params.push(param);
        s.skipWs();
        const afterArgs = s.pos;
        let comma = false;
        if (s.code() === 44) { comma = true; s.pos++; s.skipWs(); }
        paramStart = s.pos;
        sel = s.selector();
        if (sel !== null && s.code() === 58) continue;
        if (comma) this.fail(`Expected another selector (e.g. 'name:') after ',', ${this.foundText(paramStart)}`, paramStart);
        s.pos = afterArgs;
        break;
      }
      return node;
    }
    s.pos = selStart;
    if (name === null) {
      this.fail(`Expected a selector such as 'init:' or 'x?' after the object of a send, ${this.foundText(selStart)}`, selStart);
    }
    if (RESERVED.has(name)) {
      this.fail(`Expected a selector after '${name}', e.g. (${name} init: &rest), ${this.foundText(selStart)}`, selStart);
    }
    return this.mk('ProcedureCall', open, { name, args: this.statements() });
  }

  failReservedHead(word, open, head) {
    if (this.fn && (word === 'method' || word === 'procedure' || word === 'properties')) {
      const level = this.fn.inClass ? 'member' : (word === 'procedure' ? 'top' : null);
      if (level) this.failUnclosedFunction(open, word, level);
    }
    if (this.fn && (word === 'public' || word === 'define') && this.s.locate(open).col === 1) {
      this.failUnclosedFunction(open, word, 'top');
    }
    if (ALL_OPERATORS.has(word)) this.failOperatorHead(word, head);
    let message;
    if (word === 'else') message = '"else" cannot appear here: it belongs directly inside (if ...), or begins the last clause of (cond ...) or (switch ...)';
    else if (word === 'method' || word === 'properties') message = `(${word} ...) can only appear directly inside a (class ...) or (instance ...)`;
    else if (word === 'procedure' || word === 'public' || word === 'define') message = `(${word} ...) can only appear at the top level of a script, not inside code`;
    else if (word === 'of') message = "'of' cannot appear here";
    else message = `'${word}' is a reserved word and cannot be used as a procedure or object name`;
    this.fail(message, head, word.length);
  }

  /** `(+)` or `(+x 1)`: an operator that is not followed by whitespace. */
  failOperatorHead(op, at) {
    const next = this.text.charCodeAt(at + op.length);
    if (next === 41 || Number.isNaN(next)) this.fail(`Operator '${op}' is missing its operands`, at, op.length);
    this.fail(`Operator '${op}' must be followed by a space: "(${op} ..."`, at, op.length);
  }

  /** A form that can only start outside the current function was found: the function lacks a ')'. */
  failUnclosedFunction(at, word, level) {
    const fn = this.fn;
    const line = this.s.locate(fn.open).line;
    const e = new ParseError(`Expected ')' to close (${fn.kind} ${fn.name}) opened on line ${line} before this (${word} ...`, at, 1 + word.length);
    e.resumeLevel = level;
    e.resume = at;
    throw e;
  }

  // --- asm ------------------------------------------------------------------------------------------

  asmBlock(open) {
    const node = this.mk('AsmBlock', open, { statements: [] });
    const outer = this.extraKeywords;
    this.extraKeywords = OPCODES;
    try {
      let st;
      while ((st = this.asmStatementOpt())) node.statements.push(st);
    } finally {
      this.extraKeywords = outer;
    }
    return node;
  }

  asmStatementOpt() {
    const s = this.s;
    const start = this.next();
    let label = '';
    const word = s.alphanum();
    if (word !== null) {
      s.skipWs();
      if (s.code() === 58) { s.pos++; label = word; } else s.pos = start;
    }
    s.skipWs();
    const nameStart = s.pos;
    const name = s.asmWord();
    if (name === null || !OPCODES.has(name)) {
      if (label) {
        s.pos = nameStart;
        this.fail(`Expected an instruction after label '${label}:', ${this.foundText(nameStart)}`, nameStart);
      }
      s.pos = start;
      return null;
    }
    const node = this.fin(this.mk('Asm', start, { label, name, args: [] }));
    let arg = this.asmArgOpt();
    while (arg) {
      node.args.push(arg);
      node.end = arg.end;
      s.skipWs();
      if (s.code() !== 44) break;
      s.pos++;
      arg = this.asmArgOpt();
      if (!arg) this.fail(`Expected an operand after ',', ${this.foundText(this.next())}`, this.next());
    }
    return node;
  }

  asmArgOpt() {
    const s = this.s;
    const start = this.next();
    const v = this.valueOpt();
    if (!v) { s.pos = start; return null; }
    const after = s.pos;
    s.skipWs();
    const c = s.code();
    if (c === 58 || c === 63) { s.pos = start; return null; } // the next line's label, or an opcode like le?
    s.pos = after;
    return v;
  }

  // --- error recovery -------------------------------------------------------------------------------

  /**
   * Scans from an opening parenthesis to its match without parsing (strings, comments and character
   * literals are skipped). While doing so it looks for forms that cannot be nested, which indicate
   * unbalanced parentheses:
   *   syncMember: offset of a nested "(method (" / "(procedure (" / "(properties" (mode 'member')
   *   syncTop:    offset of a nested "(instance X of" / "(class X of|kindof"
   * @returns {{ end: number|null, syncMember: number|null, syncTop: number|null }}
   */
  skipBalanced(open, mode) {
    const text = this.text;
    const len = text.length;
    const probe = new Scanner(text);
    const result = { end: null, syncMember: null, syncTop: null };
    let depth = 0;
    let p = open;
    while (p < len) {
      const c = text.charCodeAt(p);
      if (c === 59) { while (p < len && text.charCodeAt(p) !== 10) p++; continue; }
      if (c === 34 || c === 123 || c === 39) {
        probe.pos = p;
        const r = c === 39 ? probe.stringStudio("'", "'") : probe.stringSCI(text[p], c === 34 ? '"' : '}');
        if (!r || r.unterminated) return result;
        p = probe.pos;
        continue;
      }
      if (c === 96) { p += 2; continue; }
      if (c === 40) {
        if (depth > 0) {
          probe.pos = p + 1;
          probe.skipWs();
          const isFunctionForm = () => { probe.skipWs(); return probe.code() === 40; };
          const isClassForm = () => {
            probe.skipWs();
            if (probe.selector() === null) return false;
            probe.skipWs();
            return probe.keyword('of') || probe.keyword('kindof');
          };
          if (probe.keyword('instance') || probe.keyword('class')) {
            if (isClassForm()) { result.syncTop = p; return result; }
          } else if (text.charCodeAt(p - 1) === 10 && TOP_LEVEL_ONLY.some((k) => probe.peekKeyword(k))) {
            // A top-level keyword in the first column.
            result.syncTop = p;
            return result;
          } else if (mode === 'member') {
            if (probe.keyword('method') || probe.keyword('procedure')) {
              if (isFunctionForm()) { result.syncMember = p; return result; }
            } else if (probe.keyword('properties')) {
              result.syncMember = p;
              return result;
            }
          }
        }
        depth++;
      } else if (c === 41) {
        depth--;
        if (depth === 0) { result.end = p + 1; return result; }
      }
      p++;
    }
    return result;
  }
}
