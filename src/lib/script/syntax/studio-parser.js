// Parser for the legacy SCI Studio script syntax (what SCICompanion calls "Studio" syntax, and what
// its template games are written in). Produces the same AST as the SCI Script parser (see ast.js),
// which makes Studio -> SCI Script conversion a matter of convert.js + formatter.js.
//
// Port of Compile/StudioSyntaxParser.cpp. That grammar is a PEG with ordered choice and unlimited
// backtracking, and SCI Studio code depends on its quirks (statements need no parentheses, `(a b)`
// is a code block, `and` / `or` are infix inside conditions only ...), so this parser keeps the
// original's structure: every rule returns a node or null and restores the position when it fails.
// As in the original, the error reported is the one that got furthest into the text.

import { Scanner, isSpace, isHeaderFilename } from './lexer.js';
import {
  studioBinaryOperators, studioAssignmentOperators, studioUnaryOperators, asmOpcodeNames,
} from './operators.js';

const OPCODES = new Set(asmOpcodeNames);
const NON_TOKENS = new Set(['if', 'while', 'do', 'switch']); // g_keywords

/**
 * Parses SCI Studio syntax source text.
 *
 * @param {string} text
 * @param {{ filename?: string, isHeader?: boolean }} [options]
 * @returns {{ script: import('./ast.js').Script, errors: import('./ast.js').SyntaxErrorInfo[] }}
 */
export function parseStudioScript(text, options = {}) {
  return new StudioParser(text, options).parse();
}

class StudioParser {
  constructor(text, { filename = '', isHeader } = {}) {
    this.text = text;
    this.isHeader = isHeader === undefined ? isHeaderFilename(filename) : !!isHeader;
    this.s = new Scanner(text, { cppComments: true });
    this.version = 1;
    this.errors = [];
    this.errMessage = null;
    this.errOffset = -1;
    this.extraKeywords = null;
  }

  // --- infrastructure ---------------------------------------------------------------------------

  mk(type, start, props) {
    return { type, ...props, pos: this.s.locate(start), end: null };
  }

  fin(node, endOffset = this.s.tightPos()) {
    node.end = this.s.locate(endOffset);
    return node;
  }

  /** Skips whitespace / comments and returns the offset of the next token. */
  ws() {
    this.s.skipWs();
    return this.s.pos;
  }

  /** Records an error at the current token; the one furthest into the text wins. */
  err(message, offset) {
    if (offset === undefined) offset = this.ws();
    if (offset > this.errOffset || this.errMessage === null) {
      this.errMessage = message;
      this.errOffset = offset;
    }
    return null;
  }

  /** Matches a single punctuation character (after whitespace). */
  ch(c) {
    const s = this.s;
    s.skipWs();
    if (s.text[s.pos] === c) { s.pos++; return true; }
    return false;
  }

  /** Like ch(), reporting `Expected "c"` on failure (GeneralE). */
  need(c) {
    if (this.ch(c)) return true;
    this.err(`Expected "${c}"`);
    return false;
  }

  kw(word) {
    this.s.skipWs();
    return this.s.keyword(word);
  }

  alphanum() {
    this.s.skipWs();
    return this.s.alphanum();
  }

  /** AlphanumPNoKeyword */
  alphanum2() {
    const s = this.s;
    s.skipWs();
    const save = s.pos;
    const tok = s.alphanum();
    if (tok === null) return null;
    if (NON_TOKENS.has(tok) || (this.extraKeywords && this.extraKeywords.has(tok))) { s.pos = save; return null; }
    return tok;
  }

  braceString() {
    const s = this.s;
    s.skipWs();
    const r = s.stringStudio('{', '}');
    return r && !r.unterminated ? r.value : null;
  }

  /** general_token: an identifier, or any text wrapped in {braces}. */
  generalToken() {
    const tok = this.alphanum2();
    return tok !== null ? tok : this.braceString();
  }

  quoted(q) {
    const s = this.s;
    s.skipWs();
    const start = s.pos;
    const r = s.stringStudio(q, q);
    if (!r) return null;
    if (r.unterminated) { this.err(`Unterminated string: missing closing ${q}`, start); return null; }
    return r.value;
  }

  integer() {
    const s = this.s;
    s.skipWs();
    const start = s.pos;
    const num = s.integer(false);
    if (num && num.error) { this.err(num.error, start); return null; }
    return num;
  }

  numberNode(num, start) {
    const node = this.mk('PropertyValue', start, { kind: 'number', value: num.value });
    if (num.hex) node.hex = true;
    if (num.negative) node.negative = true;
    return this.fin(node);
  }

  pv(kind, value, start) {
    return this.fin(this.mk('PropertyValue', start, { kind, value }));
  }

  // --- top level ----------------------------------------------------------------------------------

  parse() {
    const s = this.s;
    const script = {
      type: 'Script', language: 'studio', isHeader: this.isHeader, syntaxVersion: 1, items: [], comments: [],
      pos: s.locate(0), end: null,
    };
    let target = script.items;
    let ifdef = null;
    for (;;) {
      const start = this.ws();
      if (s.eof || this.errors.length >= 100) break;
      this.errMessage = null;
      this.errOffset = -1;
      let ok = false;
      if (this.isHeader && s.keyword('#ifdef')) {
        const name = this.alphanum();
        if (ifdef) this.err('Already in an #ifdef.', start);
        else if (name === null) this.err('Expected a name after #ifdef');
        else {
          ifdef = this.fin(this.mk('IfDef', start, { name, items: [] }));
          script.items.push(ifdef);
          target = ifdef.items;
          ok = true;
        }
      } else if (this.isHeader && s.keyword('#endif')) {
        if (!ifdef) this.err('Not in an #ifdef.', start);
        else {
          this.fin(ifdef);
          ifdef = null;
          target = script.items;
          ok = true;
        }
      } else if (s.text[start] === '(') {
        s.pos = start + 1;
        const node = this.topLevel(start);
        if (node) {
          if (this.ch(')')) {
            target.push(this.fin(node));
            ok = true;
          } else {
            this.err('Expected ")"');
          }
        } else if (this.errMessage === null) {
          this.err('Expected keyword.', start + 1);
        }
      } else {
        this.err('Expected "("', start);
      }
      if (!ok) {
        const offset = Math.min(Math.max(this.errOffset, 0), this.text.length);
        const { line, col } = s.locate(offset);
        this.errors.push({ message: this.describe(this.errMessage, offset), line, col, offset, length: this.tokenLength(offset) });
        const end = s.text[start] === '(' ? this.skipBalanced(start) : start + Math.max(1, this.tokenLength(start));
        s.pos = Math.max(end, start + 1);
        this.extraKeywords = null;
      }
    }
    if (ifdef) this.fin(ifdef, this.text.length);
    script.syntaxVersion = this.version;
    script.end = s.locate(this.text.length);
    script.comments = s.comments.sort((a, b) => a.pos.offset - b.pos.offset);
    return { script, errors: this.errors };
  }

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

  describe(message, offset) {
    const base = (message || 'Syntax error').trim().replace(/\.$/, '');
    if (offset >= this.text.length) return `${base}, but reached the end of the file`;
    return `${base}, found '${this.text.substr(offset, Math.min(this.tokenLength(offset), 40))}'`;
  }

  /** Offset just past the parenthesis matching the one at `open` (or end of text). */
  skipBalanced(open) {
    const text = this.text;
    const len = text.length;
    const probe = new Scanner(text, { cppComments: true });
    let depth = 0;
    let p = open;
    while (p < len) {
      const c = text[p];
      if (c === '/' && (text[p + 1] === '/' || text[p + 1] === '*')) {
        probe.pos = p;
        probe.skipWs();
        p = probe.pos;
        continue;
      }
      if (c === '"' || c === "'" || c === '{') {
        probe.pos = p;
        const r = probe.stringStudio(c, c === '{' ? '}' : c);
        if (!r || r.unterminated) return len;
        p = probe.pos;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) return p + 1;
      }
      p++;
    }
    return len;
  }

  topLevel(open) {
    const s = this.s;
    s.skipWs();
    if (this.isHeader) {
      if (s.keyword('include')) return this.include(open);
      if (s.keyword('define')) return this.define(open);
      return null;
    }
    if (s.keyword('version')) {
      const at = this.ws();
      const num = this.integer();
      if (!num) return null;
      if (num.value !== 1 && num.value !== 2) return this.err('The only acceptable version values are 1 and 2.', at);
      this.version = num.value;
      return this.mk('Version', open, { version: num.value });
    }
    if (s.keyword('include')) return this.include(open);
    if (s.keyword('use')) {
      const name = this.quoted('"');
      return name === null ? null : this.mk('Use', open, { name });
    }
    if (this.version === 2 && s.keyword('exports')) {
      const node = this.mk('Exports', open, { entries: [] });
      for (;;) {
        const start = this.ws();
        const num = this.integer();
        if (!num) break;
        const name = this.generalToken();
        if (name === null) { s.pos = start; break; }
        node.entries.push(this.fin(this.mk('ExportEntry', start, { name, slot: num.value })));
      }
      return node;
    }
    if (s.keyword('define')) return this.define(open);
    if (s.keyword('instance')) return this.classDecl(open, true);
    if (s.keyword('class')) return this.classDecl(open, false);
    if (s.keyword('procedure')) return this.procedureDecl(open);
    if (s.keyword('script')) {
      const value = this.immediateValue(true);
      return value ? this.mk('ScriptNumber', open, { value }) : null;
    }
    if (s.keyword('synonyms')) {
      const node = this.mk('Synonyms', open, { entries: [] });
      for (;;) {
        const start = this.ws();
        const synonym = this.quoted("'");
        if (synonym === null) { this.err('Expected said string.'); break; }
        if (!this.need('=')) { s.pos = start; break; }
        const main = this.quoted("'");
        if (main === null) { this.err('Expected said string.'); s.pos = start; break; }
        node.entries.push(this.fin(this.mk('Synonym', start, { mainWord: main, synonyms: [synonym] })));
      }
      return node;
    }
    if (s.keyword('local')) return this.scriptVars(open, 'Locals', true);
    if (s.keyword('string')) return this.scriptVars(open, 'ScriptStrings', false);
    return null;
  }

  include(open) {
    const file = this.quoted('"');
    return file === null ? null : this.mk('Include', open, { file });
  }

  define(open) {
    const name = this.alphanum();
    if (name === null) return this.err('Expected define label.');
    const num = this.integer();
    if (!num) return this.err('Expected integer value.');
    const node = this.mk('Define', open, { name, value: num.value });
    if (num.hex) node.hex = true;
    if (num.negative) node.negative = true;
    return node;
  }

  /** integer | identifier | {token} (and "string" when allowString) as a PropertyValue. */
  immediateValue(allowBrace, allowString = false) {
    const start = this.ws();
    const num = this.integer();
    if (num) return this.numberNode(num, start);
    const tok = this.alphanum();
    if (tok !== null) return this.pv('token', tok, start);
    if (allowString) {
      const str = this.quoted('"');
      if (str !== null) return this.pv('string', str, start);
    }
    if (allowBrace) {
      const brace = this.braceString();
      if (brace !== null) return this.pv('token', brace, start);
    }
    return null;
  }

  /** `name` or `name[size]` */
  varDecl() {
    const s = this.s;
    const start = this.ws();
    const name = s.alphanum();
    if (name === null) return null;
    const node = this.fin(this.mk('VariableDecl', start, { name, size: 1, unspecifiedSize: true, initializers: [] }));
    const save = s.pos;
    if (this.ch('[')) {
      const num = this.integer();
      let size = num ? num.value : this.alphanum2();
      if (size === null) { this.err('Expected array size.'); size = undefined; }
      if (size !== undefined && this.ch(']')) {
        node.size = size;
        node.unspecifiedSize = false;
        this.fin(node);
      } else {
        s.pos = save;
      }
    } else {
      s.pos = save;
    }
    return node;
  }

  scriptVars(open, type, allowBrace) {
    const s = this.s;
    const node = this.mk(type, open, { variables: [] });
    for (;;) {
      const v = this.varDecl();
      if (!v) { this.err('Expected variable declaration.'); break; }
      const save = s.pos;
      if (this.need('=')) {
        const single = this.immediateValue(allowBrace, true);
        if (single) {
          v.initializers.push(single);
          this.fin(v);
        } else if (this.ch('(')) {
          const values = [];
          let value;
          while ((value = this.immediateValue(allowBrace, true))) values.push(value);
          if (this.ch(')')) {
            v.initializers = values;
            if (v.unspecifiedSize && values.length > 0) v.size = values.length;
            this.fin(v);
          } else {
            this.err('Script variables cannot be initialized with this type of value.');
            s.pos = save;
          }
        } else {
          this.err('Script variables cannot be initialized with this type of value.');
          s.pos = save;
        }
      } else {
        s.pos = save;
      }
      node.variables.push(v);
    }
    return node;
  }

  // --- classes and functions ------------------------------------------------------------------------

  classDecl(open, isInstance) {
    const node = this.mk('ClassDefinition', open, {
      name: '', superClass: '', isInstance, public: false, properties: [], procedures: [], methods: [], methodForwards: [],
    });
    if (this.kw('public')) node.public = true;
    const name = this.generalToken();
    if (name === null) return null;
    node.name = name;
    const s = this.s;
    const beforeOf = s.pos;
    if (this.kw('of')) {
      const superClass = this.alphanum();
      if (superClass === null) {
        if (isInstance) return this.err('Expected the superclass name');
        s.pos = beforeOf;
      } else {
        node.superClass = superClass;
      }
    } else if (isInstance) {
      return this.err('Expected "of"');
    } else {
      s.pos = beforeOf;
    }
    // -properties_decl
    let save = s.pos;
    const propertiesStart = this.ws();
    if (this.ch('(') && this.kw('properties')) {
      const props = [];
      let prop;
      while ((prop = this.propertyDecl())) props.push(prop);
      if (this.ch(')')) {
        node.properties = props;
        node.propertiesPos = s.locate(propertiesStart);
        node.propertiesEnd = s.locate(s.pos);
      } else {
        s.pos = save;
      }
    } else {
      s.pos = save;
    }
    // *method_decl
    for (;;) {
      save = s.pos;
      const start = this.ws();
      if (!(this.ch('(') && this.kw('method'))) { s.pos = save; break; }
      const method = this.mk('MethodDefinition', start, { name: '', params: [], temps: [], body: [] });
      if (!this.functionBase(method, false)) { this.err('Expected method declaration.', start); s.pos = save; break; }
      if (!this.need(')')) { s.pos = save; break; }
      node.methods.push(this.fin(method));
    }
    return node;
  }

  propertyDecl() {
    const s = this.s;
    const start = this.ws();
    const name = this.generalToken();
    if (name === null) return null;
    const node = this.mk('ClassProperty', start, { name, value: null });
    const valueStart = this.ws();
    // property_value: integer | "string" | 'said' | identifier
    const num = this.integer();
    if (num) node.value = this.numberNode(num, valueStart);
    else {
      let str = this.quoted('"');
      if (str !== null) node.value = this.pv('string', str, valueStart);
      else if ((str = this.quoted("'")) !== null) node.value = this.pv('said', str, valueStart);
      else {
        const tok = this.alphanum2();
        if (tok !== null) node.value = this.pv('token', tok, valueStart);
        else if (this.version === 2) node.value = this.statement(); // property_value_expanded
      }
    }
    if (!node.value) {
      this.err('Expected a property value. Are you missing a property value in the list of properties?');
      s.pos = start;
      return null;
    }
    node.end = node.value.end;
    return node;
  }

  procedureDecl(open) {
    const node = this.mk('ProcedureDefinition', open, { name: '', params: [], temps: [], body: [], public: false, class: '' });
    if (this.kw('public')) node.public = true;
    return this.functionBase(node, true) ? node : null;
  }

  /** `(name params...) [of Class] [(var ...)] statements...` */
  functionBase(node, isProcedure) {
    const s = this.s;
    if (!this.ch('(')) return false;
    const name = this.alphanum();
    if (name === null) { this.err('Expected function name.'); return false; }
    node.name = name;
    for (;;) {
      const start = this.ws();
      const param = s.alphanum();
      if (param === null) break;
      node.params.push(this.fin(this.mk('FunctionParameter', start, { name: param })));
    }
    if (!this.need(')')) return false;
    node.signatureEnd = s.locate(s.pos);
    if (isProcedure) {
      const save = s.pos;
      if (this.kw('of')) {
        const className = this.alphanum();
        if (className === null) { this.err('Expected class name.'); s.pos = save; } else node.class = className;
      }
    }
    // function_var_decl: (var a, b[10], c = 5)
    const save = s.pos;
    if (this.ch('(') && this.kw('var')) {
      for (;;) {
        const v = this.varDecl();
        if (!v) { this.err('Expected variable name.'); return false; }
        const beforeInit = s.pos;
        if (this.ch('=')) {
          const value = this.immediateValue(true);
          if (value) { v.initializers.push(value); this.fin(v); } else { this.err('Expected integer literal.'); s.pos = beforeInit; }
        } else {
          s.pos = beforeInit;
        }
        node.temps.push(v);
        const beforeComma = s.pos;
        if (!this.ch(',')) { s.pos = beforeComma; break; }
      }
      if (!this.need(')')) return false;
    } else {
      s.pos = save;
    }
    node.body = this.statements();
    return true;
  }

  // --- statements -----------------------------------------------------------------------------------

  statements() {
    const list = [];
    let n;
    while ((n = this.statement())) list.push(n);
    return list;
  }

  /** One statement, or null (position restored). Alternatives are tried in the original's order. */
  statement() {
    const s = this.s;
    const start = this.ws();
    const c = s.text[start];
    let node;
    if (c === '(') {
      node = this.doLoop(start) || this.back(start)
        || this.forLoop(start) || this.back(start)
        || this.whileLoop(start) || this.back(start)
        || this.ifStatement(start) || this.back(start)
        || this.switchStatement(start) || this.back(start)
        || this.asmBlock(start) || this.back(start)
        || this.codeBlock(start) || this.back(start);
    } else {
      node = this.sendCall(start) || this.back(start)
        || this.returnStatement(start) || this.back(start)
        || this.breakStatement(start) || this.back(start)
        || this.restStatement(start) || this.back(start)
        || this.unaryOperation(start) || this.back(start)
        || this.procedureCall(start) || this.back(start)
        || this.value(start) || this.back(start)
        || this.assignment(start) || this.back(start)
        || this.binaryOperation(start) || this.back(start);
    }
    if (!node) return null;
    return node.end ? node : this.fin(node);
  }

  /** Restores the position; always returns null so it can be chained with ||. */
  back(offset) {
    this.s.pos = offset;
    return null;
  }

  /** `( statement ... )` */
  codeBlock(start) {
    if (!this.ch('(')) return null;
    const node = this.mk('CodeBlock', start, { statements: this.statements() });
    return this.need(')') ? node : null;
  }

  /** A parenthesized statement list, as a plain array (for loops' initializer / step). */
  codeBlockList() {
    if (!this.ch('(')) return null;
    const list = this.statements();
    return this.need(')') ? list : null;
  }

  /**
   * `term (and|or term)*` where term is `( conditional )` or a statement; `and` binds tighter than
   * `or`. Version 1 scripts ignore the grouping parentheses. Returns one expression node, or null.
   */
  conditional() {
    const items = [];
    const ops = [];
    if (!this.conditionalTerms(items, ops)) return null;
    return this.andOrTree(items, ops);
  }

  conditionalTerms(items, ops) {
    const s = this.s;
    if (!this.conditionalTerm(items, ops)) return false;
    for (;;) {
      const save = s.pos;
      const itemCount = items.length;
      const opCount = ops.length;
      let op;
      if (this.kw('and')) op = 'and';
      else if (this.kw('or')) op = 'or';
      else break;
      ops.push(op);
      if (!this.conditionalTerm(items, ops)) {
        s.pos = save;
        items.length = itemCount;
        ops.length = opCount;
        break;
      }
    }
    return true;
  }

  conditionalTerm(items, ops) {
    const s = this.s;
    const save = this.ws();
    const itemCount = items.length;
    const opCount = ops.length;
    if (this.ch('(')) {
      if (this.version === 1) {
        if (this.conditionalTerms(items, ops) && this.ch(')')) return true;
      } else {
        const inner = this.conditional();
        if (inner && this.ch(')')) { items.push(inner); return true; }
      }
    }
    s.pos = save;
    items.length = itemCount;
    ops.length = opCount;
    const st = this.statement();
    if (!st) return false;
    items.push(st);
    return true;
  }

  /** ConvertAndOrSequenceIntoTree: group the ands (left to right), then the ors. */
  andOrTree(items, ops) {
    const terms = items.slice();
    const operators = ops.slice();
    for (const which of ['and', 'or']) {
      for (let i = 0; i < operators.length;) {
        if (operators[i] === which) {
          const left = terms[i];
          const right = terms[i + 1];
          const node = { type: 'BinaryOp', operator: which, left, right, pos: left.pos, end: right.end };
          terms.splice(i, 2, node);
          operators.splice(i, 1);
        } else {
          i++;
        }
      }
    }
    return terms[0];
  }

  /** `( conditional )` */
  parenConditional() {
    if (!this.need('(')) return null;
    const cond = this.conditional();
    if (!cond) return null;
    return this.ch(')') ? cond : null;
  }

  doLoop(start) {
    if (!(this.ch('(') && this.kw('do'))) return null;
    const node = this.mk('DoLoop', start, { body: this.statements(), condition: null });
    if (!this.ch(')')) return null;
    if (!this.kw('while')) return this.err('Expected "while"');
    node.condition = this.parenConditional();
    return node.condition ? node : null;
  }

  whileLoop(start) {
    if (!(this.ch('(') && this.kw('while'))) return null;
    const node = this.mk('While', start, { condition: null, body: null });
    node.condition = this.parenConditional();
    if (!node.condition) return null;
    node.body = this.statements();
    return this.ch(')') ? node : null;
  }

  ifStatement(start) {
    const s = this.s;
    if (!(this.ch('(') && this.kw('if'))) return null;
    const node = this.mk('If', start, { condition: null, thenBody: null, elseBody: null });
    node.condition = this.parenConditional();
    if (!node.condition) return null;
    node.thenBody = this.statements();
    if (!this.ch(')')) return null;
    this.fin(node);
    const save = s.pos;
    if (this.ch('(') && this.kw('else')) {
      const elseBody = this.statements();
      if (this.ch(')')) { node.elseBody = elseBody; this.fin(node); } else s.pos = save;
    } else {
      s.pos = save;
    }
    return node;
  }

  forLoop(start) {
    if (!(this.ch('(') && this.kw('for'))) return null;
    const node = this.mk('For', start, { init: null, condition: null, step: null, body: null });
    node.init = this.codeBlockList();
    if (!node.init) return null;
    node.condition = this.parenConditional();
    if (!node.condition) return null;
    node.step = this.codeBlockList();
    if (!node.step) return null;
    node.body = this.statements();
    return this.ch(')') ? node : null;
  }

  switchStatement(start) {
    const s = this.s;
    if (!(this.ch('(') && this.kw('switch'))) return null;
    const node = this.mk('Switch', start, { value: null, cases: [], switchTo: false });
    node.value = this.statement();
    if (!node.value) return this.err('Expected switch argument.');
    for (;;) {
      const save = s.pos;
      const caseStart = this.ws();
      if (!this.ch('(')) { s.pos = save; break; }
      const c = this.mk('Case', caseStart, { value: null, isDefault: false, body: null });
      if (this.kw('default')) c.isDefault = true;
      else if (this.kw('case')) {
        c.value = this.statement();
        if (!c.value) { this.err('Expected case value.'); s.pos = save; break; }
      } else {
        this.err("Expected 'case' or 'default' keyword.");
        s.pos = save;
        break;
      }
      c.body = this.statements();
      if (!this.ch(')')) { s.pos = save; break; }
      node.cases.push(this.fin(c));
    }
    return this.ch(')') ? node : null;
  }

  returnStatement(start) {
    if (!this.s.keyword('return')) return null;
    const node = this.fin(this.mk('Return', start, { value: null }));
    node.value = this.statement();
    if (node.value) node.end = node.value.end;
    return node;
  }

  breakStatement(start) {
    if (!this.s.keyword('break')) return null;
    return this.fin(this.mk('Break', start, { levels: 1 }));
  }

  restStatement(start) {
    if (!this.s.keyword('rest')) return null;
    const name = this.alphanum();
    if (name === null) return null;
    return this.fin(this.mk('Rest', start, { name }));
  }

  unaryOperation(start) {
    const s = this.s;
    let operator = null;
    for (const [spelling, canonical, isKeyword] of studioUnaryOperators) {
      if (isKeyword ? s.keyword(spelling) : s.studioOperator(spelling)) { operator = canonical; break; }
    }
    if (operator === null) return null;
    const operand = this.statement();
    if (!operand) return this.err('Expected argument.');
    return this.mk('UnaryOp', start, { operator, operand });
  }

  /** `Name(args...)` - the parenthesis must immediately follow the name. */
  procedureCall(start) {
    const s = this.s;
    const name = s.alphanum();
    if (name === null || s.text[s.pos] !== '(') return null;
    s.pos++;
    const node = this.mk('ProcedureCall', start, { name, args: this.statements() });
    return this.ch(')') ? node : null;
  }

  /** number | "string" | 'said' | [@]name[ [index] ] | #selector */
  value(start) {
    const s = this.s;
    const num = this.integer();
    if (num) return this.numberNode(num, start);
    let str = this.quoted('"');
    if (str !== null) return this.pv('string', str, start);
    str = this.quoted("'");
    if (str !== null) return this.pv('said', str, start);
    if (s.text[s.pos] === '#') {
      s.pos++;
      const name = this.generalToken();
      return name === null ? null : this.pv('selector', name, start);
    }
    let pointer = false;
    if (s.text[s.pos] === '@') { pointer = true; s.pos++; }
    const name = this.generalToken();
    if (name === null) return null;
    const node = this.pv(pointer ? 'pointer' : 'token', name, start);
    const save = s.pos;
    if (this.ch('[')) {
      const indexer = this.statement();
      if (!indexer) this.err('Expected array index.');
      if (indexer && this.ch(']')) {
        node.indexer = indexer;
        this.fin(node);
      } else {
        s.pos = save;
      }
    } else {
      s.pos = save;
    }
    return node;
  }

  /** variable: name or name[index], as an LValue. */
  variable() {
    const s = this.s;
    const start = this.ws();
    const name = this.generalToken();
    if (name === null) return null;
    const node = this.fin(this.mk('LValue', start, { name, indexer: null }));
    const save = s.pos;
    if (this.ch('[')) {
      const indexer = this.statement();
      if (!indexer) this.err('Expected array index.');
      if (indexer && this.ch(']')) {
        node.indexer = indexer;
        this.fin(node);
      } else {
        s.pos = save;
      }
    } else {
      s.pos = save;
    }
    return node;
  }

  assignment(start) {
    const s = this.s;
    let operator = null;
    for (const [spelling, canonical] of studioAssignmentOperators) {
      if (s.studioOperator(spelling)) { operator = canonical; break; }
    }
    if (operator === null) return null;
    const target = this.variable();
    if (!target) return this.err('Expected variable.');
    const value = this.statement();
    if (!value) return this.err('Expected argument.');
    return this.mk('Assignment', start, { operator, target, value });
  }

  binaryOperation(start) {
    const s = this.s;
    let operator = null;
    for (const [spelling, canonical] of studioBinaryOperators) {
      if (s.studioOperator(spelling)) { operator = canonical; break; }
    }
    if (operator === null) return null;
    const left = this.statement();
    if (!left) return this.err('Expected argument.');
    const right = this.statement();
    if (!right) return this.err(`operator '${operator}': Expected second argument.`);
    return this.mk('BinaryOp', start, { operator, left, right });
  }

  /**
   * `send obj:sel(args) sel2(args) sel3`, `obj:sel(args)`, `send (expr):sel()` ...
   * The colon must directly follow the object.
   */
  sendCall(start) {
    const s = this.s;
    const node = this.mk('SendCall', start, { name: '', target: null, params: [], rest: null });
    let haveTarget = false;
    if (s.keyword('send')) {
      const v = this.variable();
      if (v) {
        if (v.indexer) node.target = { type: 'PropertyValue', kind: 'token', value: v.name, indexer: v.indexer, pos: v.pos, end: v.end };
        else node.name = v.name;
        haveTarget = true;
      } else if (this.ch('(')) {
        const target = this.statement();
        if (!target) this.err('Expected send object.');
        else if (this.ch(')')) { node.target = target; haveTarget = true; }
      }
      if (haveTarget && s.text[s.pos] !== ':') haveTarget = false;
      if (!haveTarget) { s.pos = start; node.name = ''; node.target = null; } else node.sendKeyword = true;
    }
    if (!haveTarget) {
      const name = this.generalToken();
      if (name === null || s.text[s.pos] !== ':') return null;
      node.name = name;
    }
    s.pos++; // the colon
    for (;;) {
      const save = s.pos;
      let param = this.sendParam();
      if (!param) {
        s.pos = save;
        if (this.ch('(')) {
          param = this.sendParam();
          if (param && !this.ch(')')) param = null;
        }
      }
      if (!param) { s.pos = save; break; }
      node.params.push(param);
    }
    // Optionally: a trailing "rest params", or one final selector without parentheses.
    const save = s.pos;
    const restStart = this.ws();
    const rest = this.restStatement(restStart);
    if (rest) node.rest = rest;
    else {
      s.pos = save;
      const selStart = this.ws();
      const selector = this.generalToken();
      if (selector !== null) node.params.push(this.fin(this.mk('SendParam', selStart, { selector, isMethod: false, args: [] })));
      else s.pos = save;
    }
    return this.fin(node);
  }

  /** `selector(args...)` */
  sendParam() {
    const start = this.ws();
    const selector = this.generalToken();
    if (selector === null) return null;
    if (!this.ch('(')) return null;
    const node = this.mk('SendParam', start, { selector, isMethod: true, args: this.statements() });
    return this.ch(')') ? this.fin(node) : null;
  }

  // --- asm ------------------------------------------------------------------------------------------

  asmBlock(start) {
    if (!(this.ch('(') && this.kw('asm'))) return null;
    const node = this.mk('AsmBlock', start, { statements: [] });
    const outer = this.extraKeywords;
    this.extraKeywords = OPCODES;
    let st;
    while ((st = this.asmStatement())) node.statements.push(st);
    this.extraKeywords = outer;
    return this.need(')') ? node : null;
  }

  asmStatement() {
    const s = this.s;
    const start = this.ws();
    let label = '';
    const word = s.alphanum();
    if (word !== null && this.ch(':')) label = word; else s.pos = start;
    s.skipWs();
    const name = s.asmWord();
    if (name === null || !OPCODES.has(name)) { s.pos = start; return null; }
    const node = this.fin(this.mk('Asm', start, { label, name, args: [] }));
    let arg = this.asmArg();
    while (arg) {
      node.args.push(arg);
      node.end = arg.end;
      const save = s.pos;
      if (!this.ch(',')) { s.pos = save; break; }
      arg = this.asmArg();
      if (!arg) { this.err('Expected an operand after ","'); s.pos = save; }
    }
    return node;
  }

  asmArg() {
    const s = this.s;
    const start = this.ws();
    const v = this.value(start);
    if (!v) { s.pos = start; return null; }
    const after = s.pos;
    s.skipWs();
    const c = s.text[s.pos];
    if (c === ':' || c === '?') { s.pos = start; return null; }
    s.pos = after;
    return v;
  }
}
