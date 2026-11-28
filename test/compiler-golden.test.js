// Golden tests: the compiler against the compiled resources shipped with the two template games.
//
// The template games' scripts, heaps and .sco files were built by several SCICompanion versions (the
// author recompiled scripts as he edited them), so "byte-identical" needs a profile per script: the
// compiler's current behaviour (that of the last SCICompanion release), or one of the legacy
// profiles below, which switch on documented quirks of older builds (index.js COMPAT_FLAGS).
// Every script must be reproduced exactly under one profile; the three scripts whose shipped binary
// does not belong to the shipped source are listed with the proof of what differs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { systemIncludes, sameBytes, word, describeErrors } from './compiler-helpers.js';
import {
  compileScript, compileAll, convertGameToSciSyntax, listScriptSources, COMPAT_FLAGS,
} from '../src/lib/script/compiler/index.js';
import { parseScript } from '../src/lib/script/syntax/index.js';
import { walk } from '../src/lib/script/syntax/visitor.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { Game } from '../src/lib/core/game.js';
import { readCompiledScript } from '../src/lib/script/compiled-script.js';
import { verifyScriptCode } from '../src/lib/script/disassembler.js';

const flags = (...names) => {
  for (const name of names) assert.ok(COMPAT_FLAGS.includes(name), name);
  return Object.fromEntries(names.map((name) => [name, true]));
};

const PROFILES = {
  sci0: [
    { name: 'current', compat: {} },
    // Strings were all written (also unreferenced ones), ahead of the local variables.
    { name: 'legacy', compat: flags('allStrings', 'stringsBeforeLocals') },
  ],
  sci11: [
    { name: 'current', compat: {} },
    {
      name: 'old',
      compat: flags('allStrings', 'unsignedImmediates', 'noConstantFolding', 'indexedStoreFromStack', 'skipEmptyCases',
        'classesBeforeInstances', 'pointersByObject', 'heapPointersSorted', 'scoStringIndices'),
    },
    // Between the two: signed immediates, objects in source order and sorted pointer tables already,
    // but no constant folding yet. Only SaveRestoreDialog needs it.
    { name: 'intermediate', compat: flags('allStrings', 'noConstantFolding') },
  ],
};

// Scripts whose shipped binary was not built from the shipped source. Compiling the source with the
// one edit undone reproduces the shipped bytes, which proves what the difference is.
const SOURCE_EDITS = {
  sci0: {
    // The debug message printed another variable when the script was last compiled.
    Main: (text) => text.replace('DebugPrint("Starting in room %d" gDebugStartRoom)', 'DebugPrint("Starting in room %d" theStartRoom)'),
  },
  sci11: {
    // Sierra's original evaluates the heading inside the comparison; the source was tidied up later.
    PAvoider: (text) => text.replace('(if ((<= 85 clientHeading) and (<= clientHeading 95))',
      '(if ((<= 85 clientHeading) and (<= (= clientHeading (send client:heading)) 95))'),
    // Does not compile as shipped: the script number is a define of game.sh, which it does not include.
    SaveRestoreDialog: (text) => text.replace('(include "sci.sh")', '(include "sci.sh")\n(include "game.sh")'),
  },
};

const EXPECTED = {
  sci0: { scripts: 31, current: 25, legacy: 5, edited: ['Main'] },
  sci11: { scripts: 86, current: 32, old: 52, intermediate: 0, edited: ['PAvoider', 'SaveRestoreDialog'] },
};

function compare(game, title, result) {
  const number = result.scriptNumber;
  return {
    script: sameBytes(result.outputs.script, game.getData(ResourceType.Script, number)),
    heap: !game.version.SeparateHeapResources || sameBytes(result.outputs.heap, game.getData(ResourceType.Heap, number)),
    sco: sameBytes(result.outputs.sco, game.readFile(`src/${title}.sco`)),
  };
}

function matchingProfile(game, which, source, text) {
  for (const profile of PROFILES[which]) {
    const result = compileScript(game, source.path, { includes: systemIncludes, write: false, compat: profile.compat, text });
    if (!result.ok) return { error: describeErrors(result.errors) };
    const same = compare(game, source.title, result);
    if (same.script && same.heap && same.sco) return { profile: profile.name, result };
  }
  return {};
}

for (const which of ['sci0', 'sci11']) {
  test(`${which}: every script compiles to the shipped script, heap and .sco, byte for byte`, (t) => {
    const game = loadTemplateGame(which);
    const sources = listScriptSources(game);
    const counts = {};
    const edited = [];
    for (const source of sources) {
      let found = matchingProfile(game, which, source);
      if (!found.profile) {
        const edit = SOURCE_EDITS[which][source.title];
        assert.ok(edit, `${source.path}: no profile reproduces the shipped resources${found.error ? `\n${found.error}` : ''}`);
        const text = game.readTextFile(source.path);
        const patched = edit(text);
        assert.notEqual(patched, text, `${source.path}: the source edit no longer applies`);
        if (source.title === 'SaveRestoreDialog') {
          // As shipped, the error is the missing define.
          assert.match(found.error, /12:9 Couldn't determine script number: 'SAVERESTORE_SCRIPT' is undefined\./);
          checkSaveRestoreDialog(game, source, patched);
        } else {
          found = matchingProfile(game, which, source, patched);
          assert.ok(found.profile, `${source.path}: not reproduced even with the source edit`);
        }
        edited.push(source.title);
        continue;
      }
      counts[found.profile] = (counts[found.profile] || 0) + 1;
    }
    const expected = EXPECTED[which];
    t.diagnostic(`${which}: ${sources.length} scripts; byte-identical script${which === 'sci11' ? ' + heap' : ''} + .sco: `
      + `${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}; shipped binary from another source revision: ${edited.join(', ')}`);
    assert.equal(sources.length, expected.scripts);
    for (const profile of PROFILES[which]) assert.equal(counts[profile.name] || 0, expected[profile.name], `${profile.name} profile`);
    assert.deepEqual(edited.sort(), expected.edited);
  });

  test(`${which}: compiling everything leaves the selector and class tables as shipped`, () => {
    const shipped = loadTemplateGame(which);
    const game = loadTemplateGame(which);
    const result = compileAll(game, { includes: systemIncludes });
    // (SaveRestoreDialog does not compile as shipped, see above.)
    const failed = result.results.filter((r) => !r.ok).map((r) => r.path);
    assert.deepEqual(failed, which === 'sci11' ? ['src/SaveRestoreDialog.sc'] : []);
    assert.deepEqual(result.outputs, {}, 'no table changed');
    for (const number of [996, 997]) {
      assert.ok(sameBytes(game.getData(ResourceType.Vocab, number), shipped.getData(ResourceType.Vocab, number)), `vocab ${number}`);
    }
    // No .sco file changes under the profile that built it; under the current one only the two
    // SCI1.1 classes with string-valued property defaults differ (placeholder numbering, see scoStringIndices).
    const changed = result.results.filter((r) => r.ok && !sameBytes(r.outputs.sco, shipped.readFile(r.path.replace(/\.sc$/, '.sco')))).map((r) => r.path);
    assert.deepEqual(changed.sort(), which === 'sci11' ? ['src/Gauge.sc', 'src/ScrollableInventory.sc'] : []);
  });
}

/**
 * SaveRestoreDialog (SCI1.1), built by the "intermediate" compiler: script and .sco are identical.
 * The shipped heap is the product of a compiler bug: pointers in the script and in the heap were
 * tracked by offset alone, and the heap offset of textI's name collides with the offset of a
 * pointer in the script. The shipped heap therefore still holds the compiler's placeholder number
 * there, and its relocation table lacks the entry. Everything else is identical.
 */
function checkSaveRestoreDialog(game, source, text) {
  const compat = PROFILES.sci11.find((p) => p.name === 'intermediate').compat;
  const result = compileScript(game, source.path, { includes: systemIncludes, write: false, compat, text });
  assert.ok(result.ok, describeErrors(result.errors));
  const same = compare(game, source.title, result);
  assert.ok(same.script && same.sco, 'script and .sco are identical');
  const mine = result.outputs.heap;
  const shipped = game.getData(ResourceType.Heap, result.scriptNumber);
  const pointers = (heap) => {
    const table = word(heap, 0);
    return Array.from({ length: word(heap, table) }, (_, i) => word(heap, table + 2 + i * 2));
  };
  const missing = pointers(mine).filter((offset) => !pointers(shipped).includes(offset));
  assert.equal(missing.length, 1);
  assert.deepEqual(pointers(shipped), pointers(mine).filter((offset) => offset !== missing[0]));
  assert.equal(word(mine, 0), word(shipped, 0), 'same heap layout');
  const [collision] = missing;
  for (let i = 2; i < word(mine, 0); i++) {
    if (i === collision || i === collision + 1) continue;
    assert.equal(mine[i], shipped[i], `heap byte ${i}`);
  }
  // The leftover placeholder (they are numbered from 2345), where we have a pointer to the name.
  const placeholder = word(shipped, collision);
  assert.ok(placeholder >= 2345 && placeholder < 2345 + 64, `placeholder ${placeholder}`);
  const name = word(mine, collision);
  assert.equal(String.fromCharCode(...mine.slice(name, name + 5)), 'textI');
  // ... and the script has a pointer at that same offset.
  const script = result.outputs.script;
  const table = word(script, 0);
  const scriptPointers = Array.from({ length: word(script, table) }, (_, i) => word(script, table + 2 + i * 2));
  assert.ok(scriptPointers.includes(collision));
}

// --- SCI Script (the converted game) ----------------------------------------------------------------------

// What the converter changes in a way the compiler can see:
//   - (+ (+ a b) c) becomes (+ a b c), which evaluates the same operands in the same order but
//     adds / multiplies / ands / ors them right to left
//   - do ... while (c) has no counterpart; it becomes (repeat ... (breakif (not c)))
//   - the selector `cond` is a keyword in SCI Script and is renamed to `case` (as SCICompanion does)
const COALESCED = new Set(['+', '*', '&', '|', 'and', 'or']);

function converterFootprint(text, path) {
  const { script } = parseScript(text, { filename: path, language: 'studio' });
  const found = { nary: false, doLoop: false, cond: false };
  walk(script, (node) => {
    if (node.type === 'DoLoop') found.doLoop = true;
    if (node.type === 'BinaryOp' && COALESCED.has(node.operator) && [node.left, node.right].some((child) => {
      // (The Studio tree keeps the parentheses of a sub-expression as a block.)
      while (child && child.type === 'CodeBlock' && child.statements.length === 1) [child] = child.statements;
      return child && child.type === 'BinaryOp' && child.operator === node.operator;
    })) found.nary = true;
    if ((node.type === 'SendParam' && node.selector === 'cond') || (node.type === 'ClassProperty' && node.name === 'cond')
      || (node.type === 'PropertyValue' && node.value === 'cond')) found.cond = true;
  });
  return found;
}

for (const which of ['sci0', 'sci11']) {
  test(`${which}: the game converted to SCI Script compiles to the same resources`, (t) => {
    const studio = loadTemplateGame(which);
    const sci = loadTemplateGame(which);
    const conversion = convertGameToSciSyntax(sci);
    assert.deepEqual(conversion.errors, []);
    assert.equal(sci.ini.get('Game', 'Language'), 'sci');
    assert.equal(conversion.backups.length, conversion.converted.length);
    // Every source file and header is SCI Script now.
    for (const path of [...sci.listFiles('src/', '.sc'), ...sci.listFiles('src/', '.sh'), ...sci.listFiles('msg/', '.shm'), ...sci.listFiles('poly/', '.shp')]) {
      assert.ok(conversion.converted.includes(path), path);
      assert.match(sci.readTextFile(path), /^;;; Sierra Script/, path);
      assert.ok(sameBytes(sci.readFile(`convert-bak/${path}`), studio.readFile(path)), `backup of ${path}`);
    }

    const a = compileAll(studio, { includes: systemIncludes });
    const b = compileAll(sci, { includes: systemIncludes });
    const counts = { scripts: 0, identical: 0, nary: 0, doLoop: 0, cond: 0 };
    for (const source of listScriptSources(studio)) {
      const x = a.results.find((r) => r.path === source.path);
      const y = b.results.find((r) => r.path === source.path);
      if (!x.ok) {
        // (SaveRestoreDialog: fails the same way in either syntax.)
        assert.ok(!y.ok, source.path);
        assert.deepEqual(y.errors.map((e) => e.message), x.errors.map((e) => e.message));
        continue;
      }
      assert.ok(y.ok, `${source.path}\n${describeErrors(y.errors)}`);
      counts.scripts++;
      const footprint = converterFootprint(studio.readTextFile(source.path), source.path);
      const sameScript = sameBytes(x.outputs.script, y.outputs.script);
      if (sameScript) counts.identical++;
      else {
        // A difference must come from one of the converter's known rewrites.
        assert.ok(footprint.nary || footprint.doLoop || footprint.cond, `${source.path}: script differs for no known reason`);
        for (const key of ['nary', 'doLoop', 'cond']) if (footprint[key]) counts[key]++;
      }
      // Everything but the code is the same: objects, variables, strings, exports. (Only the renamed
      // selector shows, in the property tables and the .sco of the classes that have it.)
      if (!footprint.cond) {
        assert.ok(sameBytes(x.outputs.sco, y.outputs.sco), `${source.path}: .sco`);
        if (x.outputs.heap) assert.ok(sameBytes(x.outputs.heap, y.outputs.heap), `${source.path}: heap`);
        assert.deepEqual({ ...y.stats, code: 0 }, { ...x.stats, code: 0 }, source.path);
      }
    }
    for (const number of [996, 997]) {
      assert.ok(sameBytes(sci.getData(ResourceType.Vocab, number), studio.getData(ResourceType.Vocab, number)), `vocab ${number}`);
    }
    t.diagnostic(`${which}: ${counts.identical} of ${counts.scripts} scripts byte-identical from SCI Script; differing scripts by cause `
      + `(a script can have several): n-ary operators ${counts.nary}, do-while ${counts.doLoop}, cond -> case ${counts.cond}`);
    assert.deepEqual(counts, which === 'sci0'
      ? { scripts: 31, identical: 29, nary: 2, doLoop: 1, cond: 0 }
      : { scripts: 85, identical: 68, nary: 16, doLoop: 4, cond: 2 });

    // The converted, recompiled game loads and its code is sound.
    sci.flush();
    const reloaded = new Game(new Map(sci.files));
    for (const resource of reloaded.list(ResourceType.Script)) {
      const n = resource.number;
      const compiled = readCompiledScript(reloaded.getData(ResourceType.Script, n), reloaded.getData(ResourceType.Heap, n), reloaded.version, n);
      assert.deepEqual(compiled.warnings, [], `script ${n}`);
      assert.deepEqual(verifyScriptCode(compiled).problems, [], `script ${n}`);
    }
  });
}
