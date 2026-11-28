// Turns the byte code of one function into the instruction list the decompiler works on.
// Port of _ConvertToInstructions and the small code scans of SCICompanion's Compile/DecompilerCore.cpp.
//
// SCICompanion keeps a std::list<scii> with a dummy "INDETERMINATE" instruction in front so that iterators
// can point before the first real instruction. Here the list is an array: `code[0]` is that dummy, a
// "code position" is an index, and `code.length` plays the role of end().

import {
  Opcode, OperandType, decodeInstruction, getOperandTypes, isVariableOpcode, VO_OPMASK, VO_STORE, VO_STACK,
  VO_ACC_AS_INDEX_MOD, VO_INC_AND_LOAD, VO_DEC_AND_LOAD,
} from '../opcodes.js';

export const VarScope = Object.freeze({ Global: 0, Local: 1, Temp: 2, Param: 3 });

export function isVOIndexed(opcode) { return (opcode & VO_ACC_AS_INDEX_MOD) !== 0; }
export function isVOPureStack(opcode) { return (opcode & VO_STACK) !== 0; }
/** A stack operation if it says so, or if the accumulator is used as an index. */
export function isVOStack(opcode) { return isVOPureStack(opcode) || isVOIndexed(opcode); }
export function isVOStoreOperation(opcode) { return (opcode & VO_OPMASK) === VO_STORE; }
export function isVOIncremented(opcode) { return (opcode & VO_OPMASK) === VO_INC_AND_LOAD; }
export function isVODecremented(opcode) { return (opcode & VO_OPMASK) === VO_DEC_AND_LOAD; }

export function isBranch(inst) {
  return inst.opcode === Opcode.BNT || inst.opcode === Opcode.BT || inst.opcode === Opcode.JMP;
}
export function isConditionalBranch(inst) { return inst.opcode === Opcode.BNT || inst.opcode === Opcode.BT; }

/**
 * @typedef {Object} DInstruction  one instruction, mutable (control flow analysis rewrites some branches)
 * @property {number} opcode       Opcode value (may be changed by the control flow analysis)
 * @property {number[]} operands   three uint16 values (unused ones 0), byte-sized signed ones sign-extended
 * @property {number} offset       offset in the script resource (0xffff for the dummy first instruction)
 * @property {number} size         size in bytes
 * @property {number} branch       index (into the code array) of the branch target of bt/bnt/jmp, else -1
 * @property {number} target       for call: the callee's script offset; for lofsa/lofss: the offset referred to
 * @property {number} origOpcode   the opcode as decoded (for the asm fallback)
 * @property {number} origBranch   the branch target as decoded
 * @property {string} [text]       file name of an SCI2 _file_ instruction
 */

function makeInstruction(opcode, operands, offset, size) {
  return {
    opcode, operands, offset, size, branch: -1, target: -1, origOpcode: opcode, origBranch: -1,
  };
}

/** The dummy instruction SCICompanion inserts in front of the code. */
export function makeDummyInstruction() { return makeInstruction(Opcode.INDETERMINATE, [0xffff, 0xffff, 0xffff], 0xffff, 0); }

/**
 * Decodes the function at `begin`. Decoding stops at the first `ret` that no earlier branch jumps beyond.
 * @param {Uint8Array} bytes the script resource
 * @param {Object} version
 * @param {number} begin offset of the first instruction
 * @param {number} end exclusive bound for decoding
 * @param {boolean} abortOnError give up (return null) on a branch out of bounds instead of patching it
 * @param {string[]} warnings
 * @returns {{code: DInstruction[], end: number}|null} `code` WITHOUT the dummy; `end` just past the last
 *   decoded instruction. null when the code can't be made sense of.
 */
export function convertToInstructions(bytes, version, begin, end, abortOnError, warnings) {
  const limit = Math.min(end, bytes.length);
  const view = limit === bytes.length ? bytes : bytes.subarray(0, limit);
  const codeLength = (limit - begin) & 0xffff;
  const code = [];
  const posToIndex = new Map();
  const fixups = [];
  let maxTarget = -1;
  let pos = begin;
  while (pos < limit) {
    let raw;
    try {
      raw = decodeInstruction(view, pos, version);
    } catch {
      break; // ran off the end of the data
    }
    const rel = pos - begin;
    const operands = [raw.operands[0] ?? 0, raw.operands[1] ?? 0, raw.operands[2] ?? 0];
    let inst;
    if (raw.opcode === Opcode.BNT || raw.opcode === Opcode.BT || raw.opcode === Opcode.JMP) {
      const target = (rel + raw.length + operands[0]) & 0xffff;
      if (target > codeLength) {
        if (abortOnError) return null;
        // Goes out of bounds (some code is corrupt, like SmoothLooper in script 968 of Hero's Quest). We can't
        // tell where it was meant to go, so replace it with a load of the same size.
        inst = makeInstruction(Opcode.LDI, [0xbaad, 0, 0], pos, raw.length);
        inst.patched = true;
        warnings?.push(`Bad branch at 0x${pos.toString(16).padStart(4, '0')}, replaced with -17747.`);
      } else {
        inst = makeInstruction(raw.opcode, operands, pos, raw.length);
        fixups.push({ inst, target });
        if (target > maxTarget) maxTarget = target;
      }
    } else {
      inst = makeInstruction(raw.opcode, operands, pos, raw.length);
      if (raw.target !== undefined) inst.target = raw.target;
      if (raw.text !== undefined) inst.text = raw.text;
    }
    inst.byteForm = raw.byteForm;
    posToIndex.set(rel, code.length);
    code.push(inst);
    if (raw.opcode === Opcode.RET && maxTarget <= rel) {
      pos += raw.length;
      break; // the end of the function
    }
    pos += raw.length;
  }
  for (const { inst, target } of fixups) {
    const index = posToIndex.get(target);
    if (index === undefined) {
      warnings?.push('Invalid branch target.');
      return null;
    }
    inst.branch = index;
    inst.origBranch = index;
  }
  if (code.length === 0) return null;
  // Function code is word aligned, so there may be a bogus instruction after the final ret (often bnot = 0).
  // (Not when it is a ret too: functions sometimes end with two rets that are both jump targets.)
  if (code.length > 1) {
    const last = code[code.length - 1];
    const beforeLast = code[code.length - 2];
    if (beforeLast.opcode === Opcode.RET && last.opcode !== Opcode.RET) code.pop();
  }
  return { code, end: pos };
}

/** Adds the dummy first instruction and shifts the branch indices accordingly. */
export function withDummy(code) {
  for (const inst of code) {
    if (inst.branch >= 0) { inst.branch++; inst.origBranch++; }
  }
  return [makeDummyInstruction(), ...code];
}

/** Offset of the instruction at `index`; for the end position, the offset just past the last instruction. */
export function offsetAt(code, index) {
  if (index < code.length) return code[index].offset;
  const last = code[code.length - 1];
  return (last.offset + last.size) & 0xffff;
}

/** For a variable opcode or lea: which kind of variable and which index. */
export function getVariableReference(inst) {
  if (inst.opcode === Opcode.LEA) {
    return { scope: (inst.operands[0] >> 1) & 3, index: inst.operands[1] };
  }
  return { scope: inst.opcode & 3, index: inst.operands[0] };
}

export function isVariableUse(version, inst, scope) {
  if (getOperandTypes(version, inst.opcode)[0] === OperandType.VAR) {
    return (inst.opcode & 3) === scope ? inst.operands[0] : -1;
  }
  if (inst.opcode === Opcode.LEA) {
    return ((inst.operands[0] >> 1) & 3) === scope ? inst.operands[1] : -1;
  }
  return -1;
}

/** Number of parameters a function uses (the highest parameter index referenced, &rest included). */
export function figureOutParameterCount(version, code) {
  let biggest = 0;
  for (const inst of code) {
    const index = isVariableUse(version, inst, VarScope.Param);
    if (index >= 0) biggest = Math.max(biggest, index);
    else if (inst.opcode === Opcode.REST) biggest = Math.max(biggest, inst.operands[0]);
  }
  return biggest;
}

/** The operand of the function's link instruction (how many temp variable slots it has), or 0. */
export function getTempVariableRoom(code) {
  for (const inst of code) if (inst.opcode === Opcode.LINK) return inst.operands[0];
  return 0;
}

function immediatePush(inst) {
  switch (inst.opcode) {
    case Opcode.PUSHI: return inst.operands[0];
    case Opcode.PUSH0: return 0;
    case Opcode.PUSH1: return 1;
    case Opcode.PUSH2: return 2;
    default: return -1;
  }
}

// "pushi selector; push0; <load object>; send 4" (or "...; self 4") with a selector that is only ever a property.
function isPropertyRead(code, cur, isPropertySelectorOnly) {
  const inst = code[cur];
  let pushes = cur - 1;
  if (inst.opcode === Opcode.SEND) {
    if (inst.operands[0] !== 4 || cur < 4) return false;
    const load = code[cur - 1].opcode;
    const simpleLoad = load === Opcode.PTOA || load === Opcode.CLASS || load === Opcode.SELFID || load === Opcode.LOFSA
      || (isVariableOpcode(load) && !isVOStoreOperation(load) && !isVOPureStack(load) && !isVOIndexed(load));
    if (!simpleLoad) return false;
    pushes = cur - 2;
  } else if (inst.opcode !== Opcode.SELF || inst.operands[0] !== 4 || cur < 3) {
    return false;
  }
  if (immediatePush(code[pushes]) !== 0) return false;
  const selector = immediatePush(code[pushes - 1]);
  return selector >= 0 && isPropertySelectorOnly(selector);
}

/**
 * Looks at what precedes each ret: when it is an instruction with no effect other than loading the
 * accumulator, the function evidently returns a value.
 * @param {DInstruction[]} code including the dummy
 * @param {(selector: number) => boolean} [isPropertySelectorOnly] when given, reading a property of an object
 *   - (return (pEvent claimed?)) - counts too. (A "TODO" in SCICompanion, which writes that as
 *   (pEvent claimed?) (return).)
 */
export function determineIfFunctionReturnsValue(code, isPropertySelectorOnly = null) {
  let cur = code.length - 1;
  while (cur > 0) {
    if (code[cur].opcode === Opcode.RET) {
      cur--;
      const opcode = code[cur].opcode;
      if (isPropertySelectorOnly && isPropertyRead(code, cur, isPropertySelectorOnly)) return true;
      switch (opcode) {
        case Opcode.LDI: case Opcode.SELFID: case Opcode.BNOT: case Opcode.NOT: case Opcode.NEG:
        case Opcode.SUB: case Opcode.MUL: case Opcode.DIV: case Opcode.MOD: case Opcode.SHR:
        case Opcode.SHL: case Opcode.XOR: case Opcode.AND: case Opcode.OR: case Opcode.ADD:
        case Opcode.EQ: case Opcode.GT: case Opcode.LT: case Opcode.LE: case Opcode.NE:
        case Opcode.GE: case Opcode.UGT: case Opcode.UGE: case Opcode.ULT: case Opcode.ULE:
        case Opcode.PTOA: case Opcode.LOFSA:
          return true;
        default:
          if (isVariableOpcode(opcode) && !isVOStoreOperation(opcode) && !isVOPureStack(opcode)) return true;
          break;
      }
    } else {
      cur--;
    }
  }
  return false;
}
