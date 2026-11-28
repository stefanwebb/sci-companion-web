import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Opcode, OperandType, opcodeNames, TOTAL_OPCODES, rawToOpcode, opcodeToRaw, getOperandTypes, isValidOpcode,
  getOperandSize, getInstructionSize, getInstructionSizeForOpcode, getInstructionArgumentSize, opcodeToName,
  nameToOpcode, isOpcodeName, calcOffset, decodeInstruction, decodeInstructions, getInstructionConsumption,
  describeVariableOpcode, isBranchOpcode, isVariableOpcode, SaidTokens, needsWordForm, encodeInstruction,
} from '../src/lib/script/opcodes.js';
import { sciVersion0, sciVersion1_Late, sciVersion1_1, ResourcePackageFormat } from '../src/lib/core/version.js';

const sci2 = { ...sciVersion1_1, PackageFormat: ResourcePackageFormat.SCI2 };
const T = OperandType;

test('opcode table shape', () => {
  assert.equal(opcodeNames.length, 130);
  assert.equal(TOTAL_OPCODES, 128);
  assert.equal(opcodeNames[Opcode.BNOT], 'bnot');
  assert.equal(opcodeNames[Opcode.REST], '&rest');
  assert.equal(opcodeNames[Opcode.SELFID], 'selfID');
  assert.equal(opcodeNames[Opcode.PUSHSELF], 'pushSelf');
  assert.equal(opcodeNames[Opcode.LAG], 'lag');
  assert.equal(opcodeNames[Opcode.nSPI], '-spi');
  assert.equal(opcodeNames[Opcode.pAG], '+ag');
  assert.equal(opcodeNames[Opcode.Filename], '_file_');
  assert.equal(opcodeNames[Opcode.LineNumber], '_line_');
  // The holes in the table.
  for (const hole of [38, 39, 41, 47, 63]) {
    assert.equal(opcodeNames[hole], 'INVALID');
    assert.equal(isValidOpcode(sciVersion0, hole), false);
    assert.deepEqual([...getOperandTypes(sciVersion0, hole)], []);
  }
  // Every valid name maps back to its opcode.
  opcodeNames.forEach((name, op) => {
    if (name === 'INVALID') return;
    assert.deepEqual(nameToOpcode(name), { opcode: op, usesAccIndex: false }, name);
    assert.ok(isOpcodeName(name));
  });
  assert.deepEqual(nameToOpcode('leai'), { opcode: Opcode.LEA, usesAccIndex: true });
  assert.equal(nameToOpcode('nope'), null);
  assert.equal(isOpcodeName('INVALID'), false);
  assert.equal(SaidTokens.length, 10);
  assert.deepEqual(SaidTokens[2], { character: '/', code: 0xf2 });
});

test('operand kinds', () => {
  const v = sciVersion0;
  assert.deepEqual([...getOperandTypes(v, Opcode.ADD)], []);
  assert.deepEqual([...getOperandTypes(v, Opcode.BNT)], [T.LABEL]);
  assert.deepEqual([...getOperandTypes(v, Opcode.LDI)], [T.INT]);
  assert.deepEqual([...getOperandTypes(v, Opcode.LINK)], [T.UINT]);
  assert.deepEqual([...getOperandTypes(v, Opcode.CALL)], [T.LABEL, T.UINT8]);
  assert.deepEqual([...getOperandTypes(v, Opcode.CALLK)], [T.KERNEL, T.UINT8]);
  assert.deepEqual([...getOperandTypes(v, Opcode.CALLB)], [T.PUBPROC, T.UINT8]);
  assert.deepEqual([...getOperandTypes(v, Opcode.CALLE)], [T.UINT, T.PUBPROC, T.UINT8]);
  assert.deepEqual([...getOperandTypes(v, Opcode.SEND)], [T.UINT8]);
  assert.deepEqual([...getOperandTypes(v, Opcode.SUPER)], [T.CLASS, T.UINT8]);
  assert.deepEqual([...getOperandTypes(v, Opcode.CLASS)], [T.CLASS]);
  assert.deepEqual([...getOperandTypes(v, Opcode.REST)], [T.PVAR]);
  assert.deepEqual([...getOperandTypes(v, Opcode.LEA)], [T.UINT, T.UINT]);
  assert.deepEqual([...getOperandTypes(v, Opcode.PTOA)], [T.PROP]);
  assert.deepEqual([...getOperandTypes(v, Opcode.DPTOS)], [T.PROP]);
  assert.deepEqual([...getOperandTypes(v, Opcode.LOFSA)], [T.OFFS]);
  assert.deepEqual([...getOperandTypes(v, Opcode.PUSH0)], []);
  for (let op = Opcode.FirstLoadStore; op <= Opcode.LastLoadStore; op++) assert.deepEqual([...getOperandTypes(v, op)], [T.VAR]);
  // SCI2: argument counts are words, and the two debug opcodes exist.
  assert.deepEqual([...getOperandTypes(sci2, Opcode.CALLE)], [T.UINT, T.PUBPROC, T.UINT16]);
  assert.deepEqual([...getOperandTypes(sci2, Opcode.SEND)], [T.UINT16]);
  assert.deepEqual([...getOperandTypes(sci2, Opcode.Filename)], [T.DEBUGSTRING]);
  assert.deepEqual([...getOperandTypes(sci2, Opcode.LineNumber)], [T.UINT16]);
  assert.equal(isValidOpcode(sciVersion1_1, Opcode.Filename), false);
  assert.equal(isValidOpcode(sci2, Opcode.Filename), true);
});

test('raw opcode mapping', () => {
  for (let raw = 0; raw < 256; raw++) {
    const op = rawToOpcode(sciVersion0, raw);
    assert.equal(op, raw >> 1);
    assert.equal(opcodeToRaw(sciVersion0, op, (raw & 1) === 0), raw);
  }
  // 0x7d / 0x7e are pushSelf(byte) / invalid before SCI2, the debug opcodes from SCI2 on.
  assert.equal(rawToOpcode(sciVersion1_1, 0x7d), Opcode.PUSHSELF);
  assert.equal(rawToOpcode(sci2, 0x7d), Opcode.Filename);
  assert.equal(rawToOpcode(sci2, 0x7e), Opcode.LineNumber);
  assert.equal(rawToOpcode(sci2, 0x7c), Opcode.PUSHSELF);
  assert.equal(opcodeToRaw(sci2, Opcode.Filename, true), 0x7d);
  assert.equal(opcodeToRaw(sci2, Opcode.LineNumber, true), 0x7e);
});

test('instruction sizes', () => {
  const v = sciVersion0;
  assert.equal(getOperandSize(T.INT, true), 1);
  assert.equal(getOperandSize(T.INT, false), 2);
  assert.equal(getOperandSize(T.UINT8, false), 1);
  assert.equal(getOperandSize(T.UINT16, true), 2);
  assert.equal(getInstructionSizeForOpcode(v, Opcode.ADD, true), 1);
  assert.equal(getInstructionSizeForOpcode(v, Opcode.LDI, false), 2);
  assert.equal(getInstructionSizeForOpcode(v, Opcode.LDI, true), 3);
  assert.equal(getInstructionSizeForOpcode(v, Opcode.CALLE, false), 4);
  assert.equal(getInstructionSizeForOpcode(v, Opcode.CALLE, true), 6);
  assert.equal(getInstructionSizeForOpcode(sci2, Opcode.CALLE, true), 7);
  assert.equal(getInstructionSizeForOpcode(v, Opcode.LEA, true), 5);
  assert.equal(getInstructionSize(v, 0x46), 6); // calle, word form
  assert.equal(getInstructionSize(v, 0x47), 4); // calle, byte form
  assert.equal(getInstructionArgumentSize(v, 0x47), 3);
  assert.equal(getInstructionSize(v, 0x48), 1); // ret
  // _file_ is measured from the bytes.
  const code = Uint8Array.from([0x7d, 0x61, 0x2e, 0x73, 0x63, 0x00, 0x7e, 0x34, 0x12]);
  assert.equal(getInstructionSize(sci2, 0x7d, code, 0), 6);
  assert.equal(getInstructionSize(sci2, 0x7e, code, 6), 3);
});

test('decodeInstruction', () => {
  const v = sciVersion0;
  // ldi -1 (byte form): raw operand is 0xff, the scii-style operand is sign-extended.
  let inst = decodeInstruction(Uint8Array.from([0x35, 0xff]), 0, v);
  assert.equal(inst.opcode, Opcode.LDI);
  assert.equal(inst.name, 'ldi');
  assert.equal(inst.byteForm, true);
  assert.equal(inst.length, 2);
  assert.deepEqual(inst.rawOperands, [0xff]);
  assert.deepEqual(inst.operands, [0xffff]);
  assert.equal(inst.target, undefined);

  // link 200 (byte form, unsigned): not sign-extended.
  inst = decodeInstruction(Uint8Array.from([0x3f, 0xc8]), 0, v);
  assert.deepEqual(inst.operands, [0xc8]);

  // jmp +7 (word form) at offset 0x10 with base.
  inst = decodeInstruction(Uint8Array.from([0x00, 0x32, 0x07, 0x00]), 1, v, 0x0f);
  assert.equal(inst.offset, 0x10);
  assert.equal(inst.opcode, Opcode.JMP);
  assert.equal(inst.length, 3);
  assert.equal(inst.branchTarget, 0x10 + 3 + 7);
  assert.equal(inst.target, inst.branchTarget);
  assert.equal(calcOffset(v, 0x11, 7, false, 0x32), inst.branchTarget);

  // bnt -4 (byte form): backwards.
  inst = decodeInstruction(Uint8Array.from([0, 0, 0, 0, 0x31, 0xfc]), 4, v);
  assert.equal(inst.branchTarget, 2);
  assert.deepEqual(inst.operands, [0xfffc]);
  assert.equal(calcOffset(v, 5, 0xfc, true, 0x31), 2);

  // call (word form): pc-relative target, one-byte argument size; not a branch.
  inst = decodeInstruction(Uint8Array.from([0x40, 0xb3, 0x00, 0x02]), 0, v, 0x2d);
  assert.equal(inst.opcode, Opcode.CALL);
  assert.equal(inst.length, 4);
  assert.equal(inst.target, 0x2d + 4 + 0xb3);
  assert.equal(inst.branchTarget, undefined);
  assert.deepEqual(inst.operands, [0xb3, 2]);

  // calle 979, 0, 2
  inst = decodeInstruction(Uint8Array.from([0x46, 0xd3, 0x03, 0x00, 0x00, 0x02]), 0, v);
  assert.deepEqual(inst.operands, [979, 0, 2]);
  assert.deepEqual([...inst.operandTypes], [T.UINT, T.PUBPROC, T.UINT8]);

  // lofsa: pc-relative in SCI0, absolute when the version says so.
  const lofsa = Uint8Array.from([0x72, 0x92, 0x00]);
  inst = decodeInstruction(lofsa, 0, sciVersion0, 0x15);
  assert.equal(inst.target, 0x15 + 3 + 0x92);
  inst = decodeInstruction(lofsa, 0, sciVersion1_Late, 0x15);
  assert.equal(inst.target, 0x92);
  // relative with a negative word offset
  inst = decodeInstruction(Uint8Array.from([0x72, 0xfd, 0xff]), 0, sciVersion0, 0x100);
  assert.equal(inst.target, 0x100);

  // lea with the acc-as-index bit reads as leai.
  inst = decodeInstruction(Uint8Array.from([0x5b, 0x12, 0x03]), 0, v);
  assert.equal(inst.name, 'leai');
  assert.equal(opcodeToName(Opcode.LEA, 0x02), 'lea');
  assert.equal(opcodeToName(Opcode.LEA, 0x12), 'leai');

  // SCI2 debug opcodes
  const dbg = Uint8Array.from([0x7d, 0x61, 0x2e, 0x73, 0x63, 0x00, 0x7e, 0x34, 0x12]);
  inst = decodeInstruction(dbg, 0, sci2);
  assert.equal(inst.opcode, Opcode.Filename);
  assert.equal(inst.text, 'a.sc');
  assert.equal(inst.length, 6);
  inst = decodeInstruction(dbg, 6, sci2);
  assert.equal(inst.opcode, Opcode.LineNumber);
  assert.deepEqual(inst.operands, [0x1234]);

  assert.throws(() => decodeInstruction(Uint8Array.from([0x34]), 0, v), RangeError); // truncated ldi
  assert.throws(() => decodeInstruction(Uint8Array.from([0x34]), 5, v), RangeError);
});

test('decodeInstructions', () => {
  // push1; lofss; callk Said 2; bnt +1; ret; ret
  const code = Uint8Array.from([0x78, 0x74, 0x15, 0x00, 0x43, 0x25, 0x02, 0x31, 0x01, 0x48, 0x48]);
  const r = decodeInstructions(code, 0, code.length, sciVersion0, 0x43);
  assert.equal(r.error, null);
  assert.equal(r.end, code.length);
  assert.deepEqual(r.instructions.map((i) => i.name), ['push1', 'lofss', 'callk', 'bnt', 'ret', 'ret']);
  assert.deepEqual(r.instructions.map((i) => i.offset), [0x43, 0x44, 0x47, 0x4a, 0x4c, 0x4d]);
  assert.equal(r.instructions[3].branchTarget, 0x4d);
  // An instruction crossing the end stops the scan without throwing.
  const cut = decodeInstructions(code, 0, 3, sciVersion0);
  assert.equal(cut.instructions.length, 1);
  assert.equal(cut.end, 1);
  assert.ok(cut.error);
});

test('instruction consumption', () => {
  const mk = (opcode, ...operands) => ({ opcode, operands });
  const zero = { accConsume: 0, accGenerate: 0, stackConsume: 0, stackGenerate: 0, prevConsume: 0, prevGenerate: 0 };
  assert.deepEqual(getInstructionConsumption(mk(Opcode.SEND, 6)), { ...zero, accConsume: 1, accGenerate: 1, stackConsume: 3 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.SELF, 4)), { ...zero, accGenerate: 1, stackConsume: 2 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.SUPER, 12, 8)), { ...zero, accGenerate: 1, stackConsume: 4 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.CALLK, 37, 2)), { ...zero, accGenerate: 1, stackConsume: 2 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.CALLE, 979, 0, 4)), { ...zero, accGenerate: 1, stackConsume: 3 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.ADD)), { ...zero, accConsume: 1, accGenerate: 1, stackConsume: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.EQ)), { ...zero, accConsume: 1, accGenerate: 1, stackConsume: 1, prevGenerate: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.PPREV)), { ...zero, stackGenerate: 1, prevConsume: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.PUSH)), { ...zero, accConsume: 1, stackGenerate: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.PUSHI, 5)), { ...zero, stackGenerate: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.BNT, 5)), { ...zero, accConsume: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.RET)), zero);
  assert.deepEqual(getInstructionConsumption(mk(Opcode.RET), { returnsValue: true }), { ...zero, accConsume: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.LEA, 0x02, 3)), { ...zero, accGenerate: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.LEA, 0x12, 3)), { ...zero, accConsume: 1, accGenerate: 1 });
  // variable opcodes
  assert.deepEqual(getInstructionConsumption(mk(Opcode.LAG, 1)), { ...zero, accGenerate: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.LSP, 1)), { ...zero, stackGenerate: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.LSLI, 1)), { ...zero, accConsume: 1, stackGenerate: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.SAT, 1)), { ...zero, accConsume: 1, accGenerate: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.SST, 1)), { ...zero, stackConsume: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.SAGI, 1)), { ...zero, accConsume: 1, accGenerate: 1, stackConsume: 1 });
  assert.deepEqual(getInstructionConsumption(mk(Opcode.pAT, 1)), { ...zero, accGenerate: 1 });
});

test('variable opcode description and predicates', () => {
  assert.deepEqual(describeVariableOpcode(Opcode.LAG), { varType: 0, varTypeName: 'global', stack: false, indexed: false, operation: 'load' });
  assert.deepEqual(describeVariableOpcode(Opcode.SSLI), { varType: 1, varTypeName: 'local', stack: true, indexed: true, operation: 'store' });
  assert.deepEqual(describeVariableOpcode(Opcode.pAT), { varType: 2, varTypeName: 'temp', stack: false, indexed: false, operation: 'inc' });
  assert.deepEqual(describeVariableOpcode(Opcode.nSPI), { varType: 3, varTypeName: 'param', stack: true, indexed: true, operation: 'dec' });
  assert.equal(describeVariableOpcode(Opcode.ADD), null);
  assert.ok(isVariableOpcode(Opcode.LSP) && !isVariableOpcode(Opcode.PUSH2));
  assert.ok(isBranchOpcode(Opcode.JMP) && isBranchOpcode(Opcode.BT) && !isBranchOpcode(Opcode.CALL));
});

test('encodeInstruction is the inverse of decodeInstruction', () => {
  for (const version of [sciVersion0, sciVersion1_1, sci2]) {
    for (let opcode = 0; opcode <= Opcode.LastOne; opcode++) {
      if (!isValidOpcode(version, opcode)) continue;
      const count = getOperandTypes(version, opcode).length;
      const debug = opcode > Opcode.LastLoadStore;
      for (const wide of debug ? [true] : [true, false]) {
        // From SCI2 on the byte form of pushSelf (0x7d) is the _file_ opcode.
        if (version === sci2 && opcode === Opcode.PUSHSELF && !wide) continue;
        const operands = [0x7b, 0x05, 0x02].slice(0, count);
        const bytes = encodeInstruction(version, opcode, operands, wide, 'main.sc');
        assert.equal(bytes.length, opcode === Opcode.Filename ? 9 : getInstructionSizeForOpcode(version, opcode, wide));
        const inst = decodeInstruction(bytes, 0, version);
        assert.equal(inst.opcode, opcode);
        assert.equal(inst.length, bytes.length);
        if (opcode === Opcode.Filename) {
          assert.equal(inst.text, 'main.sc');
        } else {
          assert.equal(inst.byteForm, !wide && !debug);
          assert.deepEqual(inst.rawOperands, operands);
        }
      }
    }
  }
  // Word operands are little-endian; byte operands are truncated two's complement.
  assert.deepEqual([...encodeInstruction(sciVersion0, Opcode.LDI, [0x1234], true)], [0x34, 0x34, 0x12]);
  assert.deepEqual([...encodeInstruction(sciVersion0, Opcode.LDI, [0xffff], false)], [0x35, 0xff]);
  assert.deepEqual([...encodeInstruction(sciVersion0, Opcode.CALLE, [979, 0, 2], true)], [0x46, 0xd3, 0x03, 0x00, 0x00, 0x02]);
  // The default form is the one the compiler would choose.
  assert.deepEqual([...encodeInstruction(sciVersion0, Opcode.LDI, [5])], [0x35, 0x05]);
  assert.deepEqual([...encodeInstruction(sciVersion0, Opcode.LDI, [300])], [0x34, 0x2c, 0x01]);
  assert.deepEqual([...encodeInstruction(sciVersion0, Opcode.RET)], [0x48]);
});

test('needsWordForm: the compiler\'s byte / word choice', () => {
  const v = sciVersion0;
  assert.equal(needsWordForm(v, Opcode.RET, []), true, 'operand-less instructions use the word form');
  assert.equal(needsWordForm(v, Opcode.PUSH0, []), true);
  assert.equal(needsWordForm(v, Opcode.SEND, [6]), true, 'only a fixed-size operand');
  assert.equal(needsWordForm(v, Opcode.LDI, [127]), false);
  assert.equal(needsWordForm(v, Opcode.LDI, [128]), true);
  assert.equal(needsWordForm(v, Opcode.LDI, [0xffff]), false, '-1 fits a signed byte');
  assert.equal(needsWordForm(v, Opcode.LDI, [0xff80]), false, '-128 fits a signed byte');
  assert.equal(needsWordForm(v, Opcode.LDI, [0xff7f]), true);
  assert.equal(needsWordForm(v, Opcode.LINK, [127]), false);
  assert.equal(needsWordForm(v, Opcode.LINK, [200]), true, 'unsigned operands above 127 need a word');
  assert.equal(needsWordForm(v, Opcode.LAG, [0]), false);
  assert.equal(needsWordForm(v, Opcode.LAG, [128]), true);
  assert.equal(needsWordForm(v, Opcode.CALLK, [0x25, 2]), false);
  assert.equal(needsWordForm(v, Opcode.CALLE, [979, 0, 2]), true);
  assert.equal(needsWordForm(v, Opcode.CALLE, [100, 200, 2]), true);
  assert.equal(needsWordForm(v, Opcode.CALLE, [100, 20, 2]), false);
  assert.equal(needsWordForm(v, Opcode.LOFSA, [3]), true, 'offsets are always words');
  assert.equal(needsWordForm(v, Opcode.BNT, [10]), false);
  assert.equal(needsWordForm(v, Opcode.BNT, [127]), false);
  assert.equal(needsWordForm(v, Opcode.BNT, [128]), true);
  assert.equal(needsWordForm(v, Opcode.JMP, [0xfff0]), false, 'short backward jump');
  assert.equal(needsWordForm(v, Opcode.JMP, [0xff80]), true, '-128 is treated as out of byte range');
  assert.equal(needsWordForm(v, Opcode.JMP, [0xff00]), true);
  assert.equal(needsWordForm(sci2, Opcode.CALLK, [0x25, 2]), true, 'SCI2 argument counts are words');
});
