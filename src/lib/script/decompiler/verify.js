// Checks of the decompiler's output against the instructions it was made from. (Not part of SCICompanion.)
//
// The control flow and consumption analyses move, steal and clone pieces of the instruction tree. Two things
// can go wrong without any error being raised: an instruction is left out, or one is duplicated. Both are
// harmless for instructions that merely produce a value, but not for the ones that do something.
//
//   verifyFunctionBody   the decompiler's own safety net: every reachable instruction with an effect (calls,
//                        sends, stores, increments, returns, conditional branches) must have ended up in the
//                        syntax tree, and those that change state exactly once. A function that fails is
//                        disassembled instead.
//   collect*Facts /      an independent comparison for tests: what a function's instructions refer to
//   compareFacts         (selectors sent, procedures called, variables read and written, constants ...) against
//                        what its syntax tree refers to.

import {
  Opcode, getInstructionConsumption, isVariableOpcode, VO_OPMASK, VO_LOAD, VO_STORE,
} from '../opcodes.js';
import { getVariableReference } from './instructions.js';
import { getLocalProcedureName } from './lookups.js';

const hex4 = (n) => (n & 0xffff).toString(16).padStart(4, '0');

const isCallOrSend = (opcode) => opcode === Opcode.SEND || opcode === Opcode.SELF || opcode === Opcode.SUPER
  || opcode === Opcode.CALL || opcode === Opcode.CALLB || opcode === Opcode.CALLE || opcode === Opcode.CALLK;

/** Does executing the instruction change anything other than the accumulator and the stack? */
function changesState(opcode) {
  if (isCallOrSend(opcode)) return true;
  switch (opcode) {
    case Opcode.ATOP: case Opcode.STOP: case Opcode.IPTOA: case Opcode.DPTOA: case Opcode.IPTOS: case Opcode.DPTOS:
      return true;
    default:
      return isVariableOpcode(opcode) && (opcode & VO_OPMASK) !== VO_LOAD;
  }
}

/** Indices of the instructions that can actually be reached from the start of the function. */
function reachableInstructions(code) {
  const reachable = new Uint8Array(code.length);
  const stack = [1];
  while (stack.length) {
    let i = stack.pop();
    while (i < code.length && !reachable[i]) {
      reachable[i] = 1;
      const inst = code[i];
      const opcode = inst.origOpcode;
      if (opcode === Opcode.RET) break;
      if (opcode === Opcode.JMP) { i = inst.origBranch; continue; }
      if (opcode === Opcode.BT || opcode === Opcode.BNT) stack.push(inst.origBranch);
      i++;
    }
  }
  return reachable;
}

/**
 * @param {import('./instructions.js').DInstruction[]} code the function's instructions (dummy first)
 * @param {Map<number, number>} emitted instruction index -> how often the syntax builder turned it into syntax
 * @param {Set<number>} accounted indices of instructions that are represented by structure instead (the
 *   branches of switch cases)
 * @returns {string|null} a description of the first problem, or null when all is well
 */
export function verifyFunctionBody(code, emitted, accounted) {
  const reachable = reachableInstructions(code);
  for (let i = 1; i < code.length; i++) {
    const inst = code[i];
    const opcode = inst.origOpcode;
    const count = emitted.get(i) ?? 0;
    const stateful = changesState(opcode);
    if (stateful && count > 1) {
      return `Verification: the instruction at ${hex4(inst.offset)} would be executed ${count} times`;
    }
    if (!reachable[i] || count > 0 || accounted.has(i)) continue;
    if (stateful || opcode === Opcode.RET || opcode === Opcode.BT || opcode === Opcode.BNT || opcode === Opcode.REST) {
      return `Verification: the instruction at ${hex4(inst.offset)} was lost`;
    }
  }
  return null;
}

// ---- facts ---------------------------------------------------------------------------------------------

function newFacts() {
  return {
    selectors: new Set(),
    calls: new Set(),
    reads: new Set(),
    writes: new Set(),
    constants: new Set(),
    strings: new Set(),
    rests: 0,
    /** set when the pushes of some send could not be told apart (selectors, counts, values) */
    uncertain: false,
  };
}

/**
 * What a function's instructions refer to, by a straight walk over them with an abstract stack (to tell the
 * numbers pushed as selectors and parameter counts from those pushed as values).
 * @param {import('./instructions.js').DInstruction[]} code the function's instructions (dummy first), as decoded
 * @param {import('./lookups.js').DecompileLookups} lookups with the function's object as property context
 */
export function collectInstructionFacts(code, lookups) {
  const facts = newFacts();
  const stack = [];
  let acc = { kind: 'other' };
  const values = []; // every constant entry; those that end up with a role aren't values
  const constant = (value) => { const e = { kind: 'const', value: value & 0xffff, role: null }; values.push(e); return e; };
  const pop = (n) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      const e = stack.pop();
      if (!e) { facts.uncertain = true; out.unshift({ kind: 'other' }); } else out.unshift(e);
    }
    return out;
  };
  for (let i = 1; i < code.length; i++) {
    const inst = code[i].origOpcode === code[i].opcode ? code[i] : { ...code[i], opcode: code[i].origOpcode };
    const opcode = inst.opcode;
    const cons = getInstructionConsumption(inst);
    let pushed = null;
    let newAcc = null;
    switch (opcode) {
      case Opcode.SEND:
      case Opcode.SELF:
      case Opcode.SUPER: {
        const entries = pop(cons.stackConsume);
        if (opcode === Opcode.SELF) facts.reads.add('self');
        let k = 0;
        while (k < entries.length) {
          const selector = entries[k++];
          if (selector.kind === 'const') {
            selector.role = 'selector';
            facts.selectors.add(lookups.selectorName(selector.value));
          } else if (selector.kind === 'var') {
            facts.selectors.add(selector.name);
          } else {
            facts.uncertain = true;
            break;
          }
          const count = entries[k++];
          if (!count || count.kind !== 'const') { facts.uncertain = true; break; }
          count.role = 'count';
          k += count.value;
        }
        break;
      }
      case Opcode.CALLK:
      case Opcode.CALLB:
      case Opcode.CALLE:
      case Opcode.CALL: {
        const entries = pop(cons.stackConsume);
        if (entries[0] && entries[0].kind === 'const') entries[0].role = 'count';
        else facts.uncertain = true;
        if (opcode === Opcode.CALLK) facts.calls.add(lookups.kernelName(inst.operands[0]));
        else if (opcode === Opcode.CALLB) facts.calls.add(lookups.possiblyMissingPublicProcedureName(0, inst.operands[0]));
        else if (opcode === Opcode.CALLE) facts.calls.add(lookups.possiblyMissingPublicProcedureName(inst.operands[0], inst.operands[1]));
        else facts.calls.add(getLocalProcedureName(inst.target));
        break;
      }
      case Opcode.LDI: newAcc = constant(inst.operands[0]); break;
      case Opcode.PUSHI: pushed = constant(inst.operands[0]); break;
      case Opcode.PUSH0: pushed = constant(0); break;
      case Opcode.PUSH1: pushed = constant(1); break;
      case Opcode.PUSH2: pushed = constant(2); break;
      case Opcode.PUSH: pushed = acc; break;
      case Opcode.DUP: {
        // (A copy, so that one of the two can be a count and the other a value.)
        const top = stack[stack.length - 1];
        if (top && top.kind === 'const') pushed = constant(top.value);
        else pushed = top ? { ...top } : { kind: 'other' };
        break;
      }
      case Opcode.REST: facts.rests++; break;
      case Opcode.CLASS: {
        const name = lookups.className(inst.operands[0]);
        if (name) facts.reads.add(name);
        break;
      }
      case Opcode.SELFID:
      case Opcode.PUSHSELF: facts.reads.add('self'); break;
      case Opcode.LOFSA:
      case Opcode.LOFSS: {
        const thing = lookups.lookupScriptThing(inst.target);
        if (thing && thing.type === 'object') facts.reads.add(thing.name);
        else if (thing) facts.strings.add(`${thing.type}:${thing.name}`);
        break;
      }
      case Opcode.PTOA: case Opcode.PTOS: facts.reads.add(lookups.propertyName(inst.operands[0])); break;
      case Opcode.ATOP: case Opcode.STOP: facts.writes.add(lookups.propertyName(inst.operands[0])); break;
      case Opcode.IPTOA: case Opcode.DPTOA: case Opcode.IPTOS: case Opcode.DPTOS:
        facts.writes.add(lookups.propertyName(inst.operands[0]));
        break;
      case Opcode.LEA: {
        const { scope, index } = getVariableReference(inst);
        facts.reads.add(lookups.variableName(scope, index));
        break;
      }
      default:
        if (isVariableOpcode(opcode)) {
          const { scope, index } = getVariableReference(inst);
          const name = lookups.variableName(scope, index);
          const operation = opcode & VO_OPMASK;
          if (operation === VO_LOAD) {
            facts.reads.add(name);
            if (cons.stackGenerate) pushed = { kind: 'var', name };
          } else {
            facts.writes.add(name);
          }
          if (operation === VO_STORE && cons.stackConsume === 0 && !cons.stackGenerate) newAcc = acc; // keeps the value
        }
        break;
    }
    if (!isCallOrSend(opcode) && cons.stackConsume) pop(cons.stackConsume);
    if (cons.stackGenerate) stack.push(pushed ?? { kind: 'other' });
    if (cons.accGenerate) acc = newAcc ?? { kind: 'other' };
  }
  for (const e of values) if (!e.role) facts.constants.add(e.value);
  return facts;
}

/**
 * What a function's syntax tree refers to. Meant for the tree as the syntax builder produced it (before
 * variables are renamed and numbers are replaced by defines and selectors).
 * @param {Object[]} body the function's statements
 */
export function collectSyntaxFacts(body) {
  const facts = newFacts();
  const visit = (node, role) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const n of node) visit(n, role); return; }
    switch (node.type) {
      case 'PropertyValue':
        if (node.kind === 'number') facts.constants.add(node.value & 0xffff);
        else if (node.kind === 'string' || node.kind === 'said') facts.strings.add(`${node.kind}:${node.value}`);
        else if (node.kind === 'token' || node.kind === 'pointer') (role === 'write' ? facts.writes : facts.reads).add(node.value);
        visit(node.indexer);
        break;
      case 'LValue':
        facts.writes.add(node.name);
        visit(node.indexer);
        break;
      case 'Assignment':
        visit(node.target);
        visit(node.value);
        break;
      case 'UnaryOp':
        visit(node.operand, node.operator === '++' || node.operator === '--' ? 'write' : undefined);
        break;
      case 'BinaryOp': visit(node.left); visit(node.right); break;
      case 'NaryOp': visit(node.operands); break;
      case 'SendCall':
        if (node.name && node.name !== 'super') facts.reads.add(node.name);
        visit(node.target);
        for (const param of node.params) {
          facts.selectors.add(param.selector);
          visit(param.args);
        }
        break;
      case 'ProcedureCall':
        facts.calls.add(node.name);
        visit(node.args);
        break;
      case 'Rest': facts.rests++; break;
      case 'Return': visit(node.value); break;
      case 'If': visit(node.condition); visit(node.thenBody); visit(node.elseBody); break;
      case 'Switch': visit(node.value); visit(node.cases); break;
      case 'Case': visit(node.value); visit(node.body); break;
      case 'While': case 'DoLoop': visit(node.condition); visit(node.body); break;
      case 'CodeBlock': visit(node.statements); break;
      default: break;
    }
  };
  visit(body);
  return facts;
}

/**
 * Compares the facts of a function's instructions with those of its syntax tree.
 * @returns {string[]} descriptions of the differences (empty when they agree)
 */
export function compareFacts(instructionFacts, syntaxFacts) {
  const problems = [];
  const missing = (label, from, to, allowed = () => false) => {
    const list = [...from].filter((x) => !to.has(x) && !allowed(x));
    if (list.length) problems.push(`${label}: ${list.join(', ')}`);
  };
  const a = instructionFacts;
  const b = syntaxFacts;
  missing('selectors only in the code', a.selectors, b.selectors);
  missing('selectors only in the source', b.selectors, a.selectors);
  missing('calls only in the code', a.calls, b.calls);
  missing('calls only in the source', b.calls, a.calls);
  missing('writes only in the code', a.writes, b.writes);
  missing('writes only in the source', b.writes, a.writes);
  // (A variable can be used as a selector.)
  missing('reads only in the code', a.reads, b.reads, (name) => b.selectors.has(name));
  // (A value that is stored and then used again is read back from the variable in the source.)
  missing('reads only in the source', b.reads, a.reads, (name) => a.writes.has(name) || name === 'TRUE' || name === 'LOOKUP_ERROR');
  missing('strings only in the code', a.strings, b.strings);
  missing('strings only in the source', b.strings, a.strings);
  if (!a.uncertain) {
    // (0xbaad stands in for a branch that leaves the function.)
    missing('constants only in the code', a.constants, b.constants, (value) => value === 0xbaad);
    // (An if whose value is used gets an (else 0).)
    missing('constants only in the source', b.constants, a.constants, (value) => value === 0);
  }
  if ((a.rests > 0) !== (b.rests > 0)) problems.push(`&rest: ${a.rests} in the code, ${b.rests} in the source`);
  return problems;
}
