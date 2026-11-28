// Building a game: compile all, what gets written, new classes / selectors / exports and their
// dependants, generated text resources, new-script templates and the outline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { systemIncludes, sameBytes, describeErrors } from './compiler-helpers.js';
import {
  compileScript, compileAll, convertGameToSciSyntax, createNewScript, suggestScriptNumber, getScriptOutline,
  listScriptSources, CompileSession,
} from '../src/lib/script/compiler/index.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { Game } from '../src/lib/core/game.js';
import { readCompiledScript } from '../src/lib/script/compiled-script.js';
import { verifyScriptCode, disassembleScript } from '../src/lib/script/disassembler.js';
import { readSelectorTable, readClassTable, findSelector, getSpeciesOfScript } from '../src/lib/script/vocab99x.js';
import { readSCO, getSCOClass, getSCOExportIndex } from '../src/lib/script/sco.js';
import { readText } from '../src/lib/resources/text.js';
import { GameLookups } from '../src/lib/script/lookups.js';
import { parseScript } from '../src/lib/script/syntax/index.js';

const MARKER = ';;; Sierra Script 1.0 - (do not remove this comment)\n';
const systemScript = (which) => (which === 'sci0' ? 'Obj' : 'System');
const rootClass = (which) => (which === 'sci0' ? 'Obj' : 'Object');

/** As shipped, this SCI1.1 script does not compile: its script number is a define of a header it does not include. */
function fixSaveRestoreDialog(game) {
  const path = game.findFile('src/SaveRestoreDialog.sc');
  if (path) game.writeTextFile(path, game.readTextFile(path).replace('(include "sci.sh")', '(include "sci.sh")\n(include "game.sh")'));
}

/** Reloads the game from its files and checks every script: readable, sound code, consistent class table. */
function checkGame(game, label) {
  game.flush();
  const reloaded = new Game(new Map(game.files));
  assert.deepEqual(reloaded.warnings, [], label);
  const classTable = readClassTable(reloaded.getData(ResourceType.Vocab, 996));
  const selectors = readSelectorTable(reloaded.getData(ResourceType.Vocab, 997), reloaded.version);
  let scripts = 0;
  let functions = 0;
  for (const resource of reloaded.list(ResourceType.Script)) {
    const n = resource.number;
    const compiled = readCompiledScript(reloaded.getData(ResourceType.Script, n), reloaded.getData(ResourceType.Heap, n), reloaded.version, n);
    assert.deepEqual(compiled.warnings, [], `${label}: script ${n}`);
    const verdict = verifyScriptCode(compiled);
    assert.deepEqual(verdict.problems, [], `${label}: script ${n}`);
    assert.deepEqual(verdict.anomalies, [], `${label}: script ${n}`);
    functions += verdict.functions;
    // Each class sits in the class table at its species number, and knows a real super class.
    const classes = compiled.objects.filter((o) => !o.isInstance);
    // (The table may hold more entries for the script than it has classes: left-overs of deleted classes.)
    assert.deepEqual(classes.map((c) => c.species), getSpeciesOfScript(classTable, n).slice(0, classes.length), `${label}: classes of script ${n}`);
    for (const object of compiled.objects) {
      assert.ok(object.superClass === 0xffff || object.superClass < classTable.scripts.length, `${label}: ${object.name}`);
      for (const selector of [...object.propertySelectors, ...object.methodSelectors]) {
        assert.ok(selector < selectors.names.length && selectors.names[selector] !== null, `${label}: ${object.name} selector ${selector}`);
      }
    }
    scripts++;
  }
  return { reloaded, scripts, functions };
}

for (const which of ['sci0', 'sci11']) {
  test(`${which}: compile all, save, reload: every script is sound`, () => {
    const game = loadTemplateGame(which);
    fixSaveRestoreDialog(game);
    const progress = [];
    const result = compileAll(game, { includes: systemIncludes, onProgress: (current, total, path) => progress.push([current, total, path]) });
    assert.ok(result.ok, describeErrors(result.errors));
    const total = which === 'sci0' ? 31 : 86;
    assert.equal(result.results.length, total);
    assert.deepEqual(progress.map((p) => p[0]), Array.from({ length: total }, (_, i) => i + 1));
    assert.ok(progress.every((p) => p[1] === total));
    assert.deepEqual(progress.map((p) => p[2]), result.results.map((r) => r.path));
    // Dependencies first: Main uses nothing that comes after it... but everything that uses Main comes later
    // unless they use each other.
    const order = result.results.map((r) => r.path.toLowerCase());
    const system = `src/${systemScript(which).toLowerCase()}.sc`;
    assert.ok(order.indexOf(system) < order.indexOf('src/titlescreen.sc'));

    const { scripts, functions } = checkGame(game, which);
    assert.equal(scripts, total);
    assert.ok(functions > (which === 'sci0' ? 300 : 800), String(functions));
    for (const r of result.results) {
      assert.ok(r.stats.code > 0 || r.stats.objects > 0, r.path);
      assert.ok(Array.isArray(r.lines));
    }
  });

  test(`${which}: a new class with new selectors, its dependants, and what a change does to them`, () => {
    const game = loadTemplateGame(which);
    const shipped = loadTemplateGame(which);
    fixSaveRestoreDialog(game);
    const widget = (extra = '') => `${MARKER}(script# 60)
(include sci.sh)
(include game.sh)
(use Main)
(use ${systemScript(which)})
(public
	Widget 0
	DoStuff 1
)
(text# 60)
(enum 5 E_A E_B E_C)
(local
	counter = 3
	[table 4] = [1 2 E_C {hello}]
)
(procedure (DoStuff a b &tmp [buf 10] i)
	(for ((= i 0)) (< i 4) ((++ i))
		(= [table i] (+ a b i))
	)
	(Format @buf "A text tuple %d" counter)
	(return (Widget frobnicate: a &rest))
)
${extra}(class Widget of ${rootClass(which)}
	(properties
		sprocketCount 7
		label {a label}
	)
	(method (frobnicate x)
		(if (> argc 0) (= sprocketCount (* x 2)))
		(self twiddle:)
		(return sprocketCount)
	)
	(method (twiddle)
		(switch sprocketCount
			(E_A (= sprocketCount 1))
			(E_B (= sprocketCount 2))
			(else (-- sprocketCount))
		)
	)
)
(instance gadget of Widget
	(properties
		sprocketCount 9
	)
)
`;
    game.writeTextFile('src/Widget.sc', widget());
    const first = compileScript(game, 'src/Widget.sc', { includes: systemIncludes });
    assert.ok(first.ok, describeErrors(first.errors));
    assert.deepEqual(first.errors, []);
    assert.equal(first.scriptNumber, 60);
    assert.deepEqual(Object.keys(first.outputs).sort(),
      (which === 'sci0' ? ['classTable', 'sco', 'script', 'selectors', 'text'] : ['classTable', 'heap', 'sco', 'script', 'selectors', 'text']));

    // vocab 997: the four new names, after the existing ones; vocab 996: one more class, of script 60.
    const before = { selectors: readSelectorTable(shipped.getData(ResourceType.Vocab, 997), shipped.version), classes: readClassTable(shipped.getData(ResourceType.Vocab, 996)) };
    const selectors = readSelectorTable(game.getData(ResourceType.Vocab, 997), game.version);
    const classes = readClassTable(game.getData(ResourceType.Vocab, 996));
    const fresh = ['sprocketCount', 'label', 'frobnicate', 'twiddle'];
    for (const name of fresh) assert.equal(findSelector(before.selectors, name), -1, name);
    const numbers = fresh.map((name) => findSelector(selectors, name));
    assert.ok(numbers.every((n) => n >= 0) && new Set(numbers).size === 4);
    before.selectors.names.forEach((name, i) => { if (name !== null) assert.equal(selectors.names[i], name); });
    assert.deepEqual(classes.scripts, [...before.classes.scripts, 60]);
    const species = classes.scripts.length - 1;
    assert.ok(sameBytes(first.outputs.selectors, game.getData(ResourceType.Vocab, 997)));
    assert.ok(sameBytes(first.outputs.classTable, game.getData(ResourceType.Vocab, 996)));

    // The object file, the name in game.ini, the generated text resource.
    const sco = readSCO(game.readFile('src/Widget.sco'));
    assert.equal(sco.scriptNumber, 60);
    assert.deepEqual(sco.exports, [{ name: 'Widget', index: 0 }, { name: 'DoStuff', index: 1 }]);
    assert.deepEqual(sco.variables, ['counter', 'table', '', '', '']);
    const scoClass = getSCOClass(sco, 'Widget');
    assert.equal(scoClass.species, species);
    assert.deepEqual(scoClass.methods, numbers.slice(2));
    assert.deepEqual(scoClass.properties.slice(-2).map((p) => p.selector), numbers.slice(0, 2));
    assert.equal(scoClass.properties.at(-2).value, 7);
    assert.equal(game.ini.get('Script', 'n060'), 'Widget');
    assert.deepEqual(readText(game.getData(ResourceType.Text, 60), game.version).strings, ['A text tuple %d', '_AUTOGEN_']);

    // The compiled script: the class, the instance that inherits the label, the locals.
    const read = (g, n) => readCompiledScript(g.getData(ResourceType.Script, n), g.getData(ResourceType.Heap, n), g.version, n);
    const compiled = read(game, 60);
    assert.deepEqual(compiled.warnings, []);
    assert.deepEqual(compiled.objects.map((o) => [o.name, o.isInstance, o.superClass]).sort(), [['Widget', false, 0], ['gadget', true, species]]);
    assert.equal(compiled.objects.find((o) => o.name === 'Widget').species, species);
    const listing = disassembleScript(compiled, new GameLookups(game));
    assert.match(listing, /\(class public Widget of /);
    assert.match(listing, /\(instance gadget of Widget\n\s+\(properties\n\s+sprocketCount \$9\n\s+label ?"a label"/);
    assert.match(listing, /string_\w+ "hello"/);
    assert.match(listing, /callk Format 8/);
    assert.deepEqual(verifyScriptCode(compiled).problems, []);

    // A script that uses it: the export, the class, a method and a property.
    const user = `${MARKER}(script# 61)
(include sci.sh)
(use Main)
(use Widget)
(public
	UseWidget 0
)
(instance myWidget of Widget
	(properties
		sprocketCount 2
	)
	(method (twiddle)
		(super twiddle:)
		(= sprocketCount (DoStuff 1 2))
	)
)
(procedure (UseWidget)
	(myWidget frobnicate: 3)
	(return (+ (myWidget sprocketCount?) (Widget sprocketCount?)))
)
`;
    game.writeTextFile('src/UseWidget.sc', user);
    const second = compileScript(game, 'src/UseWidget.sc', { includes: systemIncludes });
    assert.ok(second.ok, describeErrors(second.errors));
    assert.deepEqual(Object.keys(second.outputs).filter((k) => k === 'selectors' || k === 'classTable'), [], 'no new selectors or classes');
    const userListing = disassembleScript(read(game, 61), new GameLookups(game));
    assert.match(userListing, /\(instance myWidget of Widget/);
    assert.match(userListing, /super Widget/);
    assert.match(userListing, /calle 3c procedure_0001 4 /); // DoStuff: script 60, export 1, two arguments
    assert.match(userListing, /class Widget/);

    // Change Widget: another class ahead of it and its exports swapped. "Compile all" compiles the user
    // after it (dependency order), against the new numbers.
    const sprocket = `(class Sprocket of ${rootClass(which)}\n\t(properties\n\t\tteeth 12\n\t)\n)\n`;
    const changed = widget(sprocket).replace('Widget 0\n\tDoStuff 1', 'DoStuff 0\n\tWidget 1');
    game.writeTextFile('src/Widget.sc', changed);
    // (UseWidget is listed in game.ini before nothing else; put the dependant first to make the order matter.)
    const all = compileAll(game, { includes: systemIncludes, paths: ['src/UseWidget.sc', 'src/Widget.sc', 'src/Main.sc'] });
    assert.ok(all.ok, describeErrors(all.errors));
    const order = all.results.map((r) => r.path);
    assert.ok(order.indexOf('src/Widget.sc') < order.indexOf('src/UseWidget.sc'));
    const classes2 = readClassTable(game.getData(ResourceType.Vocab, 996));
    assert.deepEqual(classes2.scripts, [...before.classes.scripts, 60, 60]);
    const sco2 = readSCO(game.readFile('src/Widget.sco'));
    // Classes are numbered in source order: Sprocket takes the first slot, Widget the new one.
    assert.equal(getSCOClass(sco2, 'Sprocket').species, species);
    assert.equal(getSCOClass(sco2, 'Widget').species, species + 1);
    assert.equal(getSCOExportIndex(sco2, 'DoStuff'), 0);
    assert.ok(findSelector(readSelectorTable(game.getData(ResourceType.Vocab, 997), game.version), 'teeth') >= 0);
    const userListing2 = disassembleScript(read(game, 61), new GameLookups(game));
    assert.match(userListing2, /calle 3c procedure_0000 4 /);
    const myWidget = read(game, 61).objects.find((o) => o.name === 'myWidget');
    assert.equal(myWidget.superClass, species + 1);

    checkGame(game, which);

    // Remove the Sprocket class again and rebuild the class table: its slot goes away.
    game.writeTextFile('src/Widget.sc', changed.replace(sprocket, ''));
    assert.ok(!game.readTextFile('src/Widget.sc').includes('Sprocket'));
    // (That renumbers classes, so everything is compiled - and the SCI1.1 template's own left-over goes too.)
    const purged = compileAll(game, { includes: systemIncludes, purgeClassTable: true, paths: ['src/Widget.sc'] });
    assert.ok(purged.ok, describeErrors(purged.errors));
    assert.equal(purged.results.length, listScriptSources(game).length);
    const purgedTable = readClassTable(game.getData(ResourceType.Vocab, 996));
    // Every script has exactly as many entries as classes now (the SCI1.1 template ships with a few left-overs).
    let classCount = 0;
    for (const resource of game.list(ResourceType.Script)) {
      const count = read(game, resource.number).objects.filter((o) => !o.isInstance).length;
      assert.equal(getSpeciesOfScript(purgedTable, resource.number).length, count, `script ${resource.number}`);
      classCount += count;
    }
    assert.equal(purgedTable.scripts.length, classCount);
    assert.equal(classCount, which === 'sci0' ? before.classes.scripts.length + 1 : before.classes.scripts.length + 1 - 6);
    const widgetSpecies = getSCOClass(readSCO(game.readFile('src/Widget.sco')), 'Widget').species;
    assert.deepEqual(getSpeciesOfScript(purgedTable, 60), [widgetSpecies]);
    assert.equal(read(game, 61).objects.find((o) => o.name === 'myWidget').superClass, widgetSpecies);
    checkGame(game, `${which} after purge`);
  });

  test(`${which}: write: false, options.text and sessions`, () => {
    const game = loadTemplateGame(which);
    game.takePendingChanges();
    const title = which === 'sci0' ? 'rm001' : 'rm110';
    const dry = compileScript(game, `src/${title}.sc`, { includes: systemIncludes, write: false });
    assert.ok(dry.ok);
    assert.equal(game.hasPendingChanges, false);
    assert.ok(dry.outputs.script instanceof Uint8Array && dry.outputs.sco instanceof Uint8Array);
    assert.equal(!!dry.outputs.heap, which === 'sci11');
    assert.ok(sameBytes(dry.outputs.sco, game.readFile(`src/${title}.sco`)));

    // The path is found whatever its case; the result carries the real one.
    assert.equal(compileScript(game, `SRC/${title.toUpperCase()}.SC`, { includes: systemIncludes, write: false }).path, `src/${title}.sc`);

    // An editor buffer instead of the saved file.
    const edited = `${game.readTextFile(`src/${title}.sc`)}\n(procedure (Extra)\n\treturn 5\n)\n`;
    const fromText = compileScript(game, `src/${title}.sc`, { includes: systemIncludes, write: false, text: edited });
    assert.ok(fromText.ok);
    assert.ok(!sameBytes(fromText.outputs.script, dry.outputs.script));

    // includes may be a plain object; keys are file names (any case, a folder is ignored).
    const viaObject = compileScript(game, `src/${title}.sc`, {
      write: false, includes: { 'include/SCI.SH': systemIncludes.get('sci.sh'), 'Keys.sh': systemIncludes.get('keys.sh') },
    });
    assert.ok(viaObject.ok, describeErrors(viaObject.errors));
    assert.ok(sameBytes(viaObject.outputs.script, dry.outputs.script));

    // A session shares the tables; saveTables writes them once.
    const session = new CompileSession(game, { includes: systemIncludes });
    const text = `${MARKER}(script# 62)\n(use ${systemScript(which)})\n(class Lonely of ${rootClass(which)}\n\t(properties\n\t\tsolitude 1\n\t)\n)\n`;
    game.writeTextFile('src/Lonely.sc', text);
    const inSession = compileScript(game, 'src/Lonely.sc', { session });
    assert.ok(inSession.ok, describeErrors(inSession.errors));
    assert.equal(inSession.outputs.selectors, undefined, 'tables are saved by the session');
    assert.equal(findSelector(readSelectorTable(game.getData(ResourceType.Vocab, 997), game.version), 'solitude'), -1);
    const saved = session.saveTables();
    assert.ok(saved.selectors && saved.classTable);
    assert.ok(findSelector(readSelectorTable(game.getData(ResourceType.Vocab, 997), game.version), 'solitude') >= 0);
    assert.deepEqual(session.saveTables(), {});
  });

  for (const language of ['studio', 'sci']) {
    test(`${which}: new script and new room templates compile (${language})`, () => {
      const game = loadTemplateGame(which);
      if (language === 'sci') convertGameToSciSyntax(game);
      assert.ok(compileAll(game, { includes: systemIncludes, paths: listScriptSources(game).filter((s) => s.title !== 'SaveRestoreDialog').map((s) => s.path) }).ok);

      const number = suggestScriptNumber(game, { kind: 'room' });
      assert.equal(number, which === 'sci0' ? 2 : 101);
      assert.equal(game.get(ResourceType.Script, number), undefined);
      const room = createNewScript(game, { kind: 'room', number });
      const name = `rm${String(number).padStart(3, '0')}`;
      assert.equal(room.path, `src/${name}.sc`);
      assert.equal(room.name, name);
      assert.equal(room.text.startsWith(';;; Sierra Script'), language === 'sci');
      assert.equal(game.readFile(room.path), undefined, 'nothing is written');
      assert.deepEqual(room.files.map((f) => f.path), which === 'sci0' ? [] : [`msg/${number}.shm`, `poly/${number}.shp`]);
      const parsed = parseScript(room.text, { filename: room.path, language: 'auto' });
      assert.deepEqual(parsed.errors, []);
      assert.equal(parsed.script.language, language);
      const outline = getScriptOutline(room.text);
      assert.deepEqual(outline.map((e) => `${e.kind} ${e.parent ? `${e.parent}::` : ''}${e.name}`), which === 'sci0'
        ? [`instance ${name}`, `method ${name}::init`, 'instance RoomScript', 'method RoomScript::doit', 'method RoomScript::handleEvent', 'method RoomScript::changeState']
        : [`instance ${name}`, `method ${name}::init`, 'instance RoomScript', 'method RoomScript::doit', 'method RoomScript::changeState']);

      for (const file of room.files) game.writeTextFile(file.path, file.text);
      game.writeTextFile(room.path, room.text);
      const compiled = compileScript(game, room.path, { includes: systemIncludes });
      assert.ok(compiled.ok, describeErrors(compiled.errors));
      assert.equal(compiled.scriptNumber, number);
      assert.equal(game.ini.get('Script', `n${String(number).padStart(3, '0')}`), name);
      const script = readCompiledScript(game.getData(ResourceType.Script, number), game.getData(ResourceType.Heap, number), game.version, number);
      assert.deepEqual(script.objects.map((o) => o.name).sort(), ['RoomScript', name].sort());
      assert.equal(script.exports.length, 1);
      assert.equal(readSCO(game.readFile(`src/${name}.sco`)).exports[0].name, name);

      // A room with another pic, without message / polygon files.
      const plain = createNewScript(game, { kind: 'room', number: number + 1, picture: 5, messages: false, polygons: false, uses: ['Main', 'Game'] });
      assert.deepEqual(plain.files, []);
      assert.match(plain.text, /picture 5\b/);
      assert.doesNotMatch(plain.text, /\.shm|\.shp|N_ROOM|AddPolygonsToRoom/);

      // An empty script.
      const empty = createNewScript(game, { kind: 'script', number: number + 2, name: 'Stuff', uses: ['Main'] });
      assert.equal(empty.path, 'src/Stuff.sc');
      assert.deepEqual(empty.files, []);
      game.writeTextFile(empty.path, empty.text);
      const emptyResult = compileScript(game, empty.path, { includes: systemIncludes });
      assert.ok(emptyResult.ok, describeErrors(emptyResult.errors));
      assert.equal(emptyResult.scriptNumber, number + 2);
      assert.equal(suggestScriptNumber(game, { kind: 'room' }), number + 1, 'the compiled numbers are taken');

      assert.throws(() => createNewScript(game, { kind: 'script', number: 5 }), /needs a name/);
      assert.throws(() => createNewScript(game, { kind: 'script', number: 5, name: 'bad name' }), /not a valid script name/);
      assert.throws(() => createNewScript(game, { kind: 'script', number: 99999, name: 'x' }), /out of range/);
      assert.throws(() => createNewScript(game, { kind: 'view', number: 5, name: 'x' }), /Unknown kind/);
      checkGame(game, `${which} ${language}`);
    });
  }
}

test('SCI0: said strings and synonyms end up in the script', () => {
  const game = loadTemplateGame('sci0');
  const text = `(include "sci.sh")
(use "main")
(script 63)
(synonyms
	'look' = 'examine'
)
(procedure public (Parse)
	(if (Said('look/door'))
		return 1
	)
	return Said('open<door')
)
`;
  const result = compileScript(game, 'src/Parse.sc', { includes: systemIncludes, write: false, text });
  assert.ok(result.ok, describeErrors(result.errors));
  const compiled = readCompiledScript(result.outputs.script, undefined, game.version, 63);
  assert.deepEqual(compiled.warnings, []);
  assert.equal(compiled.saids.length, 2);
  assert.equal(Object.keys(compiled.synonyms ?? {}).length || compiled.synonyms.length || compiled.synonyms.size, 1);
  assert.ok(result.stats.saids > 0);
});

test('getScriptOutline: classes, instances, procedures and methods of either syntax', () => {
  const sci = `${MARKER}(script# 1)
(procedure (Loose a)
	(return a)
)
(class Thing of Obj
	(properties
		x 0
	)
	(procedure (Helper)
		(return 1)
	)
	(method (init)
		(super init:)
	)
	(method (doit) (return 1))
)
(instance one of Thing
	(method (dispose)
		(super dispose:)
	)
)
`;
  const outline = getScriptOutline(sci);
  assert.deepEqual(outline.map((e) => [e.kind, e.name, e.parent ?? null, e.line]), [
    ['procedure', 'Loose', null, 3],
    ['class', 'Thing', null, 6],
    ['procedure', 'Helper', 'Thing', 10],
    ['method', 'init', 'Thing', 13],
    ['method', 'doit', 'Thing', 16],
    ['instance', 'one', null, 18],
    ['method', 'dispose', 'one', 19],
  ]);
  assert.ok(outline.every((e) => e.endLine >= e.line && Number.isInteger(e.offset)));
  assert.equal(outline[1].endLine, 17);

  const studio = '(script 1)\n(procedure public (Loose a)\n\treturn a\n)\n(instance public one of Thing\n\t(properties)\n\t(method (doit)\n\t\treturn 1\n\t)\n)\n';
  assert.deepEqual(getScriptOutline(studio).map((e) => [e.kind, e.name, e.parent ?? null, e.line]), [
    ['procedure', 'Loose', null, 2], ['instance', 'one', null, 5], ['method', 'doit', 'one', 7],
  ]);

  // Broken or empty sources give what could be found, and never throw.
  assert.deepEqual(getScriptOutline(''), []);
  const broken = getScriptOutline(`${MARKER}(script# 1)\n(procedure (Fine)\n\t(return 1)\n)\n(instance broken of Thing\n\t(method (doit)\n\t\t(return (+ 1\n`);
  assert.ok(broken.some((e) => e.kind === 'procedure' && e.name === 'Fine'));

  // The template sources.
  const game = loadTemplateGame('sci11');
  const main = getScriptOutline(game.readTextFile('src/Main.sc'), { filename: 'Main.sc' });
  assert.ok(main.some((e) => e.kind === 'procedure' && e.name === 'SetUpEgo'));
  assert.ok(main.some((e) => e.kind === 'class' && e.name === 'SQ5'));
  assert.ok(main.some((e) => e.kind === 'method' && e.parent === 'SQ5' && e.name === 'init'));
  for (let i = 1; i < main.length; i++) assert.ok(main[i].offset > main[i - 1].offset);
});

test('SCI1-style scripts: absolute lofsa and wide exports', () => {
  // No SCI01 / SCI1 game is vendored. The layout differs from SCI0 in three places only (lofsa
  // operands are absolute and relocated, the relocation section has an extra word, exports are 4
  // bytes wide), so the SCI0 template is compiled with those traits switched on and read back with them.
  const game = loadTemplateGame('sci0');
  const version = { ...game.version, lofsaOpcodeIsAbsolute: true, IsExportWide: true };
  const read = (bytes, v, n) => readCompiledScript(bytes, undefined, v, n);
  for (const title of ['Main', 'rm001', 'Controls', 'Obj']) {
    const path = game.findFile(`src/${title}.sc`);
    const plain = compileScript(game, path, { includes: systemIncludes, write: false });
    const wide = compileScript(game, path, { includes: systemIncludes, write: false, version });
    assert.ok(plain.ok && wide.ok, title);
    const a = read(plain.outputs.script, game.version, plain.scriptNumber);
    const b = read(wide.outputs.script, version, wide.scriptNumber);
    assert.deepEqual(b.warnings, [], title);
    const verdict = verifyScriptCode(b);
    assert.deepEqual(verdict.problems, [], title);
    assert.equal(verdict.instructions, verifyScriptCode(a).instructions, title);
    // Same objects, strings and exports; two more bytes per export, two more in the relocation section.
    assert.equal(b.exports.length, a.exports.length, title);
    assert.deepEqual(b.objects.map((o) => [o.name, o.isInstance, o.propertyValues.map((p) => p.value).slice(0, 3), o.methodSelectors]),
      a.objects.map((o) => [o.name, o.isInstance, o.propertyValues.map((p) => p.value).slice(0, 3), o.methodSelectors]), title);
    assert.deepEqual(b.strings.map((s) => s.text), a.strings.map((s) => s.text), title);
    // Every lofsa / lofss operand is relocated and points at an object, a string or a said spec.
    const targets = new Set([...b.strings.map((s) => s.offset), ...b.saids.map((s) => s.offset), ...b.objects.map((o) => o.pointerOffset)]);
    const lookups = new GameLookups(game, { version });
    const listing = disassembleScript(b, lookups);
    const lofsa = [...listing.matchAll(/^\s*([0-9a-f]{4}):7[2-5] ([0-9a-f]{4})\s+lofs[as]/gm)];
    const relocated = new Set(b.relocations);
    for (const m of lofsa) {
      const at = parseInt(m[1], 16) + 1;
      assert.ok(relocated.has(at), `${title}: lofsa at ${m[1]} is relocated`);
      assert.ok(targets.has(parseInt(m[2], 16)), `${title}: lofsa at ${m[1]} points at ${m[2]}`);
    }
    assert.equal(a.relocations.length + lofsa.length, b.relocations.length, title);
    // Two more bytes per export and per relocated lofsa, and the extra word of the relocation section.
    assert.equal(wide.outputs.script.length, plain.outputs.script.length + 2 * a.exports.length + 2 * lofsa.length + 2, title);
    if (title === 'Main') assert.ok(lofsa.length > 20);
  }
});

test('compiling a script that comes out the same touches nothing', () => {
  // Scripts of the SCI0 template that the current compiler reproduces exactly.
  const game = loadTemplateGame('sci0');
  game.takePendingChanges();
  for (const title of ['rm001', 'TitleScreen', 'Game', 'Obj']) {
    const result = compileScript(game, game.findFile(`src/${title}.sc`), { includes: systemIncludes });
    assert.ok(result.ok, title);
    assert.equal(game.hasPendingChanges, false, title);
  }
  // One that changes (its shipped binary has its strings laid out the old way) is written.
  assert.ok(compileScript(game, game.findFile('src/Gauge.sc'), { includes: systemIncludes }).ok);
  assert.equal(game.hasPendingChanges, true);
  // Only the resource: the .sco file is the same.
  assert.deepEqual(game.takePendingChanges().changed.filter((path) => path.startsWith('src/')), []);
});
