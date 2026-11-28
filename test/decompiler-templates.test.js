// The decompiler against the two template games, which ship source and compiled scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { GameLookups } from '../src/lib/script/lookups.js';
import {
  decompileScript, collectInstructionFacts, collectSyntaxFacts, compareFacts,
} from '../src/lib/script/decompiler/index.js';
import { parseScript, astDiff, findAll } from '../src/lib/script/syntax/index.js';
import { getSCOExportName } from '../src/lib/script/sco.js';
import { ResourceType } from '../src/lib/core/resource-types.js';

const LF = '\n';

// What the decompiler is expected to achieve on the template games.
// SCI1.1: seven functions are (asm ...) blocks in the shipped source too - SCICompanion's decompiler, which
// produced that source from Space Quest 5, could not structure them. Three of those are structured here
// (Gauge::doit, DText::handleEvent, ScrollableInventory::retreat: loops with several conditional jumps back
// to the top); the other four remain. InRect is different: its source is structured, but compiling it gives a
// compound condition whose second term contains an if expression, a shape the control flow analysis (like
// SCICompanion's) does not recognize.
const EXPECTED = {
  sci0: { scripts: 31, functions: 393, fallback: [] },
  sci11: {
    scripts: 86,
    functions: 878,
    fallback: ['InventoryBase::doit', '_EditablePolygon::check', 'SaveRestoreDialog::doit', 'GetDirectory', 'InRect'],
  },
};

/** The text of one method / procedure: from its opening line to the line that closes it. */
function functionText(text, opening) {
  const lines = text.split(LF);
  const start = lines.findIndex((line) => line.trimStart().startsWith(opening));
  assert.ok(start >= 0, `no line starts with ${opening}`);
  const indent = lines[start].length - lines[start].trimStart().length;
  const close = `${lines[start].slice(0, indent)})`;
  const end = lines.findIndex((line, i) => i > start && line === close);
  return lines.slice(start, end + 1).map((line) => line.slice(indent)).join(LF);
}

for (const which of ['sci0', 'sci11']) {
  test(`${which}: every script decompiles into source that parses, and says the same as its instructions`, (t) => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    const before = game.changedFiles.size;
    const totals = { scripts: 0, functions: 0, decompiled: 0, fallback: 0 };
    const fallbacks = [];
    let slowest = 0;
    const started = performance.now();
    for (const number of lookups.getScriptNumbers()) {
      const problems = [];
      const start = performance.now();
      const result = decompileScript(game, number, {
        lookups,
        onFunction: (f) => {
          if (!f.structured) return;
          // The independent check: what the instructions refer to against what the syntax tree refers to.
          const differences = compareFacts(collectInstructionFacts(f.code, f.lookups), collectSyntaxFacts(f.body));
          if (differences.length) problems.push(`${f.owner}::${f.name}: ${differences.join('; ')}`);
        },
      });
      slowest = Math.max(slowest, performance.now() - start);
      assert.ok(result.script, `script ${number}: ${result.warnings.join(LF)}`);
      assert.deepEqual(problems, [], `script ${number}`);
      const parsed = parseScript(result.text, { language: 'sci' });
      assert.deepEqual(parsed.errors, [], `script ${number} (${result.name})`);
      // The tree that is handed out is the tree of the text.
      const tree = { ...result.script, comments: [] };
      assert.equal(astDiff(tree, { ...parsed.script, comments: [] }), null, `script ${number}: tree and text differ`);
      assert.equal(result.stats.functions, result.stats.decompiled + result.stats.fallback);
      totals.scripts++;
      for (const key of ['functions', 'decompiled', 'fallback']) totals[key] += result.stats[key];
      for (const warning of result.warnings) {
        const m = /^Falling back to disassembly for (.*)$/.exec(warning);
        if (m) fallbacks.push(m[1]);
      }
      assert.equal(result.sco.scriptNumber, number);
    }
    const expected = EXPECTED[which];
    assert.equal(totals.scripts, expected.scripts);
    assert.equal(totals.functions, expected.functions);
    assert.deepEqual(fallbacks.sort(), [...expected.fallback].sort());
    assert.equal(totals.fallback, expected.fallback.length);
    // Nothing is written to the game.
    assert.equal(game.changedFiles.size, before);
    assert.ok(slowest < 1000, `slowest script took ${slowest.toFixed(0)} ms`);
    t.diagnostic(`${which}: ${totals.scripts} scripts, ${totals.functions} functions: ${totals.decompiled} structured, ${totals.fallback} asm; `
      + `${(performance.now() - started).toFixed(0)} ms in all, slowest script ${slowest.toFixed(0)} ms`);
  });

  test(`${which}: "disassembly only" turns every function into an asm block that parses`, () => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    let functions = 0;
    for (const number of lookups.getScriptNumbers()) {
      const result = decompileScript(game, number, { lookups, asm: true });
      assert.equal(result.stats.decompiled, 0);
      functions += result.stats.fallback;
      const parsed = parseScript(result.text, { language: 'sci' });
      assert.deepEqual(parsed.errors, [], `script ${number}`);
      const bodies = findAll(parsed.script, 'MethodDefinition', 'ProcedureDefinition');
      assert.equal(bodies.length, result.stats.fallback);
      for (const func of bodies) assert.deepEqual(func.body.map((n) => n.type), ['AsmBlock'], `script ${number} ${func.name}`);
    }
    assert.equal(functions, EXPECTED[which].functions);
  });
}

test('sci0: a whole script (rm001)', () => {
  const game = loadTemplateGame('sci0');
  const result = decompileScript(game, 1);
  // Source: (instance public rm001 of Rm (properties picture scriptNumber ...) (method (init) (super:init())
  //   (self:setScript(RoomScript)) (switch(gPreviousRoomNumber) (default (send gEgo: posn(150 130) loop(1))))
  //   SetUpEgo() (send gEgo:init()))) and
  // (instance RoomScript of Script (method (handleEvent pEvent) (super:handleEvent(pEvent))
  //   (if(Said('look')) Print("You are in an empty room"))))
  assert.equal(result.text, [
    ';;; Sierra Script 1.0 - (do not remove this comment)',
    '(script# 1)',
    '(include sci.sh)',
    '(use Main)',
    '(use Controls)',
    '(use Game)',
    '(use Obj)',
    '',
    '(public',
    '\trm001 0',
    ')',
    '',
    '(instance rm001 of Rm',
    '\t(properties',
    '\t\tpicture 1',
    '\t)',
    '',
    '\t(method (init)',
    '\t\t(super init:)',
    '\t\t(self setScript: RoomScript)',
    '\t\t(switch gPreviousRoomNumber',
    '\t\t\t(else',
    '\t\t\t\t(gEgo posn: 150 130 loop: 1)',
    '\t\t\t)',
    '\t\t)',
    '\t\t(SetUpEgo)',
    '\t\t(gEgo init:)',
    '\t)',
    ')',
    '',
    '(instance RoomScript of Script',
    '\t(properties)',
    '',
    '\t(method (handleEvent pEvent)',
    '\t\t(super handleEvent: pEvent)',
    '\t\t(if (Said \'look\') (Print {You are in an empty room}))',
    '\t)',
    ')',
    '',
  ].join(LF));
  assert.equal(result.name, 'rm001');
  assert.deepEqual(result.stats, {
    functions: 2, decompiled: 2, fallback: 0, decompiledBytes: 75, fallbackBytes: 0,
  });
  assert.deepEqual(result.warnings, []);
  assert.equal(getSCOExportName(result.sco, 0), 'rm001');
  assert.deepEqual(result.globalRenames, []);
});

test('sci0: functions compared with their source', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  const controls = decompileScript(game, 979, { lookups }).text;
  // Source (Controls.sc, Dialog):
  //   (method (doit pItem) (var hEvent, isClaimed) = busy TRUE (self:eachElementDo(#init))
  //     (if(theItem) (send theItem:select(FALSE)))
  //     (if(paramTotal and pItem) = theItem pItem)(else = theItem (self:firstTrue(#checkState TRUE)))
  //     (if(theItem) (send theItem:select(TRUE)))  = isClaimed FALSE
  //     (while(not isClaimed) (self:eachElementDo(#cycle)) = hEvent (Event:new()) GlobalToLocal(hEvent)
  //       = isClaimed (self:handleEvent(hEvent)) (send hEvent:dispose()) (self:check())
  //       (if( (== isClaimed -1) or (not busy) ) = isClaimed FALSE EditControl(theItem 0) break)
  //       Wait(1))
  //     = busy FALSE return(isClaimed))
  assert.equal(functionText(controls.slice(controls.indexOf('(class Dialog')), '(method (doit'), [
    '(method (doit theTheItem &tmp newEvent temp1)',
    '\t(= busy 1)',
    '\t(self eachElementDo: #init)',
    '\t(if theItem (theItem select: 0))',
    '\t(if (and argc theTheItem)',
    '\t\t(= theItem theTheItem)',
    '\telse',
    '\t\t(= theItem (self firstTrue: #checkState 1))',
    '\t)',
    '\t(if theItem (theItem select: 1))',
    '\t(= temp1 0)',
    '\t(while (not temp1)',
    '\t\t(self eachElementDo: #cycle)',
    '\t\t(= newEvent (Event new:))',
    '\t\t(GlobalToLocal newEvent)',
    '\t\t(= temp1 (self handleEvent: newEvent))',
    '\t\t(newEvent dispose:)',
    '\t\t(self check:)',
    '\t\t(if (or (== temp1 -1) (not busy))',
    '\t\t\t(= temp1 0)',
    '\t\t\t(EditControl theItem 0)',
    '\t\t\t(break)',
    '\t\t)',
    '\t\t(Wait 1)',
    '\t)',
    '\t(= busy 0)',
    '\t(return temp1)',
    ')',
  ].join(LF));

  const obj = decompileScript(game, 999, { lookups }).text;
  // Source (obj.sc, Collect): a variable as selector and the rest of the parameters passed on.
  //   (method (firstTrue aSelector sendParams) (var hNode, nextNode, nodeVal) = hNode FirstNode(elements)
  //     (while(hNode) = nextNode NextNode(hNode) = nodeVal NodeValue(hNode)
  //       (if(send nodeVal:aSelector(rest sendParams)) return(nodeVal)) = hNode nextNode)
  //     return(NULL))
  assert.equal(functionText(obj.slice(obj.indexOf('(class Collect')), '(method (firstTrue'), [
    '(method (firstTrue param1 &tmp temp0 temp1 temp2)',
    '\t(= temp0 (FirstNode elements))',
    '\t(while temp0',
    '\t\t(= temp1 (NextNode temp0))',
    '\t\t(= temp2 (NodeValue temp0))',
    '\t\t(if (temp2 param1: &rest) (return temp2))',
    '\t\t(= temp0 temp1)',
    '\t)',
    '\t(return 0)',
    ')',
  ].join(LF));
  // Source: (method (isKindOf pObj) (var hSuperClass) = hSuperClass (self:superClass)
  //   (if(<> objectSpecies (send pObj:species)) (if(IsObject(hSuperClass)) return(send hSuperClass:isKindOf(pObj)))
  //     return(FALSE)) return(TRUE))
  assert.equal(functionText(obj, '(method (isKindOf'), [
    '(method (isKindOf param1 &tmp objSuperClass)',
    '\t(= objSuperClass (self superClass?))',
    '\t(if (!= species (param1 species?))',
    '\t\t(if (IsObject objSuperClass)',
    '\t\t\t(return (objSuperClass isKindOf: param1))',
    '\t\t)',
    '\t\t(return 0)',
    '\t)',
    '\t(return 1)',
    ')',
  ].join(LF));

  const main = decompileScript(game, 0, { lookups }).text;
  // Source (main.sc): (procedure public (SetUpEgo theLoop theView) PlayerControl() (send gEgo:edgeHit(EDGE_NONE))
  //   (switch(paramTotal) (case 0 SetUpActor(gEgo (send gEgo:loop) gEgoView)) (case 1 SetUpActor(gEgo theLoop gEgoView))
  //   (case 2 SetUpActor(gEgo theLoop theView))))
  assert.equal(functionText(main, '(procedure (SetUpEgo'), [
    '(procedure (SetUpEgo param1 param2)',
    '\t(PlayerControl)',
    '\t(gEgo edgeHit: 0)',
    '\t(switch argc',
    '\t\t(0',
    '\t\t\t(SetUpActor gEgo (gEgo loop?) gEgoView)',
    '\t\t)',
    '\t\t(1',
    '\t\t\t(SetUpActor gEgo param1 gEgoView)',
    '\t\t)',
    '\t\t(2',
    '\t\t\t(SetUpActor gEgo param1 param2)',
    '\t\t)',
    '\t)',
    ')',
  ].join(LF));
  // The globals have the names of script 0's object file, and their initial values.
  assert.match(main, /\(local\n\tgEgo\n\tgGame\n\tgRoom\n/);
  assert.match(main, /\n\tgNormalCursor = 999\n/);
  assert.match(main, /\n\tgOverlay = -1\n/);

  // A local procedure that only one class calls, and that uses its properties, belongs to that class; a
  // property read right before the ret is the return value.
  const timer = decompileScript(game, 985, { lookups });
  const timerClass = findAll(timer.script, 'ClassDefinition').find((c) => c.name === 'Timer');
  assert.deepEqual(timerClass.procedures.map((p) => p.name), ['localproc_0004']);
  assert.deepEqual(timerClass.properties.map((p) => `${p.name}=${p.value.value}`), ['cycleCnt=65535', 'seconds=65535', 'lastTime=65535', 'client=0']);
  const gameText = decompileScript(game, 994, { lookups }).text;
  assert.match(gameText, /\(if script \(script handleEvent: pEvent\)\)\n\t\t\(return \(pEvent claimed\?\)\)/);
});

test('sci11: functions compared with their source', () => {
  const game = loadTemplateGame('sci11');
  const lookups = new GameLookups(game);
  const main = decompileScript(game, 0, { lookups });
  // Source (Main.sc): (procedure public (Bset flag) (var temp0) = temp0 Btest(flag)
  //   = gFlags[(/ flag 16)] (| gFlags[(/ flag 16)] (>> $8000 (% flag 16))) return temp0)
  assert.equal(functionText(main.text, '(procedure (Bset'), [
    '(procedure (Bset param1 &tmp temp0)',
    '\t(= temp0 (Btest param1))',
    '\t(= [gFlags (/ param1 16)]',
    '\t\t(| [gFlags (/ param1 16)] (>> $8000 (mod param1 16)))',
    '\t)',
    '\t(return temp0)',
    ')',
  ].join(LF));
  // Source: (procedure public (AddToScore amount) = gScore (+ gScore amount) (send statusLineCode:doit())
  //   (send rm0Sound: priority(15) number(1000) loop(1) flags(1) play()))
  assert.equal(functionText(main.text, '(procedure (AddToScore'), [
    '(procedure (AddToScore param1)',
    '\t(= gScore (+ gScore param1))',
    '\t(statusLineCode doit:)',
    '\t(rm0Sound',
    '\t\tpriority: 15',
    '\t\tnumber: 1000',
    '\t\tloop: 1',
    '\t\tflags: 1',
    '\t\tplay:',
    '\t)',
    ')',
  ].join(LF));
  // The source calls the root class Object; its name string is "Obj". Other scripts' object files say Object,
  // so that is what a decompiled script has to say too - and the class itself keeps its name string.
  const block = decompileScript(game, 949, { lookups }).text;
  assert.match(block, /\(class Block of Object\n\t\(properties\n\t\tname \{Blk\}\n/);
  const system = decompileScript(game, 999, { lookups });
  const object = findAll(system.script, 'ClassDefinition').find((c) => c.name === 'Object');
  assert.deepEqual(object.properties[0], { type: 'ClassProperty', name: 'name', value: { type: 'PropertyValue', kind: 'string', value: 'Obj' } });
  // A function that is an asm block in the shipped source (SCICompanion could not structure it): a repeat
  // around a cond, where Sierra's compiler sends every failed condition straight back to the top of the loop.
  const gauge = decompileScript(game, 987, { lookups }).text;
  assert.equal(functionText(gauge, '(method (doit'), [
    '(method (doit theTheNormal &tmp temp0 theNormal)',
    '\t(self init: theTheNormal)',
    '\t(= theNormal theTheNormal)',
    '\t(repeat',
    '\t\t(self update: theNormal)',
    '\t\t(newDText draw:)',
    '\t\t(cond',
    '\t\t\t((== (= temp0 (super doit: newDButton_3)) newDButton_2) (if (< theNormal maximum) (++ theNormal)))',
    '\t\t\t((== temp0 newDButton) (if (> theNormal minimum) (-- theNormal)))',
    '\t\t\t((== temp0 newDButton_3) (break))',
    '\t\t\t((== temp0 newDButton_4) (= theNormal normal))',
    '\t\t\t((or (== temp0 0) (== temp0 newDButton_5)) (= theNormal theTheNormal) (break))',
    '\t\t)',
    '\t)',
    '\t(self dispose:)',
    '\t(return theNormal)',
    ')',
  ].join(LF));
  // The function that falls back: its instructions, with names where there are names.
  const inRect = functionText(system.text, '(procedure (InRect').replace(/[ \t]+/g, ' ');
  assert.ok(inRect.startsWith([
    '(procedure (InRect param1 param2 param3 param4 param5 param6)', ' (asm', ' lsp param1', ' lsp argc', ' ldi 6', ' lt?', ' bnt code_0267',
    ' pushi #x', ' push0', ' lap param5', ' send 4', ' jmp code_0269', 'code_0267:', ' lap param5', 'code_0269:', ' le?',
  ].join(LF)), inRect);
  assert.ok(system.warnings.some((w) => /^InRect: Analyzing control flow: Unable to insert if node/.test(w)));
});

test('options: variable names, debugging aids, scripts that are not there', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  // Without guessing, only the names from the object files and Decompiler.ini are used.
  const plain = decompileScript(game, 979, { lookups, autoDetectVariableNames: false }).text;
  assert.match(plain, /\(method \(doit param1 &tmp temp0 temp1\)\n\t\t\(= busy 1\)/);
  assert.match(plain, /\(method \(handleEvent pEvent/);

  const debug = decompileScript(game, 985, { lookups, debugControlFlow: true, debugInstructionConsumption: true }).debug;
  assert.ok(debug.some((d) => /^Timer::doit control flow:\nMain/.test(d)));
  assert.ok(debug.some((d) => /^Timer::doit consumption:\n\[FunctionBody\]/.test(d)));

  const missing = decompileScript(game, 4242, { lookups });
  assert.equal(missing.script, null);
  assert.equal(missing.text, '');
  assert.deepEqual(missing.warnings, ['Script 4242 does not exist.']);
  assert.equal(missing.stats.functions, 0);
});

test('a corrupt script never makes the decompiler throw or hang', () => {
  let seed = 20240607;
  const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (const which of ['sci0', 'sci11']) {
    const pristine = loadTemplateGame(which);
    const numbers = new GameLookups(pristine).getScriptNumbers();
    for (let round = 0; round < 12; round++) {
      const game = loadTemplateGame(which);
      const number = numbers[Math.floor(random() * numbers.length)];
      const bytes = game.getData(ResourceType.Script, number).slice();
      for (let i = 0; i < 6; i++) bytes[Math.floor(random() * bytes.length)] = Math.floor(random() * 256);
      game.put(ResourceType.Script, number, bytes);
      const started = performance.now();
      const result = decompileScript(game, number);
      assert.ok(performance.now() - started < 5000);
      if (result.script) assert.deepEqual(parseScript(result.text, { language: 'sci' }).errors, [], `${which} script ${number} round ${round}`);
    }
  }
});
