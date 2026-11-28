import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion0 } from '../src/lib/core/version.js';
import {
  readCompiledScript, getObjectSpecies, getNumberOfDefaultSelectors, getNumberOfDefaultSelectorsFor,
  isExportAnObject, isExportAProcedure, getObjectForExport, findObjectByName, findClassBySpecies, lookupOffset,
  getStringOrSaidFromOffset, findInternalCalls, getCodeEntryPoints, getCodePointers, findFunctionExtent,
  findFunctionCodeEnd, getSynonymMap, detectEarlySCI0Script, detectIfExportsAreWide, detectLofsaAbsolute,
  detectKernelLayout, ScriptSectionType, OBJECT_MAGIC, InfoClassFlag,
} from '../src/lib/script/compiled-script.js';
import { GameLookups, ScriptLookups, detectScriptTraits } from '../src/lib/script/lookups.js';

// ---- a tiny scanner for the template sources (just enough to list objects, methods and procedures) ----

function stripComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const j = src.indexOf('*/', i + 2);
      i = j < 0 ? src.length : j + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Index just past the paren that closes the one at `open`. */
function matchParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    } else if (c === '(') {
      depth++;
    } else if (c === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/** Same length as the input, with the contents of "strings" blanked out. */
function blankStrings(src) {
  return src.replace(/"(?:\\.|[^"\\])*"/g, (m) => `"${' '.repeat(m.length - 2)}"`);
}

function scanSource(text, defines) {
  const src = stripComments(text);
  const code = blankStrings(src); // what the structure is read from; `src` still has the string contents
  const token = /^\s*\(script\s+(\w+)\s*\)/m.exec(code)?.[1];
  const scriptNumber = /^\d+$/.test(token ?? '') ? Number(token) : defines.get(token);
  const objects = [];
  const re = /\((class|instance)\s+(public\s+)?([A-Za-z_]\w*|\{[^}]*\})(?:\s+of\s+([A-Za-z_]\w*))?/g;
  let m;
  while ((m = re.exec(code))) {
    const end = matchParen(code, m.index);
    const body = code.slice(m.index, end);
    const methods = [...body.matchAll(/\(method\s*\(\s*([^\s()]+)/g)].map((x) => x[1]);
    const name = m[3].replace(/^\{|\}$/g, ''); // {Test Object}
    let compiledName = name;
    const props = body.indexOf('(properties');
    if (props >= 0) {
      const block = src.slice(m.index + props, m.index + matchParen(body, props));
      const nameProperty = /\bname\s+"([^"]*)"/.exec(block);
      if (nameProperty) compiledName = nameProperty[1];
    }
    objects.push({ kind: m[1], isPublic: !!m[2], name, compiledName, superName: m[4] ?? null, methods });
    re.lastIndex = end;
  }
  const procedures = [...code.matchAll(/\(procedure\s*(public\s*)?\(\s*([^\s()]+)/g)].map((x) => ({ name: x[2], isPublic: !!x[1] }));
  return { scriptNumber, objects, procedures };
}

function loadSources(game) {
  // Script numbers are usually given through defines in the game's header files.
  const defines = new Map();
  for (const path of game.listFiles('src/', '.sh')) {
    for (const m of stripComments(game.readTextFile(path)).matchAll(/\(define\s+(\w+)\s+(\d+)\s*\)/g)) defines.set(m[1], Number(m[2]));
  }
  const byNumber = new Map();
  for (const path of game.listFiles('src/', '.sc')) {
    const scanned = scanSource(game.readTextFile(path), defines);
    if (Number.isInteger(scanned.scriptNumber)) byNumber.set(scanned.scriptNumber, { path, ...scanned });
  }
  return byNumber;
}

// ---- template games --------------------------------------------------------------------------------

for (const which of ['sci0', 'sci11']) {
  test(`${which}: every script parses and matches its source`, () => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    const sources = loadSources(game);
    const numbers = lookups.getScriptNumbers();
    assert.equal(numbers.length, game.list(ResourceType.Script).length);
    assert.equal(sources.size, numbers.length, 'one source file per script');
    let objects = 0;
    let methods = 0;
    for (const n of numbers) {
      const script = lookups.getScript(n);
      assert.ok(script, `script ${n}: ${lookups.scriptErrors.get(n)?.message}`);
      assert.deepEqual(script.warnings, [], `script ${n}`);
      assert.equal(script.scriptNumber, n);
      assert.equal(script.hasSeparateHeap, which === 'sci11');
      const source = sources.get(n);
      assert.ok(source, `source for script ${n}`);

      // Same objects, in source order, with the same kind / visibility / super class / methods.
      // Same set of objects. (The order in the resource is not always the source order: classes often
      // come first.)
      assert.equal(script.objects.length, source.objects.length, `script ${n} object count`);
      const unmatched = new Map(source.objects.map((o) => [o.compiledName, o]));
      assert.equal(unmatched.size, source.objects.length, `script ${n}: object names are unique`);
      for (const obj of script.objects) {
        let src = unmatched.get(obj.name);
        if (!obj.hasName) {
          // One object in the shipped SCI1.1 template (textI in script 990) was compiled with an unresolved
          // name pointer; such objects get a generated name.
          assert.deepEqual([which, n, obj.name], ['sci11', 990, 'Class_990_10']);
          src = unmatched.get('textI');
        }
        assert.ok(src, `script ${n}: ${obj.name} is not in the source`);
        unmatched.delete(src.compiledName);
        const label = `script ${n} ${src.name}`;
        assert.equal(obj.isInstance, src.kind === 'instance', label);
        assert.equal((obj.info & InfoClassFlag) !== 0, src.kind === 'class', label);
        assert.equal(obj.isPublic, src.isPublic, `${label} public`);
        assert.deepEqual(obj.methodSelectors.map((s) => lookups.selectorName(s)), src.methods, `${label} methods`);
        assert.equal(obj.methodOffsets.length, obj.methodSelectors.length);
        if (src.superName) {
          const superClass = lookups.getClass(obj.superClass);
          assert.ok(superClass, `${label}: super class ${src.superName} (species ${obj.superClass})`);
          const superSource = sources.get(superClass.script.scriptNumber).objects.find((o) => o.compiledName === superClass.object.name);
          assert.equal(superSource.name, src.superName, `${label} super class`);
        } else {
          assert.equal(obj.superClass, 0xffff, `${label} is a root class`);
        }
        // Classes carry one selector per property; instances none. Every selector has a name.
        if (obj.isInstance) {
          assert.equal(obj.propertySelectors.length, 0, label);
          assert.equal(obj.propertyValues.length, lookups.getSpeciesPropertySelectors(obj.superClass).length, `${label} property count`);
        } else {
          assert.equal(obj.propertySelectors.length, obj.propertyValues.length, label);
          assert.equal(lookups.getClass(obj.species).object, obj, `${label}: class table points back at it`);
          assert.equal(lookups.className(obj.species), obj.name);
          for (const s of obj.propertySelectors) assert.ok(!/^(sel_|BAD SELECTOR)/.test(lookups.selectorName(s)), `${label} selector ${s}`);
          const defaults = getNumberOfDefaultSelectors(game.version);
          assert.equal(lookups.selectorName(obj.propertySelectors[defaults - 1]), 'name', label);
          assert.equal(getNumberOfDefaultSelectorsFor(game.version, obj.propertySelectors, lookups.nameSelector), defaults);
        }
        // Method code lives inside a code section.
        for (const offset of obj.methodOffsets) {
          assert.ok(script.codeSections.some((s) => offset >= s.begin && offset < s.end), `${label} method at ${offset}`);
        }
        objects++;
        methods += obj.methodSelectors.length;
      }
      assert.equal(unmatched.size, 0, `script ${n}: ${[...unmatched.keys()]} missing from the resource`);

      // Exports: one per public object and public procedure.
      const exportedObjects = script.exports.filter((e) => isExportAnObject(script, e));
      const exportedProcs = script.exports.filter((e) => isExportAProcedure(script, e));
      assert.equal(new Set(exportedObjects).size, source.objects.filter((o) => o.isPublic).length, `script ${n} public objects`);
      assert.equal(exportedProcs.length, source.procedures.filter((p) => p.isPublic).length, `script ${n} public procedures`);
      for (const e of exportedObjects) assert.ok(getObjectForExport(script, e).isPublic);
      // Local procedures that are actually called show up as call targets.
      const entries = getCodeEntryPoints(script);
      assert.ok(entries.every((e) => e.valid), `script ${n} entry points`);
      const locals = entries.filter((e) => e.kind === 'local').length;
      assert.ok(locals <= source.procedures.filter((p) => !p.isPublic).length, `script ${n} local procedures`);
      assert.equal(entries.filter((e) => e.kind === 'method').length, script.objects.reduce((a, o) => a + o.methodOffsets.length, 0));
    }
    assert.ok(objects > 100 && methods > 300, `${objects} objects, ${methods} methods`);
  });

  test(`${which}: relocation tables point at pointers`, () => {
    const game = loadTemplateGame(which);
    const lookups = new GameLookups(game);
    let total = 0;
    for (const n of lookups.getScriptNumbers()) {
      const script = lookups.getScript(n);
      const { bytes, heapBytes } = script;
      const word = (b, p) => b[p] | (b[p + 1] << 8);
      if (which === 'sci0') {
        // Each relocated word holds an offset that is inside the script.
        for (const r of script.relocations) {
          assert.ok(r + 2 <= bytes.length, `script ${n} relocation ${r}`);
          assert.ok(word(bytes, r) < bytes.length, `script ${n} relocation ${r} -> ${word(bytes, r)}`);
          total++;
        }
      } else {
        // Script words that point into the heap: object exports and lofsa/lofss operands.
        for (const r of script.relocations) {
          const target = word(bytes, r);
          assert.ok(target < heapBytes.length, `script ${n} relocation ${r}`);
          assert.ok(lookupOffset(script, target) || target >= 4, `script ${n} relocation ${r} -> ${target}`);
          total++;
        }
        // Heap words that point into the heap: every one is a string or an object.
        for (const r of script.heapRelocations) {
          const target = word(heapBytes, r);
          assert.ok(lookupOffset(script, target), `script ${n} heap relocation ${r} -> ${target}`);
          total++;
        }
        // Object names and pointer properties were flagged through the relocation table.
        for (const obj of script.objects) assert.equal(obj.propertyValues[8].isObjectOrString, obj.hasName, `${obj.name} name`);
      }
    }
    assert.ok(total > 100, `${total} relocations`);
  });

  test(`${which}: script traits detected from the scripts agree with the game version`, () => {
    const game = loadTemplateGame(which);
    const traits = detectScriptTraits(game);
    assert.deepEqual(traits, {
      SeparateHeapResources: which === 'sci11',
      HasOldSCI0ScriptHeader: false,
      IsExportWide: false,
      lofsaOpcodeIsAbsolute: which === 'sci11',
    });
    for (const key of Object.keys(traits)) assert.equal(game.version[key], traits[key], key);
    // Lookups read scripts with game.version by default; detection and an explicit version are opt-in.
    assert.equal(new GameLookups(game).version, game.version);
    const refined = new GameLookups(game, { detectTraits: true }).version;
    assert.notEqual(refined, game.version);
    assert.deepEqual({ ...refined }, { ...game.version });
    const custom = { ...game.version };
    assert.equal(new GameLookups(game, { version: custom }).version, custom);
  });
}

test('script traits: detection corrects a wrong version', () => {
  // Pretend the core got everything about the SCI1.1 template wrong.
  const game = loadTemplateGame('sci11');
  const real = game.version;
  game.version = { ...real, SeparateHeapResources: false, lofsaOpcodeIsAbsolute: false, IsExportWide: true };
  assert.deepEqual(detectScriptTraits(game), {
    SeparateHeapResources: true, HasOldSCI0ScriptHeader: false, IsExportWide: false, lofsaOpcodeIsAbsolute: true,
  });
  const lookups = new GameLookups(game, { detectTraits: true });
  assert.equal(lookups.getScript(0).objects.length, new GameLookups(game, { version: real }).getScript(0).objects.length);
  assert.ok(lookups.getScript(0).objects.length > 10);
});

test('sci0: Main (script 0)', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  const main = lookups.getScript(0);
  assert.equal(main.hasSeparateHeap, false);
  assert.equal(main.heapBytes, null);
  assert.equal(main.exportsAreWide, false);
  assert.ok(main.sections.length > 10);
  assert.ok(main.sections.some((s) => s.type === ScriptSectionType.Exports));
  assert.ok(main.sections.some((s) => s.type === ScriptSectionType.LocalVars));
  assert.equal(main.preloadText, false);

  // Export 0 is the public game instance; the rest are the public procedures in source order.
  const template = getObjectForExport(main, main.exports[0]);
  assert.equal(template.name, 'Template');
  assert.equal(template.isInstance, true);
  assert.equal(template.isPublic, true);
  assert.equal(lookups.className(template.superClass), 'Game');
  assert.equal(template.pointerOffset, template.offset + 8);
  assert.equal(main.bytes[template.offset] | (main.bytes[template.offset + 1] << 8), OBJECT_MAGIC);
  assert.deepEqual(template.methodSelectors.map((s) => lookups.selectorName(s)),
    ['init', 'doit', 'replay', 'newRoom', 'startRoom', 'changeScore', 'handleEvent']);
  assert.equal(lookups.publicExportName(0, 0), 'Template');
  assert.equal(lookups.publicExportName(0, 1), 'SetUpEgo');
  assert.ok(isExportAProcedure(main, main.exports[1]));
  assert.ok(!isExportAnObject(main, main.exports[1]));

  // Globals: the local variables of script 0, named by main.sco.
  const sco = lookups.getSCO(0);
  assert.equal(main.localVars.length, sco.variables.length);
  assert.equal(lookups.globalVariableName(0), 'gEgo');
  assert.equal(lookups.globalVariableName(1), 'gGame');
  assert.equal(lookups.globalVariableName(60000), '');
  assert.equal(main.localVarsOffset, main.sections.find((s) => s.type === ScriptSectionType.LocalVars).offset + 4);

  // Strings and helper queries.
  assert.ok(main.strings.some((s) => s.text === 'Template'));
  const nameString = main.strings.find((s) => s.text === 'Template');
  assert.deepEqual(lookupOffset(main, nameString.offset), { type: 'string', text: 'Template', index: main.strings.indexOf(nameString) });
  assert.equal(lookupOffset(main, template.pointerOffset).object, template);
  assert.equal(lookupOffset(main, 1), null);
  assert.equal(template.propertyValues[3].value, nameString.offset, 'name property points at the string');
  assert.equal(template.propertyValues[3].isObjectOrString, true);
  assert.equal(findObjectByName(main, 'Template'), template);
  assert.equal(findObjectByName(main, 'Nope'), null);
  assert.equal(getObjectSpecies(template), template.superClass);

  // Code entry points are sorted, cover the code, and local procedures are found from call instructions.
  const entries = getCodeEntryPoints(main);
  const pointers = getCodePointers(main);
  assert.deepEqual([...new Set(entries.map((e) => e.offset))], pointers);
  assert.ok(pointers.every((p, i) => i === 0 || p > pointers[i - 1]));
  for (const e of entries) {
    assert.ok(e.end > e.offset);
    assert.deepEqual(findFunctionExtent(main, e.offset, pointers), { begin: e.offset, end: e.end });
    const codeEnd = findFunctionCodeEnd(main, e.offset, e.end);
    assert.ok(codeEnd > e.offset && codeEnd <= e.end && e.end - codeEnd <= 1, `function at ${e.offset} ends within a padding byte of its extent`);
  }
  const setUpEgo = entries.find((e) => e.kind === 'export' && e.exportIndex === 1);
  assert.equal(setUpEgo.offset, main.exports[1]);
  assert.equal(findFunctionExtent(main, 1), null);
  for (const target of findInternalCalls(main)) assert.ok(pointers.includes(target));
});

test('sci0: room script with a said spec', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  const room = lookups.getScript(1);
  assert.deepEqual(room.objects.map((o) => [o.name, o.isInstance, o.isPublic]), [['rm001', true, true], ['RoomScript', true, false]]);
  assert.deepEqual(room.strings.map((s) => s.text), ['RoomScript', 'You are in an empty room', 'rm001']);
  assert.equal(room.saids.length, 1);
  assert.equal(lookups.saidToString(room.saids[0].tokens), 'look');
  assert.deepEqual(getStringOrSaidFromOffset(room, room.saids[0].offset), { type: 'said', index: 0, tokens: room.saids[0].tokens });
  const sl = lookups.forScript(room);
  assert.ok(sl instanceof ScriptLookups);
  assert.deepEqual(sl.objectNameAt(room.saids[0].offset), { type: 'said', name: 'look' });
  assert.deepEqual(sl.objectNameAt(room.strings[1].offset), { type: 'string', name: 'You are in an empty room' });
  assert.deepEqual(sl.objectNameAt(room.objects[1].pointerOffset), { type: 'object', name: 'RoomScript' });
  assert.equal(sl.objectNameAt(3), null);
  assert.equal(sl.exportName(0), 'rm001');
  // rm001 is a Rm: picture is its 10th property and holds the room number.
  const rm = room.objects[0];
  const selectors = lookups.getSpeciesPropertySelectors(rm.superClass);
  const picture = selectors.indexOf(lookups.findSelector('picture'));
  assert.ok(picture >= 4);
  assert.equal(rm.propertyValues[picture].value, 1);
  assert.equal(sl.propertyName(rm, picture * 2), 'picture');
  assert.equal(sl.propertyName(rm, 2000), '--UNKNOWN-PROP-NAME--');
  assert.equal(room.localVars.length, 0);
  assert.deepEqual(getSynonymMap(room), new Map());
});

test('sci0: class-heavy system script (obj.sc, 999)', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  const script = lookups.getScript(999);
  const names = script.objects.map((o) => o.name);
  assert.deepEqual(names, ['Obj', 'Code', 'Collect', 'List', 'Set', 'EventHandler', 'Script', 'Event']);
  assert.ok(script.objects.every((o) => !o.isInstance));
  const obj = script.objects[0];
  assert.equal(obj.species, 0);
  assert.equal(obj.superClass, 0xffff);
  assert.deepEqual(obj.propertySelectors.map((s) => lookups.selectorName(s)), ['species', 'superClass', '-info-', 'name']);
  assert.equal(findClassBySpecies(script, 0), obj);
  assert.equal(lookups.findSpeciesByName('Obj'), 0);
  assert.equal(lookups.findSpeciesByName('NoSuchClass'), -1);
  const list = findObjectByName(script, 'List');
  assert.equal(lookups.className(list.superClass), 'Collect');
  assert.equal(lookups.getSpeciesScriptNumber(list.species), 999);
  assert.equal(lookups.getSpeciesScriptNumber(60000), -1);
  assert.equal(lookups.className(60000), '');
  assert.equal(lookups.getSpeciesPropertySelectors(60000), null);
  // Every class in the game descends from Obj.
  const classes = lookups.getClasses();
  assert.equal(classes.length, lookups.classTable.scripts.length);
  assert.deepEqual(lookups.getSubclassesOf(0).sort((a, b) => a - b), classes.map((c) => c.species).filter((s) => s !== 0));
  assert.ok(lookups.getSubclassesOf(list.species).includes(lookups.findSpeciesByName('Set')));
  // The script uses NewList the SCI0 way.
  assert.equal(detectKernelLayout(script), 'sci0');
});

test('sci11: Main (script 0) and a room', () => {
  const game = loadTemplateGame('sci11');
  const lookups = new GameLookups(game);
  const main = lookups.getScript(0);
  assert.equal(main.hasSeparateHeap, true);
  assert.ok(main.heapBytes instanceof Uint8Array);
  assert.equal(main.sections.length, 0);
  assert.equal(main.codeSections.length, 1);
  assert.equal(main.codeSections[0].end, main.bytes[0] | (main.bytes[1] << 8), 'code ends at the relocation table');
  assert.equal(main.localVarsOffset, 4);

  // Export 0 is the public game class.
  const sq5 = getObjectForExport(main, main.exports[0]);
  assert.equal(sq5.name, 'SQ5');
  assert.equal(sq5.isInstance, false);
  assert.equal(sq5.isPublic, true);
  assert.equal(lookups.className(sq5.superClass), 'Game');
  assert.equal(sq5.pointerOffset, sq5.offset);
  assert.equal(main.heapBytes[sq5.offset] | (main.heapBytes[sq5.offset + 1] << 8), OBJECT_MAGIC);
  assert.deepEqual(sq5.propertySelectors.slice(0, 9).map((s) => lookups.selectorName(s)),
    ['-objID-', '-size-', '-propDict-', '-methDict-', '-classScript-', '-script-', '-super-', '-info-', 'name']);
  assert.equal(lookups.publicExportName(0, 1), 'Btest');
  assert.equal(lookups.globalVariableName(0), 'gEgo');
  assert.equal(main.localVars.length, lookups.getSCO(0).variables.length);

  // Instances: species slot is 0xffff, properties come from the super class.
  const ego = findObjectByName(main, 'ego');
  assert.equal(ego.isInstance, true);
  assert.equal(ego.species, 0xffff);
  assert.equal(getObjectSpecies(ego), ego.superClass);
  assert.equal(lookups.className(ego.superClass), 'GameEgo');
  assert.equal(ego.propertyDictOffset, ego.methodDictOffset, 'an instance has no property dictionary of its own');

  // Strings live in the heap; lofsa operands and name properties refer to heap offsets.
  const str = main.strings.find((s) => s.text === 'SQ5');
  assert.ok(str);
  assert.equal(sq5.propertyValues[8].value, str.offset);
  assert.deepEqual(lookups.forScript(main).objectNameAt(str.offset), { type: 'string', name: 'SQ5' });
  assert.deepEqual(lookups.forScript(main).objectNameAt(ego.offset), { type: 'object', name: 'ego' });

  const room = lookups.getScript(110);
  assert.deepEqual(room.objects.map((o) => o.name), ['rm110']);
  assert.equal(room.objects[0].isPublic, true);
  assert.equal(lookups.className(room.objects[0].superClass), 'Rm'); // (class Room ... name "Rm")
  assert.equal(room.localVars.length, 11, 'the polygon buffer of rm110');
  assert.deepEqual(room.localVars.slice(0, 3).map((v) => v.value), [1, 3, 4]);
  assert.equal(detectKernelLayout(lookups.getScript(999)), 'sci1');
});

test('lookups: caching, missing scripts and invalidation', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  assert.equal(lookups.getScript(1), lookups.getScript(1));
  assert.equal(lookups.getScript(12345), null);
  assert.equal(lookups.getSCO(12345), null);
  assert.equal(lookups.publicExportName(12345, 0), '');
  assert.equal(lookups.getSCOPath(0).toLowerCase(), 'src/main.sco');
  assert.equal(lookups.localVariableName(0, 0), 'gEgo');
  assert.equal(lookups.kernelName(0), 'Load');
  assert.equal(lookups.findKernel('Said'), 0x25);
  assert.equal(lookups.selectorName(lookups.findSelector('doit')), 'doit');
  assert.equal(lookups.nameSelector, 23);
  assert.equal(lookups.getAllScripts().length, lookups.getScriptNumbers().length);
  assert.ok(lookups.wordGroupName(lookups.getScript(1).saids[0].tokens[0]).split(' | ').includes('look'));
  const before = lookups.getScript(1);
  lookups.invalidate(1);
  assert.notEqual(lookups.getScript(1), before);
  assert.deepEqual(lookups.getScript(1).objects.map((o) => o.name), before.objects.map((o) => o.name));
  lookups.invalidate();
  assert.equal(lookups.getScript(999).objects[0].name, 'Obj');
});

test('reader: early SCI0 header, wide exports, damaged data', () => {
  const game = loadTemplateGame('sci0');
  const bytes = game.getData(ResourceType.Script, 1);
  const normal = readCompiledScript(bytes, null, game.version, 1);

  // Early SCI0: a local variable count precedes the sections (and there is no local variable section).
  const early = new Uint8Array(bytes.length + 2);
  early[0] = 3;
  early.set(bytes, 2);
  assert.equal(detectEarlySCI0Script(bytes), false);
  const oldVersion = { ...game.version, HasOldSCI0ScriptHeader: true };
  const old = readCompiledScript(early, null, oldVersion, 1);
  assert.equal(old.localVars.length, 3);
  assert.deepEqual(old.sections.map((s) => [s.type, s.offset - 2, s.length]), normal.sections.map((s) => [s.type, s.offset, s.length]));
  // (Offsets inside are not rebased by this synthetic shift, so only the section walk is comparable.)
  const trimmed = early.subarray(0, 2 + normal.sections.at(-1).offset + normal.sections.at(-1).length + 2);
  assert.equal(detectEarlySCI0Script(trimmed), true);

  // Wide (32-bit) export entries are recognised from the section size whatever the version says.
  const exportsSection = normal.sections.find((s) => s.type === ScriptSectionType.Exports);
  const count = normal.exports.length;
  const wide = [];
  for (const s of normal.sections) {
    if (s !== exportsSection) { wide.push(...bytes.subarray(s.offset, s.offset + s.length)); continue; }
    wide.push(ScriptSectionType.Exports, 0, 6 + count * 4, 0, count, 0);
    for (const e of normal.exports) wide.push(e & 0xff, e >> 8, 0, 0);
  }
  wide.push(0, 0);
  const wideBytes = Uint8Array.from(wide);
  assert.equal(detectIfExportsAreWide(wideBytes, game.version), true);
  assert.equal(detectIfExportsAreWide(bytes, game.version), false);
  const wideScript = readCompiledScript(wideBytes, null, game.version, 1);
  assert.equal(wideScript.exportsAreWide, true);
  assert.deepEqual(wideScript.exports, normal.exports);
  assert.deepEqual(readCompiledScript(bytes, null, game.version, 1, { loadExports: false }).exports, []);

  // lofsa detection: the template's scripts are pc-relative (or undecided), never absolute.
  const all = game.list(ResourceType.Script).map((r) => r.data);
  assert.notEqual(detectLofsaAbsolute(all, game.version), true);

  // Damage: nothing throws except for empty data and a missing heap; truncated scripts read what they can.
  assert.throws(() => readCompiledScript(new Uint8Array(0), null, sciVersion0, 5), /empty/);
  const sci11 = loadTemplateGame('sci11');
  assert.throws(() => readCompiledScript(sci11.getData(ResourceType.Script, 0), null, sci11.version, 0), /heap/);
  for (const cut of [1, 3, 7, 60, 150, bytes.length - 3]) {
    const partial = readCompiledScript(bytes.subarray(0, cut), null, game.version, 1);
    assert.ok(partial.objects.length <= normal.objects.length);
  }
  const garbage = Uint8Array.from({ length: 300 }, (_, i) => (i * 37 + 11) & 0xff);
  assert.ok(readCompiledScript(garbage, null, sciVersion0, 9));
});

// ---- opt-in: real games --------------------------------------------------------------------------

const extra = listExtraGameFolders();
test('extra games: every script reads', { skip: extra.length === 0 && 'SCI_TEST_GAMES not set' }, () => {
  for (const dir of extra) {
    const game = new Game(readFolder(dir));
    const lookups = new GameLookups(game);
    const numbers = lookups.getScriptNumbers();
    assert.ok(numbers.length > 0, `${dir}: no scripts`);
    let objects = 0;
    let unreadable = 0;
    for (const n of numbers) {
      const script = lookups.getScript(n);
      if (!script) {
        // Resources the core cannot decompress yet are not this module's failure; anything else is.
        const error = lookups.scriptErrors.get(n);
        assert.match(String(error?.name ?? ''), /UnsupportedCompression/, `${dir} script ${n}: ${error?.message}`);
        unreadable++;
        continue;
      }
      assert.deepEqual(script.warnings, [], `${dir} script ${n}`);
      objects += script.objects.length;
      for (const obj of script.objects) {
        assert.equal(obj.methodSelectors.length, obj.methodOffsets.length);
        if (!obj.isInstance) assert.equal(obj.propertySelectors.length, obj.propertyValues.length, `${dir} script ${n} ${obj.name}`);
      }
    }
    if (unreadable < numbers.length) assert.ok(objects > 0, `${dir}: no objects found`);
  }
});
