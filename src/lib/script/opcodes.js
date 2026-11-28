// The SCI "PMachine" byte code: opcode table, operand kinds, instruction sizes and branch targets.
// Port of SCICompanion's Compile/PMachine.{h,cpp} plus the size/consumption helpers of scii.cpp
// and DecompilerCore.cpp. Shared by the disassembler, the compiler's code generator and the decompiler.
//
// An instruction is one opcode byte followed by up to three operands. Bit 0 of the opcode byte selects
// the "byte" form (variable-size operands are 1 byte) over the "word" form (2 bytes); the remaining
// 7 bits are the opcode number.

import { ResourcePackageFormat } from '../core/version.js';

/** Opcode numbers (the raw opcode byte >> 1), plus the two SCI2+ debug pseudo-opcodes. */
export const Opcode = Object.freeze({
  BNOT: 0, ADD: 1, SUB: 2, MUL: 3, DIV: 4, MOD: 5, SHR: 6, SHL: 7, XOR: 8, AND: 9,
  OR: 10, NEG: 11, NOT: 12, EQ: 13, NE: 14, GT: 15, GE: 16, LT: 17, LE: 18, UGT: 19,
  UGE: 20, ULT: 21, ULE: 22,
  BT: 23, // branch on true
  BNT: 24, // branch on not true
  JMP: 25,
  LDI: 26, // load immediate into acc
  PUSH: 27, // push acc
  PUSHI: 28, // push immediate
  TOSS: 29, // drop top of stack
  DUP: 30,
  LINK: 31, // reserve n temp variables
  CALL: 32, // call local procedure
  CALLK: 33, // call kernel
  CALLB: 34, // call public procedure in script 0
  CALLE: 35, // call public procedure in another script
  RET: 36,
  SEND: 37,
  CLASS: 40, // load address of class # into acc
  SELF: 42, // send to self
  SUPER: 43, // send to super class
  REST: 44,
  LEA: 45, // load address of a variable into acc
  SELFID: 46, // address of self into acc
  INDETERMINATE: 47, // not a valid opcode
  PPREV: 48,
  PTOA: 49, // property to acc
  ATOP: 50, // acc to property
  PTOS: 51, // property to stack
  STOP: 52, // stack to property
  IPTOA: 53, DPTOA: 54, IPTOS: 55, DPTOS: 56, // inc/dec property to acc/stack
  LOFSA: 57, // load offset to acc
  LOFSS: 58, // load offset to stack
  PUSH0: 59, PUSH1: 60, PUSH2: 61, PUSHSELF: 62,

  FirstLoadStore: 64,
  LAG: 64, LAL: 65, LAT: 66, LAP: 67, LSG: 68, LSL: 69, LST: 70, LSP: 71,
  LAGI: 72, LALI: 73, LATI: 74, LAPI: 75, LSGI: 76, LSLI: 77, LSTI: 78, LSPI: 79,
  SAG: 80, SAL: 81, SAT: 82, SAP: 83, SSG: 84, SSL: 85, SST: 86, SSP: 87,
  SAGI: 88, SALI: 89, SATI: 90, SAPI: 91, SSGI: 92, SSLI: 93, SSTI: 94, SSPI: 95,
  pAG: 96, pAL: 97, pAT: 98, pAP: 99, pSG: 100, pSL: 101, pST: 102, pSP: 103,
  pAGI: 104, pALI: 105, pATI: 106, pAPI: 107, pSGI: 108, pSLI: 109, pSTI: 110, pSPI: 111,
  nAG: 112, nAL: 113, nAT: 114, nAP: 115, nSG: 116, nSL: 117, nST: 118, nSP: 119,
  nAGI: 120, nALI: 121, nATI: 122, nAPI: 123, nSGI: 124, nSLI: 125, nSTI: 126, nSPI: 127,
  LastLoadStore: 127,

  // SCI2+ only (raw bytes 0x7d / 0x7e):
  Filename: 128,
  LineNumber: 129,
  LastOne: 129,
});

export const TOTAL_OPCODES = 128;

/** What an operand means (and therefore how it is sized and displayed). */
export const OperandType = Object.freeze({
  EMPTY: 0,
  INT: 1, // signed immediate, byte or word depending on the opcode form
  VAR: 2, // variable index (global/local/temp/param chosen by the opcode)
  PVAR: 3, // parameter index (&rest)
  CLASS: 4, // species (class) number
  PROP: 5, // byte offset of a property within the object (index * 2)
  STRING: 6,
  SAID: 7,
  KERNEL: 8, // kernel function number
  LABEL: 9, // pc-relative code offset (branches, call)
  PUBPROC: 10, // export index
  INT8: 11,
  INT16: 12,
  OFFS: 13, // lofsa/lofss offset (pc-relative or absolute, see version.lofsaOpcodeIsAbsolute)
  UINT: 14, // unsigned immediate, byte or word depending on the opcode form
  UINT8: 15,
  UINT16: 16,
  DEBUGSTRING: 17, // NUL-terminated file name (SCI2+ debug opcode)
});

export const operandTypeNames = Object.freeze([
  'empty', 'int', 'var', 'pvar', 'class', 'prop', 'string', 'said', 'kernel', 'label', 'pubproc',
  'int8', 'int16', 'offs', 'uint', 'uint8', 'uint16', 'debugstring',
]);

// Variable opcodes (64..127): opcode = 0x40 | VO_* bits.
export const VO_GLOBAL = 0x00;
export const VO_LOCAL = 0x01;
export const VO_TEMP = 0x02;
export const VO_PARAM = 0x03;
export const VO_TYPEMASK = 0x03;
export const VO_STACK = 0x04;
export const VO_ACC = 0x00;
export const VO_ACC_AS_INDEX_MOD = 0x08;
export const VO_LOAD = 0x00;
export const VO_STORE = 0x10;
export const VO_INC_AND_LOAD = 0x20;
export const VO_DEC_AND_LOAD = 0x30;
export const VO_OPMASK = 0x30;

// The first operand of lea is (LEA_* << 1): bits 1-2 select the variable type, bit 4 "acc as index".
export const LEA_GLOBAL = 0x00;
export const LEA_LOCAL = 0x01;
export const LEA_TEMP = 0x02;
export const LEA_PARAM = 0x03;
export const LEA_VARIABLEMASK = 0x03;
export const LEA_ACC_AS_INDEX_MOD = 0x08;

/** Names indexed by Opcode value (0..129). Invalid slots are 'INVALID'. */
export const opcodeNames = Object.freeze([
  'bnot', 'add', 'sub', 'mul', 'div', 'mod', 'shr', 'shl', 'xor', 'and',
  'or', 'neg', 'not', 'eq?', 'ne?', 'gt?', 'ge?', 'lt?', 'le?', 'ugt?',
  'uge?', 'ult?', 'ule?', 'bt', 'bnt', 'jmp', 'ldi', 'push', 'pushi', 'toss',
  'dup', 'link', 'call', 'callk', 'callb', 'calle', 'ret', 'send', 'INVALID', 'INVALID',
  'class', 'INVALID', 'self', 'super', '&rest', 'lea', 'selfID', 'INVALID', 'pprev', 'pToa',
  'aTop', 'pTos', 'sTop', 'ipToa', 'dpToa', 'ipTos', 'dpTos', 'lofsa', 'lofss', 'push0',
  'push1', 'push2', 'pushSelf', 'INVALID',
  'lag', 'lal', 'lat', 'lap', 'lsg', 'lsl', 'lst', 'lsp',
  'lagi', 'lali', 'lati', 'lapi', 'lsgi', 'lsli', 'lsti', 'lspi',
  'sag', 'sal', 'sat', 'sap', 'ssg', 'ssl', 'sst', 'ssp',
  'sagi', 'sali', 'sati', 'sapi', 'ssgi', 'ssli', 'ssti', 'sspi',
  '+ag', '+al', '+at', '+ap', '+sg', '+sl', '+st', '+sp',
  '+agi', '+ali', '+ati', '+api', '+sgi', '+sli', '+sti', '+spi',
  '-ag', '-al', '-at', '-ap', '-sg', '-sl', '-st', '-sp',
  '-agi', '-ali', '-ati', '-api', '-sgi', '-sli', '-sti', '-spi',
  '_file_', '_line_',
]);

const T = OperandType;
const NONE = Object.freeze([]);
const one = (a) => Object.freeze([a]);

function buildOperandTable(countType) {
  const table = new Array(TOTAL_OPCODES).fill(NONE);
  table[Opcode.BT] = one(T.LABEL);
  table[Opcode.BNT] = one(T.LABEL);
  table[Opcode.JMP] = one(T.LABEL);
  table[Opcode.LDI] = one(T.INT);
  table[Opcode.PUSHI] = one(T.INT);
  table[Opcode.LINK] = one(T.UINT);
  table[Opcode.CALL] = Object.freeze([T.LABEL, countType]);
  table[Opcode.CALLK] = Object.freeze([T.KERNEL, countType]);
  table[Opcode.CALLB] = Object.freeze([T.PUBPROC, countType]);
  table[Opcode.CALLE] = Object.freeze([T.UINT, T.PUBPROC, countType]);
  table[Opcode.SEND] = one(countType);
  table[Opcode.CLASS] = one(T.CLASS);
  table[Opcode.SELF] = one(countType);
  table[Opcode.SUPER] = Object.freeze([T.CLASS, countType]);
  table[Opcode.REST] = one(T.PVAR);
  table[Opcode.LEA] = Object.freeze([T.UINT, T.UINT]);
  for (let op = Opcode.PTOA; op <= Opcode.DPTOS; op++) table[op] = one(T.PROP);
  table[Opcode.LOFSA] = one(T.OFFS);
  table[Opcode.LOFSS] = one(T.OFFS);
  for (let op = Opcode.FirstLoadStore; op <= Opcode.LastLoadStore; op++) table[op] = one(T.VAR);
  return Object.freeze(table);
}

// SCI0 - SCI1.1: the argument-byte-count operand of calls and sends is always one byte.
const operandTypesSCI0 = buildOperandTable(T.UINT8);
// SCI2+: it is always a word.
const operandTypesSCI2 = buildOperandTable(T.UINT16);
const filenameOperands = one(T.DEBUGSTRING);
const lineNumberOperands = one(T.UINT16);

function isSCI2(version) { return version.PackageFormat >= ResourcePackageFormat.SCI2; }

/** Maps a raw opcode byte to an Opcode value. */
export function rawToOpcode(version, rawOpcode) {
  if (isSCI2(version)) {
    if (rawOpcode === 0x7d) return Opcode.Filename;
    if (rawOpcode === 0x7e) return Opcode.LineNumber;
  }
  return rawOpcode >> 1;
}

/**
 * The opcode byte for an Opcode value.
 * @param {boolean} wide true for the word form (bit 0 clear), false for the byte form
 */
export function opcodeToRaw(version, opcode, wide) {
  if (opcode === Opcode.Filename) return 0x7d;
  if (opcode === Opcode.LineNumber) return 0x7e;
  return ((opcode << 1) | (wide ? 0 : 1)) & 0xff;
}

/**
 * The operand kinds of an opcode: a frozen array of 0-3 OperandType values (no EMPTY padding).
 * @param {number} opcode an Opcode value (not the raw byte)
 */
export function getOperandTypes(version, opcode) {
  if (opcode === Opcode.Filename) return filenameOperands;
  if (opcode === Opcode.LineNumber) return lineNumberOperands;
  return (isSCI2(version) ? operandTypesSCI2 : operandTypesSCI0)[opcode] ?? NONE;
}

/** False for the holes in the opcode table (38, 39, 41, 47, 63). */
export function isValidOpcode(version, opcode) {
  if (opcode === Opcode.Filename || opcode === Opcode.LineNumber) return isSCI2(version);
  return opcode >= 0 && opcode < TOTAL_OPCODES && opcodeNames[opcode] !== 'INVALID';
}

/**
 * Size in bytes of one operand.
 * @param {number} type OperandType
 * @param {boolean} byteForm whether the instruction is in its byte form (raw opcode & 1)
 * @param {Uint8Array} [bytes] @param {number} [pos] needed only for DEBUGSTRING (position of the operand)
 */
export function getOperandSize(type, byteForm, bytes, pos) {
  switch (type) {
    case T.EMPTY: return 0;
    case T.INT16: case T.UINT16: return 2;
    case T.INT8: case T.UINT8: return 1;
    case T.DEBUGSTRING: {
      let n = 0;
      if (bytes) while (pos + n < bytes.length && bytes[pos + n] !== 0) n++;
      return n + 1;
    }
    default: return byteForm ? 1 : 2;
  }
}

/** Size of an instruction (opcode byte + operands) for an Opcode value in byte or word form. */
export function getInstructionSizeForOpcode(version, opcode, wide) {
  let size = 1;
  for (const type of getOperandTypes(version, opcode)) size += getOperandSize(type, !wide);
  return size;
}

/**
 * Size of the instruction whose opcode byte is `rawOpcode`.
 * For the SCI2 `_file_` opcode pass the code bytes and the instruction offset so the string can be measured.
 */
export function getInstructionSize(version, rawOpcode, bytes, offset) {
  const opcode = rawToOpcode(version, rawOpcode);
  let size = 1;
  for (const type of getOperandTypes(version, opcode)) {
    size += getOperandSize(type, (rawOpcode & 1) === 1, bytes, offset === undefined ? undefined : offset + size);
  }
  return size;
}

export function getInstructionArgumentSize(version, rawOpcode, bytes, offset) {
  return getInstructionSize(version, rawOpcode, bytes, offset) - 1;
}

/**
 * Whether an instruction with these operand values has to use the word form (port of the decision in
 * SCICompanion's scii::calc_size, which the compiler applies to every instruction):
 *  - variable-size unsigned operands above 127, or signed immediates outside -128..127, need words;
 *  - lofsa/lofss offsets are always words (they get relocated);
 *  - a pc-relative distance (branches, call) fits a byte only within -128..127;
 *  - instructions with no variable-size operand at all are emitted in word form (the byte form of pushSelf
 *    collides with the SCI2 _file_ opcode), as are those with a fixed 16-bit operand.
 * @param {number[]} operands uint16 values; for a LABEL operand pass the pc-relative distance
 */
export function needsWordForm(version, opcode, operands) {
  let variable = false;
  const types = getOperandTypes(version, opcode);
  for (let i = 0; i < types.length; i++) {
    const value = (operands[i] ?? 0) & 0xffff;
    switch (types[i]) {
      case T.VAR: case T.PVAR: case T.CLASS: case T.PROP: case T.STRING: case T.SAID: case T.KERNEL: case T.PUBPROC: case T.UINT:
        variable = true;
        if (value > 127) return true;
        break;
      case T.INT: {
        variable = true;
        const signed = value > 0x7fff ? value - 0x10000 : value;
        if (signed > 127 || signed < -128) return true;
        break;
      }
      case T.LABEL:
        variable = true;
        if (value > 127 && value <= 0xff80) return true;
        break;
      case T.OFFS: case T.INT16: case T.UINT16:
        return true;
      default:
        break;
    }
  }
  return !variable;
}

/**
 * Encodes one instruction.
 * @param {number} opcode an Opcode value
 * @param {number[]} operands raw operand values (a LABEL / relative OFFS operand is the pc-relative distance)
 * @param {boolean} [wide] word form; defaults to needsWordForm(version, opcode, operands)
 * @param {string} [text] the file name for the SCI2 `_file_` opcode
 * @returns {Uint8Array}
 */
export function encodeInstruction(version, opcode, operands = [], wide = needsWordForm(version, opcode, operands), text = '') {
  const out = [opcodeToRaw(version, opcode, wide)];
  getOperandTypes(version, opcode).forEach((type, i) => {
    const value = (operands[i] ?? 0) & 0xffff;
    if (type === T.DEBUGSTRING) {
      for (let j = 0; j < text.length; j++) out.push(text.charCodeAt(j) & 0xff);
      out.push(0);
    } else if (getOperandSize(type, !wide) === 1) {
      out.push(value & 0xff);
    } else {
      out.push(value & 0xff, value >> 8);
    }
  });
  return Uint8Array.from(out);
}

/** 'leai' is lea with the acc-as-index bit set in its first operand; everything else is a table lookup. */
export function opcodeToName(opcode, firstOperand = 0) {
  if (opcode === Opcode.LEA && ((firstOperand >> 1) & LEA_ACC_AS_INDEX_MOD)) return 'leai';
  return opcodeNames[opcode] ?? 'INVALID';
}

const nameToOpcodeMap = new Map();
opcodeNames.forEach((name, i) => { if (name !== 'INVALID') nameToOpcodeMap.set(name, i); });

/**
 * @returns {{opcode:number, usesAccIndex:boolean}|null} null if `name` isn't an opcode mnemonic
 */
export function nameToOpcode(name) {
  if (name === 'leai') return { opcode: Opcode.LEA, usesAccIndex: true };
  const opcode = nameToOpcodeMap.get(name);
  return opcode === undefined ? null : { opcode, usesAccIndex: false };
}

export function isOpcodeName(name) { return name === 'leai' || nameToOpcodeMap.has(name); }

/** Said-spec operator tokens: byte code <-> source character. */
export const SaidTokens = Object.freeze([
  { character: ',', code: 0xf0 }, // "or"
  { character: '&', code: 0xf1 },
  { character: '/', code: 0xf2 }, // sentence part separator
  { character: '(', code: 0xf3 },
  { character: ')', code: 0xf4 },
  { character: '[', code: 0xf5 }, // optional grouping
  { character: ']', code: 0xf6 },
  { character: '#', code: 0xf7 },
  { character: '<', code: 0xf8 }, // semantic reference
  { character: '>', code: 0xf9 }, // don't claim the event
]);

/**
 * Resolves a pc-relative operand (branch, call, relative lofsa/lofss) to an absolute offset.
 * @param {number} operandStart offset of the first operand byte (instruction offset + 1)
 * @param {number} relOffset the operand as read (unsigned byte or word)
 * @param {boolean} byteForm whether it was a byte operand (it is then sign-extended)
 * @param {number} rawOpcode the opcode byte (its total operand size gives the post-instruction pc)
 */
export function calcOffset(version, operandStart, relOffset, byteForm, rawOpcode) {
  let rel = relOffset & 0xffff;
  if (byteForm && (rel & 0x80)) rel |= 0xff00;
  return (operandStart + getInstructionArgumentSize(version, rawOpcode) + rel) & 0xffff;
}

export function isBranchOpcode(opcode) {
  return opcode === Opcode.BT || opcode === Opcode.BNT || opcode === Opcode.JMP;
}
export function isConditionalBranchOpcode(opcode) { return opcode === Opcode.BT || opcode === Opcode.BNT; }
export function isCallOpcode(opcode) {
  return opcode === Opcode.CALL || opcode === Opcode.CALLK || opcode === Opcode.CALLB || opcode === Opcode.CALLE;
}
export function isSendOpcode(opcode) {
  return opcode === Opcode.SEND || opcode === Opcode.SELF || opcode === Opcode.SUPER;
}
export function isVariableOpcode(opcode) {
  return opcode >= Opcode.FirstLoadStore && opcode <= Opcode.LastLoadStore;
}

/**
 * Breaks a load/store opcode (64..127) into its parts.
 * @returns {{varType:number, varTypeName:'global'|'local'|'temp'|'param', stack:boolean, indexed:boolean,
 *   operation:'load'|'store'|'inc'|'dec'}|null}
 */
export function describeVariableOpcode(opcode) {
  if (!isVariableOpcode(opcode)) return null;
  const varType = opcode & VO_TYPEMASK;
  return {
    varType,
    varTypeName: ['global', 'local', 'temp', 'param'][varType],
    stack: (opcode & VO_STACK) !== 0,
    indexed: (opcode & VO_ACC_AS_INDEX_MOD) !== 0,
    operation: ['load', 'store', 'inc', 'dec'][(opcode & VO_OPMASK) >> 4],
  };
}

/**
 * @typedef {Object} Instruction
 * @property {number} offset     offset of the opcode byte within the code bytes it was decoded from (+ base)
 * @property {number} rawOpcode  the opcode byte
 * @property {number} opcode     Opcode value
 * @property {string} name       mnemonic ('leai' for indexed lea)
 * @property {boolean} byteForm  true when variable-size operands are one byte
 * @property {number} length     total size in bytes
 * @property {number[]} operandTypes OperandType per operand
 * @property {number[]} rawOperands  operands exactly as stored (unsigned)
 * @property {number[]} operands uint16 values; byte-sized INT/INT8/LABEL operands are sign-extended to 16 bits
 *                               (the form SCICompanion's `scii` holds). For DEBUGSTRING the value is 0.
 * @property {number} [target]   absolute offset for LABEL operands (branch target or call target) and for
 *                               OFFS operands (the script/heap offset lofsa/lofss refers to)
 * @property {number} [branchTarget] same as `target`, only present for bt/bnt/jmp
 * @property {string} [text]     the file name of a `_file_` instruction
 */

/**
 * Decodes one instruction.
 * @param {Uint8Array} bytes
 * @param {number} pos index of the opcode byte in `bytes`
 * @param {Object} version SCI version traits
 * @param {number} [base] added to `pos` to form the reported offsets (when `bytes` is a slice of a script)
 * @returns {Instruction}
 * @throws {RangeError} when the instruction runs past the end of `bytes`
 */
export function decodeInstruction(bytes, pos, version, base = 0) {
  if (pos < 0 || pos >= bytes.length) throw new RangeError(`Instruction offset ${pos} is outside the code (${bytes.length} bytes)`);
  const rawOpcode = bytes[pos];
  const opcode = rawToOpcode(version, rawOpcode);
  const debugOp = opcode > Opcode.LastLoadStore;
  const byteForm = !debugOp && (rawOpcode & 1) === 1;
  const types = getOperandTypes(version, opcode);
  const rawOperands = [];
  const operands = [];
  let p = pos + 1;
  let text;
  for (const type of types) {
    const size = getOperandSize(type, byteForm, bytes, p);
    if (p + size > bytes.length) {
      throw new RangeError(`Instruction at ${(pos + base).toString(16)} runs past the end of the code`);
    }
    if (type === T.DEBUGSTRING) {
      text = '';
      for (let i = 0; i < size - 1; i++) text += String.fromCharCode(bytes[p + i]);
      rawOperands.push(0);
      operands.push(0);
    } else if (size === 1) {
      const v = bytes[p];
      rawOperands.push(v);
      operands.push((type === T.INT || type === T.INT8 || type === T.LABEL) && v > 127 ? v | 0xff00 : v);
    } else {
      const v = bytes[p] | (bytes[p + 1] << 8);
      rawOperands.push(v);
      operands.push(v);
    }
    p += size;
  }
  const length = p - pos;
  const inst = {
    offset: pos + base,
    rawOpcode,
    opcode,
    name: opcodeToName(opcode, operands[0] ?? 0),
    byteForm,
    length,
    operandTypes: types,
    rawOperands,
    operands,
  };
  if (types[0] === T.LABEL) {
    inst.target = (pos + base + length + operands[0]) & 0xffff;
    if (isBranchOpcode(opcode)) inst.branchTarget = inst.target;
  } else if (types[0] === T.OFFS) {
    inst.target = version.lofsaOpcodeIsAbsolute
      ? rawOperands[0]
      : (pos + base + length + (byteForm && rawOperands[0] > 127 ? rawOperands[0] | 0xff00 : rawOperands[0])) & 0xffff;
  }
  if (text !== undefined) inst.text = text;
  return inst;
}

/**
 * Decodes instructions sequentially from `start` up to (not including) `end`.
 * Stops early (without throwing) if an instruction would cross `end`; check `result.end` / `result.error`.
 * @returns {{instructions: Instruction[], end: number, error: string|null}} `end` is the index (in `bytes`)
 *   just past the last decoded instruction.
 */
export function decodeInstructions(bytes, start, end, version, base = 0) {
  const instructions = [];
  let pos = start;
  let error = null;
  const limit = Math.min(end, bytes.length);
  const view = limit === bytes.length ? bytes : bytes.subarray(0, limit);
  while (pos < limit) {
    let inst;
    try {
      inst = decodeInstruction(view, pos, version, base);
    } catch (e) {
      error = e.message;
      break;
    }
    instructions.push(inst);
    pos += inst.length;
  }
  return { instructions, end: pos, error };
}

/**
 * What an instruction consumes and produces (port of the decompiler's _GetInstructionConsumption).
 * @param {{opcode:number, operands:number[]}} inst
 * @param {{returnsValue?: boolean}} [hints] when `returnsValue` is set, ret consumes the accumulator
 * @returns {{accConsume:number, accGenerate:number, stackConsume:number, stackGenerate:number,
 *   prevConsume:number, prevGenerate:number}}
 */
export function getInstructionConsumption(inst, hints = {}) {
  const op = inst.opcode;
  const ops = inst.operands;
  let eatStack = 0;
  let changesAcc = false;
  let eatsAcc = false;
  let putsOnStack = false;
  let eatsPrev = false;
  let changesPrev = false;
  const O = Opcode;
  switch (op) {
    case O.SELF:
      eatStack = ops[0] >> 1; changesAcc = true; break;
    case O.SEND:
      eatStack = ops[0] >> 1; changesAcc = true; eatsAcc = true; break;
    case O.SUPER:
      eatStack = ops[1] >> 1; changesAcc = true; break;
    case O.BNOT: case O.NOT: case O.NEG:
      changesAcc = true; eatsAcc = true; break;
    case O.SUB: case O.MUL: case O.DIV: case O.MOD: case O.SHR: case O.SHL: case O.XOR: case O.AND: case O.OR: case O.ADD:
      changesAcc = true; eatsAcc = true; eatStack = 1; break;
    case O.EQ: case O.GT: case O.LT: case O.LE: case O.NE: case O.GE: case O.UGT: case O.UGE: case O.ULT: case O.ULE:
      changesPrev = true; changesAcc = true; eatsAcc = true; eatStack = 1; break;
    case O.BT: case O.BNT:
      eatsAcc = true; break;
    case O.RET:
      if (hints.returnsValue) eatsAcc = true;
      break;
    case O.JMP: case O.LINK:
      break;
    case O.LDI:
      changesAcc = true; break;
    case O.PUSH:
      eatsAcc = true; putsOnStack = true; break;
    case O.PUSHI: case O.PUSH0: case O.PUSH1: case O.PUSH2: case O.PUSHSELF: case O.DUP:
      putsOnStack = true; break;
    case O.TOSS:
      eatStack = 1; break;
    case O.CALL: case O.CALLK: case O.CALLB:
      eatStack = (ops[1] >> 1) + 1; changesAcc = true; break; // + 1 for the pushed argument count
    case O.CALLE:
      eatStack = (ops[2] >> 1) + 1; changesAcc = true; break;
    case O.CLASS: case O.SELFID:
      changesAcc = true; break;
    case O.PPREV:
      putsOnStack = true; eatsPrev = true; break;
    case O.REST:
      break;
    case O.LEA:
      eatsAcc = ((ops[0] >> 1) & LEA_ACC_AS_INDEX_MOD) !== 0; changesAcc = true; break;
    case O.PTOA: case O.IPTOA: case O.DPTOA:
      changesAcc = true; break;
    case O.ATOP:
      eatsAcc = true; changesAcc = true; break; // leaves the value in acc
    case O.PTOS: case O.IPTOS: case O.DPTOS:
      putsOnStack = true; break;
    case O.STOP:
      eatStack = 1; break;
    case O.LOFSA:
      changesAcc = true; break;
    case O.LOFSS:
      putsOnStack = true; break;
    case O.LineNumber: case O.Filename:
      break;
    default:
      if (isVariableOpcode(op)) {
        const pureStack = (op & VO_STACK) !== 0;
        const indexed = (op & VO_ACC_AS_INDEX_MOD) !== 0;
        if ((op & VO_OPMASK) === VO_STORE) {
          if (pureStack) {
            eatStack = 1;
          } else {
            if (indexed) eatStack = 1;
            eatsAcc = true;
            changesAcc = true; // not really, but it leaves a valid value in acc
          }
        } else if (pureStack) {
          putsOnStack = true;
        } else {
          changesAcc = true;
        }
        if (indexed) eatsAcc = true; // the index is in acc
      }
      break;
  }
  return {
    accConsume: eatsAcc ? 1 : 0,
    accGenerate: changesAcc ? 1 : 0,
    stackConsume: eatStack,
    stackGenerate: putsOnStack ? 1 : 0,
    prevConsume: eatsPrev ? 1 : 0,
    prevGenerate: changesPrev ? 1 : 0,
  };
}
