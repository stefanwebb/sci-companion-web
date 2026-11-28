// Code generation: turns the statements of a parsed script into PMachine instructions.
//
// Port of SCICompanion's Compile/Compile.cpp (OutputByteCode / PreScan of every node type) and
// Evaluate.cpp (constant folding). The instruction sequences are reproduced exactly - including the
// order in which code is emitted - so that scripts compile to the same bytes as with SCICompanion.
//
// The compiler works on a "unit": a mutable copy of the syntax tree in which the surface-only
// constructs have been lowered the way SCICompanion's parser does it (cond -> if chain, repeat ->
// while 1, breakif -> if + break, switchto -> numbered cases, enum -> defines).

import { transform, walk } from '../syntax/visitor.js';
import { desugarStatement } from '../syntax/ast.js';
import { sanitizeSaid, tokenizeSaid } from '../../resources/said.js';
import {
  Opcode, OperandType, getOperandTypes, nameToOpcode,
  VO_GLOBAL, VO_LOCAL, VO_TEMP, VO_PARAM, VO_TYPEMASK, VO_STACK, VO_ACC, VO_ACC_AS_INDEX_MOD, VO_LOAD, VO_STORE,
  VO_INC_AND_LOAD, VO_DEC_AND_LOAD, LEA_GLOBAL, LEA_LOCAL, LEA_TEMP, LEA_PARAM, LEA_ACC_AS_INDEX_MOD,
} from '../opcodes.js';
import { BranchBlock } from './scii.js';
import {
  DataType, Token, Proc, OC, REST_LAST_PARAM, isCodeLevelKeyword, isSCIKeyword, doesTypeMatch, isPointerType,
} from './context.js';

const SEND_PUSHES_SENTINEL = 0x5390;
const VM_NONE = 0;
const VM_INCREMENT = 1;
const VM_DECREMENT = 2;

const binaryOpcodes = {
  '==': Opcode.EQ, '!=': Opcode.NE, 'u>=': Opcode.UGE, '>=': Opcode.GE, 'u>': Opcode.UGT, '>>': Opcode.SHR,
  '>': Opcode.GT, 'u<=': Opcode.ULE, '<=': Opcode.LE, 'u<': Opcode.ULT, '<<': Opcode.SHL, '<': Opcode.LT,
  '+': Opcode.ADD, '-': Opcode.SUB, '*': Opcode.MUL, '/': Opcode.DIV, mod: Opcode.MOD, '&': Opcode.AND,
  '|': Opcode.OR, '^': Opcode.XOR,
};
const assignmentToBinary = {
  '+=': '+', '-=': '-', '*=': '*', '/=': '/', 'mod=': 'mod', '&=': '&', '|=': '|', '^=': '^', '>>=': '>>', '<<=': '<<',
};
const booleanOps = new Set(['u>=', '>=', 'u>', '>', 'u<=', '<=', 'u<', '<', '!=', '==', 'and', 'or']);
const unaryOpcodes = { '~': Opcode.BNOT, not: Opcode.NOT, '-': Opcode.NEG };

const line = (node) => (node && node.pos ? node.pos.line : 0);
const result = (bytes, type = DataType.None) => ({ bytes, type });
const isValue = (node) => node.type === 'PropertyValue';
const sizeOf = (decl) => (typeof decl.size === 'number' ? decl.size : 0);

// --- lowering ---------------------------------------------------------------------------------------------

/**
 * Builds the compile unit for a parsed script: a private, mutable copy with per-kind lists (like
 * SCICompanion's Script object) and the surface-only statements lowered.
 * @param {object} script  Script node from either parser
 * @param {(node: object, message: string) => void} reportError
 */
export function lowerScript(script, reportError) {
  const unit = {
    language: script.language, node: script, isHeader: script.isHeader,
    uses: [], includes: [], scriptNumber: null, genText: null, defines: [], exports: [], synonyms: [],
    variables: [], strings: [], procedures: [], classes: [], ignored: [],
  };
  const items = structuredClone(script.items);
  const lowerStatements = (root) => transform(root, (node) => {
    switch (node.type) {
      case 'Cond': {
        const lastElse = node.clauses.findIndex((c) => c.isDefault);
        if (lastElse >= 0 && lastElse !== node.clauses.length - 1) {
          reportError(node.clauses[lastElse], 'The else clause must be the last clause in a cond.');
        }
        return desugarStatement(node);
      }
      case 'Repeat': case 'BreakIf': case 'ContinueIf': case 'Switch':
        return desugarStatement(node);
      default:
        return undefined;
    }
  });
  const addItem = (item, active) => {
    switch (item.type) {
      case 'Use': unit.uses.push(item); break;
      case 'Include': unit.includes.push(item); break;
      case 'ScriptNumber': unit.scriptNumber = item.value; break;
      case 'GenText': unit.genText = item.value; break;
      case 'Define': if (active) unit.defines.push({ name: item.name, value: item.value, node: item }); break;
      case 'Enum': {
        let value = item.start ? item.start.value : 0;
        for (const entry of item.entries) {
          if (active) unit.defines.push({ name: entry.name, value: value & 0xffff, node: entry });
          value++;
        }
        break;
      }
      case 'Exports': unit.exports.push(...item.entries); break;
      case 'Synonyms': unit.synonyms.push(...item.entries); break;
      case 'Locals': unit.variables.push(...item.variables); break;
      case 'ScriptStrings': unit.strings.push(...item.variables); break;
      case 'ProcedureDefinition':
        item.ownerClass = null;
        unit.procedures.push(lowerStatements(item));
        break;
      case 'ClassDefinition':
        lowerStatements(item);
        // Procedures written inside a class are script procedures that can see the class's properties.
        for (const proc of item.procedures) {
          proc.ownerClass = item;
          unit.procedures.push(proc);
        }
        unit.classes.push(item);
        break;
      case 'IfDef':
        for (const inner of item.items) addItem(inner, active && item.active !== false);
        break;
      case 'Externs': case 'Globals': case 'Selectors': case 'ClassDefDeclaration': case 'ProcedureForwards':
        unit.ignored.push(item);
        break;
      default:
        break;
    }
  };
  for (const item of items) addItem(item, true);
  return unit;
}

// --- pre-scan ----------------------------------------------------------------------------------------------

function reportKeywordError(ctx, node, text, use) {
  ctx.reportError(node, `'${text}' is a reserved keyword and cannot be used as a ${use}.`);
}

/** @returns {number|undefined} the value of a define-like token (reports keywords used as values) */
function tokenToNumber(ctx, node, token) {
  const value = ctx.lookupDefine(token);
  if (value !== undefined) return value;
  if (token === 'true') return 1;
  if (token === 'false' || token === 'nullptr') return 0;
  if (token === 'self') return undefined;
  if (isCodeLevelKeyword(ctx.language, token)) reportKeywordError(ctx, node, token, 'value');
  return undefined;
}

/** Validates the words of a said spec (they are looked up again when the spec is written). */
function preScanSaid(ctx, spec, node) {
  for (const token of tokenizeSaid(spec)) {
    if (token.type !== 'operator' && ctx.lookupWord(token.text) === undefined) {
      ctx.reportError(node, `'${token.text}' is not in the vocabulary.`);
    }
  }
  ctx.tempToken('said', spec);
}

function preScanValue(ctx, node) {
  switch (node.kind) {
    case 'string':
      ctx.tempToken('string', node.value);
      break;
    case 'said':
      node.value = sanitizeSaid(node.value);
      preScanSaid(ctx, node.value, node);
      break;
    case 'token': {
      const value = tokenToNumber(ctx, node, node.value);
      if (value !== undefined) {
        node.kind = 'number';
        node.value = value;
      }
      break;
    }
    case 'arraySize': {
      let size = ctx.scriptArraySizes.get(node.value);
      if (size === undefined) {
        const temp = ctx.functionForPrescan && ctx.functionForPrescan.temps.find((t) => t.name === node.value);
        if (temp) size = sizeOf(temp);
        else {
          ctx.reportError(node, `Unknown array: '${node.value}'.`);
          size = 1;
        }
      }
      node.kind = 'number';
      node.value = size;
      break;
    }
    default:
      break;
  }
  if (node.indexer) preScan(ctx, node.indexer);
}

function validateVariableDeclaration(ctx, node, name) {
  if (isSCIKeyword(ctx.language, name)) ctx.reportError(node, `'${name}' is a keyword and cannot be used as a variable name.`);
  if (ctx.lookupDefine(name) !== undefined) ctx.reportError(node, `'${name}' is a define and cannot be used as a variable name.`);
}

export function preScanVariableDecl(ctx, decl) {
  validateVariableDeclaration(ctx, decl, decl.name);
  if (typeof decl.size === 'string') {
    const value = tokenToNumber(ctx, decl, decl.size);
    if (value !== undefined) decl.size = value;
    else ctx.reportError(decl, `Array size is not a constant expression: ${decl.size}`);
  }
  for (const init of decl.initializers) preScan(ctx, init);
}

function preScanAll(ctx, nodes) {
  for (const node of nodes) preScan(ctx, node);
}

function preScan(ctx, node) {
  switch (node.type) {
    case 'PropertyValue': preScanValue(ctx, node); break;
    case 'LValue': if (node.indexer) preScan(ctx, node.indexer); break;
    case 'Assignment': preScan(ctx, node.target); preScan(ctx, node.value); break;
    case 'BinaryOp': preScan(ctx, node.left); preScan(ctx, node.right); break;
    case 'UnaryOp': preScan(ctx, node.operand); break;
    case 'NaryOp': preScanAll(ctx, node.operands); break;
    case 'SendCall':
      preScanAll(ctx, node.params);
      if (!node.name && node.target) preScan(ctx, node.target);
      break;
    case 'SendParam': preScanAll(ctx, node.args); break;
    case 'ProcedureCall':
      if (isSCIKeyword(ctx.language, node.name)) reportKeywordError(ctx, node, node.name, 'procedure call');
      preScanAll(ctx, node.args);
      break;
    case 'Return': if (node.value) preScan(ctx, node.value); break;
    case 'If':
      preScan(ctx, node.condition);
      preScanAll(ctx, node.thenBody);
      if (node.elseBody) preScanAll(ctx, node.elseBody);
      break;
    case 'Switch': preScan(ctx, node.value); preScanAll(ctx, node.cases); break;
    case 'Case':
      if (!node.isDefault && node.value) preScan(ctx, node.value);
      preScanAll(ctx, node.body);
      break;
    case 'For':
      preScanAll(ctx, node.init);
      preScan(ctx, node.condition);
      preScanAll(ctx, node.step);
      preScanAll(ctx, node.body);
      break;
    case 'While': case 'DoLoop': preScan(ctx, node.condition); preScanAll(ctx, node.body); break;
    case 'CodeBlock': preScanAll(ctx, node.statements); break;
    case 'AsmBlock': preScanAll(ctx, node.statements); break;
    case 'Asm':
      if (node.label) ctx.reportLabelName(node, node.label);
      preScanAll(ctx, node.args);
      break;
    default: break; // Rest, Break, Continue, Comment
  }
}

function preScanFunction(ctx, fn, unit, kind) {
  if (isSCIKeyword(ctx.language, fn.name) && fn.name !== 'use') reportKeywordError(ctx, fn, fn.name, 'function name');
  ctx.functionForPrescan = fn;
  const params = new Set(fn.params.map((p) => p.name));
  const temps = new Set();
  for (const temp of fn.temps) {
    if (unit.variables.some((v) => v.name === temp.name)) {
      ctx.reportError(temp, `Function variables cannot have the same name as script variables: ${temp.name}`);
    }
    if (params.has(temp.name)) ctx.reportError(temp, `Function variables cannot have the same name as a function parameter: ${temp.name}`);
    if (temps.has(temp.name)) ctx.reportError(temp, `There is already a variable called '${temp.name}'`);
    temps.add(temp.name);
  }
  for (const temp of fn.temps) preScanVariableDecl(ctx, temp);
  preScanAll(ctx, fn.body);
  const seen = new Set();
  for (const param of fn.params) {
    if (seen.has(param.name)) ctx.reportError(param, `${param.name}: duplicate parameter names.`);
    seen.add(param.name);
  }
  ctx.functionForPrescan = null;
  void kind;
}

/** Script::PreScan. */
export function preScanUnit(ctx, unit) {
  const slots = new Set();
  for (const entry of unit.exports) {
    if (slots.has(entry.slot)) ctx.reportError(entry, `Export slot ${entry.slot} has already been used.`);
    else slots.add(entry.slot);
    const classDef = unit.classes.find((c) => c.name === entry.name);
    let notPublic = null;
    if (classDef) {
      if (!classDef.public) notPublic = classDef;
    } else {
      const proc = unit.procedures.find((p) => p.name === entry.name);
      if (!proc) ctx.reportError(entry, `Unknown export ${entry.name} in slot ${entry.slot}.`);
      else if (!proc.public) notPublic = proc;
    }
    if (notPublic) ctx.reportError(notPublic, `${entry.name} needs to be marked public in order to be exported.`);
  }
  const classNames = new Set();
  for (const c of unit.classes) {
    if (classNames.has(c.name)) ctx.reportError(c, `There is already a class called '${c.name}' in this script.`);
    classNames.add(c.name);
  }
  for (const proc of unit.procedures) {
    if (!ctx.preScanLocalProc(proc.name, proc.class || '')) ctx.reportError(proc, `'${proc.name}' is already defined.`);
    if (proc.class) {
      // SCI Studio: (procedure (Foo) of SomeClass ...)
      if (proc.public) ctx.reportError(proc, `Class procedures cannot be public: '${proc.class}'.`);
      else {
        proc.ownerClass = unit.classes.find((c) => c.name === proc.class) || null;
        if (!proc.ownerClass) ctx.reportError(proc, `Can't find class '${proc.class}'.`);
      }
    }
    preScanFunction(ctx, proc, unit, 'procedure');
  }
  for (const c of unit.classes) {
    if (isSCIKeyword(ctx.language, c.name)) reportKeywordError(ctx, c, c.name, 'procedure name');
    ctx.tempToken('string', c.name);
    for (const prop of c.properties) preScan(ctx, prop.value);
    for (const method of c.methods) preScanFunction(ctx, method, unit, 'method');
    for (const method of c.methods) {
      if (!ctx.scanObjectMethod(c.name, method.name)) ctx.reportWarning(method, `'${method.name}' is already defined on '${c.name}'.`);
    }
    const propertyNames = new Set();
    for (const prop of c.properties) {
      if (propertyNames.has(prop.name)) ctx.reportError(prop, `Duplicate property name: ${prop.name}`);
      propertyNames.add(prop.name);
    }
  }
  const variableNames = new Set();
  for (const v of unit.variables) {
    if (variableNames.has(v.name)) ctx.reportError(v, `There is already a local variable called '${v.name}' in this script.`);
    variableNames.add(v.name);
  }
  for (const v of unit.variables) preScanVariableDecl(ctx, v);
  for (const decl of unit.strings) preScanStringDeclaration(ctx, decl);
}

/** SCI Studio (string ...) declarations: the initializers are joined into one string. */
function preScanStringDeclaration(ctx, decl) {
  let text = '';
  for (const init of decl.initializers) {
    if (init.kind === 'string' || init.kind === 'resourceString') text += init.value;
    else if (init.kind === 'token' || init.kind === 'number') {
      let value = init.value;
      if (init.kind === 'token') {
        value = tokenToNumber(ctx, init, init.value);
        if (value === undefined) { ctx.reportError(init, `Unknown token ${init.value}.`); value = 0; }
      }
      if (value > 127) ctx.reportWarning(init, `Value ${init.value} is ${value} and will be truncated to a single char (< 128)`);
      else text += String.fromCharCode(value);
    }
  }
  if (!decl.unspecifiedSize && typeof decl.size === 'number') {
    const needed = text.length + 1;
    if (needed <= decl.size) text += '\0'.repeat(decl.size - needed);
    else ctx.reportError(decl, `String size is ${decl.size}, but requires ${needed} characters.`);
  }
  decl.stringValue = text;
}

/** TrackArraySizes: settles the size of every script variable. */
export function trackArraySizes(ctx, unit) {
  for (const decl of unit.variables) {
    if (decl.unspecifiedSize) {
      let size = decl.initializers.length;
      if (ctx.isAutoText) {
        // A "resource string" initializer takes two slots (text resource number, index).
        for (const init of decl.initializers) if (isValue(init) && init.kind === 'resourceString') size++;
      }
      size = Math.max(1, size);
      ctx.scriptArraySizes.set(decl.name, size);
      decl.size = size;
    } else {
      preScanVariableDecl(ctx, decl);
      ctx.scriptArraySizes.set(decl.name, sizeOf(decl));
    }
  }
}

// --- constant folding ------------------------------------------------------------------------------------------

const s16 = (v) => (v > 0x7fff ? v - 0x10000 : v);

function evalBinary(op, au, bu) {
  const a = s16(au);
  const b = s16(bu);
  switch (op) {
    case '==': return a === b ? 1 : 0;
    case '!=': return a !== b ? 1 : 0;
    case 'u>=': return au >= bu ? 1 : 0;
    case '>=': return a >= b ? 1 : 0;
    case 'u>': return au > bu ? 1 : 0;
    case '>>': return bu > 31 ? 0 : (au >> bu) & 0xffff;
    case '>': return a > b ? 1 : 0;
    case 'u<=': return au <= bu ? 1 : 0;
    case '<=': return a <= b ? 1 : 0;
    case 'u<': return au < bu ? 1 : 0;
    case '<<': return bu > 31 ? 0 : (au << bu) & 0xffff;
    case '<': return a < b ? 1 : 0;
    case '+': return (a + b) & 0xffff;
    case '-': return (a - b) & 0xffff;
    case '*': return Math.imul(a, b) & 0xffff;
    case '/': return b === 0 ? 0 : Math.trunc(a / b) & 0xffff;
    // SCICompanion folds a constant modulo as a bitwise AND (a slip in its Evaluate.cpp). Kept, so that
    // constant expressions compile to the same values as there.
    case 'mod': return b === 0 ? 0 : (a & b) & 0xffff;
    case '&': return au & bu;
    case '|': return au | bu;
    case '^': return au ^ bu;
    default: return undefined; // and / or are not folded
  }
}

/**
 * Evaluates a compile-time constant expression.
 * @param {(node: object, message: string) => void} [reportError] reports unknown tokens when given
 * @returns {number|undefined}
 */
export function evaluate(ctx, node, reportError) {
  switch (node.type) {
    case 'PropertyValue': {
      if (node.indexer) return undefined;
      if (node.kind === 'number') return node.value;
      if (node.kind === 'token') {
        const value = ctx.lookupDefine(node.value);
        if (value === undefined && reportError) reportError(node, `Unknown token ${node.value}`);
        return value;
      }
      return undefined;
    }
    case 'BinaryOp': {
      const a = evaluate(ctx, node.left, reportError);
      if (a === undefined) return undefined;
      const b = evaluate(ctx, node.right, reportError);
      if (b === undefined) return undefined;
      return evalBinary(node.operator, a, b);
    }
    case 'UnaryOp': {
      const a = evaluate(ctx, node.operand, reportError);
      if (a === undefined) return undefined;
      if (node.operator === '~') return ~a & 0xffff;
      if (node.operator === 'not') return a ? 0 : 1;
      if (node.operator === '-') return -s16(a) & 0xffff;
      return undefined;
    }
    case 'CodeBlock':
      return node.statements.length === 1 ? evaluate(ctx, node.statements[0], reportError) : undefined;
    case 'NaryOp': {
      let value = 1;
      for (let i = 1; value && i < node.operands.length; i++) {
        const a = evaluate(ctx, node.operands[i - 1], reportError);
        if (a === undefined) return undefined;
        const b = evaluate(ctx, node.operands[i], reportError);
        if (b === undefined) return undefined;
        value = evalBinary(node.operator, a, b);
        if (value === undefined) return undefined;
      }
      return value;
    }
    default:
      return undefined;
  }
}

// Child slots whose content is replaced by a number when it is a constant expression (the
// StatementsNode / OneStatementNode / TwoStatementNode members of SCICompanion's nodes).
const foldSlots = {
  SendParam: ['args'], ProcedureCall: ['args'], For: ['init', 'condition', 'step', 'body'], While: ['condition', 'body'],
  DoLoop: ['condition', 'body'], Case: ['value', 'body'], CodeBlock: ['statements'], NaryOp: ['operands'],
  ProcedureDefinition: ['body'], MethodDefinition: ['body'], VariableDecl: ['initializers'], AsmBlock: ['statements'],
  Asm: ['args'], ClassProperty: ['value'], SendCall: ['target'], Return: ['value'], Switch: ['value'],
  Assignment: ['value'], BinaryOp: ['left', 'right'], UnaryOp: ['operand'], If: ['condition', 'thenBody', 'elseBody'],
};

function foldNode(ctx, node) {
  if (!node || isValue(node)) return node;
  const value = evaluate(ctx, node);
  if (value === undefined) return node;
  const folded = { type: 'PropertyValue', kind: 'number', value, folded: true };
  if (node.pos) { folded.pos = node.pos; folded.end = node.end; }
  return folded;
}

/** EvaluateConstantExpressions: replaces constant expressions by their value throughout the unit. */
export function foldConstants(ctx, unit) {
  const visit = (root) => walk(root, (node) => {
    const slots = foldSlots[node.type];
    if (!slots) return;
    for (const key of slots) {
      const child = node[key];
      if (Array.isArray(child)) for (let i = 0; i < child.length; i++) child[i] = foldNode(ctx, child[i]);
      else if (child) node[key] = foldNode(ctx, child);
    }
  });
  const foldCode = !ctx.compat.noConstantFolding;
  if (foldCode) for (const proc of unit.procedures) visit(proc);
  for (const c of unit.classes) {
    if (foldCode) for (const method of c.methods) visit(method);
    for (const prop of c.properties) visit(prop);
  }
  for (const v of unit.variables) for (let i = 0; i < v.initializers.length; i++) v.initializers[i] = foldNode(ctx, v.initializers[i]);
}

/**
 * SCI Studio only: `(case foo(stuff))` parses as a call to foo; when foo is not a procedure it was
 * meant as the case value followed by a parenthesized statement.
 */
export function fixCaseStatements(ctx, unit) {
  const visit = (root) => walk(root, (node) => {
    if (node.type !== 'Case' || !node.value || node.value.type !== 'ProcedureCall') return;
    const call = node.value;
    if (ctx.lookupProc(call.name).type !== Proc.Unknown) return;
    node.value = { type: 'PropertyValue', kind: 'token', value: call.name, pos: call.pos, end: call.end };
    node.body.unshift(...call.args);
  });
  for (const proc of unit.procedures) visit(proc);
  for (const c of unit.classes) for (const method of c.methods) visit(method);
}

// --- instruction helpers ------------------------------------------------------------------------------------------

function pushToStackIfAppropriate(ctx, lineNumber) {
  if (ctx.outputContext === OC.Stack) {
    ctx.code.inst(lineNumber, Opcode.PUSH);
    return 2;
  }
  return 0;
}

function pushImmediate(ctx, value, lineNumber) {
  if (value === 0) ctx.code.inst(lineNumber, Opcode.PUSH0);
  else if (value === 1) ctx.code.inst(lineNumber, Opcode.PUSH1);
  else if (value === 2) ctx.code.inst(lineNumber, Opcode.PUSH2);
  else ctx.code.inst(lineNumber, Opcode.PUSHI, value);
}

function writeImmediate(ctx, value, lineNumber) {
  if (ctx.outputContext === OC.Stack) pushImmediate(ctx, value, lineNumber);
  else ctx.code.inst(lineNumber, Opcode.LDI, value);
}

function pushImmediateAt(ctx, value, pos, lineNumber) {
  if (value === 0) pos.become(Opcode.PUSH0, [], lineNumber);
  else if (value === 1) pos.become(Opcode.PUSH1, [], lineNumber);
  else if (value === 2) pos.become(Opcode.PUSH2, [], lineNumber);
  else pos.become(Opcode.PUSHI, [value], lineNumber);
}

/** An index that is a plain number literal is folded into the variable index. */
function immediateIndex(indexer) {
  return isValue(indexer) && indexer.kind === 'number' && !indexer.folded && !indexer.indexer ? indexer.value : undefined;
}

const tokenToVO = { [Token.GlobalVariable]: VO_GLOBAL, [Token.ScriptVariable]: VO_LOCAL, [Token.Parameter]: VO_PARAM, [Token.TempVariable]: VO_TEMP };
const tokenToLEA = { [Token.GlobalVariable]: LEA_GLOBAL, [Token.ScriptVariable]: LEA_LOCAL, [Token.Parameter]: LEA_PARAM, [Token.TempVariable]: LEA_TEMP };
const isVariableToken = (token) => token in tokenToVO;

function variableOperand(ctx, index, opcodeBits, lineNumber, indexer = null) {
  if (indexer) {
    const immediate = immediateIndex(indexer);
    if (immediate !== undefined) index = (index + immediate) & 0xffff;
    else {
      ctx.withOutput(OC.Accumulator, () => gen(ctx, indexer));
      opcodeBits |= VO_ACC_AS_INDEX_MOD;
    }
  }
  ctx.code.inst(lineNumber, 0x40 | opcodeBits, index);
}

function loadEffectiveAddress(ctx, index, varType, indexer, lineNumber) {
  if (indexer) {
    const immediate = immediateIndex(indexer);
    if (immediate !== undefined) index = (index + immediate) & 0xffff;
    else {
      ctx.withOutput(OC.Accumulator, () => gen(ctx, indexer));
      varType |= LEA_ACC_AS_INDEX_MOD;
    }
  }
  ctx.code.inst(lineNumber, Opcode.LEA, varType << 1, index);
}

/** @returns {number} the type of the variable */
function placePointerInAccumulator(ctx, name, indexer, node) {
  const found = ctx.lookupToken(node, name);
  if (isVariableToken(found.token)) loadEffectiveAddress(ctx, found.index, tokenToLEA[found.token], indexer, line(node));
  else ctx.reportError(node, `Expected something to which we could get a pointer: ${name}`);
  return found.type;
}

function loadProperty(ctx, index, toStack, lineNumber) {
  let opcode;
  if (ctx.variableModifier === VM_INCREMENT) opcode = toStack ? Opcode.IPTOS : Opcode.IPTOA;
  else if (ctx.variableModifier === VM_DECREMENT) opcode = toStack ? Opcode.DPTOS : Opcode.DPTOA;
  else opcode = toStack ? Opcode.PTOS : Opcode.PTOA;
  ctx.code.inst(lineNumber, opcode, index);
}

function storeProperty(ctx, index, fromStack, lineNumber) {
  ctx.code.inst(lineNumber, fromStack ? Opcode.STOP : Opcode.ATOP, index);
}

function writeInstanceOrClass(ctx, found, lineNumber) {
  if (found.token === Token.Instance) {
    ctx.code.inst(lineNumber, ctx.outputContext === OC.Stack ? Opcode.LOFSS : Opcode.LOFSA, found.index);
  } else {
    ctx.code.inst(lineNumber, Opcode.CLASS, found.index);
    pushToStackIfAppropriate(ctx, lineNumber);
  }
}

function genAll(ctx, nodes) {
  let bytes = 0;
  let last = 0;
  let type = DataType.Void;
  const types = [];
  for (const node of nodes) {
    const r = gen(ctx, node);
    last = r.bytes;
    bytes += r.bytes;
    type = r.type;
    types.push(r.type);
  }
  return { bytes, last, type, types };
}

// --- values ----------------------------------------------------------------------------------------------------------

function genValue(ctx, node) {
  return ctx.withConditional(false, () => {
    let sendParams = 1;
    let opcodeMod = VO_LOAD;
    const oc = ctx.outputContext;
    let arrayError = false;
    let modifierError = ctx.variableModifier !== VM_NONE;
    opcodeMod |= oc === OC.Stack ? VO_STACK : VO_ACC;
    const lineNumber = line(node);
    let type = DataType.Invalid;
    let kind = node.kind;
    if (kind === 'resourceString') {
      if (oc !== OC.Accumulator && ctx.isAutoText) {
        // A text resource tuple: resource number and index.
        const index = ctx.addStringResourceTuple(node.value);
        pushImmediate(ctx, ctx.autoTextNumber, lineNumber);
        pushImmediate(ctx, index, lineNumber);
        sendParams++;
        type = DataType.ResourceString;
        kind = null;
      } else {
        kind = 'string';
      }
    }
    switch (kind) {
      case 'number':
        writeImmediate(ctx, node.value, lineNumber);
        type = node.hex ? DataType.UInt : DataType.Int;
        break;
      case 'string':
        ctx.code.inst(lineNumber, oc === OC.Stack ? Opcode.LOFSS : Opcode.LOFSA, ctx.tempToken('string', node.value));
        type = DataType.String;
        break;
      case 'said':
        ctx.code.inst(lineNumber, oc === OC.Stack ? Opcode.LOFSS : Opcode.LOFSA, ctx.tempToken('said', node.value));
        type = DataType.SaidString;
        break;
      case 'selector': {
        const selector = ctx.lookupSelector(node.value);
        if (selector >= 0) writeImmediate(ctx, selector, lineNumber);
        else ctx.reportError(node, `Unknown property or method: '${node.value}'.`);
        type = DataType.Selector;
        break;
      }
      case 'pointer': {
        const variableType = placePointerInAccumulator(ctx, node.value, node.indexer || null, node);
        pushToStackIfAppropriate(ctx, lineNumber);
        if (isPointerType(variableType)) ctx.reportError(node, `Can't apply '@' to type '${ctx.typeName(variableType)}'.`);
        type = DataType.Pointer;
        break;
      }
      case 'token': {
        const found = ctx.lookupToken(node, node.value);
        type = found.type;
        switch (found.token) {
          case Token.GlobalVariable: case Token.ScriptVariable: case Token.Parameter: case Token.TempVariable: {
            modifierError = false;
            if (ctx.variableModifier === VM_INCREMENT) opcodeMod |= VO_INC_AND_LOAD;
            else if (ctx.variableModifier === VM_DECREMENT) opcodeMod |= VO_DEC_AND_LOAD;
            // The modifier has been used; it must not apply to the indexer.
            ctx.variableModifier = VM_NONE;
            variableOperand(ctx, found.index, tokenToVO[found.token] | opcodeMod, lineNumber, node.indexer || null);
            break;
          }
          case Token.ScriptString: {
            const decl = ctx.unit.strings.find((s) => s.name === node.value);
            ctx.code.inst(lineNumber, oc === OC.Stack ? Opcode.LOFSS : Opcode.LOFSA, ctx.tempToken('string', decl.stringValue ?? ''));
            if (node.indexer && immediateIndex(node.indexer) === undefined) ctx.reportError(node.indexer, 'Expected an integer for the index.');
            break;
          }
          case Token.ClassProperty:
            modifierError = false;
            arrayError = !!node.indexer;
            loadProperty(ctx, found.index, oc === OC.Stack, lineNumber);
            if (ctx.className === '') ctx.reportError(node, `'${node.value}' can only be used within an object method.`);
            break;
          case Token.Class: case Token.Instance:
            arrayError = !!node.indexer;
            writeInstanceOrClass(ctx, found, lineNumber);
            break;
          case Token.Self:
            arrayError = !!node.indexer;
            ctx.code.inst(lineNumber, oc === OC.Stack ? Opcode.PUSHSELF : Opcode.SELFID);
            break;
          default:
            if (isSCIKeyword(ctx.language, node.value)) ctx.reportError(node, `'${node.value}' cannot be used here.`);
            else if (ctx.lookupProc(node.value).type !== Proc.Unknown) {
              ctx.reportError(node, ctx.language === 'studio'
                ? `The '(' character must immediately follow the function call '${node.value}'.`
                : `'${node.value}' is a procedure: to call it, enclose it in parentheses: (${node.value}).`);
            } else ctx.errorWithUseHint(node, 'Undeclared identifier', node.value);
            break;
        }
        break;
      }
      default:
        break;
    }
    if (arrayError) ctx.reportError(node, "Can't use array index on this type.");
    if (modifierError) ctx.reportError(node, '++ and -- may only be applied to variables or properties.');
    return result(sendParams * 2, type);
  });
}

// --- sends and calls ---------------------------------------------------------------------------------------------------

function genSendCall(ctx, node) {
  ctx.notifySendOrProcCall();
  return ctx.withConditional(false, () => {
    const code = ctx.code;
    const lineNumber = line(node);
    if (node.params.length === 0 && !node.rest) ctx.reportWarning(node, 'empty send call.');
    let sendOpcode = Opcode.SEND;
    let objectSpecies = DataType.Invalid;
    // The parameters are pushed before the object is loaded, but depend on it: remember where the
    // object code starts so that the parameter code can be inserted in front of it.
    const firstCode = code.isEmpty();
    const before = firstCode ? null : code.curPos();
    if (node.name === 'super') {
      if (ctx.superClassName === '') ctx.reportError(node, "'super' can only be used within an object method.");
      sendOpcode = Opcode.SUPER;
      objectSpecies = ctx.typeOf(ctx.superClassName, node);
    } else if (node.name === 'self') {
      const lookup = ctx.isInstance ? ctx.superClassName : ctx.className;
      objectSpecies = lookup ? ctx.typeOf(lookup, node) : DataType.Any;
      sendOpcode = Opcode.SELF;
    }
    let sendInstruction = null;
    let operandIndex = 0;
    const query = ctx.withQuery(() => ctx.withMeaning(true, () => {
      if (sendOpcode === Opcode.SEND) {
        if (node.name) {
          const found = ctx.lookupToken(node, node.name);
          objectSpecies = found.type;
          const viaVariable = ctx.language !== 'studio' || node.sendKeyword;
          if ((found.token === Token.Instance || found.token === Token.Class) && !(ctx.language === 'studio' && node.sendKeyword)) {
            ctx.withOutput(OC.Accumulator, () => writeInstanceOrClass(ctx, found, lineNumber));
          } else if (viaVariable && isVariableToken(found.token)) {
            variableOperand(ctx, found.index, tokenToVO[found.token] | VO_LOAD | VO_ACC, lineNumber, null);
          } else if (viaVariable && found.token === Token.ClassProperty) {
            loadProperty(ctx, found.index, false, lineNumber);
          } else {
            objectSpecies = DataType.Any; // so that compilation can continue
            if (ctx.language !== 'studio') ctx.errorWithUseHint(node, 'Unknown identifier:', node.name);
            else if (node.sendKeyword) ctx.errorWithUseHint(node, 'Unknown identifier: can not send to', node.name);
            else ctx.reportError(node, `${node.name} must be an instance or class.`);
          }
        } else if (node.target) {
          objectSpecies = ctx.withOutput(OC.Accumulator, () => gen(ctx, node.target)).type;
        } else {
          objectSpecies = DataType.Any;
          ctx.reportError(node, 'Expected send object.');
        }
      }
      if (sendOpcode === Opcode.SUPER) {
        const classIndex = ctx.lookupSpeciesIndex(ctx.superClassName);
        if (classIndex !== undefined) {
          code.inst(lineNumber, Opcode.SUPER, classIndex, SEND_PUSHES_SENTINEL);
          sendInstruction = code.curPos();
          operandIndex = 1;
        } else if (ctx.superClassName !== '') {
          ctx.reportError(node, `Internal compiler error - unable to find class index of '${ctx.superClassName}'`);
        }
      } else {
        code.inst(lineNumber, sendOpcode, SEND_PUSHES_SENTINEL);
        sendInstruction = code.curPos();
        operandIndex = 0;
      }
    }));
    if (query.sendOrProcCall) {
      const withRest = node.params.find((p) => p.args.some((a) => a.type === 'Rest'));
      if (withRest) {
        ctx.reportError(withRest, '&rest cannot be used if the send target itself contains nested procedure calls or sends. Assign the result of the procedure call or send to a temporary variable and use that instead.');
      }
    }
    let sendPushes = 0;
    let returnType = DataType.Any;
    code.pushInsertionPoint(firstCode ? code.beginning : before.next);
    try {
      ctx.withSendCallType(sendOpcode === Opcode.SELF ? DataType.Any : objectSpecies, node.name, () => {
        ctx.withOutput(OC.Stack, () => {
          const r = genAll(ctx, node.params);
          sendPushes = r.bytes;
          if (node.params.length) returnType = r.type;
          // SCI Studio: (send gEgo:init() rest params)
          if (node.rest) sendPushes += gen(ctx, node.rest).bytes;
        });
      });
    } finally {
      code.popInsertionPoint();
    }
    if (sendInstruction) sendInstruction.operands[operandIndex] = sendPushes;
    return result(pushToStackIfAppropriate(ctx, lineNumber), returnType);
  });
}

function genSendParam(ctx, node) {
  const body = () => {
    const lineNumber = line(node);
    const selector = ctx.lookupSelector(node.selector);
    const typeChecking = selector >= 0;
    if (typeChecking) {
      pushImmediate(ctx, selector, lineNumber);
    } else {
      // Maybe a variable that holds a selector.
      const value = { type: 'PropertyValue', kind: 'token', value: node.selector, pos: node.pos, end: node.end };
      const errorsBefore = ctx.errors.length;
      const type = ctx.withOutput(OC.Stack, () => genValue(ctx, value)).type;
      if (type === DataType.Invalid) {
        ctx.errors.length = errorsBefore; // one message is enough
        ctx.reportError(node, `Unknown property or method: '${node.selector}'.`);
      }
      else if (!doesTypeMatch(ctx, DataType.Selector, type)) ctx.reportError(node, `'${node.selector}' must be of type 'selector' to be used here.`);
    }
    // The number of arguments: not known yet.
    ctx.code.inst(lineNumber, Opcode.INDETERMINATE);
    const countInstruction = ctx.code.curPos();
    const args = ctx.withOutput(OC.Stack, () => genAll(ctx, node.args));
    pushImmediateAt(ctx, args.bytes / 2, countInstruction, lineNumber);
    let returnType = DataType.Any;
    if (typeChecking) {
      const callee = ctx.sendCallee || { type: DataType.Any, name: '' };
      const member = ctx.lookupSpeciesMethodOrProperty(callee.type, selector);
      if (member) {
        if (!member.isMethod) {
          if (args.types.length > 1) ctx.reportError(node, `${node.selector} is a property.  Only one parameter may be supplied.`);
          if (args.types.length > 0) {
            if (!doesTypeMatch(ctx, DataType.Any, args.types[0])) {
              ctx.reportTypeError(node, args.types[0], DataType.Any, `Type '%s' does not match property '${node.selector}' of type '%s'.`);
            }
            returnType = DataType.Void; // assigning a property has no value
          }
        }
      } else if (callee.type !== DataType.Any && callee.type !== DataType.None) {
        // Instances of this script may define methods of their own.
        if (!ctx.doesScriptObjectHaveMethod(callee.name, node.selector)) {
          ctx.reportError(node, `${node.selector} is not a property or method on type '${ctx.typeName(callee.type)}'.`);
        }
      }
    }
    return result(args.bytes + 4, returnType);
  };
  return node.isMethod ? ctx.withMeaning(true, body) : body();
}

function genProcedureCall(ctx, node) {
  ctx.notifySendOrProcCall();
  return ctx.withConditional(false, () => ctx.withMeaning(true, () => {
    const lineNumber = line(node);
    const code = ctx.code;
    // The argument count comes first, but is only known after the arguments have been compiled.
    code.inst(lineNumber, Opcode.INDETERMINATE);
    const countInstruction = code.curPos();
    const args = ctx.withOutput(OC.Stack, () => genAll(ctx, node.args));
    pushImmediateAt(ctx, args.bytes / 2, countInstruction, lineNumber);
    const proc = ctx.lookupProc(node.name);
    switch (proc.type) {
      case Proc.Main: code.inst(lineNumber, Opcode.CALLB, proc.index, args.bytes); break;
      case Proc.External: code.inst(lineNumber, Opcode.CALLE, proc.script, proc.index, args.bytes); break;
      case Proc.Local:
        if (proc.classOwner && ctx.className !== proc.classOwner) {
          ctx.reportError(node, `'${node.name}' can only be called from class '${proc.classOwner}'.`);
        }
        code.inst(lineNumber, Opcode.CALL, proc.index, args.bytes);
        ctx.trackLocalProcCall(node.name);
        break;
      case Proc.Kernel: code.inst(lineNumber, Opcode.CALLK, proc.index, args.bytes); break;
      default: {
        let message = 'Unknown procedure';
        let checkUse = true;
        if (ctx.language === 'sci') {
          // A value that was put in parentheses by mistake?
          if (ctx.lookupToken(null, node.name).token !== Token.Unknown || ctx.lookupDefine(node.name) !== undefined) {
            message += ' -- (solitary values don\'t need to be enclosed in parentheses).';
            checkUse = false;
          }
        }
        ctx.errorWithUseHint(node, message, node.name, checkUse);
        break;
      }
    }
    return result(pushToStackIfAppropriate(ctx, lineNumber), DataType.Any);
  }));
}

// --- conditions, if --------------------------------------------------------------------------------------------------

/** A condition: its value goes to the accumulator, and a failed test branches to the Failure block. */
function genCondition(ctx, condition) {
  ctx.withConditional(true, () => ctx.withMeaning(true, () => ctx.withOutput(OC.Accumulator, () => {
    const r = gen(ctx, condition);
    ctx.code.branch(line(condition), Opcode.BNT, ctx.code.undetermined, BranchBlock.Failure);
    if (!doesTypeMatch(ctx, DataType.Bool, r.type)) {
      ctx.reportError(condition, `Conditional expression of type '${ctx.typeName(r.type)}' is illegal.`);
    }
  })));
}

/**
 *      bnt A
 *      ... if code ...
 *      jmp B
 * A:   ... else code ...
 * B:
 */
function genIfCore(ctx, conditionNode, genConditionFn, genSuccess, genFailure, meaning) {
  const code = ctx.code;
  ctx.withConditional(false, () => ctx.withMeaning(meaning, () => {
    code.enterBranchBlock(BranchBlock.Success);
    code.enterBranchBlock(BranchBlock.Failure);
    let failureOpen = true;
    try {
      ctx.withConditional(true, () => ctx.withOutput(OC.Accumulator, genConditionFn));
      code.leaveBranchBlock(BranchBlock.Success);
      genSuccess();
      if (genFailure) {
        // The if clause jumps over the else clause.
        code.enterBranchBlock(BranchBlock.PostElse);
        code.branch(line(conditionNode), Opcode.JMP, code.undetermined, BranchBlock.PostElse);
        code.leaveBranchBlock(BranchBlock.Failure);
        failureOpen = false;
        genFailure();
        code.leaveBranchBlock(BranchBlock.PostElse);
      }
    } finally {
      if (failureOpen) code.leaveBranchBlock(BranchBlock.Failure);
    }
  }));
}

function genIf(ctx, node) {
  ctx.withOutput(OC.Accumulator, () => {
    genIfCore(
      ctx, node.condition,
      () => genCondition(ctx, node.condition),
      () => genAll(ctx, node.thenBody),
      node.elseBody ? () => genAll(ctx, node.elseBody) : null,
      true,
    );
  });
  return result(pushToStackIfAppropriate(ctx, line(node)), DataType.Any);
}

// --- operators ---------------------------------------------------------------------------------------------------------

function genAnd(ctx, node) {
  const code = ctx.code;
  code.enterBranchBlock(BranchBlock.Success);
  ctx.withOutput(OC.Accumulator, () => gen(ctx, node.left));
  code.branch(line(node), Opcode.BNT, code.undetermined, BranchBlock.Failure);
  code.leaveBranchBlock(BranchBlock.Success);
  ctx.withOutput(OC.Accumulator, () => gen(ctx, node.right));
  return result(0, DataType.Bool);
}

function genOr(ctx, node) {
  const code = ctx.code;
  code.enterBranchBlock(BranchBlock.Failure);
  ctx.withOutput(OC.Accumulator, () => gen(ctx, node.left));
  code.branch(line(node), Opcode.BT, code.undetermined, BranchBlock.Success);
  code.leaveBranchBlock(BranchBlock.Failure);
  ctx.withOutput(OC.Accumulator, () => gen(ctx, node.right));
  return result(0, DataType.Bool);
}

function genBinaryOp(ctx, node) {
  const logical = node.operator === 'and' || node.operator === 'or';
  if (logical && ctx.inConditional()) return node.operator === 'and' ? genAnd(ctx, node) : genOr(ctx, node);
  const lineNumber = line(node);
  if (logical) {
    // x = (a and b) is compiled as "if (a and b) 1" - the else (0) is implicit.
    ctx.withOutput(OC.Accumulator, () => {
      genIfCore(
        ctx, node,
        () => ctx.withConditional(true, () => ctx.withMeaning(true, () => ctx.withOutput(OC.Accumulator, () => {
          gen(ctx, node);
          ctx.code.branch(lineNumber, Opcode.BNT, ctx.code.undetermined, BranchBlock.Failure);
        }))),
        () => genValue(ctx, { type: 'PropertyValue', kind: 'number', value: 1 }),
        null,
        true,
      );
    });
    return result(pushToStackIfAppropriate(ctx, lineNumber), DataType.Bool);
  }
  const left = ctx.withOutput(OC.Stack, () => gen(ctx, node.left));
  ctx.withOutput(OC.Accumulator, () => gen(ctx, node.right));
  ctx.code.inst(lineNumber, binaryOpcodes[node.operator]);
  const type = booleanOps.has(node.operator) ? DataType.Bool : left.type;
  return result(pushToStackIfAppropriate(ctx, lineNumber), type);
}

/** Comparison chain: (< a b c) is a < b and b < c, each operand evaluated once. */
function genNaryOp(ctx, node) {
  const code = ctx.code;
  const lineNumber = line(node);
  code.enterBranchBlock(BranchBlock.Failure);
  for (let i = 1; i < node.operands.length; i++) {
    if (i < 2) {
      ctx.withOutput(OC.Stack, () => gen(ctx, node.operands[0]));
    } else {
      code.branch(lineNumber, Opcode.BNT, code.undetermined, BranchBlock.Failure);
      // The previous comparison left its right-hand operand in "prev".
      code.inst(lineNumber, Opcode.PPREV);
    }
    ctx.withOutput(OC.Accumulator, () => gen(ctx, node.operands[i]));
    code.inst(lineNumber, binaryOpcodes[node.operator]);
  }
  code.leaveBranchBlock(BranchBlock.Failure);
  return result(pushToStackIfAppropriate(ctx, lineNumber), DataType.Any);
}

function genUnaryOp(ctx, node) {
  return ctx.withConditional(false, () => {
    const lineNumber = line(node);
    if (node.operator === '++' || node.operator === '--') {
      return ctx.withMeaning(true, () => {
        if (!isValue(node.operand) || node.operand.folded) {
          ctx.reportError(node, 'Can only increment simple values.');
          return result(0);
        }
        if (ctx.variableModifier !== VM_NONE) {
          ctx.reportError(node, 'Multiple decrement (--) or increment (++) operators are not allowed.');
        }
        ctx.variableModifier = node.operator === '++' ? VM_INCREMENT : VM_DECREMENT;
        try {
          return gen(ctx, node.operand);
        } finally {
          ctx.variableModifier = VM_NONE;
        }
      });
    }
    const r = ctx.withOutput(OC.Accumulator, () => {
      const inner = gen(ctx, node.operand);
      ctx.code.inst(lineNumber, unaryOpcodes[node.operator]);
      return inner;
    });
    return result(pushToStackIfAppropriate(ctx, lineNumber), r.type);
  });
}

function genAssignment(ctx, node) {
  return ctx.withConditional(false, () => ctx.withMeaning(true, () => {
    const lineNumber = line(node);
    const name = node.target.name;
    const found = ctx.lookupToken(node, name);
    let index = found.index;
    let indexer = node.target.indexer || null;
    const isVariable = isVariableToken(found.token);
    if (found.token === Token.ClassProperty) {
      if (indexer) ctx.reportError(node, `Property '${name}' cannot be indexed like an array.`);
      if (ctx.className === '') ctx.reportError(node, `'${name}' can only be used within an object method.`);
    } else if (!isVariable) {
      ctx.errorWithUseHint(node, 'Unknown variable', name);
    }
    if (indexer) {
      const immediate = immediateIndex(indexer);
      if (immediate !== undefined) {
        index = (index + immediate) & 0xffff;
        indexer = null;
      }
    }
    let valueIn = null; // where the result ends up (OC.Accumulator, or null = nowhere useful)
    const binary = assignmentToBinary[node.operator];
    if (binary) {
      const opcode = binaryOpcodes[binary];
      if (isVariable) {
        const vo = tokenToVO[found.token];
        if (indexer) {
          // a[i] += 5: the index is needed twice.
          ctx.withOutput(OC.Accumulator, () => gen(ctx, indexer));
          ctx.code.inst(lineNumber, Opcode.PUSH);
          variableOperand(ctx, index, vo | VO_STACK | VO_LOAD | VO_ACC_AS_INDEX_MOD, lineNumber);
          ctx.withOutput(OC.Accumulator, () => gen(ctx, node.value));
          ctx.code.inst(lineNumber, opcode);
          // The result is in the accumulator but is needed on the stack, and the saved index in the accumulator:
          ctx.code.inst(lineNumber, Opcode.EQ); // moves the result to "prev"
          ctx.code.inst(lineNumber, Opcode.TOSS); // the saved index is now in the accumulator
          ctx.code.inst(lineNumber, Opcode.PPREV); // and the result is on the stack
          variableOperand(ctx, index, vo | VO_STACK | VO_STORE | VO_ACC_AS_INDEX_MOD, lineNumber);
        } else {
          variableOperand(ctx, index, vo | VO_STACK | VO_LOAD, lineNumber);
          ctx.withOutput(OC.Accumulator, () => gen(ctx, node.value));
          ctx.code.inst(lineNumber, opcode);
          variableOperand(ctx, index, vo | VO_ACC | VO_STORE, lineNumber);
          valueIn = OC.Accumulator;
        }
      } else if (found.token === Token.ClassProperty) {
        loadProperty(ctx, index, true, lineNumber);
        ctx.withOutput(OC.Accumulator, () => gen(ctx, node.value));
        ctx.code.inst(lineNumber, opcode);
        storeProperty(ctx, index, false, lineNumber);
        valueIn = OC.Accumulator;
      }
    } else {
      valueIn = OC.Accumulator;
      // With an index in the accumulator the value has to wait on the stack.
      const valueType = ctx.withOutput(indexer ? OC.Stack : OC.Accumulator, () => gen(ctx, node.value)).type;
      if (isVariable && indexer && ctx.compat.indexedStoreFromStack) {
        // Older compilers: ss?i, which leaves the index (not the value) in the accumulator.
        variableOperand(ctx, index, tokenToVO[found.token] | VO_STORE | VO_STACK, lineNumber, indexer);
        valueIn = null;
      } else if (isVariable) variableOperand(ctx, index, tokenToVO[found.token] | VO_STORE | VO_ACC, lineNumber, indexer);
      else if (found.token === Token.ClassProperty) storeProperty(ctx, index, false, lineNumber);
      if ((isVariable || found.token === Token.ClassProperty) && !doesTypeMatch(ctx, found.type, valueType)) {
        ctx.reportTypeError(node, valueType, found.type, "type '%s' cannot be assigned to type '%s'.");
      }
    }
    if (ctx.outputContext !== valueIn && valueIn === OC.Accumulator) ctx.code.inst(lineNumber, Opcode.PUSH);
    return result(ctx.outputContext === OC.Stack ? 2 : 0, found.type);
  }));
}

// --- loops, switch ------------------------------------------------------------------------------------------------------

function genFor(ctx, node) {
  ctx.withConditional(false, () => ctx.withMeaning(false, () => {
    const code = ctx.code;
    genAll(ctx, node.init);
    const beforeCondition = code.curPos();
    code.enterBranchBlock(BranchBlock.Success);
    code.enterBranchBlock(BranchBlock.Failure);
    code.enterBranchBlock(BranchBlock.Break);
    ctx.withOutput(OC.Accumulator, () => genCondition(ctx, node.condition));
    const start = beforeCondition.next;
    // Continues jump forward to the step code, which is not written yet.
    code.enterContinueFrame(code.undetermined);
    code.enterBranchBlock(BranchBlock.Continue);
    code.leaveBranchBlock(BranchBlock.Success);
    genAll(ctx, node.body);
    code.leaveContinueFrame();
    code.leaveBranchBlock(BranchBlock.Continue);
    genAll(ctx, node.step);
    code.branch(line(node), Opcode.JMP, start);
    // A failed condition and breaks continue after the loop.
    code.leaveBranchBlock(BranchBlock.Break);
    code.leaveBranchBlock(BranchBlock.Failure);
  }));
  return result(0);
}

function genWhile(ctx, node) {
  ctx.withConditional(false, () => ctx.withMeaning(false, () => {
    const code = ctx.code;
    const before = code.curPosDangerous();
    const wasEmpty = code.isEmpty();
    code.enterBranchBlock(BranchBlock.Success);
    code.enterBranchBlock(BranchBlock.Failure);
    code.enterBranchBlock(BranchBlock.Break);
    ctx.withOutput(OC.Accumulator, () => genCondition(ctx, node.condition));
    const start = wasEmpty ? code.beginning : before.next;
    code.enterContinueFrame(start);
    code.leaveBranchBlock(BranchBlock.Success);
    genAll(ctx, node.body);
    code.branch(line(node), Opcode.JMP, start);
    code.leaveContinueFrame();
    code.leaveBranchBlock(BranchBlock.Break);
    code.leaveBranchBlock(BranchBlock.Failure);
  }));
  return result(0);
}

function genDoLoop(ctx, node) {
  ctx.withConditional(false, () => ctx.withMeaning(false, () => {
    const code = ctx.code;
    const before = code.curPosDangerous();
    const wasEmpty = code.isEmpty();
    genAll(ctx, node.body);
    code.enterBranchBlock(BranchBlock.Success);
    code.enterBranchBlock(BranchBlock.Continue);
    code.enterBranchBlock(BranchBlock.Failure);
    code.enterBranchBlock(BranchBlock.Break);
    ctx.withOutput(OC.Accumulator, () => genCondition(ctx, node.condition));
    code.leaveBranchBlock(BranchBlock.Success);
    code.leaveBranchBlock(BranchBlock.Continue);
    let start = wasEmpty ? code.beginning : before.next;
    if (start === code.end) {
      ctx.reportError(node, 'Empty condition statement.');
      start = start.prev;
    }
    code.branch(line(node), Opcode.JMP, start);
    code.leaveBranchBlock(BranchBlock.Break);
    code.leaveBranchBlock(BranchBlock.Failure);
  }));
  return result(0);
}

function genSwitch(ctx, node) {
  const code = ctx.code;
  const lineNumber = line(node);
  ctx.withOutput(OC.Accumulator, () => ctx.withConditional(false, () => ctx.withMeaning(true, () => {
    let bntToNextCase = null;
    // The block does not span the whole switch: jumps to the "far end" must land on the toss.
    code.enterBranchBlock(BranchBlock.Default);
    ctx.withMeaning(true, () => ctx.withOutput(OC.Stack, () => gen(ctx, node.value)));
    const placeholderTarget = code.curPos();
    const caseValues = new Set();
    // (Older compilers dropped cases without code.)
    const cases = ctx.compat.skipEmptyCases ? node.cases.filter((c) => c.isDefault || c.body.length) : node.cases;
    let defaultCase = null;
    let seenDefault = false;
    cases.forEach((caseNode, i) => {
      if (caseNode.isDefault) {
        if (seenDefault) ctx.reportError(caseNode, "Only one 'default' case is allowed in a switch statement.");
        seenDefault = true;
        defaultCase = caseNode;
        return;
      }
      if (!caseNode.value) {
        ctx.reportError(caseNode, 'Expected case value.');
        return;
      }
      const constant = evaluate(ctx, caseNode.value);
      if (constant !== undefined) {
        if (caseValues.has(constant)) ctx.reportWarning(caseNode, `Duplicate case values. Already encountered a case for '${constant}'`);
        caseValues.add(constant);
      }
      // Each case compares a copy of the switch value.
      code.inst(line(caseNode), Opcode.DUP);
      if (bntToNextCase) bntToNextCase.setBranchTarget(code.curPos(), true);
      ctx.withMeaning(true, () => ctx.withOutput(OC.Accumulator, () => gen(ctx, caseNode.value)));
      code.inst(line(caseNode), Opcode.EQ);
      code.branch(line(caseNode), Opcode.BNT, placeholderTarget);
      bntToNextCase = code.curPos();
      genAll(ctx, caseNode.body);
      // The last case needs no jump when nothing follows it. (Note: seenDefault, as in the original -
      // a default that comes later in the source does not count yet.)
      if (i + 1 < cases.length || seenDefault) code.branch(lineNumber, Opcode.JMP, code.undetermined);
    });
    if (defaultCase) {
      const beforeDefault = code.curPos();
      genAll(ctx, defaultCase.body);
      const defaultBegin = beforeDefault.next;
      if (defaultBegin !== code.end && bntToNextCase) {
        bntToNextCase.setBranchTarget(defaultBegin, true);
        bntToNextCase = null;
      }
    }
    code.leaveBranchBlock(BranchBlock.Default);
    // The toss pops the switch value; the "far end" jumps arrive here.
    code.inst(lineNumber, Opcode.TOSS);
    if (bntToNextCase) bntToNextCase.setBranchTarget(code.curPos(), true);
  })));
  return result(pushToStackIfAppropriate(ctx, lineNumber), DataType.None);
}

function genBreak(ctx, node) {
  const code = ctx.code;
  const levels = node.levels || 1;
  if (code.inBranchBlock(BranchBlock.Break, levels)) code.branch(line(node), Opcode.JMP, code.undetermined, BranchBlock.Break, levels);
  else ctx.reportError(node, 'A break statement can only be used within a loop.');
  return result(0);
}

function genContinue(ctx, node) {
  const code = ctx.code;
  const levels = node.levels || 1;
  const target = code.continueTarget(levels);
  if (target === undefined) {
    ctx.reportError(node, 'A continue statement can only be used within a loop.');
  } else if (target === code.undetermined) {
    // A forward jump (for loops) whose target comes later.
    if (code.inBranchBlock(BranchBlock.Continue, levels)) code.branch(line(node), Opcode.JMP, code.undetermined, BranchBlock.Continue);
    else ctx.reportError(node, 'Internal compiler error: no continue target.');
  } else {
    code.branch(line(node), Opcode.JMP, target, BranchBlock.Continue, levels);
  }
  return result(0);
}

function genReturn(ctx, node) {
  ctx.withConditional(false, () => ctx.withMeaning(true, () => {
    if (node.value) ctx.withOutput(OC.Accumulator, () => gen(ctx, node.value));
    ctx.code.inst(line(node), Opcode.RET);
  }));
  return result(0);
}

function genRest(ctx, node) {
  ctx.withConditional(false, () => {
    if (ctx.outputContext !== OC.Stack) {
      ctx.reportError(node, 'The rest modifier cannot be used here.');
      return;
    }
    const found = ctx.lookupToken(node, node.name || REST_LAST_PARAM);
    if (found.token === Token.Parameter) ctx.code.inst(line(node), Opcode.REST, found.index);
    else ctx.reportError(node, 'The rest modifier must be followed by a parameter name.');
  });
  // &rest adjusts the argument count at run time; it does not count as an argument here.
  return result(0, DataType.Any);
}

// --- asm -------------------------------------------------------------------------------------------------------------------

const voTypeNames = { [VO_GLOBAL]: 'global', [VO_LOCAL]: 'local', [VO_PARAM]: 'param', [VO_TEMP]: 'temp' };
const isPropertyOpcode = (opcode) => opcode >= 49 && opcode <= 56;

function genAsm(ctx, node) {
  const code = ctx.code;
  const lineNumber = line(node);
  const info = nameToOpcode(node.name);
  const arg = (i) => (node.args[i] && isValue(node.args[i]) ? node.args[i] : null);
  if (!info) {
    ctx.reportError(node, `Unknown instruction '${node.name}'`);
  } else {
    const opcode = info.opcode;
    switch (opcode) {
      case Opcode.JMP: case Opcode.BT: case Opcode.BNT: {
        const value = node.args.length === 1 ? arg(0) : null;
        if (!value) ctx.reportError(node, 'Expected a single label value.');
        else if (value.kind === 'token' && ctx.doesLabelExist(value.value)) {
          code.branch(lineNumber, opcode, code.undetermined);
          ctx.trackAsmLabelReference(value.value);
        } else ctx.reportError(node, `Unknown label '${value.value}'`);
        break;
      }
      case Opcode.CALL: case Opcode.CALLB: case Opcode.CALLE: case Opcode.CALLK: {
        if (node.args.length !== 2 || !arg(0) || !arg(1)) { ctx.reportError(node, 'Expected 2 arguments.'); break; }
        const count = arg(1);
        const name = arg(0);
        if (count.kind !== 'number') { ctx.reportError(node, 'Expected a number for the second argument.'); break; }
        if (name.kind !== 'token') { ctx.reportError(node, `Expected procedure name: '${name.value}'`); break; }
        const proc = ctx.lookupProc(name.value);
        if (proc.type === Proc.Kernel && opcode === Opcode.CALLK) code.inst(lineNumber, opcode, proc.index, count.value);
        else if (proc.type === Proc.Main && opcode === Opcode.CALLB) code.inst(lineNumber, opcode, proc.index, count.value);
        else if (proc.type === Proc.Local && opcode === Opcode.CALL) {
          code.inst(lineNumber, opcode, proc.index, count.value);
          ctx.trackLocalProcCall(name.value);
        } else if (proc.type === Proc.External && opcode === Opcode.CALLE) code.inst(lineNumber, opcode, proc.script, proc.index, count.value);
        else ctx.reportError(node, 'Procedure type does not match call type.');
        break;
      }
      case Opcode.LEA: {
        const value = arg(0);
        if (!value) { ctx.reportError(node, 'Not enough arguments for this opcode.'); break; }
        if (value.indexer) ctx.reportError(node, 'An indexer is not allowed.');
        // leai: the index is whatever is in the accumulator already.
        const noop = info.usesAccIndex ? { type: 'Comment', text: '', kind: 'indented' } : null;
        placePointerInAccumulator(ctx, value.value, noop, value);
        break;
      }
      default: {
        const args = [0, 0, 0];
        const types = getOperandTypes(ctx.version, opcode);
        for (let i = 0; i < 3; i++) {
          if (i >= types.length || types[i] === OperandType.EMPTY) {
            if (node.args.length > i) ctx.reportError(node, `Too many arguments for '${node.name}'.`);
            continue;
          }
          if (node.args.length < i + 1) { ctx.reportError(node, `'${node.name}' requires ${i + 1} arguments.`); continue; }
          const value = arg(i);
          if (!value) { ctx.reportError(node, `Unable to process argument ${i} for '${node.name}'`); continue; }
          switch (value.kind) {
            case 'number': args[i] = value.value; break;
            case 'string': case 'resourceString': args[i] = ctx.tempToken('string', value.value); break;
            case 'said': args[i] = ctx.tempToken('said', value.value); break;
            case 'selector': {
              const selector = ctx.lookupSelector(value.value);
              if (selector >= 0) args[i] = selector;
              else ctx.reportError(node, `Unknown property or method: '${value.value}'.`);
              break;
            }
            case 'pointer': ctx.reportError(node, 'Pointer syntax is not valid for this opcode.'); break;
            case 'token': {
              const found = ctx.lookupToken(value, value.value);
              if (found.token === Token.Instance || found.token === Token.Class) {
                args[i] = opcode === Opcode.LOFSA || opcode === Opcode.LOFSS ? ctx.tempToken('instance', value.value) : found.index;
              } else if (found.token === Token.ScriptString) {
                const decl = ctx.unit.strings.find((s) => s.name === value.value);
                args[i] = ctx.tempToken('string', decl.stringValue ?? '');
              } else if (found.token === Token.ClassProperty) {
                if (isPropertyOpcode(opcode)) args[0] = found.index;
                else ctx.reportError(value, `Invalid opcode to use with property '${value.value}'.`);
              } else if (isVariableToken(found.token)) {
                let variableType = tokenToVO[found.token];
                let opcodeType = opcode & VO_TYPEMASK;
                if (opcode === Opcode.REST) opcodeType = VO_PARAM;
                if (ctx.scriptNumber === 0) {
                  // In script 0 locals and globals are the same thing.
                  if (opcodeType === VO_GLOBAL) opcodeType = VO_LOCAL;
                  if (variableType === VO_GLOBAL) variableType = VO_LOCAL;
                }
                if (opcodeType !== variableType) {
                  ctx.reportError(value, `Opcode is '${voTypeNames[opcode & VO_TYPEMASK]}', but variable is '${voTypeNames[variableType]}'.`);
                }
                args[0] = found.index;
              } else if (found.token === Token.Unknown) {
                ctx.reportError(value, `Unknown token '${value.value}'.`);
              } else {
                ctx.reportError(node, `'${value.value}' cannot be used as an operand here.`);
              }
              break;
            }
            default: break;
          }
        }
        code.inst(lineNumber, opcode, args[0], args[1], args[2]);
        break;
      }
    }
  }
  if (node.label) ctx.trackAsmLabelLocation(node.label);
  return result(0, DataType.Any);
}

// --- dispatch ----------------------------------------------------------------------------------------------------------------

/** Generates the code of one statement / expression. @returns {{ bytes: number, type: number }} */
export function gen(ctx, node) {
  switch (node.type) {
    case 'PropertyValue': return genValue(ctx, node);
    case 'SendCall': return genSendCall(ctx, node);
    case 'SendParam': return genSendParam(ctx, node);
    case 'ProcedureCall': return genProcedureCall(ctx, node);
    case 'Assignment': return genAssignment(ctx, node);
    case 'BinaryOp': return genBinaryOp(ctx, node);
    case 'NaryOp': return genNaryOp(ctx, node);
    case 'UnaryOp': return genUnaryOp(ctx, node);
    case 'If': return genIf(ctx, node);
    case 'Switch': return genSwitch(ctx, node);
    case 'While': return genWhile(ctx, node);
    case 'DoLoop': return genDoLoop(ctx, node);
    case 'For': return genFor(ctx, node);
    case 'Break': return genBreak(ctx, node);
    case 'Continue': return genContinue(ctx, node);
    case 'Return': return genReturn(ctx, node);
    case 'Rest': return genRest(ctx, node);
    case 'CodeBlock': {
      // The value (and stack use) of a block is that of its last statement.
      const r = genAll(ctx, node.statements);
      return result(r.last, r.type);
    }
    case 'AsmBlock':
      for (const statement of node.statements) gen(ctx, statement);
      return result(0, DataType.Any);
    case 'Asm': return genAsm(ctx, node);
    case 'Comment': return result(0);
    default:
      ctx.reportError(node, `Internal compiler error: cannot compile a ${node.type} here.`);
      return result(0);
  }
}

// --- functions ------------------------------------------------------------------------------------------------------------------

function functionVariables(fn) {
  return (name) => {
    if (name === 'paramTotal') return { token: Token.Parameter, index: 0, type: DataType.Int };
    let index = 0;
    for (const temp of fn.temps) {
      if (temp.name === name) return { token: Token.TempVariable, index, type: DataType.Any };
      index += sizeOf(temp);
    }
    index = 0;
    for (const param of fn.params) {
      index++; // parameter 0 is the argument count
      if (param.name === name) return { token: Token.Parameter, index, type: DataType.Any };
    }
    if (name === REST_LAST_PARAM) return { token: Token.Parameter, index: fn.params.length + 1, type: DataType.Any };
    return null;
  };
}

/** Looks up the script's own variables (and SCI Studio string declarations). */
export function scriptVariables(unit) {
  return (name) => {
    let index = 0;
    for (const decl of unit.variables) {
      if (decl.name === name) return { token: Token.ScriptVariable, index, type: DataType.Any };
      index += sizeOf(decl);
    }
    if (unit.strings.some((s) => s.name === name)) return { token: Token.ScriptString, index: 0xffff, type: DataType.String };
    return null;
  };
}

/** @returns {import('./scii.js').Instruction} the first instruction of the function */
function genFunctionBody(ctx, fn) {
  const code = ctx.code;
  const lineNumber = line(fn);
  const first = code.isEmpty();
  const before = code.curPosDangerous();
  ctx.withVariables(functionVariables(fn), () => {
    let words = 0;
    for (const temp of fn.temps) words += sizeOf(temp);
    if (words > 0) code.inst(lineNumber, Opcode.LINK, words);
    ctx.withMeaning(true, () => {
      // SCI Studio allows (var x = 5).
      let index = 0;
      for (const temp of fn.temps) {
        if (temp.initializers.length > sizeOf(temp)) {
          ctx.reportError(temp, `Too many initializers (${temp.initializers.length}) for variable '${temp.name}'[${sizeOf(temp)}].`);
        }
        let slot = index;
        for (const init of temp.initializers) {
          ctx.withOutput(OC.Accumulator, () => gen(ctx, init));
          variableOperand(ctx, slot, VO_STORE | VO_ACC | VO_TEMP, lineNumber);
          slot++;
        }
        index += sizeOf(temp);
      }
    });
    genAll(ctx, fn.body);
    // End with a return unless the code already does (a pending branch needs something to land on).
    const wroteNothing = before === code.curPosDangerous();
    if (wroteNothing || code.curPos().opcode !== Opcode.RET || code.danglingBranches().dangling) {
      code.inst(lineNumber, Opcode.RET);
    }
  });
  return first ? code.beginning : before.next;
}

export function genProcedure(ctx, proc) {
  ctx.withConditional(false, () => ctx.withMeaning(false, () => {
    ctx.setClassContext(proc.ownerClass || null);
    try {
      const start = genFunctionBody(ctx, proc);
      if (proc.public) ctx.exports.push(start);
      ctx.trackLocalProc(proc.name, start);
    } finally {
      ctx.setClassContext(null);
    }
  }));
}

export function genClassMethods(ctx, classNode) {
  ctx.setClassContext(classNode);
  try {
    for (const method of classNode.methods) {
      ctx.withConditional(false, () => ctx.withMeaning(false, () => {
        const start = genFunctionBody(ctx, method);
        ctx.trackMethod(`${classNode.name}::${method.name}`, start);
      }));
    }
  } finally {
    ctx.setClassContext(null);
  }
}

export { sizeOf, line };
