// The compiler's instruction list: instructions are appended (or inserted) as code is generated,
// branches are resolved through "branch blocks", and at the end every instruction is sized (byte or
// word operands) and written out.
//
// Port of SCICompanion's Compile/scii.{h,cpp}. The sizing algorithm (optimistic byte-sized branches,
// redone until stable) is reproduced exactly, because it decides which form every instruction takes
// and therefore the bytes of the compiled script.

import { Opcode, OperandType, getOperandTypes, opcodeToRaw } from '../opcodes.js';

const T = OperandType;

/** Branch block kinds (BranchBlockIndex). Default and Success are the same block. */
export const BranchBlock = Object.freeze({
  Default: 0,
  Success: 0, // succeeded conditions
  Failure: 1, // failed conditions
  Or: 2,
  Break: 3,
  PostElse: 4, // the end of an if clause jumping over its else
  Continue: 5,
});

const UNDEFINED = 0;
const BYTE = 1;
const WORD = 2;

function isLabelOpcode(opcode) {
  return opcode === Opcode.BNT || opcode === Opcode.BT || opcode === Opcode.JMP || opcode === Opcode.CALL;
}

function instructionSize(version, opcode, opSize) {
  let size = 1;
  for (const type of getOperandTypes(version, opcode)) {
    switch (type) {
      case T.INT16: case T.UINT16: size += 2; break;
      case T.INT8: case T.UINT8: size += 1; break;
      default: size += opSize === WORD ? 2 : 1; break;
    }
  }
  return size;
}

/** One instruction; also a node of the doubly linked code list (a "code_pos"). */
export class Instruction {
  constructor(version, opcode, operands, lineNumber) {
    this.version = version;
    this.opcode = opcode;
    this.operands = [operands[0] ?? 0xffff, operands[1] ?? 0xffff, operands[2] ?? 0xffff];
    this.lineNumber = lineNumber;
    this.size = 0;
    this.opSize = UNDEFINED;
    this.forceWord = false;
    this.undetermined = false;
    this.forwardBranch = false;
    /** @type {Instruction|null} branch / call target */
    this.target = null;
    this.finalOffset = 0xffff;
    this.prev = null;
    this.next = null;
  }

  /** Replaces this instruction's contents (PushImmediateAt), keeping its place in the list. */
  become(opcode, operands, lineNumber) {
    this.opcode = opcode;
    this.operands = [operands[0] ?? 0xffff, operands[1] ?? 0xffff, operands[2] ?? 0xffff];
    this.lineNumber = lineNumber;
    this.size = 0;
    this.opSize = UNDEFINED;
    this.forceWord = false;
    this.undetermined = false;
  }

  setBranchTarget(target, forward) {
    this.target = target;
    this.forwardBranch = forward;
    this.undetermined = false;
  }

  resetSize() {
    this.size = 0;
    this.opSize = UNDEFINED;
  }

  /** Distance in bytes this label instruction has to cover (two's complement for backward jumps). */
  _distance(redo) {
    let from;
    let to;
    if (this.forwardBranch) {
      from = this.next;
      to = this.target;
    } else {
      // Jumping back from *after* this instruction.
      from = this.target;
      to = this.next;
    }
    let distance = 0;
    while (from !== to) {
      distance += from.calcSize(redo);
      from = from.next;
    }
    distance &= 0xffff;
    if (!this.forwardBranch) distance = (~distance + 1) & 0xffff;
    return distance;
  }

  /** @param {{count:number}} redo incremented when an optimistic guess turned out wrong */
  calcSize(redo) {
    if (this.opSize !== UNDEFINED) return this.size;
    if (this.isEnd) return 0;
    const version = this.version;
    const types = getOperandTypes(version, this.opcode);
    const isLabel = isLabelOpcode(this.opcode);
    let calculated = this.forceWord ? WORD : BYTE; // optimistic, unless we already know better
    if (isLabel) {
      // Measuring the distance can come back to this instruction: give it a size first.
      this.opSize = calculated;
      this.size = instructionSize(version, this.opcode, this.opSize);
    }
    if (calculated === BYTE) {
      let variable = false;
      let done = false;
      for (let i = 0; !done && i < types.length; i++) {
        switch (types[i]) {
          case T.VAR: case T.PVAR: case T.CLASS: case T.PROP: case T.STRING: case T.SAID:
          case T.KERNEL: case T.PUBPROC: case T.UINT:
            variable = true;
            if (this.operands[i] > 127) { calculated = WORD; done = true; }
            break;
          case T.INT: {
            variable = true;
            const signed = this.operands[i] > 0x7fff && !this.list.unsignedImmediates ? this.operands[i] - 0x10000 : this.operands[i];
            if (signed > 127 || signed < -128) { calculated = WORD; done = true; }
            break;
          }
          case T.OFFS:
            // Offsets are relocated, so they are always words.
            calculated = WORD;
            done = true;
            break;
          case T.LABEL: {
            variable = true;
            const distance = this._distance(redo);
            if (distance > 127 && distance <= 0xff80) {
              if (this.opSize === BYTE) {
                redo.count++;
                this.forceWord = true;
              }
              calculated = WORD;
              done = true;
            }
            break;
          }
          case T.INT16: case T.UINT16:
            calculated = WORD;
            break;
          default:
            break;
        }
      }
      // Instructions without a variable-size operand use the word form.
      if (!variable) calculated = WORD;
    }
    if (isLabel && this.opSize < calculated) {
      // The optimistic guess was wrong: next time round this has to be a word-sized instruction.
      this.forceWord = true;
      redo.count++;
    }
    this.size = instructionSize(version, this.opcode, calculated);
    this.opSize = calculated;
    return this.size;
  }

  setFinalBranchOperand() {
    if (isLabelOpcode(this.opcode)) this.operands[0] = this._distance({ count: 0 });
  }

  /**
   * @param {number[]} output byte array being built
   * @param {(token:number, offset:number) => void} wroteCodeSink called for lofsa / lofss operands
   */
  write(output, wroteCodeSink) {
    this.finalOffset = output.length;
    const byteForm = this.opSize === BYTE;
    output.push(opcodeToRaw(this.version, this.opcode, !byteForm));
    const types = getOperandTypes(this.version, this.opcode);
    for (let i = 0; i < types.length; i++) {
      let isByte;
      switch (types[i]) {
        case T.INT16: case T.UINT16: isByte = false; break;
        case T.INT8: case T.UINT8: isByte = true; break;
        default: isByte = byteForm; break;
      }
      const operand = this.operands[i] & 0xffff;
      if (types[i] === T.OFFS) wroteCodeSink(operand, output.length);
      if (isByte) output.push(operand & 0xff);
      else output.push(operand & 0xff, operand >> 8);
    }
  }
}

export class CodeList {
  constructor(version) {
    this.version = version;
    /** Sentinel: both "end" and "undetermined", and the node before the first instruction. */
    this.end = new Instruction(version, Opcode.INDETERMINATE ?? 47, [], 0);
    this.end.isEnd = true;
    this.end.prev = this.end;
    this.end.next = this.end;
    this.count = 0;
    this._insertionPoints = [];
    /** block index -> stack of frames (lists of instructions waiting for a target) */
    this._frames = new Map();
    /** block index -> instructions to point at the next instruction written */
    this._todos = new Map();
    /** target instruction -> instructions that branch to it (so they can be repointed on insertion) */
    this._targetToSources = new Map();
    this._continueFrames = [];
    /** Compatibility: size ldi / pushi operands as unsigned (so -1 takes a word), like old SCICompanion builds. */
    this.unsignedImmediates = false;
  }

  get undetermined() { return this.end; }
  get beginning() { return this.end.next; }
  isEmpty() { return this.count === 0; }

  /** The instruction most recently written (the one before the insertion point). May be the sentinel. */
  curPosDangerous() {
    if (this._insertionPoints.length === 0) return this.end.prev;
    return this._insertionPoints[this._insertionPoints.length - 1].prev;
  }

  curPos() { return this.curPosDangerous(); }

  pushInsertionPoint(pos) { this._insertionPoints.push(pos); }
  popInsertionPoint() { this._insertionPoints.pop(); }

  _frameList(index) {
    let frames = this._frames.get(index);
    if (!frames) this._frames.set(index, (frames = []));
    return frames;
  }

  _todoList(index) {
    let todos = this._todos.get(index);
    if (!todos) this._todos.set(index, (todos = []));
    return todos;
  }

  _insert(instruction) {
    const insertHere = this._insertionPoints.length ? this._insertionPoints[this._insertionPoints.length - 1] : this.end;
    instruction.list = this;
    instruction.prev = insertHere.prev;
    instruction.next = insertHere;
    insertHere.prev.next = instruction;
    insertHere.prev = instruction;
    this.count++;
    const sources = this._targetToSources.get(insertHere);
    if (sources) {
      // Branches that pointed at the insertion point must reach the newly inserted code instead.
      this._targetToSources.delete(insertHere);
      for (const source of sources) source.setBranchTarget(instruction, true);
      const existing = this._targetToSources.get(instruction);
      if (existing) existing.push(...sources); else this._targetToSources.set(instruction, sources);
    }
  }

  _checkBranchResolution() {
    const cur = this.curPos();
    for (const todos of this._todos.values()) {
      if (todos.length === 0) continue;
      let sources = this._targetToSources.get(cur);
      if (!sources) this._targetToSources.set(cur, (sources = []));
      for (const waiting of todos) {
        waiting.setBranchTarget(cur, true);
        sources.push(waiting);
      }
      todos.length = 0;
    }
  }

  /** Appends an instruction with plain operands. */
  inst(lineNumber, opcode, ...operands) {
    this._insert(new Instruction(this.version, opcode, operands, lineNumber));
    this._checkBranchResolution();
  }

  /**
   * Appends a branch (bnt / bt / jmp) to `target`; pass `this.undetermined` to have it resolved when
   * the branch block `index` (`levels` frames up) is left.
   * @returns {boolean} false if there is no such branch block
   */
  branch(lineNumber, opcode, target, index = BranchBlock.Default, levels = 1) {
    const instruction = new Instruction(this.version, opcode, [], lineNumber);
    const undetermined = target === this.end;
    instruction.target = target;
    instruction.undetermined = undetermined;
    instruction.forwardBranch = false;
    this._insert(instruction);
    // Resolve pending branches before this one possibly joins a list.
    this._checkBranchResolution();
    if (undetermined) {
      const frames = this._frameList(index);
      if (frames.length >= levels) frames[frames.length - levels].push(instruction);
      else return false;
    }
    return true;
  }

  enterBranchBlock(index = BranchBlock.Default) { this._frameList(index).push([]); }

  leaveBranchBlock(index = BranchBlock.Default) {
    const frames = this._frameList(index);
    this._todoList(index).push(...frames.pop());
  }

  inBranchBlock(index, levels = 1) { return this._frameList(index).length >= levels; }

  enterContinueFrame(pos) { this._continueFrames.push(pos); }
  leaveContinueFrame() { this._continueFrames.pop(); }

  /** @returns {Instruction|undefined} the continue target `levels` loops up (may be the sentinel = not known yet) */
  continueTarget(levels) {
    if (levels <= this._continueFrames.length) return this._continueFrames[this._continueFrames.length - levels];
    return undefined;
  }

  /** Points a call / asm branch at its target, working out the direction. */
  setCallTarget(instruction, target) {
    let cur = instruction;
    while (cur !== target && cur !== this.end) cur = cur.next;
    instruction.setBranchTarget(target, cur === target);
  }

  /**
   * @returns {{ dangling: boolean, allPrecededByReturns: boolean }} whether branches are still waiting
   * for a target (or blocks are still open)
   */
  danglingBranches() {
    let dangling = false;
    let allPrecededByReturns = true;
    for (const todos of this._todos.values()) {
      if (todos.length) dangling = true;
      for (const pos of todos) {
        if (pos !== this.beginning && pos.prev.opcode !== Opcode.RET) allPrecededByReturns = false;
      }
    }
    for (const frames of this._frames.values()) if (frames.length) dangling = true;
    return { dangling, allPrecededByReturns };
  }

  /** Sizes every instruction and fixes the branch operands. @returns {number} total code size */
  calcSize() {
    for (let i = this.end.next; i !== this.end; i = i.next) {
      if (i.undetermined) i.setBranchTarget(this.end.next, false); // an error was reported elsewhere
    }
    let total;
    const redo = { count: 0 };
    do {
      total = 0;
      redo.count = 0;
      for (let i = this.end.next; i !== this.end; i = i.next) total += i.calcSize(redo);
      if (redo.count) for (let i = this.end.next; i !== this.end; i = i.next) i.resetSize();
    } while (redo.count);
    for (let i = this.end.next; i !== this.end; i = i.next) i.setFinalBranchOperand();
    return total & 0xffff;
  }

  offsetOf(target) {
    let distance = 0;
    for (let i = this.end.next; i !== target && i !== this.end; i = i.next) distance += i.size;
    return distance;
  }

  /** @returns {{offset:number, line:number}[]} the offset (in `output`) and source line of every instruction */
  write(output, wroteCodeSink) {
    const lines = [];
    for (let i = this.end.next; i !== this.end; i = i.next) {
      lines.push({ offset: output.length, line: i.lineNumber });
      i.write(output, wroteCodeSink);
    }
    return lines;
  }
}
