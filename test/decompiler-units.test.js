// Unit tests for the pieces of the decompiler that can be exercised without a whole script:
// configuration, variable ranges, name suggestions, instruction decoding, the touch-ups and the checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import {
  parseDecompilerIni, DecompilerConfig, createDecompilerConfig, DEFAULT_DECOMPILER_INI, DEFAULT_GAME_SH,
  calculateVariableRanges, verifyFunctionBody, collectInstructionFacts, collectSyntaxFacts, compareFacts,
} from '../src/lib/script/decompiler/index.js';
import {
  convertToInstructions, withDummy, determineIfFunctionReturnsValue, figureOutParameterCount, getTempVariableRoom,
} from '../src/lib/script/decompiler/instructions.js';
import { ControlFlowGraph, CFGNodeType, obtainInstructionSequence } from '../src/lib/script/decompiler/control-flow.js';
import { resolveSuggestion, isUndetermined, autoDetectVariableNames } from '../src/lib/script/decompiler/names.js';
import { massageProcedureCalls } from '../src/lib/script/decompiler/special-cases.js';
import { cleanUpFunctionBody } from '../src/lib/script/decompiler/ast-builder.js';
import { Opcode, encodeInstruction } from '../src/lib/script/opcodes.js';
import { createSCO } from '../src/lib/script/sco.js';

const version = loadTemplateGame('sci0').version;

/** Assembles [opcode, ...operands] rows; a string operand is a label, "name:" rows define labels. */
function assemble(rows) {
  const sizes = [];
  const labels = new Map();
  let offset = 0;
  for (const row of rows) {
    if (typeof row === 'string') { labels.set(row.replace(/:$/, ''), offset); sizes.push(0); continue; }
    const [opcode, ...operands] = row;
    const size = encodeInstruction(version, opcode, operands.map((o) => (typeof o === 'string' ? 0 : o)), typeof operands[0] === 'string' ? true : undefined).length;
    sizes.push(size);
    offset += size;
  }
  const bytes = [];
  rows.forEach((row, i) => {
    if (typeof row === 'string') return;
    const [opcode, ...operands] = row;
    const isLabel = typeof operands[0] === 'string';
    const resolved = operands.map((o) => (typeof o === 'string' ? (labels.get(o) - (bytes.length + sizes[i])) & 0xffff : o));
    bytes.push(...encodeInstruction(version, opcode, resolved, isLabel ? true : undefined));
  });
  return Uint8Array.from(bytes);
}

const O = Opcode;

test('parseDecompilerIni reads tables, quoted keys, strings and multi-line arrays', () => {
  const tables = parseDecompilerIni([
    '# a comment',
    '[methodParameterNames]',
    'doVerb = "theVerb"   # trailing comment',
    'setScript = [ "theScript",',
    '   "sendParams" ]',
    '[methodParameterNames.Cycle]',
    'init = "theClient"',
    '[commonSwitchValueTypes]',
    '"pEvent.message" = "evMsgType"',
  ].join('\n'));
  assert.equal(tables.get('methodParameterNames').get('doVerb'), 'theVerb');
  assert.deepEqual(tables.get('methodParameterNames').get('setScript'), ['theScript', 'sendParams']);
  assert.equal(tables.get('methodParameterNames').has('init'), false);
  assert.equal(tables.get('methodParameterNames.Cycle').get('init'), 'theClient');
  assert.equal(tables.get('commonSwitchValueTypes').get('pEvent.message'), 'evMsgType');
  assert.throws(() => parseDecompilerIni('[a]\nx = 5\n'), /line 2: expected a string or an array/);
  assert.throws(() => parseDecompilerIni('x "y"'), /line 1: expected '='/);
});

test('the built-in configuration: Decompiler.ini and the defines of sci.sh / keys.sh', () => {
  assert.match(DEFAULT_DECOMPILER_INI, /\[methodParameterNames\]/);
  assert.match(DEFAULT_GAME_SH, /SCI Game Header/);
  const names = ['x', 'y', 'doit', 'at'];
  const config = new DecompilerConfig({ version, selectorName: (i) => names[i] ?? '' });
  assert.equal(config.error, '');
  assert.deepEqual(config.getParameterNamesFor('Rm', 'handleEvent'), ['pEvent']);
  assert.deepEqual(config.getParameterNamesFor('Actor', 'setMotion'), ['theMover', 'sendParams']);
  assert.deepEqual(config.getParameterNamesFor('Actor', 'noSuchMethod'), []);
  assert.ok(config.isBitfieldProperty('signal'));
  assert.ok(!config.isBitfieldProperty('x'));
  assert.ok(config.isTextResourceTupleProcedure('Print'));
  assert.equal(config.enumLists.get('evType').get(4), 'evKEYBOARD');
  assert.equal(config.enumLists.get('rsType').get(0x80), 'rsVIEW');

  // Kernel parameters: (Load 128 5) -> (Load rsVIEW 5); method parameters: (obj respondsTo: 2) -> #doit.
  const load = { type: 'ProcedureCall', name: 'Load', args: [{ type: 'PropertyValue', kind: 'number', value: 0x80 }, { type: 'PropertyValue', kind: 'number', value: 5 }] };
  config.resolveProcedureCallParameterTypes(load);
  assert.deepEqual(load.args.map((a) => a.value), ['rsVIEW', 5]);
  const responds = { type: 'SendParam', selector: 'respondsTo', isMethod: true, args: [{ type: 'PropertyValue', kind: 'number', value: 2 }] };
  config.resolveMethodCallParameterTypes(responds);
  assert.deepEqual(responds.args[0], { type: 'PropertyValue', kind: 'selector', value: 'doit' });

  // A switch on (pEvent type?) gets event type names for its case values.
  const sw = {
    type: 'Switch',
    value: { type: 'SendCall', name: 'pEvent', target: null, params: [{ type: 'SendParam', selector: 'type', isMethod: false, args: [] }] },
    cases: [
      { type: 'Case', value: { type: 'PropertyValue', kind: 'number', value: 4 }, isDefault: false, body: [] },
      { type: 'Case', value: { type: 'PropertyValue', kind: 'number', value: 12345 }, isDefault: false, body: [] },
      { type: 'Case', value: null, isDefault: true, body: [] },
    ],
    switchTo: false,
  };
  config.resolveSwitchStatementValues(sw);
  assert.deepEqual(sw.cases.map((c) => c.value && c.value.value), ['evKEYBOARD', 12345, null]);
  const compare = {
    type: 'BinaryOp', operator: '==', left: { type: 'PropertyValue', kind: 'number', value: 1 }, right: { type: 'PropertyValue', kind: 'token', value: 'pEventType' },
  };
  config.resolveBinaryOpValues(compare);
  assert.equal(compare.left.value, 'evMOUSEBUTTON');

  // SCI1.1 has other defines; a broken ini is reported, not thrown.
  const sci11 = createDecompilerConfig(loadTemplateGame('sci11'));
  assert.equal(sci11.enumLists.get('msgType').get(0), 'msgGET');
  const broken = new DecompilerConfig({ iniText: '[enums]\nx = 5' });
  assert.match(broken.error, /Decompiler.ini line 2/);
  assert.deepEqual(broken.getParameterNamesFor('', 'handleEvent'), []);
  // The game's own src/Decompiler.ini wins over the built-in one.
  const game = loadTemplateGame('sci0');
  game.writeTextFile('src/Decompiler.ini', '[methodParameterNames]\nhandleEvent = "theEvent"\n');
  assert.deepEqual(createDecompilerConfig(game).getParameterNamesFor('', 'handleEvent'), ['theEvent']);
});

test('calculateVariableRanges: arrays absorb the unused variables after them', () => {
  const ranges = (usage, count) => calculateVariableRanges(new Map(usage), count).map((r) => [r.index, r.arraySize]);
  assert.deepEqual(ranges([], 0), []);
  assert.deepEqual(ranges([], 3), [[0, 3]]);
  assert.deepEqual(ranges([[0, false], [1, false], [2, false]], 3), [[0, 1], [1, 1], [2, 1]]);
  // An indexed variable takes the unused ones that follow; a plain one is followed by an "unused" array.
  assert.deepEqual(ranges([[0, true], [4, false]], 8), [[0, 4], [4, 1], [5, 3]]);
  assert.deepEqual(ranges([[2, false]], 4), [[0, 2], [2, 1], [3, 1]]);
  assert.deepEqual(ranges([[1, true], [9, false]], 4), [[0, 1], [1, 3]]);
});

test('name suggestions', () => {
  assert.ok(isUndetermined('temp0') && isUndetermined('param12') && isUndetermined('local3') && isUndetermined('global100'));
  assert.ok(!isUndetermined('temp') && !isUndetermined('theTemp1') && !isUndetermined('paramTotal') && !isUndetermined('globals'));
  assert.equal(resolveSuggestion({ partOne: 'client', partTwo: '' }, 'temp0', null), 'theClient');
  assert.equal(resolveSuggestion({ partOne: 'gEgo', partTwo: 'x' }, 'temp1', null), 'gEgoX');
  assert.equal(resolveSuggestion({ partOne: 'new', partTwo: 'Event' }, 'temp1', null), 'newEvent');
  assert.equal(resolveSuggestion({ partOne: 'client', partTwo: '' }, 'global5', null), 'gClient');
  assert.equal(resolveSuggestion({ partOne: 'self', partTwo: 'b-moveCnt' }, 'local2', { isInstance: true, superClass: 'Motion', name: 'mover' }), 'motionB_moveCnt');
  assert.equal(resolveSuggestion({ partOne: 'self', partTwo: '' }, 'temp0', { isInstance: false, superClass: 'Obj', name: 'Timer' }), 'theTimer');
});

function assignment(target, value) {
  return { type: 'Assignment', operator: '=', target: { type: 'LValue', name: target, indexer: null }, value };
}
const tok = (value) => ({ type: 'PropertyValue', kind: 'token', value });
const num = (value) => ({ type: 'PropertyValue', kind: 'number', value });

test('autoDetectVariableNames: object file names, ini parameter names, propagation, collisions', () => {
  const method = {
    type: 'MethodDefinition',
    name: 'handleEvent',
    params: [{ type: 'FunctionParameter', name: 'param1' }],
    temps: [{ type: 'VariableDecl', name: 'temp0', size: 1, unspecifiedSize: true, initializers: [] },
      { type: 'VariableDecl', name: 'temp1', size: 1, unspecifiedSize: true, initializers: [] }],
    body: [
      assignment('temp0', tok('param1')),
      assignment('temp1', { type: 'SendCall', name: 'temp0', target: null, params: [{ type: 'SendParam', selector: 'type', isMethod: false, args: [] }] }),
      assignment('global7', tok('temp1')),
      assignment('local0', tok('global35')),
      { type: 'ProcedureCall', name: 'Foo', args: [tok('global39'), tok('local1')] },
    ],
  };
  const model = {
    classes: [{ type: 'ClassDefinition', name: 'rm1', superClass: 'Rm', isInstance: true, methods: [method] }],
    procedures: [],
    locals: [{ type: 'VariableDecl', name: 'local0', size: 1, unspecifiedSize: true, initializers: [], index: 0 },
      { type: 'VariableDecl', name: 'local1', size: 1, unspecifiedSize: true, initializers: [], index: 1 }],
  };
  const mainSCO = createSCO(0);
  for (let i = 0; i < 40; i++) mainSCO.variables.push(`global${i}`);
  mainSCO.variables[35] = 'global39'; // a project that calls global 35 "global39" (the SCI1.1 template game does)
  const scriptSCO = createSCO(1);
  scriptSCO.variables.push('', 'counter');
  const config = new DecompilerConfig({ version });
  const renames = autoDetectVariableNames(model, config, mainSCO, scriptSCO, () => true);
  assert.equal(method.params[0].name, 'pEvent'); // Decompiler.ini
  assert.deepEqual(method.temps.map((t) => t.name), ['thePEvent', 'thePEventType']);
  assert.deepEqual(renames, [['global7', 'gThePEventType']]);
  assert.equal(mainSCO.variables[7], 'gThePEventType'); // recorded for the scripts decompiled earlier
  assert.deepEqual(model.locals.map((l) => l.name), ['theGlobal39', 'counter']);
  // global 35 has the name the object file gives it; the real global 39 must not end up with the same name.
  assert.equal(method.body[3].value.value, 'global39');
  assert.deepEqual(method.body[4].args.map((a) => a.value), ['global39_2', 'counter']);

  // Without detection only the given names are applied.
  const plain = { type: 'ProcedureDefinition', name: 'p', params: [], temps: [], body: [assignment('temp0', tok('gEgo')), assignment('local1', num(1))] };
  autoDetectVariableNames({ classes: [], procedures: [plain], locals: [] }, null, null, scriptSCO, () => true, { detect: false });
  assert.equal(plain.body[0].target.name, 'temp0');
});

test('convertToInstructions finds the end of a function and deals with bad branches', () => {
  // if (param1) return 1; return 0 - followed by an alignment byte and another function.
  const bytes = assemble([
    [O.LAP, 1], [O.BNT, 'else'], [O.LDI, 1], [O.RET], 'else:', [O.LDI, 0], [O.RET], [O.BNOT], [O.LDI, 99], [O.RET],
  ]);
  const converted = convertToInstructions(bytes, version, 0, bytes.length, true, null);
  assert.deepEqual(converted.code.map((i) => i.opcode), [O.LAP, O.BNT, O.LDI, O.RET, O.LDI, O.RET]);
  assert.equal(converted.code[1].branch, 4);
  const code = withDummy(converted.code);
  assert.equal(code[0].opcode, O.INDETERMINATE);
  assert.equal(code[2].branch, 5);
  assert.equal(determineIfFunctionReturnsValue(code), true);
  assert.equal(figureOutParameterCount(version, code), 1);
  assert.equal(getTempVariableRoom(code), 0);

  // A branch out of the code: fatal with abortOnError, otherwise patched into a load of the same size.
  const bad = Uint8Array.from([...assemble([[O.LDI, 1]]), 0x30, 0x00, 0x70, ...assemble([[O.RET]])]);
  assert.equal(convertToInstructions(bad, version, 0, bad.length, true, null), null);
  const warnings = [];
  const patched = convertToInstructions(bad, version, 0, bad.length, false, warnings);
  assert.deepEqual(patched.code.map((i) => [i.opcode, i.size]), [[O.LDI, 2], [O.LDI, 3], [O.RET, 1]]);
  assert.equal(patched.code[1].operands[0], 0xbaad);
  assert.match(warnings[0], /Bad branch at 0x0002/);

  // No value before the ret: a function that doesn't return one.
  const plain = withDummy(convertToInstructions(assemble([[O.LINK, 2], [O.PUSHI, 5], [O.SAT, 1], [O.RET]]), version, 0, 100, true, null).code);
  assert.equal(determineIfFunctionReturnsValue(plain), false);
  assert.equal(getTempVariableRoom(plain), 2);
});

test('control flow: an if / else and a while loop are structured', () => {
  const structure = (rows) => {
    const code = withDummy(convertToInstructions(assemble(rows), version, 0, 1000, true, null).code);
    const cfg = new ControlFlowGraph(code, { contextName: 'test' });
    assert.equal(cfg.generate(), true, cfg.describeError());
    const types = [];
    const walk = (node) => { types.push(node.typeName); for (const child of node.children) walk(child); };
    walk(cfg.main);
    return { cfg, types, code };
  };
  // (if param1 (= temp0 1) else (= temp0 2)) (return temp0)
  const ifElse = structure([
    [O.LAP, 1], [O.BNT, 'else'], [O.LDI, 1], [O.SAT, 0], [O.JMP, 'end'], 'else:', [O.LDI, 2], [O.SAT, 0], 'end:', [O.LAT, 0], [O.RET],
  ]);
  assert.equal(ifElse.types.filter((t) => t === 'If').length, 1);
  assert.equal(ifElse.cfg.main.type, CFGNodeType.Main);
  // The instructions that produce what the bnt consumes start at the lap.
  assert.deepEqual(obtainInstructionSequence(ifElse.code, 2, 1), { success: true, begin: 1 });

  // (while (> param1 0) (-- param1)) (return)
  const loop = structure([
    'top:', [O.LSP, 1], [O.LDI, 0], [O.GT], [O.BNT, 'end'], [O.nAP, 1], [O.JMP, 'top'], 'end:', [O.RET],
  ]);
  assert.equal(loop.types.filter((t) => t === 'Loop').length, 1);
  assert.match(loop.cfg.dump(), /Loop/);

  // A loop that is entered in two places can't be structured, nor can a function that never gets to its ret:
  // generate() says so instead of throwing.
  for (const rows of [
    [[O.LAP, 1], [O.BNT, 'mid'], 'top:', [O.nAP, 1], 'mid:', [O.LAP, 1], [O.BT, 'top'], [O.RET]],
    ['top:', [O.LDI, 1], [O.JMP, 'top'], [O.RET]],
  ]) {
    const code = withDummy(convertToInstructions(assemble(rows), version, 0, 1000, true, null).code);
    const cfg = new ControlFlowGraph(code);
    assert.equal(cfg.generate(), false);
    assert.notEqual(cfg.describeError(), '');
  }
});

test('cleanUpFunctionBody: De Morgan in conditions, hex for bit operations', () => {
  const body = [{
    type: 'If',
    condition: {
      type: 'UnaryOp',
      operator: 'not',
      operand: { type: 'BinaryOp', operator: 'and', left: tok('a'), right: { type: 'BinaryOp', operator: '&', left: tok('b'), right: num(4) } },
    },
    thenBody: [{ type: 'BinaryOp', operator: '+', left: tok('a'), right: { type: 'PropertyValue', kind: 'number', value: 0xfffe, negative: true } }],
    elseBody: null,
  }];
  cleanUpFunctionBody(body, null);
  const condition = body[0].condition;
  assert.equal(condition.operator, 'or');
  assert.equal(condition.left.operator, 'not');
  assert.equal(condition.right.operand.right.hex, true);
  assert.equal(body[0].thenBody[0].right.negative, true);
});

test('special cases: Print parameters and text tuples', () => {
  const selectors = { 10: 'at', 11: 'title', 12: 'font' };
  const lookups = {
    scriptNumber: 100,
    config: new DecompilerConfig({ version }),
    textResource: (index) => (index === 4 ? 'Hello\nthere' : ''),
    realSelectorName: (index) => selectors[index] ?? '',
  };
  const print = () => ({ type: 'ProcedureCall', name: 'Print', args: [num(100), num(4), num(10), num(0xffff), num(20), num(11), tok('local1'), num(99)] });
  const body = [{ type: 'If', condition: tok('a'), thenBody: [print(), tok('b')], elseBody: null }];
  massageProcedureCalls(body, lookups, false);
  const call = body[0].thenBody[0];
  assert.deepEqual(call.args.map((a) => `${a.kind}:${a.value}`), ['number:100', 'number:4', 'selector:at', 'number:65535', 'number:20', 'selector:title', 'token:local1', 'number:99']);
  // The text is added as a comment after the statement.
  assert.deepEqual(body[0].thenBody[1], { type: 'Comment', kind: 'indented', text: '; Hello\n; there' });
  assert.equal(body[0].thenBody.length, 3);

  const body2 = [print()];
  massageProcedureCalls(body2, lookups, true);
  assert.deepEqual(body2[0].args.slice(0, 2).map((a) => `${a.kind}:${a.value}`), ['resourceString:Hello\nthere', 'selector:at']);
  assert.equal(body2.length, 1);
});

test('verification: lost and duplicated instructions; facts of code and source', () => {
  // (Foo 1) (return)   as: pushi 1; pushi 1; callk 0, 2; ret
  const code = withDummy(convertToInstructions(assemble([[O.PUSH1], [O.PUSHI, 7], [O.CALLK, 3, 2], [O.RET]]), version, 0, 100, true, null).code);
  const all = new Map([[1, 1], [2, 1], [3, 1], [4, 1]]);
  assert.equal(verifyFunctionBody(code, all, new Set()), null);
  assert.match(verifyFunctionBody(code, new Map([[4, 1]]), new Set()), /instruction at 0003 was lost/);
  assert.match(verifyFunctionBody(code, new Map([[3, 2], [4, 1]]), new Set()), /would be executed 2 times/);
  assert.equal(verifyFunctionBody(code, new Map([[3, 1]]), new Set([4])), null);

  const lookups = {
    kernelName: (i) => `kernel${i}`, selectorName: (i) => `sel${i}`, variableName: (scope, index) => `v${scope}_${index}`,
    className: () => '', propertyName: (o) => `prop${o}`, lookupScriptThing: () => null,
    possiblyMissingPublicProcedureName: (s, i) => `proc${s}_${i}`,
  };
  const facts = collectInstructionFacts(code, lookups);
  assert.deepEqual([...facts.calls], ['kernel3']);
  assert.deepEqual([...facts.constants], [7]); // the 1 is the parameter count
  const source = collectSyntaxFacts([{ type: 'ProcedureCall', name: 'kernel3', args: [num(7)] }, { type: 'Return', value: null }]);
  assert.deepEqual(compareFacts(facts, source), []);
  const wrong = collectSyntaxFacts([{ type: 'ProcedureCall', name: 'kernel4', args: [num(8)] }]);
  assert.deepEqual(compareFacts(facts, wrong), [
    'calls only in the code: kernel3', 'calls only in the source: kernel4', 'constants only in the code: 7', 'constants only in the source: 8',
  ]);
});
