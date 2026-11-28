// The fallback for functions whose control flow can't be structured: an (asm ...) block with one statement
// per instruction. Port of SCICompanion's Compile/DecompilerFallback.cpp.
//
// Differences from the original:
//   * The instructions are listed as they were decoded. (The original lists them after the control flow
//     analysis has rewritten some branches for its own purposes, which changes what the code does.)
//   * Every selector of a send is named, not only the first. (The original's loop for this never advances.)
//   * push0 / push1 / push2 stay what they are unless they push a selector (the original writes "pushi 0" ...
//     for all of them), so that the block assembles to the same bytes where it can.

import {
  Opcode, opcodeToName, getInstructionConsumption, isVariableOpcode, isOpcodeName,
} from '../opcodes.js';
import { getVariableReference, isVOIndexed } from './instructions.js';
import { getLocalProcedureName } from './lookups.js';
import { INVALID_LOOKUP } from './ast-builder.js';

function labelName(offset) { return `code_${(offset & 0xffff).toString(16).padStart(4, '0')}`; }

const token = (name) => ({ type: 'PropertyValue', kind: 'token', value: name });
const number = (value) => ({ type: 'PropertyValue', kind: 'number', value: value & 0xffff });

// A property called like an instruction (the SCI1.1 Slider class has an "sTop") would be read as that instruction,
// and a property index that the class doesn't have has no name at all.
function isUsablePropertyName(name) { return !isOpcodeName(name) && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) && !name.startsWith('--'); }

function isSendOpcode(opcode) { return opcode === Opcode.SEND || opcode === Opcode.SELF || opcode === Opcode.SUPER; }

// Sends are tracked (walking backwards) so that the numbers pushed as selectors can be shown as #selector.
// Going through branches may upset this, but it is only nice to have.
class CallFrameManager {
  constructor(lookups) {
    this.lookups = lookups;
    this.frames = [];
    /** value of a push0 / push1 / push2 -> its asm statement */
    this.shortPushes = new Map();
  }

  push(inst) {
    const count = getInstructionConsumption(inst).stackConsume;
    if (count > 0) this.frames.push({ opcode: inst.opcode, count, abandoned: false, values: [] });
  }

  maybeReportValue(inst, value, isBranch) {
    const top = this.frames[this.frames.length - 1];
    if (!top) return;
    if (getInstructionConsumption(inst).stackGenerate) {
      top.values.push(value);
      top.count--;
      if (top.count === 0) {
        if (isSendOpcode(top.opcode) && !top.abandoned) this.assignSelectors(top);
        this.frames.pop();
      }
    } else if (isBranch) {
      top.abandoned = true; // branching messes us up
    }
  }

  assignSelectors(frame) {
    // The values were collected backwards: the last one is the first selector.
    let i = frame.values.length - 1;
    while (i >= 0) {
      const selector = frame.values[i--];
      if (!selector || selector.kind !== 'number') return; // can't tell
      const count = i >= 0 ? frame.values[i--] : null;
      if (!count || count.kind !== 'number') return;
      const name = this.lookups.realSelectorName(selector.value);
      if (name) {
        selector.kind = 'selector';
        selector.value = name;
        delete selector.negative;
        // push0 / push1 / push2 have no operand to show the name in: such a push becomes a pushi.
        const statement = this.shortPushes.get(selector);
        if (statement) {
          statement.name = 'pushi';
          statement.args = [selector];
        }
      }
      i -= count.value;
    }
  }
}

/**
 * @param {import('./instructions.js').DInstruction[]} code the function's instructions (dummy first)
 * @param {import('./lookups.js').DecompileLookups} lookups
 * @returns {Object} an AsmBlock node
 */
export function disassembleFallback(code, lookups) {
  const callFrames = new CallFrameManager(lookups);
  // Labels are named after their offset. Asm labels are script-wide, and two functions can contain the same
  // code (a function with a branch past its end is decoded up to that point), so a name that was already used
  // by another function of the script gets a suffix.
  const labels = new Map();
  for (let i = 1; i < code.length; i++) {
    if (code[i].origBranch < 0) continue;
    const offset = code[code[i].origBranch].offset;
    if (labels.has(offset)) continue;
    let name = labelName(offset);
    for (let n = 2; lookups.asmLabels.has(name); n++) name = `${labelName(offset)}_${n}`;
    labels.set(offset, name);
  }
  for (const name of labels.values()) lookups.asmLabels.add(name);
  const statements = [];
  // Backwards, as that is how the sends are tracked.
  for (let cur = code.length - 1; cur >= 1; cur--) {
    const stored = code[cur];
    let opcode = stored.origOpcode;
    if (opcode === Opcode.LINK) continue; // (the compiler generates it from the &tmp declarations)
    const inst = stored.opcode === opcode ? stored : { ...stored, opcode };
    const args = [];
    let value = null;
    const addNumber = (n) => { value = number(n); args.push(value); };
    switch (opcode) {
      case Opcode.BT:
      case Opcode.BNT:
      case Opcode.JMP:
        args.push(token(labels.get(code[stored.origBranch].offset)));
        break;
      case Opcode.LDI:
      case Opcode.PUSHI:
      case Opcode.LineNumber:
        addNumber(inst.operands[0]);
        if (opcode !== Opcode.LineNumber && value.value >= 32768) value.negative = true;
        break;
      // (SCICompanion turns all of these into "pushi 0" etc. so that it can show a selector name. Here only
      // the ones that turn out to push a selector are, so that the rest assembles to the original bytes.)
      case Opcode.PUSH0: value = number(0); break;
      case Opcode.PUSH1: value = number(1); break;
      case Opcode.PUSH2: value = number(2); break;
      case Opcode.CALLK:
        args.push(token(lookups.kernelName(inst.operands[0])));
        addNumber(inst.operands[1]);
        value = null;
        callFrames.push(inst);
        break;
      case Opcode.CALL:
        args.push(token(getLocalProcedureName(inst.target)));
        addNumber(inst.operands[1]);
        value = null;
        callFrames.push(inst);
        lookups.trackProcedureCall(inst.target);
        break;
      case Opcode.CALLB:
        args.push(token(lookups.possiblyMissingPublicProcedureName(0, inst.operands[0])));
        addNumber(inst.operands[1]);
        value = null;
        callFrames.push(inst);
        break;
      case Opcode.CALLE:
        args.push(token(lookups.possiblyMissingPublicProcedureName(inst.operands[0], inst.operands[1])));
        addNumber(inst.operands[2]);
        value = null;
        callFrames.push(inst);
        break;
      case Opcode.SEND:
      case Opcode.SELF:
        addNumber(inst.operands[0]);
        value = null;
        callFrames.push(inst);
        break;
      case Opcode.SUPER: {
        const className = lookups.className(inst.operands[0]);
        if (className) args.push(token(className));
        else args.push(number(inst.operands[0]));
        addNumber(inst.operands[1]);
        value = null;
        callFrames.push(inst);
        break;
      }
      case Opcode.CLASS: {
        // (Unused code may refer to a class that is no longer in the game: then just the class number.)
        const className = lookups.className(inst.operands[0]);
        if (className) args.push(token(className));
        else args.push(number(inst.operands[0]));
        break;
      }
      case Opcode.REST:
        args.push(token(`param${inst.operands[0]}`));
        break;
      case Opcode.LEA: {
        const { scope, index } = getVariableReference(inst);
        args.push({ type: 'PropertyValue', kind: 'pointer', value: lookups.variableName(scope, index) });
        lookups.trackVariableUsage(scope, index, true); // consider it indexed
        break;
      }
      case Opcode.PTOS: case Opcode.PTOA: case Opcode.STOP: case Opcode.ATOP:
      case Opcode.IPTOA: case Opcode.DPTOA: case Opcode.IPTOS: case Opcode.DPTOS:
        if (lookups.hasPropertyContext() && isUsablePropertyName(lookups.propertyName(inst.operands[0]))) {
          args.push(token(lookups.propertyName(inst.operands[0])));
        } else if (lookups.hasPropertyContext()) {
          // The property's name can't be written in an asm statement: its offset then.
          args.push(number(inst.operands[0]));
        } else {
          // No object to say which property this is.
          args.push(number(inst.operands[0]));
          lookups.warnings.push(`Can't determine property name for index ${inst.operands[0]} at $${inst.offset.toString(16).padStart(4, '0')}`);
        }
        break;
      case Opcode.LOFSA:
      case Opcode.LOFSS: {
        const thing = lookups.lookupScriptThing(inst.target);
        if (!thing || (thing.type === 'object' && !thing.name)) args.push(token(INVALID_LOOKUP));
        else args.push({ type: 'PropertyValue', kind: thing.type === 'object' ? 'token' : thing.type, value: thing.name });
        break;
      }
      case Opcode.Filename:
        args.push({ type: 'PropertyValue', kind: 'string', value: inst.text ?? 'filename' });
        break;
      default:
        if (isVariableOpcode(opcode)) {
          const { scope, index } = getVariableReference(inst);
          args.push(token(lookups.variableName(scope, index)));
          lookups.trackVariableUsage(scope, index, isVOIndexed(opcode));
        }
        break;
    }
    const isBranch = opcode === Opcode.BT || opcode === Opcode.BNT || opcode === Opcode.JMP;
    const statement = {
      type: 'Asm',
      label: labels.get(stored.offset) ?? '',
      name: opcodeToName(opcode, inst.operands[0]),
      args,
    };
    if (value && args.length === 0) callFrames.shortPushes.set(value, statement);
    callFrames.maybeReportValue(inst, value, isBranch);
    statements.push(statement);
  }
  statements.reverse();
  return { type: 'AsmBlock', statements };
}
