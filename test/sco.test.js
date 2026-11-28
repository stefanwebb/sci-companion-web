import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import {
  readSCO, writeSCO, createSCO, SCOVersion, getSCOVariableName, getSCOExportName, getSCOExportIndex,
  getSCOVariableIndex, getSCOClass, getSCOClassBySpecies, setSCOClass, scoEquals, describeSCO,
  getSCOSystemPropertyCount, scoFromCompiledScript, SCI11_SYSTEM_SELECTOR_BASE,
} from '../src/lib/script/sco.js';
import { GameLookups } from '../src/lib/script/lookups.js';
import { isExportAnObject, isExportAProcedure, getObjectForExport } from '../src/lib/script/compiled-script.js';

for (const which of ['sci0', 'sci11']) {
  test(`${which}: every .sco round-trips byte-exact`, () => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    const paths = game.listFiles('src/', '.sco');
    assert.equal(paths.length, lookups.getScriptNumbers().length, 'one .sco per script');
    const numbers = new Set();
    for (const path of paths) {
      const bytes = game.readFile(path);
      const sco = readSCO(bytes, { nameSelector: lookups.nameSelector });
      assert.deepEqual(writeSCO(sco), bytes, path);
      assert.equal(sco.majorVersion, 1, path);
      assert.equal(sco.sciVersion, which === 'sci0' ? SCOVersion.SCI0 : SCOVersion.SeparateHeap, path);
      assert.ok(lookups.getScriptNumbers().includes(sco.scriptNumber), `${path}: script ${sco.scriptNumber}`);
      numbers.add(sco.scriptNumber);
      // The model survives a second trip unchanged.
      assert.deepEqual(readSCO(writeSCO(sco), { nameSelector: lookups.nameSelector }), sco, path);
    }
    assert.equal(numbers.size, paths.length, 'each .sco belongs to a different script');
  });

  test(`${which}: .sco files agree with the compiled scripts`, () => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    const systemCount = getSCOSystemPropertyCount(which === 'sci0' ? SCOVersion.SCI0 : SCOVersion.SeparateHeap);
    let classes = 0;
    let exports = 0;
    for (const n of lookups.getScriptNumbers()) {
      const script = lookups.getScript(n);
      const sco = lookups.getSCO(n);
      assert.ok(sco, `script ${n}: ${lookups.getSCOPath(n)}`);
      assert.equal(sco.scriptNumber, n);

      // Classes: same species, super class, methods and property layout. (Class names can differ: the .sco
      // has the source name, the resource the `name` property.)
      const compiledClasses = script.objects.filter((o) => !o.isInstance);
      assert.equal(sco.classes.length, compiledClasses.length, `script ${n} class count`);
      for (const c of sco.classes) {
        const obj = compiledClasses.find((o) => o.species === c.species);
        const label = `script ${n} class ${c.name}`;
        assert.ok(obj, label);
        assert.equal(obj.superClass, c.superClass, label);
        assert.deepEqual(obj.methodSelectors, c.methods, `${label} methods`);
        assert.equal(c.properties.length, obj.propertySelectors.length, `${label} property count`);
        assert.deepEqual(c.properties.slice(systemCount).map((p) => p.selector), obj.propertySelectors.slice(systemCount), `${label} properties`);
        c.properties.forEach((p, i) => {
          if (i < systemCount) return;
          const value = obj.propertyValues[i];
          // Pointer-valued defaults (strings, saids) hold link-time tokens in the .sco and offsets in the resource.
          if (!value.isObjectOrString) assert.equal(value.value, p.value, `${label} property ${lookups.selectorName(p.selector)}`);
        });
        // The synthesized system properties.
        const nameIndex = systemCount - 1;
        assert.equal(lookups.selectorName(c.properties[nameIndex].selector), 'name', label);
        if (which === 'sci0') {
          assert.deepEqual(c.properties.slice(0, 3), [{ selector: 0, value: c.species }, { selector: 1, value: c.superClass }, { selector: 2, value: 0x8000 }]);
          assert.deepEqual(c.properties.slice(0, 4).map((p) => p.selector), obj.propertySelectors.slice(0, 4), label);
        } else {
          assert.deepEqual(c.properties.slice(0, 9).map((p) => p.selector), obj.propertySelectors.slice(0, 9), label);
          assert.equal(c.properties[0].selector, SCI11_SYSTEM_SELECTOR_BASE);
        }
        assert.equal(getSCOClass(sco, c.name), c);
        assert.equal(getSCOClassBySpecies(sco, c.species), c);
        classes++;
      }

      // Exports: every non-empty export slot is named, objects by their source name.
      const used = script.exports.map((offset, index) => ({ offset, index })).filter((e) => e.offset !== 0);
      assert.deepEqual(sco.exports.map((e) => e.index), used.map((e) => e.index), `script ${n} export indices`);
      for (const e of sco.exports) {
        const offset = script.exports[e.index];
        assert.ok(isExportAnObject(script, offset) || isExportAProcedure(script, offset), `script ${n} export ${e.name}`);
        if (isExportAnObject(script, offset)) {
          const obj = getObjectForExport(script, offset);
          assert.ok(obj.isPublic);
          // (Same caveat as for classes: a `name` property overrides the source name in the resource.)
          if (!['debugOut'].includes(e.name) && obj.isInstance) assert.equal(obj.name, e.name, `script ${n} export ${e.index}`);
        }
        assert.equal(getSCOExportName(sco, e.index), e.name);
        assert.equal(getSCOExportIndex(sco, e.name), e.index);
        assert.equal(lookups.publicExportName(n, e.index), e.name);
        exports++;
      }

      // Variables: one name slot per script variable.
      assert.equal(sco.variables.length, script.localVars.length, `script ${n} variable count`);
    }
    assert.ok(classes >= 64 && exports >= 34, `${classes} classes, ${exports} exports`);
  });

  test(`${which}: scoFromCompiledScript rebuilds the class and export tables`, () => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    for (const n of lookups.getScriptNumbers()) {
      const script = lookups.getScript(n);
      const original = lookups.getSCO(n);
      const procNames = original.exports.filter((e) => isExportAProcedure(script, script.exports[e.index])).map((e) => e.name);
      const objectNames = original.exports.filter((e) => isExportAnObject(script, script.exports[e.index])).map((e) => e.name);
      const variables = [];
      for (const name of original.variables) {
        if (name === '' && variables.length) variables.at(-1).size++;
        else variables.push({ name, size: 1 });
      }
      const rebuilt = scoFromCompiledScript(script, { variables, publicProcedureNames: procNames, publicObjectNames: objectNames });
      assert.equal(rebuilt.sciVersion, original.sciVersion);
      assert.deepEqual(rebuilt.exports, original.exports, `script ${n} exports`);
      assert.deepEqual(rebuilt.variables, original.variables, `script ${n} variables`);
      assert.deepEqual(rebuilt.classes.map((c) => [c.species, c.superClass, c.methods]),
        original.classes.map((c) => [c.species, c.superClass, c.methods]), `script ${n} classes`);
      assert.deepEqual(rebuilt.classes.map((c) => c.properties.map((p) => p.selector)),
        original.classes.map((c) => c.properties.map((p) => p.selector)), `script ${n} class properties`);
      assert.ok(writeSCO(rebuilt).length > 0);
    }
  });
}

test('sco: main.sco contents', () => {
  const game = loadTemplateGame('sci0');
  const sco = readSCO(game.readFile('src/main.sco'));
  assert.equal(sco.scriptNumber, 0);
  assert.deepEqual(sco.exports.slice(0, 3), [{ name: 'Template', index: 0 }, { name: 'SetUpEgo', index: 1 }, { name: 'SetUpActor', index: 2 }]);
  assert.equal(getSCOVariableName(sco, 0), 'gEgo');
  assert.equal(getSCOVariableIndex(sco, 'gEgo'), 0);
  assert.equal(getSCOVariableIndex(sco, 'noSuchGlobal'), -1);
  assert.equal(getSCOVariableIndex(sco, ''), -1);
  assert.equal(getSCOVariableName(sco, 9999), '');
  assert.equal(getSCOExportName(sco, 9999), '');
  assert.equal(getSCOExportIndex(sco, 'NoSuchProc'), -1);
  assert.deepEqual(sco.classes.map((c) => c.name), ['Iitem']);
  assert.equal(getSCOClass(sco, 'Nope'), null);
  const text = describeSCO(sco);
  assert.match(text, /script 0/);
  assert.match(text, /SetUpEgo at 1/);
  assert.match(text, /class Iitem/);
});

test('sco: build, edit and write', () => {
  const sco = createSCO(42, SCOVersion.SCI0);
  assert.deepEqual([...writeSCO(sco)], [0x53, 0x43, 0x4f, 1, 0, 0, 0, 0, 42, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    'empty groups keep a zero offset');
  sco.exports.push({ name: 'DoIt', index: 3 });
  sco.variables.push('local0', '', 'local2');
  setSCOClass(sco, {
    name: 'Thing',
    species: 7,
    superClass: 0,
    properties: [
      { selector: 0, value: 7 }, { selector: 1, value: 0 }, { selector: 2, value: 0x8000 }, { selector: 23, value: 0 },
      { selector: 50, value: 0x1234 },
    ],
    methods: [60, 61],
  });
  const bytes = writeSCO(sco);
  const back = readSCO(bytes);
  assert.deepEqual(back, sco);
  assert.ok(scoEquals(back, sco));
  // Replacing a class by name.
  setSCOClass(sco, { ...sco.classes[0], methods: [60] });
  assert.equal(sco.classes.length, 1);
  assert.deepEqual(sco.classes[0].methods, [60]);
  assert.ok(!scoEquals(back, sco));

  // A class without the name property (one fewer than the system set) is stored with a count of 0xffff.
  const heap = createSCO(948, SCOVersion.SeparateHeap);
  const b = SCI11_SYSTEM_SELECTOR_BASE;
  heap.classes.push({
    name: 'NoName',
    species: 9,
    superClass: 2,
    properties: [0, 0, 0, 0, 0, 9, 2, 0x8000].map((value, i) => ({ selector: b + i, value })),
    methods: [],
  });
  const heapBytes = writeSCO(heap);
  const propertyCountAt = (heapBytes[16] | (heapBytes[17] << 8)) + 2 + 'NoName'.length + 1;
  assert.equal(heapBytes[propertyCountAt] | (heapBytes[propertyCountAt + 1] << 8), 0xffff);
  assert.deepEqual(readSCO(heapBytes), heap);
  // Fewer than that cannot be represented.
  heap.classes[0].properties.pop();
  assert.throws(() => writeSCO(heap), /NoName/);
});

test('sco: rejects data that is not an object file', () => {
  assert.throws(() => readSCO(new Uint8Array(40)), /SCO/);
  assert.throws(() => readSCO(Uint8Array.from([0x53, 0x43, 0x4f])), /SCO/);
  const game = loadTemplateGame('sci0');
  const bytes = game.readFile('src/main.sco');
  assert.throws(() => readSCO(bytes.subarray(0, bytes.length - 5)), /Truncated/);
  assert.throws(() => readSCO(bytes.subarray(0, 60)), /Truncated/);
});
