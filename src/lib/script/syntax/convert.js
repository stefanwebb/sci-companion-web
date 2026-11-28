// SCI Studio syntax -> SCI Script conversion, and the "idiom" rewrites that turn a core tree (as the
// SCI Studio parser or a decompiler produces it) into the surface forms SCI Script programmers write.
//
// Port of Util/ScriptConvert.cpp (ConvertScript), OutputCodeHelper.cpp (EnsurePublicsInExports,
// CleanVariableNames) and the tree transforms that SCISourceCodeFormatter.cpp applies before and
// while printing (ConvertToSCISyntaxHelper, TransformCleanRests, TransformCleanClassName, cond /
// breakif / repeat detection, n-ary operator coalescing).
//
// The result of convertToSciSyntax() is a tree exactly like the one the SCI Script parser would
// produce for the formatted text, so `parseSciScript(formatScript(converted))` is structurally equal
// to `converted` - which is how the test-suite checks both parsers, the converter and the formatter
// against each other.

import { transform, walk } from './visitor.js';
import { sciReservedWords } from './operators.js';
import { cleanToken, formatScript, LANGUAGE_MARKER_COMMENT } from './formatter.js';
import { parseStudioScript } from './studio-parser.js';

const RESERVED = new Set(sciReservedWords);
// Operators whose nested uses are flattened into the n-ary form (coalesceBinaryOps).
const COALESCE = new Set(['and', 'or', '|', '&', '+', '*']);
const HEADER_ITEMS = new Set(['Include', 'Use', 'ScriptNumber', 'GenText', 'Version']);

/** Names that are fine in SCI Studio but reserved in SCI Script get renamed (CleanVariableNames). */
function renameReserved(name) {
  if (!RESERVED.has(name)) return name;
  if (name === 'cond') return 'case';
  return `${name}_`;
}

function cleanName(name) {
  // 'paramTotal' is the AST's name for argc; the formatter writes it as `argc`.
  return name === 'paramTotal' ? name : renameReserved(cleanToken(name));
}

const isTrue = (node) => node.type === 'PropertyValue' && !node.indexer
  && ((node.kind === 'number' && node.value === 1) || (node.kind === 'token' && node.value === 'TRUE'));

/**
 * Rewrites core statements into SCI Script idioms, in place:
 *   if / else-if chains           -> Cond
 *   if whose body is one break    -> BreakIf (ContinueIf for continue)
 *   while with a constant TRUE    -> Repeat
 *   do ... while (c)              -> Repeat ending in (breakif (not c))
 *   nested and/or/+/*\/&/| trees   -> right-nested chains, which print as (and a b c)
 *
 * These are the rewrites SCICompanion's formatter performs while printing. Use it on trees built
 * from core nodes only (decompiler output, SCI Studio parses) before calling formatScript().
 *
 * @template T
 * @param {T} root any node (usually a Script)
 * @returns {T} root (possibly replaced, if root itself is rewritten)
 */
export function sugarScript(root) {
  // Pass 1: cond detection (bottom-up, so chains are collected from the innermost if outwards).
  let result = transform(root, (node) => {
    if (node.type !== 'If' || !node.elseBody || node.elseBody.length !== 1) return undefined;
    const inner = node.elseBody[0];
    const first = { type: 'Case', value: node.condition, isDefault: false, body: node.thenBody };
    if (node.condition.pos) { first.pos = node.condition.pos; first.end = node.end; }
    let clauses;
    if (inner.type === 'Cond') clauses = inner.clauses;
    else if (inner.type === 'If') {
      const second = { type: 'Case', value: inner.condition, isDefault: false, body: inner.thenBody };
      if (inner.pos) { second.pos = inner.pos; second.end = inner.end; }
      clauses = [second];
      if (inner.elseBody) {
        const last = { type: 'Case', value: null, isDefault: true, body: inner.elseBody };
        const at = inner.elseBody[0];
        if (at && at.pos) { last.pos = at.pos; last.end = inner.end; }
        clauses.push(last);
      }
    } else return undefined;
    const cond = { type: 'Cond', clauses: [first, ...clauses] };
    if (node.pos) { cond.pos = node.pos; cond.end = node.end; }
    // Clause extents: each ends where the next begins (keeps comments with their clause).
    for (let i = 0; i + 1 < cond.clauses.length; i++) {
      const next = cond.clauses[i + 1];
      if (cond.clauses[i].end && next.pos) cond.clauses[i].end = next.pos;
    }
    return cond;
  });

  // Pass 2: everything else.
  result = transform(result, (node) => {
    const at = (n) => { if (node.pos) { n.pos = node.pos; n.end = node.end; } return n; };
    switch (node.type) {
      case 'If': {
        if ((!node.elseBody || node.elseBody.length === 0) && node.thenBody.length === 1) {
          const only = node.thenBody[0];
          if (only.type === 'Break') return at({ type: 'BreakIf', condition: node.condition, levels: only.levels || 1 });
          if (only.type === 'Continue') return at({ type: 'ContinueIf', condition: node.condition, levels: only.levels || 1 });
        }
        return undefined;
      }
      case 'While':
        return isTrue(node.condition) ? at({ type: 'Repeat', body: node.body }) : undefined;
      case 'DoLoop': {
        const body = node.body.slice();
        const c = node.condition;
        if (!isTrue(c)) {
          const negated = c.type === 'UnaryOp' && c.operator === 'not' ? c.operand : { type: 'UnaryOp', operator: 'not', operand: c };
          if (negated !== c.operand && c.pos) { negated.pos = c.pos; negated.end = c.end; }
          const breakIf = { type: 'BreakIf', condition: negated, levels: 1 };
          if (c.pos) { breakIf.pos = c.pos; breakIf.end = c.end; }
          body.push(breakIf);
        }
        return at({ type: 'Repeat', body });
      }
      case 'BinaryOp': {
        if (!COALESCE.has(node.operator)) return undefined;
        const same = (n) => n.type === 'BinaryOp' && n.operator === node.operator;
        if (!same(node.left)) return undefined; // already a right-nested chain
        const terms = [];
        const flatten = (n) => { if (same(n)) { flatten(n.left); flatten(n.right); } else terms.push(n); };
        flatten(node);
        let right = terms[terms.length - 1];
        for (let i = terms.length - 2; i >= 0; i--) {
          const inner = { type: 'BinaryOp', operator: node.operator, left: terms[i], right };
          if (i === 0) at(inner);
          else if (terms[i].pos && node.end) { inner.pos = terms[i].pos; inner.end = node.end; }
          right = inner;
        }
        return right;
      }
      default:
        return undefined;
    }
  });
  return result;
}

/** Rewrites one SCI Studio comment (`// ...` or `/* ... *\/`) as `;` comment nodes, one per line. */
function convertComment(c) {
  const text = c.text;
  let lines;
  let firstLineIndex = 0;
  if (text.startsWith(';')) return [c];
  if (text.startsWith('//')) {
    lines = [text.slice(2).trim()];
  } else {
    const closed = text.endsWith('*/') && text.length >= 4;
    lines = text.slice(2, closed ? -2 : undefined).split('\n').map((l) => l.replace(/\s+$/, ''));
    // Rows of stars next to the delimiters are decoration: keep them only when they form a rule.
    const isRule = (l) => /^\s*\*{3,}$/.test(l);
    const last = lines.length - 1;
    if (!isRule(lines[0])) lines[0] = lines[0].replace(/^\*+/, '');
    if (closed && !isRule(lines[last])) lines[last] = lines[last].replace(/\*+$/, '').replace(/\s+$/, '');
    while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop();
    while (lines.length > 1 && lines[0].trim() === '') { lines.shift(); firstLineIndex++; }
    if (lines.length === 1) {
      lines[0] = lines[0].trim();
    } else {
      // Remove the indentation the lines have in common (the first line follows the "/*").
      const indentOf = (l) => l.length - l.replace(/^[ \t]+/, '').length;
      let common = Infinity;
      lines.forEach((l, i) => {
        if (l === '' || (i === 0 && firstLineIndex === 0)) return;
        common = Math.min(common, indentOf(l));
      });
      if (common === Infinity) common = 0;
      lines = lines.map((l, i) => (i === 0 && firstLineIndex === 0 ? l.trim() : l.slice(Math.min(common, indentOf(l)))));
    }
  }
  return lines.map((line, i) => {
    const node = {
      type: 'Comment',
      text: line === '' ? ';' : `;${line.startsWith(' ') || line.startsWith('\t') ? '' : ' '}${line}`,
      kind: i === 0 && c.kind === 'positioned' ? 'positioned' : 'indented',
    };
    if (c.pos) {
      const line1 = c.pos.line + firstLineIndex + i;
      node.pos = { line: line1, col: c.pos.col, offset: c.pos.offset };
      // The last line ends where the original comment ended (blank-line detection relies on it).
      const endLine = i === lines.length - 1 && c.end ? Math.max(c.end.line, line1) : line1;
      node.end = { line: endLine, col: c.pos.col, offset: c.pos.offset };
    }
    if (c.visualColumn !== undefined) node.visualColumn = c.visualColumn;
    return node;
  });
}

/**
 * @typedef {object} ConvertOptions
 * @property {(selector: string) => (boolean|undefined)} [isMethodSelector]
 *   Says whether a selector names a method (true) or a property (false) in the game; return
 *   undefined when unknown. Decides between `(obj sel?)` and `(obj sel:)` for sends without
 *   arguments (SCICompanion consults the game's compiled class table). Without it the SCI Studio
 *   spelling decides: `sel` becomes `sel?` and `sel()` becomes `sel:`.
 */

/**
 * Converts a tree produced by the SCI Studio parser (or any tree of core nodes) into the SCI
 * Script form of the AST. The input is not modified.
 *
 * @param {import('./ast.js').Script} studioScript
 * @param {ConvertOptions} [options]
 * @returns {{ script: import('./ast.js').Script, warnings: string[] }}
 */
export function convertToSciSyntax(studioScript, options = {}) {
  const warnings = [];
  let script = structuredClone(studioScript);
  script.language = 'sci';
  delete script.syntaxVersion;

  // --- top-level shape --------------------------------------------------------------------------
  const flatItems = () => script.items.flatMap((i) => (i.type === 'IfDef' ? [i, ...i.items] : [i]));
  script.items = script.items.filter((item) => {
    if (item.type === 'Version') return false;
    if (item.type === 'ScriptStrings') {
      warnings.push('This script contained a string section, which SCI Script does not support. It was dropped.');
      return false;
    }
    return true;
  });

  // EnsurePublicsInExports: (instance public ...) / (procedure public ...) become a (public ...) block.
  const classes = flatItems().filter((i) => i.type === 'ClassDefinition');
  const procedures = flatItems().filter((i) => i.type === 'ProcedureDefinition');
  if (!script.items.some((i) => i.type === 'Exports')) {
    const entries = [];
    for (const c of classes) if (c.public) entries.push({ type: 'ExportEntry', name: c.name, slot: entries.length });
    for (const p of procedures) if (p.public) entries.push({ type: 'ExportEntry', name: p.name, slot: entries.length });
    if (entries.length) {
      let at = 0;
      while (at < script.items.length && HEADER_ITEMS.has(script.items[at].type)) at++;
      script.items.splice(at, 0, { type: 'Exports', entries });
    }
  } else {
    // A script with an export list can still mark other things public; the compiler gives those the
    // free slots, then new ones. SCI Script has only the list, so they are added to it. (SCICompanion's
    // converter drops them, which silently removes the export.)
    const lists = flatItems().filter((i) => i.type === 'Exports');
    const listed = new Set();
    const used = new Set();
    for (const list of lists) for (const e of list.entries) { listed.add(e.name); used.add(e.slot); }
    let next = 0;
    for (const node of [...classes, ...procedures]) {
      if (!node.public || listed.has(node.name)) continue;
      while (used.has(next)) next++;
      used.add(next);
      listed.add(node.name);
      lists[lists.length - 1].entries.push({ type: 'ExportEntry', name: node.name, slot: next });
    }
  }

  // Procedures declared "of SomeClass" move into that class.
  for (const proc of procedures) {
    if (!proc.class) continue;
    const owner = classes.find((c) => c.name === proc.class);
    if (owner) {
      owner.procedures.push(proc);
      script.items = script.items.filter((i) => i !== proc);
    } else {
      warnings.push(`Procedure ${proc.name} is declared of class ${proc.class}, which is not in this script.`);
    }
    proc.class = '';
  }

  // --- statements ---------------------------------------------------------------------------------
  // Parenthesized groups have no meaning of their own in SCI Script.
  script = transform(script, (node) => (node.type === 'CodeBlock' ? node.statements : undefined));

  walk(script, (node) => {
    switch (node.type) {
      case 'ProcedureDefinition':
      case 'MethodDefinition': {
        // Temp variable initializers become assignments at the top of the body.
        const inits = [];
        for (const temp of node.temps) {
          if (temp.initializers.length) {
            inits.push({
              type: 'Assignment', operator: '=',
              target: { type: 'LValue', name: temp.name, indexer: null },
              value: temp.initializers[0],
            });
            temp.initializers = [];
          }
        }
        if (inits.length) node.body.unshift(...inits);
        cleanRests(node);
        break;
      }
      case 'SendCall': {
        if (node.rest) {
          if (node.params.length) node.params[node.params.length - 1].args.push(node.rest);
          else warnings.push('A send with only "rest" parameters could not be converted.');
        }
        delete node.rest;
        delete node.sendKeyword;
        if (options.isMethodSelector) {
          for (const p of node.params) {
            const known = options.isMethodSelector(p.selector);
            if (known !== undefined) p.isMethod = !!known;
          }
        }
        // Only a lone, argument-less send can be written as a property read: (obj sel?)
        const p = node.params;
        if (!(p.length === 1 && !p[0].isMethod && p[0].args.length === 0)) {
          for (const param of p) param.isMethod = true;
        }
        break;
      }
      default:
        break;
    }
  });

  script = sugarScript(script);

  // --- names ----------------------------------------------------------------------------------------
  walk(script, (node) => {
    switch (node.type) {
      case 'ClassDefinition': {
        const cleaned = cleanName(node.name);
        if (cleaned !== node.name && !node.properties.some((p) => p.name === 'name')) {
          // The object keeps its real name through an explicit name property.
          node.properties.push({ type: 'ClassProperty', name: 'name', value: { type: 'PropertyValue', kind: 'resourceString', value: node.name } });
        }
        node.name = cleaned;
        if (node.superClass) node.superClass = cleanName(node.superClass);
        break;
      }
      case 'ClassProperty':
      case 'FunctionParameter':
      case 'VariableDecl':
      case 'LValue':
      case 'ExportEntry':
      case 'ProcedureDefinition':
      case 'MethodDefinition':
      case 'ProcedureCall':
        node.name = cleanName(node.name);
        break;
      case 'Rest':
        if (node.name) node.name = cleanName(node.name);
        break;
      case 'SendCall':
        if (node.name) node.name = node.name === 'super' ? node.name : cleanName(node.name);
        break;
      case 'SendParam':
        node.selector = cleanName(node.selector);
        break;
      case 'PropertyValue':
        if (node.kind === 'token' || node.kind === 'pointer' || node.kind === 'selector') {
          node.value = node.kind === 'selector' ? cleanToken(node.value) : cleanName(node.value);
        }
        break;
      case 'Synonym':
        node.mainWord = node.mainWord.replace(/[^A-Za-z0-9_]/g, '_');
        node.synonyms = node.synonyms.map((w) => w.replace(/[^A-Za-z0-9_]/g, '_'));
        break;
      default:
        break;
    }
  });

  // SCI Script matches a statement keyword even when it is followed by '_' or '-', so a renamed
  // name such as repeat_ cannot start a form.
  const keywordHead = /^(repeat|return|if|while|for|cond|switchto|switch|breakif|break|continue|contif|asm)[_-]/;
  walk(script, (node) => {
    if ((node.type === 'SendCall' || node.type === 'ProcedureCall') && node.name && keywordHead.test(node.name)) {
      warnings.push(`'${node.name}' is used as ${node.type === 'SendCall' ? 'the object of a send' : 'a procedure name'}, but "(${node.name} ..." reads as the ${keywordHead.exec(node.name)[1]} statement in SCI Script. Rename it.`);
    }
  });

  // "public" follows the export list in SCI Script.
  const exported = new Set();
  for (const item of script.items) if (item.type === 'Exports') for (const e of item.entries) exported.add(e.name);
  walk(script, (node) => {
    if (node.type === 'ClassDefinition' || node.type === 'ProcedureDefinition') node.public = exported.has(node.name);
  });

  // --- comments ---------------------------------------------------------------------------------------
  const comments = (script.comments || []).flatMap(convertComment);
  if (!(comments[0] && comments[0].text.includes('Sierra Script'))) {
    comments.unshift({
      type: 'Comment', text: LANGUAGE_MARKER_COMMENT, kind: 'leftJustified',
      pos: { line: 0, col: 1, offset: -1 }, end: { line: 0, col: 1, offset: -1 },
    });
  }
  script.comments = comments;
  return { script, warnings };
}

/**
 * TransformCleanRests: SCI Studio's `rest someParam` names the parameter the rest starts at; in SCI
 * Script a bare `&rest` means "everything after the last declared parameter". If the function's
 * last parameter is only ever used by rest statements, drop the parameter and the names.
 */
function cleanRests(fn) {
  if (fn.params.length === 0) return;
  const last = fn.params[fn.params.length - 1].name;
  const rests = [];
  let used = false;
  for (const statement of fn.body) {
    walk(statement, (node) => {
      switch (node.type) {
        case 'Rest': rests.push(node); break;
        case 'PropertyValue':
          if ((node.kind === 'token' || node.kind === 'pointer') && node.value === last) used = true;
          break;
        case 'LValue': if (node.name === last) used = true; break;
        case 'SendCall': if (node.name === last) used = true; break;
        case 'SendParam': if (node.selector === last) used = true; break;
        default: break;
      }
    });
  }
  if (used) return;
  fn.params.pop();
  for (const rest of rests) if (rest.name === last) rest.name = '';
}

/**
 * Converts SCI Studio syntax source text to SCI Script source text (SCICompanion's ConvertScript).
 *
 * @param {string} text
 * @param {{ filename?: string, isHeader?: boolean } & ConvertOptions & import('./formatter.js').FormatOptions} [options]
 * @returns {{ text: string|null, script: import('./ast.js').Script|null,
 *   errors: import('./ast.js').SyntaxErrorInfo[], warnings: string[] }}
 *   `text` and `script` (the converted tree) are null when the source has syntax errors.
 */
export function convertStudioToSci(text, options = {}) {
  const { script: studio, errors } = parseStudioScript(text, options);
  if (errors.length) return { text: null, script: null, errors, warnings: [] };
  const { script, warnings } = convertToSciSyntax(studio, options);
  return { text: formatScript(script, options), script, errors, warnings };
}
