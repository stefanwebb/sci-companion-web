// The real proof of the decompiler: decompile a script, compile the result, and compare the code of every
// function with the original - same instructions with the same operands, where branch targets count as "the
// n-th instruction", calls as "that function" and lofsa / lofss as "that string / said / object". (Byte or
// word forms of an instruction don't matter, nor do push0 / push1 / push2 against pushi 0 / 1 / 2.)
//
// What can't come out identical is listed per test: SCI Script has no do-while, and no way to send a selector
// called "cond".
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { systemIncludes, describeErrors } from './compiler-helpers.js';
import { GameLookups } from '../src/lib/script/lookups.js';
import { decompileScript, decompileGame } from '../src/lib/script/decompiler/index.js';
import { compileScript } from '../src/lib/script/compiler/index.js';
import { readCompiledScript, getCodeEntryPoints, lookupOffset } from '../src/lib/script/compiled-script.js';
import { decodeFunction } from '../src/lib/script/disassembler.js';
import { Opcode, OperandType, opcodeNames } from '../src/lib/script/opcodes.js';
import { ResourceType } from '../src/lib/core/resource-types.js';

// The template games were built by several SCICompanion versions; these are the compiler's profiles for them
// (see compiler-golden.test.js). Of interest here are constant folding, sa?i / ss?i and empty switch cases.
const PROFILES = {
  sci0: [{}, { allStrings: true, stringsBeforeLocals: true }],
  sci11: [
    {},
    {
      allStrings: true, unsignedImmediates: true, noConstantFolding: true, indexedStoreFromStack: true, skipEmptyCases: true,
      classesBeforeInstances: true, pointersByObject: true, heapPointersSorted: true, scoStringIndices: true,
    },
    { allStrings: true, noConstantFolding: true },
  ],
};

/** Every function of a script under a key that survives recompiling: Object::selector, export n, n-th local procedure. */
function functionsOf(script) {
  const byKey = new Map();
  const keyOfOffset = new Map();
  let local = 0;
  for (const entry of getCodeEntryPoints(script)) {
    let key;
    if (entry.kind === 'method') key = `${entry.object.name}::${entry.selector}`;
    else if (entry.kind === 'export') key = `export ${entry.exportIndex}`;
    else key = keyOfOffset.get(entry.offset) ?? `local ${local++}`;
    if (!keyOfOffset.has(entry.offset)) keyOfOffset.set(entry.offset, key);
    if (!byKey.has(key)) byKey.set(key, entry);
  }
  return { byKey, keyOfOffset };
}

/** A function's instructions in a form that doesn't depend on where things are in the script. */
function normalize(script, entry, keyOfOffset) {
  const fn = decodeFunction(script, entry.offset);
  const instructions = fn.instructions.filter((inst) => inst.offset < fn.codeEnd);
  const indexOf = new Map(instructions.map((inst, i) => [inst.offset, i]));
  return instructions.map((inst) => {
    if (inst.opcode === Opcode.PUSH0) return 'pushi 0';
    if (inst.opcode === Opcode.PUSH1) return 'pushi 1';
    if (inst.opcode === Opcode.PUSH2) return 'pushi 2';
    const operands = inst.operands.map((value, i) => {
      const type = inst.operandTypes[i];
      if (type === OperandType.LABEL) {
        return inst.opcode === Opcode.CALL ? `<${keyOfOffset.get(inst.target) ?? '?'}>` : `@${indexOf.get(inst.target) ?? '?'}`;
      }
      if (type === OperandType.OFFS) {
        const hit = lookupOffset(script, inst.target);
        if (!hit) return '<?>';
        if (hit.type === 'object') return `<object ${hit.object.name}>`;
        return hit.type === 'string' ? `<string ${hit.text}>` : `<said ${hit.tokens.join(' ')}>`;
      }
      return value & 0xffff;
    });
    return `${opcodeNames[inst.opcode]} ${operands.join(' ')}`.trim();
  });
}

/**
 * Compiles `text` as script `number` of `game` under each profile and compares the functions with those of
 * `original`.
 * @returns {{total: number, different: string[]}} keys of the functions that differ under the best profile
 */
function compareWithOriginal(game, which, number, title, text, original) {
  const originalFunctions = functionsOf(original);
  let best = null;
  for (const compat of PROFILES[which]) {
    const compiled = compileScript(game, `src/${title}.sc`, {
      text, language: 'sci', includes: systemIncludes, write: false, compat,
    });
    assert.ok(compiled.ok, `script ${number} (${title}) does not compile:\n${describeErrors(compiled.errors.filter((e) => e.severity === 'error').slice(0, 5))}`);
    const recompiled = readCompiledScript(compiled.outputs.script, compiled.outputs.heap ?? null, game.version, number);
    const recompiledFunctions = functionsOf(recompiled);
    const different = [];
    for (const [key, entry] of originalFunctions.byKey) {
      const other = recompiledFunctions.byKey.get(key);
      const a = normalize(original, entry, originalFunctions.keyOfOffset);
      const b = other ? normalize(recompiled, other, recompiledFunctions.keyOfOffset) : [];
      if (a.length !== b.length || a.some((line, i) => line !== b[i])) different.push(key);
    }
    if (!best || different.length < best.different.length) best = { total: originalFunctions.byKey.size, different };
    if (different.length === 0) break;
  }
  return best;
}

const EXPECTED = {
  // Control::handleEvent, Dialog::advance and Dialog::retreat are do-while loops in the (SCI Studio syntax) source.
  sci0: { functions: 393, doLoops: 3, condSelector: 0, sierraLayout: [] },
  // SCI1.1: four do-while loops, and Conversation / DialogEditor send the selector "cond". Three functions are
  // asm blocks in the shipped source, i.e. still the code of Sierra's compiler, which jumps straight back to
  // the top of a loop where SCICompanion's goes through the end of each statement. They are structured (see
  // decompiler-templates.test.js), so what they compile to is laid out differently.
  sci11: {
    functions: 878, doLoops: 4, condSelector: 2, sierraLayout: ['Gauge::doit', 'DText::handleEvent', 'ScrollableInventory::retreat'],
  },
};

function hasNode(nodes, predicate) {
  let found = false;
  const visit = (value) => {
    if (found || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const v of value) visit(v); return; }
    if (predicate(value)) { found = true; return; }
    for (const key of Object.keys(value)) visit(value[key]);
  };
  visit(nodes);
  return found;
}

for (const which of ['sci0', 'sci11']) {
  test(`${which}: decompiled scripts compile back to the same code`, (t) => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    const totals = {
      functions: 0, identical: 0, doLoops: 0, condSelector: 0, sierraLayout: 0,
    };
    const unexplained = [];
    for (const number of lookups.getScriptNumbers()) {
      // Functions that can't come out the same, by the offset of their code.
      const doLoops = new Set();
      const condSelector = new Set();
      const sierraLayout = new Set();
      const result = decompileScript(game, number, {
        lookups,
        keepOperatorNesting: true,
        onFunction: (f) => {
          if (f.structured && EXPECTED[which].sierraLayout.includes(`${f.owner}::${f.name}`)) sierraLayout.add(f.offset);
          if (hasNode(f.body, (n) => n.type === 'DoLoop')) doLoops.add(f.offset);
          if (hasNode(f.body, (n) => (n.type === 'SendParam' && n.selector === 'cond') || (n.kind === 'selector' && n.value === 'cond'))) condSelector.add(f.offset);
        },
      });
      const original = lookups.getScript(number);
      const compared = compareWithOriginal(game, which, number, result.name, result.text, original);
      const byKey = functionsOf(original).byKey;
      totals.functions += compared.total;
      totals.identical += compared.total - compared.different.length;
      for (const key of compared.different) {
        const offset = byKey.get(key).offset;
        if (doLoops.has(offset)) totals.doLoops++;
        else if (condSelector.has(offset)) totals.condSelector++;
        else if (sierraLayout.has(offset)) totals.sierraLayout++;
        else unexplained.push(`script ${number} ${key}`);
      }
    }
    assert.deepEqual(unexplained, []);
    assert.equal(totals.functions, EXPECTED[which].functions);
    assert.equal(totals.doLoops, EXPECTED[which].doLoops);
    assert.equal(totals.condSelector, EXPECTED[which].condSelector);
    assert.equal(totals.sierraLayout, EXPECTED[which].sierraLayout.length);
    assert.equal(totals.identical, totals.functions - totals.doLoops - totals.condSelector - totals.sierraLayout);
    t.diagnostic(`${which}: ${totals.identical} of ${totals.functions} functions recompile to identical code; `
      + `${totals.doLoops} differ as do-while loops, ${totals.condSelector} because of the selector "cond", `
      + `${totals.sierraLayout} because they were Sierra's code`);
  });

  test(`${which}: scripts decompiled as asm blocks compile back to the same code`, (t) => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    let functions = 0;
    const different = [];
    for (const number of lookups.getScriptNumbers()) {
      const result = decompileScript(game, number, { lookups, asm: true });
      const compared = compareWithOriginal(game, which, number, result.name, result.text, lookups.getScript(number));
      functions += compared.total;
      for (const key of compared.different) different.push(`script ${number} ${key}`);
    }
    assert.equal(functions, EXPECTED[which].functions);
    // ("pushi #cond" has to be written "pushi #case", which is another selector.)
    assert.equal(different.length, EXPECTED[which].condSelector, different.join(', '));
    t.diagnostic(`${which}: ${functions - different.length} of ${functions} functions`);
  });

  test(`${which}: the whole game decompiled from nothing compiles, to the same code`, (t) => {
    const original = new GameLookups(loadTemplateGame(which));
    // No sources, no object files, no script names: what one has of a Sierra game.
    const game = loadTemplateGame(which);
    for (const path of game.listFiles('src/')) game.deleteFile(path);
    for (const [key] of [...game.ini.entries('Script')]) game.ini.delete('Script', key);
    const decompiled = decompileGame(game, { write: true, keepOperatorNesting: true });
    assert.deepEqual(decompiled.errors, []);
    let functions = 0;
    let different = 0;
    for (const [number, result] of decompiled.results) {
      const title = decompiled.scriptNames.get(number) ?? result.name;
      assert.equal(game.readTextFile(`src/${title}.sc`), result.text);
      const compared = compareWithOriginal(game, which, number, title, result.text, original.getScript(number));
      functions += compared.total;
      different += compared.different.length;
    }
    assert.equal(functions, EXPECTED[which].functions);
    assert.equal(different, EXPECTED[which].doLoops + EXPECTED[which].condSelector + EXPECTED[which].sierraLayout.length);
    t.diagnostic(`${which}: ${decompiled.results.size} scripts compile; ${functions - different} of ${functions} functions identical`);
  });
}

// Decompiling what the decompiled source compiles to gives the same source again. (Local procedures and asm
// labels are named after their offsets, which move.)
const FIXPOINT_EXCEPTIONS = {
  sci0: [],
  // The three functions that were Sierra's code: compiled by this compiler, a (break) inside a cond clause
  // comes back as a breakif before the rest of the cond, and the "and" of two comparison chains as nested ifs.
  sci11: [26, 255, 987],
};
for (const which of ['sci0', 'sci11']) {
  test(`${which}: decompile, compile, decompile again: the same source`, () => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    const neutral = (text) => {
      const names = new Map();
      return text.replace(/\b(localproc|code)_[0-9a-f]{4}(_\d+)?\b/g, (name, kind) => {
        if (!names.has(name)) names.set(name, `${kind}_${names.size}`);
        return names.get(name);
      });
    };
    const different = [];
    for (const number of lookups.getScriptNumbers()) {
      const first = decompileScript(game, number, { lookups, keepOperatorNesting: true });
      const copy = loadTemplateGame(which);
      // (Without constant folding, or (& state (~ $0001)) would come back as (& state $fffe).)
      const compiled = compileScript(copy, `src/${first.name}.sc`, {
        text: first.text, language: 'sci', includes: systemIncludes, write: true, compat: { noConstantFolding: true },
      });
      assert.ok(compiled.ok, `script ${number}: ${describeErrors(compiled.errors)}`);
      const second = decompileScript(copy, number, { keepOperatorNesting: true });
      if (neutral(second.text) !== neutral(first.text)) different.push(number);
    }
    assert.deepEqual(different, FIXPOINT_EXCEPTIONS[which]);
  });
}

// ---- constructs -------------------------------------------------------------------------------------------

/** Compiles `body` as script 500 of a template game, stores it, and decompiles it again. */
function compileAndDecompile(which, uses, body, options = {}) {
  const game = loadTemplateGame(which);
  const text = [';;; Sierra Script 1.0 - (do not remove this comment)', '(script# 500)', '(include sci.sh)', ...uses.map((u) => `(use ${u})`), body].join('\n');
  const compiled = compileScript(game, 'src/Test500.sc', { text, language: 'sci', includes: systemIncludes, write: true });
  assert.ok(compiled.ok, describeErrors(compiled.errors));
  const result = decompileScript(game, 500, { keepOperatorNesting: true, ...options });
  const again = compileScript(game, 'src/Test500.sc', { text: result.text, language: 'sci', includes: systemIncludes, write: false });
  assert.ok(again.ok, `${describeErrors(again.errors)}\n${result.text}`);
  const identical = again.outputs.script.length === compiled.outputs.script.length
    && again.outputs.script.every((byte, i) => byte === compiled.outputs.script[i]);
  return { game, result, identical, compiled };
}

// (Layout doesn't matter here: all white space is one space, and there is none inside parentheses.)
const tidy = (text) => text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();
function functionSource(text, name) {
  const start = text.indexOf(`(procedure (${name}`) >= 0 ? text.indexOf(`(procedure (${name}`) : text.indexOf(`(method (${name}`);
  assert.ok(start >= 0, `${name} not found`);
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') { i = text.indexOf('}', i); continue; }
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return tidy(text.slice(start, i + 1));
  }
  return tidy(text.slice(start));
}

test('constructs: loops, breaks, switches, conds, sends, arrays, saids and operators survive the round trip', () => {
  const source = `
(public Loops 0 Switches 1 Sends 2 Arrays 3 Saids 4 thing 5 Values 6 Early 7)
(local [buf 10] counter = 3 [table 4] = [1 2 3 4] msg = {hello})
(procedure (Loops n &tmp i total)
  (= total 0)
  (for ((= i 0)) (< i n) ((++ i))
    (if (== i 3) (continue))
    (if (> i 7) (break))
    (= total (+ total i))
  )
  (while (> n 0)
    (-- n)
    (breakif (== n 2))
  )
  (repeat
    (++ total)
    (breakif (> total 100))
  )
  (return total)
)
(procedure (Switches a b)
  (switch a
    (1 (= counter 1))
    (2 (= counter 2) (switch b (0 (Loops 1)) (else (Loops 2))))
    (else (= counter 0))
  )
  (return
    (cond
      ((== a b) 1)
      ((and (> a b) (or (== a 5) (== b 6))) 2)
      (else 3)
    )
  )
)
(procedure (Sends obj &tmp x)
  (obj x: 5 y: 6 setMotion: 0 &rest)
  (= x (obj x?))
  ((obj client?) doit: x (+ x 1) (obj y?))
  (if (= x (obj x?)) (thing doit: x))
  (gEgo setCycle: Walk, init:)
  (return (if (obj respondsTo: #doit) (obj doit:) else (- x)))
)
(procedure (Arrays i &tmp [tmpArr 5] j)
  (= [buf i] (+ [table i] [tmpArr i]))
  (= [tmpArr j] [buf (+ i 1)])
  (++ [table i])
  (-- j)
  (StrCpy @buf msg)
  (StrCat @tmpArr {world})
  (return (& [table j] $00ff))
)
(procedure (Saids pEvent)
  (cond
    ((Said 'look/door') (Print {A door.}))
    ((Said 'open/door>') (Print {Opened.} #at -1 20 #title {Door}))
  )
  (pEvent claimed: TRUE)
)
(procedure (Values a b c)
  (= counter (if (< a b c) a else (if c b else 0)))
  (= counter (not (~ (- a))))
  (= counter (mod (/ (* a b) c) (<< (>> a 2) b)))
  (= counter (+ (+ a b) c))
  (= counter (if a 5))
  (return (u> a (^ b c)))
)
(procedure (Early a)
  (if (not a) (return))
  (if (== a 2) (return 5))
  (Loops a)
)
(instance thing of Obj
  (properties)
  (method (doit a)
    (super doit: a &rest)
    (= counter (self respondsTo: #doit))
  )
)`;
  const { result, identical } = compileAndDecompile('sci0', ['Main', 'Obj', 'Cycle', 'Controls'], source);
  const text = result.text;
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.stats.fallback, 0);
  assert.equal(identical, true, 'the decompiled script compiles to the same bytes');
  assert.match(text, /\(local\n\t\[buf 10\]\n\tcounter = 3\n\t\[table 4\] = \[1 2 3 4\]\n\tmsg = \{hello\}\n\)/);
  assert.match(text, /\(public\n\tLoops 0\n\tSwitches 1\n\tSends 2\n\tArrays 3\n\tSaids 4\n\tthing 5\n\tValues 6\n\tEarly 7\n\)/);
  // A for loop is a while loop; its continue is an if that skips the rest of the body.
  assert.equal(functionSource(text, 'Loops'), tidy(`(procedure (Loops param1 &tmp temp0 temp1)
    (= temp1 0) (= temp0 0)
    (while (< temp0 param1)
      (if (== temp0 3) else (breakif (> temp0 7)) (= temp1 (+ temp1 temp0)))
      (++ temp0))
    (while (> param1 0) (-- param1) (breakif (== param1 2)))
    (repeat (++ temp1) (breakif (> temp1 100)))
    (return temp1))`));
  assert.equal(functionSource(text, 'Switches'), tidy(`(procedure (Switches param1 param2)
    (switch param1
      (1 (= counter 1))
      (2 (= counter 2) (switch param2 (0 (Loops 1)) (else (Loops 2))))
      (else (= counter 0)))
    (return (cond ((== param1 param2) 1) ( (and (> param1 param2) (or (== param1 5) (== param2 6)) ) 2) (else 3))))`));
  assert.equal(functionSource(text, 'Sends'), tidy(`(procedure (Sends param1 &tmp temp0)
    (param1 x: 5 y: 6 setMotion: 0 &rest)
    (= temp0 (param1 x?))
    ((param1 client?) doit: temp0 (+ temp0 1) (param1 y?))
    (if (= temp0 (param1 x?)) (thing doit: temp0))
    (gEgo setCycle: Walk init:)
    (return (if (param1 respondsTo: #doit) (param1 doit:) else (- temp0) ) ))`));
  assert.equal(functionSource(text, 'Arrays'), tidy(`(procedure (Arrays param1 &tmp [theBuf 5] temp5)
    (= [buf param1] (+ [table param1] [theBuf param1]))
    (= [theBuf temp5] [buf (+ param1 1)])
    (++ [table param1])
    (-- temp5)
    (StrCpy @buf msg)
    (StrCat @theBuf {world})
    (return (& [table temp5] $00ff)))`));
  assert.equal(functionSource(text, 'Saids'), tidy(`(procedure (Saids param1)
    (cond
      ((Said 'look/door') (Print {A door.}))
      ((Said 'open/door>') (Print {Opened.} #at -1 20 #title {Door})) )
    (param1 claimed: 1))`));
  assert.equal(functionSource(text, 'Values'), tidy(`(procedure (Values param1 param2 param3)
    (= counter (cond ((< param1 param2 param3) param1) (param3 param2) (else 0) ) )
    (= counter (not (~ (- param1))))
    (= counter (mod (/ (* param1 param2) param3) (<< (>> param1 $0002) param2) ) )
    (= counter (+ (+ param1 param2) param3))
    (= counter (if param1 5))
    (return (u> param1 (^ param2 param3))))`));
  // A bare return in a function that returns a value elsewhere stays bare.
  assert.equal(functionSource(text, 'Early'), tidy(`(procedure (Early param1)
    (if (not param1) (return))
    (if (== param1 2) (return 5))
    (return (Loops param1)))`));
  assert.equal(functionSource(text, 'doit'), tidy(`(method (doit param1)
    (super doit: param1 &rest)
    (= counter (self respondsTo: #doit)))`));
});

test('constructs: a loop directly followed by another one, and a comparison chain in a condition', () => {
  const source = `
(public Two 0 Chain 1)
(procedure (Two n &tmp i)
  (while (< i n) (breakif (> i 7)) (++ i))
  (while (> n 0) (-- n))
  (return i)
)
(procedure (Chain a b c d)
  (if (and (<= 0 a 319) (<= 0 b 199)) (return (< a c d)))
  (return 0)
)`;
  const { result, identical } = compileAndDecompile('sci11', ['Main', 'System'], source);
  assert.equal(result.stats.fallback, 0, result.warnings.join('\n'));
  assert.equal(identical, true);
  assert.equal(functionSource(result.text, 'Two'), tidy(`(procedure (Two param1 &tmp temp0)
    (while (< temp0 param1) (breakif (> temp0 7)) (++ temp0))
    (while (> param1 0) (-- param1))
    (return temp0))`));
  // (The "and" of two chains comes back as two nested ifs: the same thing, and the same code.)
  assert.equal(functionSource(result.text, 'Chain'), tidy(`(procedure (Chain param1 param2 param3 param4)
    (if (<= 0 param1 319) (if (<= 0 param2 199) (return (< param1 param3 param4))))
    (return 0))`));
});

test('constructs: text tuples become comments or strings', () => {
  const source = `
(public Talk 0)
(procedure (Talk)
  (Print 500 1)
  (if (Print 500 0 #at -1 20) (Print 500 7))
)`;
  const game = loadTemplateGame('sci0');
  // The text resource with the script's number: entry 0 and 1.
  game.put(ResourceType.Text, 500, Uint8Array.from([...'Really?\0It is dark.\nVery dark.\0'].map((c) => c.charCodeAt(0))));
  const text = [';;; Sierra Script 1.0 - (do not remove this comment)', '(script# 500)', '(include sci.sh)', '(use Main)', '(use Controls)', source].join('\n');
  assert.ok(compileScript(game, 'src/Test500.sc', { text, language: 'sci', includes: systemIncludes, write: true }).ok);
  const commented = decompileScript(game, 500).text;
  assert.equal(functionSource(commented, 'Talk'), tidy(`(procedure (Talk)
    (Print 500 1)
    ; It is dark.
    ; Very dark.
    (if (Print 500 0 #at -1 20) (Print 500 7))
    ; Really?
    )`));
  const substituted = decompileScript(game, 500, { substituteTextTuples: true }).text;
  assert.equal(functionSource(substituted, 'Talk'), tidy(`(procedure (Talk)
    (Print "It is dark.\\nVery dark.")
    (if (Print "Really?" #at -1 20) (Print 500 7)))`));
});
