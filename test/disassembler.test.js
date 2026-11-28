import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { GameLookups } from '../src/lib/script/lookups.js';
import {
  disassembleScript, disassembleFunction, disassembleObject, decodeFunction, describeInstruction, formatInstruction,
  verifyScriptCode, escapeQuotedString, getLocalVariableName, getGlobalVariableName, getTempVariableName,
  getParamVariableName,
} from '../src/lib/script/disassembler.js';
import { getCodePointers, getCodeEntryPoints, findObjectByName, lookupOffset } from '../src/lib/script/compiled-script.js';
import { Opcode, OperandType, opcodeNames, encodeInstruction, needsWordForm } from '../src/lib/script/opcodes.js';
import { getSCOClassBySpecies } from '../src/lib/script/sco.js';
import { summarizeScript, summarizeObject } from '../src/lib/script/summarize.js';

// The complete disassembly of the SCI0 template's rm001 (script 1), in SCICompanion's format.
// Source (rm001.sc): rm001::init is  (super:init()) (self:setScript(RoomScript))
//   (switch gPreviousRoomNumber (default (send gEgo: posn(150 130) loop(1)))) SetUpEgo() (send gEgo:init())
// and RoomScript::handleEvent is  (super:handleEvent(pEvent)) (if (Said('look')) Print("You are in an empty room")).
const RM001 = [
  '(script 1)',
  '',
  '(string',
  '    string_00d4 "RoomScript"',
  '    string_00df "You are in an empty room"',
  '    string_00f8 "rm001"',
  ')',
  '',
  '(said',
  '    said_005c look',
  ')',
  '',
  '(local',
  ')',
  '',
  '// 0066',
  '(instance public rm001 of Rm',
  '    (properties',
  '        script $0',
  '        number $0',
  '        timer $0',
  '        keep $0',
  '        initialized $0',
  '        picture $1',
  '        style $ffff',
  '        horizon $0',
  '        controls $0',
  '        north $0',
  '        east $0',
  '        south $0',
  '        west $0',
  '        curPic $0',
  '        picAngle $0',
  '        vanishingX $a0',
  '        vanishingY $8ad0',
  '    )',
  '    (method (init) // method_000c',
  '  000c:39 57            pushi 57 // $57 init',
  '  000e:76               push0 ',
  '  000f:57 3a 04         super Rm 4 ',
  '',
  '  0012:39 7a            pushi 7a // $7a setScript',
  '  0014:78               push1 ',
  '  0015:74 0092          lofss $00aa // RoomScript',
  '  0018:54 06             self 6 ',
  '',
  '  001a:89 0f              lsg gPreviousRoomNumber ',
  '  001c:38 00c4          pushi c4 // $c4 posn',
  '  001f:7a               push2 ',
  '  0020:38 0096          pushi 96 // $96 theItem',
  '  0023:38 0082          pushi 82 // $82 owner',
  '  0026:39 06            pushi 6 // $6 loop',
  '  0028:78               push1 ',
  '  0029:78               push1 ',
  '  002a:81 00              lag gEgo ',
  '  002c:4a 0e             send e ',
  '',
  '  002e:3a                toss ',
  '  002f:76               push0 ',
  '  0030:45 01 00         callb procedure_0001 0 // SetUpEgo ',
  '',
  '  0033:39 57            pushi 57 // $57 init',
  '  0035:76               push0 ',
  '  0036:81 00              lag gEgo ',
  '  0038:4a 04             send 4 ',
  '',
  '  003a:48                 ret ',
  '    )',
  '',
  ')',
  '',
  '// 00a4',
  '(instance RoomScript of Script',
  '    (properties',
  '        client $0',
  '        state $ffff',
  '        start $0',
  '        timer $0',
  '        cycles $0',
  '        seconds $0',
  '        lastSeconds $0',
  '        register $0',
  '        script $0',
  '        caller $0',
  '        next $0',
  '    )',
  '    (method (handleEvent) // method_003b',
  '  003b:39 6f            pushi 6f // $6f handleEvent',
  '  003d:78               push1 ',
  '  003e:8f 01              lsp param1 ',
  '  0040:57 06 06         super Script 6 ',
  '',
  '  0043:78               push1 ',
  '  0044:74 0015          lofss $005c // look',
  '  0047:43 25 02         callk Said 2 ',
  '',
  '  004a:31 0a              bnt code_0056 ',
  '  004c:78               push1 ',
  '  004d:74 008f          lofss $00df // You are in an empty room',
  '  0050:46 03d3 0000 02  calle 3d3 procedure_0000 2 // Print ',
  '',
  '',
  '        code_0056',
  '  0056:48                 ret ',
  '  0057:00                bnot ',
  '    )',
  '',
  ')',
  '',
  '',
  '',
  '',
].join('\n');

// SCI1.1 template, Main.sc:  (procedure public (Btest flag) return & gFlags[(/ flag 16)] (>> $8000 (% flag 16)))
const BTEST = [
  '  0110:8f 01              lsp param1 ',
  '  0112:35 10              ldi 10 ',
  '  0114:08                 div ',
  '  0115:9b 6e             lsli local110 ',
  '  0117:38 8000          pushi 8000 // $8000 sel_32768',
  '  011a:8f 01              lsp param1 ',
  '  011c:35 10              ldi 10 ',
  '  011e:0a                 mod ',
  '  011f:0c                 shr ',
  '  0120:12                 and ',
  '  0121:48                 ret ',
  '',
].join('\n');

test('sci0: rm001 disassembles to the expected listing', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  const script = lookups.getScript(1);
  assert.equal(disassembleScript(script, lookups), RM001);
  // The same through a per-script lookup object, and with a message line in front.
  assert.equal(disassembleScript(script, lookups.forScript(script)), RM001);
  assert.equal(disassembleScript(script, lookups, { message: '// hello' }), `// hello\n${RM001}`);
  // Pieces.
  const roomScript = findObjectByName(script, 'RoomScript');
  const objectText = disassembleObject(script, lookups, roomScript);
  assert.ok(RM001.includes(objectText));
  assert.ok(objectText.startsWith('// 00a4\n(instance RoomScript of Script\n'));
  const methodText = disassembleFunction(script, lookups, roomScript.methodOffsets[0], { object: roomScript });
  assert.ok(objectText.includes(methodText));
  assert.equal(methodText.split('\n')[0], '  003b:39 6f            pushi 6f // $6f handleEvent');
  assert.equal(disassembleFunction(script, lookups, 2), 'CORRUPT SCRIPT\n');
  // onInstruction sees every instruction of every method, in order.
  const seen = [];
  disassembleScript(script, lookups, { onInstruction: (inst) => seen.push(inst.offset) });
  assert.equal(seen.length, 38);
  assert.deepEqual(seen.slice(0, 3), [0x0c, 0x0e, 0x0f]);
  assert.equal(seen.at(-1), 0x57);
});

test('sci0: listing without lookups still works', () => {
  const game = loadTemplateGame('sci0');
  const script = new GameLookups(game).getScript(1);
  const text = disassembleScript(script, null);
  assert.match(text, /\(instance public rm001 of \n/);
  assert.match(text, /callk kernel_37 2 /);
  assert.match(text, /super class_58 4 /);
  assert.match(text, /lofss \$00aa \/\/ LOOKUP_ERROR/);
  assert.match(text, /bnt code_0056 /);
});

test('sci11: a public procedure of Main', () => {
  const game = loadTemplateGame('sci11');
  const lookups = new GameLookups(game);
  const main = lookups.getScript(0);
  assert.equal(lookups.publicExportName(0, 1), 'Btest');
  assert.equal(disassembleFunction(main, lookups, main.exports[1]), BTEST);
  const text = disassembleScript(main, lookups);
  assert.ok(text.includes(`// EXPORTED procedure #1 (Btest)\n(procedure proc_0110\n${BTEST})\n\n`));
  assert.ok(text.includes('(class public SQ5 of Game\n'));
  assert.ok(text.includes('    string_064d "SQ5"\n'));
  // rm110::init starts with AddPolygonsToRoom(@P_Default110) and (super:init()).
  const room = lookups.getScript(110);
  const init = disassembleFunction(room, lookups, room.objects[0].methodOffsets[0], { object: room.objects[0] });
  assert.ok(init.startsWith([
    '  0010:78               push1 ',
    '  0011:5b 02 00           lea 2 0 ',
    '  0014:36                push ',
    '  0015:45 0d 02         callb procedure_000d 2 // AddPolygonsToRoom ',
    '',
    '  0018:39 6e            pushi 6e // $6e init',
    '  001a:76               push0 ',
    '  001b:57 45 04         super Rm 4 ',
    '',
  ].join('\n')));
});

test('decodeFunction: structured form', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  const script = lookups.getScript(1);
  const roomScript = findObjectByName(script, 'RoomScript');
  const fn = decodeFunction(script, roomScript.methodOffsets[0]);
  assert.equal(fn.begin, 0x3b);
  assert.equal(fn.end, 0x58);
  assert.equal(fn.codeEnd, 0x57, 'the byte after the final ret is padding');
  assert.equal(fn.complete, true);
  assert.equal(fn.error, null);
  assert.deepEqual(fn.labels, [0x56]);
  assert.deepEqual(fn.badBranches, []);
  assert.deepEqual(fn.instructions.map((i) => i.name),
    ['pushi', 'push1', 'lsp', 'super', 'push1', 'lofss', 'callk', 'bnt', 'push1', 'lofss', 'calle', 'ret', 'bnot']);
  fn.instructions.forEach((inst, i) => {
    assert.equal(inst.index, i);
    if (i) assert.equal(inst.offset, fn.instructions[i - 1].offset + fn.instructions[i - 1].length);
  });
  const bnt = fn.instructions[7];
  assert.deepEqual(
    { offset: bnt.offset, opcode: bnt.opcode, name: bnt.name, operands: bnt.operands, length: bnt.length, branchTarget: bnt.branchTarget },
    { offset: 0x4a, opcode: Opcode.BNT, name: 'bnt', operands: [0x0a], length: 2, branchTarget: 0x56 },
  );
  const lofss = fn.instructions[5];
  assert.equal(lofss.target, script.saids[0].offset);
  assert.deepEqual([...lofss.operandTypes], [OperandType.OFFS]);
  const calle = fn.instructions[10];
  assert.deepEqual(calle.operands, [979, 0, 2]);
  assert.deepEqual(describeInstruction(script, calle, lookups, roomScript), { operands: ['3d3', 'procedure_0000', '2'], comment: '// Print ' });
  assert.deepEqual(describeInstruction(script, lofss, lookups, roomScript), { operands: ['$005c'], comment: '// look' });
  assert.deepEqual(describeInstruction(script, fn.instructions[6], lookups), { operands: ['Said', '2'], comment: '' });
  assert.deepEqual(describeInstruction(script, fn.instructions[2], lookups), { operands: ['param1'], comment: '' });
  assert.equal(formatInstruction(script, bnt, lookups, roomScript), '  004a:31 0a              bnt code_0056 ');
  // An explicit end and a bad offset.
  assert.equal(decodeFunction(script, 0x3b, { end: 0x43 }).instructions.length, 4);
  const bad = decodeFunction(script, 2);
  assert.equal(bad.instructions.length, 0);
  assert.ok(bad.error);
  // A cut in the middle of an instruction is reported, not thrown.
  const cut = decodeFunction(script, 0x3b, { end: 0x42 });
  assert.equal(cut.complete, false);
  assert.ok(cut.error);
});

test('variable names and string escaping', () => {
  assert.equal(getLocalVariableName(3), 'local3');
  assert.equal(getLocalVariableName(3, 0), 'global3');
  assert.equal(getGlobalVariableName(7), 'global7');
  assert.equal(getTempVariableName(0), 'temp0');
  assert.equal(getParamVariableName(2), 'param2');
  assert.equal(escapeQuotedString('a "b"\n\tc\\'), 'a \\"b\\"\\n\\tc\\\\');
});

for (const which of ['sci0', 'sci11']) {
  test(`${which}: every function decodes exactly and every name resolves`, () => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    const stats = { scripts: 0, functions: 0, instructions: 0, kernels: 0, calls: 0, classes: 0, offsets: 0, properties: 0 };
    const sourceHas = (source, name) => new RegExp(`(^|\\W)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\W|$)`).test(source);
    for (const n of lookups.getScriptNumbers()) {
      const script = lookups.getScript(n);
      const sl = lookups.forScript(script);
      const source = game.readTextFile(lookups.getSCOPath(n).replace(/\.sco$/, '.sc'));
      assert.ok(source, `source of script ${n}`);
      const check = verifyScriptCode(script);
      assert.deepEqual(check.problems, [], `script ${n}`);
      assert.deepEqual(check.anomalies, [], `script ${n}`);
      stats.scripts++;
      stats.functions += check.functions;

      const codePointers = getCodePointers(script);
      const entries = getCodeEntryPoints(script);
      assert.deepEqual([...new Set(entries.map((e) => e.offset))], codePointers);
      // The functions tile the code: each starts where the previous one ended.
      const section = script.codeSections;
      codePointers.forEach((offset, i) => {
        const fn = decodeFunction(script, offset, { codePointers });
        assert.equal(fn.complete, true, `script ${n} function ${offset}`);
        const next = codePointers[i + 1];
        const sectionEnd = section.find((s) => offset >= s.begin && offset < s.end).end;
        assert.equal(fn.end, next !== undefined && next < sectionEnd ? next : sectionEnd);
        // (Past codeEnd there is padding, or a procedure nothing calls, e.g. in the SCI0 template's script 973.)
        assert.ok(fn.codeEnd > fn.begin && fn.codeEnd <= fn.end, `script ${n} function ${offset}`);
        const starts = new Set(fn.instructions.map((inst) => inst.offset));
        for (const label of fn.labels) assert.ok(starts.has(label), `script ${n}: label ${label}`);
        const owner = entries.find((e) => e.offset === offset && e.kind === 'method')?.object ?? null;
        for (const inst of fn.instructions) {
          if (inst.offset >= fn.codeEnd) break;
          stats.instructions++;
          assert.notEqual(opcodeNames[inst.opcode], 'INVALID', `script ${n} @${inst.offset}`);
          const where = `script ${n} @${inst.offset.toString(16)} ${inst.name}`;
          switch (inst.opcode) {
            case Opcode.CALLK: {
              // Every kernel call names a kernel function that the source of this script mentions.
              const name = sl.kernelName(inst.operands[0]);
              assert.ok(!name.startsWith('kernel_'), where);
              assert.ok(sourceHas(source, name), `${where}: ${name} not in source`);
              stats.kernels++;
              break;
            }
            case Opcode.CALLB:
            case Opcode.CALLE: {
              // Every public call resolves through the .sco files to a procedure the source mentions.
              const name = inst.opcode === Opcode.CALLB ? sl.publicExportName(0, inst.operands[0]) : sl.publicExportName(inst.operands[0], inst.operands[1]);
              assert.ok(name, where);
              assert.ok(sourceHas(source, name), `${where}: ${name} not in source`);
              stats.calls++;
              break;
            }
            case Opcode.CALL:
              assert.ok(codePointers.includes(inst.target), where);
              break;
            case Opcode.CLASS:
            case Opcode.SUPER: {
              const species = inst.operands[0];
              assert.ok(sl.className(species), where);
              if (inst.opcode === Opcode.CLASS) {
                // The .sco of the defining script has the class's source name.
                const sourceName = getSCOClassBySpecies(lookups.getSCO(lookups.getSpeciesScriptNumber(species)), species).name;
                assert.ok(sourceHas(source, sourceName), `${where}: ${sourceName} not in source`);
              }
              stats.classes++;
              break;
            }
            case Opcode.LOFSA:
            case Opcode.LOFSS:
              assert.ok(lookupOffset(script, inst.target), `${where} -> ${inst.target}`);
              stats.offsets++;
              break;
            default:
              if (inst.operandTypes[0] === OperandType.PROP) {
                if (owner) {
                  assert.ok(!sl.propertyName(owner, inst.operands[0]).startsWith('--'), where);
                  stats.properties++;
                } else {
                  // Only a procedure declared "of" a class may use properties (CueClient in the Timer scripts).
                  assert.match(source, /\(procedure\s*\([^)]*\)\s*of\s+\w+/, `${where}: property access outside a method`);
                }
              } else if (inst.operandTypes[0] === OperandType.VAR && (inst.opcode & 3) === 1) {
                assert.ok(inst.operands[0] < script.localVars.length, `${where}: local ${inst.operands[0]}`);
              }
              break;
          }
        }
      });

      const text = disassembleScript(script, lookups);
      for (const marker of ['LOOKUP_ERROR', 'CORRUPT SCRIPT', 'UNKNOWN-PROP', "Can't get properties", 'kernel_']) {
        assert.ok(!text.includes(marker), `script ${n}: ${marker}`);
      }
      // One "(method" per method, one "(procedure" per exported / local procedure.
      const methodCount = script.objects.reduce((a, o) => a + o.methodSelectors.length, 0);
      assert.equal(text.split('\n    (method (').length - 1, methodCount, `script ${n} methods`);
      assert.equal(text.split('\n(procedure proc_').length - 1, entries.filter((e) => e.kind !== 'method').length, `script ${n} procedures`);
    }
    assert.ok(stats.functions > 350 && stats.instructions > 12000 && stats.kernels > 200 && stats.calls > 50, JSON.stringify(stats));
  });
}

for (const which of ['sci0', 'sci11']) {
  test(`${which}: re-encoding every instruction reproduces the code`, () => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    let count = 0;
    let otherForm = 0;
    for (const n of lookups.getScriptNumbers()) {
      const script = lookups.getScript(n);
      const codePointers = getCodePointers(script);
      for (const offset of codePointers) {
        const fn = decodeFunction(script, offset, { codePointers });
        for (const inst of fn.instructions) {
          if (inst.offset >= fn.codeEnd) break;
          const bytes = encodeInstruction(script.version, inst.opcode, inst.rawOperands, !inst.byteForm);
          assert.deepEqual(bytes, script.bytes.slice(inst.offset, inst.offset + inst.length), `script ${n} @${inst.offset}`);
          count++;
          // The byte/word choice is the one SCICompanion's code generator makes...
          if (needsWordForm(script.version, inst.opcode, inst.operands) !== !inst.byteForm) {
            // ...except that the build which compiled the SCI1.1 template wrote negative immediates as words.
            assert.ok(which === 'sci11' && (inst.opcode === Opcode.LDI || inst.opcode === Opcode.PUSHI)
              && !inst.byteForm && inst.operands[0] >= 0xff80, `script ${n} @${inst.offset} ${inst.name}`);
            otherForm++;
          }
        }
      }
    }
    assert.ok(count > 13000, `${count} instructions`);
    if (which === 'sci0') assert.equal(otherForm, 0);
  });
}

test('summarizeScript', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  const script = lookups.getScript(1);
  const text = summarizeScript(script);
  assert.ok(text.startsWith([
    'Script: 1', '', '0 script variables.', '------------------------------', '1 exports.',
    '------------------------------', '    $6c', '', '2 objects.', '------------------------------',
    'public instance@$66', 'properties:', '', 'methods:', '    57 @c', '', 'instance@$a4', 'properties:', '', 'methods:', '    6f @3b', '',
  ].join('\n')));
  assert.ok(text.includes('\n[0000]: [0007] [0008]\n01 00 6c 00 \n'));
  assert.ok(text.includes('\n[00d0]: [0005] [002e]\n52 6f 6f 6d 53 63 72 69 70 74 00 59 6f 75 20 61 \n'));
  assert.ok(summarizeScript(script, { eol: '\r\n' }).startsWith('Script: 1\r\n\r\n0 script variables.\r\n'));
  // A class lists its property selector : value pairs.
  const obj = lookups.getScript(999).objects[0];
  assert.ok(summarizeObject(obj).startsWith('class@$'));
  assert.ok(summarizeObject(obj).includes('properties:\n    0 : 0\n    1 : ffff\n    2 : 8000\n'));
  // SCI1.1 scripts have no sections, just the object tables.
  const sci11 = new GameLookups(loadTemplateGame('sci11'));
  assert.match(summarizeScript(sci11.getScript(110)), /^Script: 110\n\n11 script variables\./);
});

// ---- opt-in: real games --------------------------------------------------------------------------

const extra = listExtraGameFolders();
test('extra games: every function of every script disassembles', { skip: extra.length === 0 && 'SCI_TEST_GAMES not set' }, () => {
  for (const dir of extra) {
    const game = new Game(readFolder(dir));
    const lookups = new GameLookups(game);
    const stats = { scripts: 0, functions: 0, instructions: 0, anomalies: 0, lofs: 0, unresolved: 0 };
    for (const n of lookups.getScriptNumbers()) {
      const script = lookups.getScript(n);
      if (!script) continue; // unreadable resources are reported by compiled-script.test.js
      stats.scripts++;
      const check = verifyScriptCode(script);
      assert.deepEqual(check.problems, [], `${dir} script ${n}`);
      stats.functions += check.functions;
      stats.instructions += check.instructions;
      stats.anomalies += check.anomalies.length;
      const text = disassembleScript(script, lookups);
      assert.ok(!text.includes('CORRUPT SCRIPT'), `${dir} script ${n}`);
      stats.lofs += (text.match(/ lofs[as] /g) ?? []).length;
      stats.unresolved += text.split('LOOKUP_ERROR').length - 1;
      assert.ok(summarizeScript(script).startsWith(`Script: ${n}\n`));
    }
    // Known Sierra defects (branches that leave their function) are rare. Unresolved lofsa/lofss offsets
    // would mean the addressing mode or the object/string tables were read wrong; a few can come from stale
    // scripts left in a game (the Ms. Astro Chicken demo has two compiled for an older interpreter).
    assert.ok(stats.anomalies <= 3, `${dir}: ${JSON.stringify(stats)}`);
    assert.ok(stats.unresolved * 10 <= stats.lofs, `${dir}: ${JSON.stringify(stats)}`);
    if (stats.scripts) assert.ok(stats.functions > 0 && stats.instructions > 0, `${dir}: ${JSON.stringify(stats)}`);
  }
});
