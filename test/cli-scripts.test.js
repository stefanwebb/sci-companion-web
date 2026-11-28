// CLI: compile / decompile / disassemble, script project tasks, and the text / message / vocab / said commands.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tempGame, runCli } from './cli-helpers.js';
import { readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { readText } from '../src/lib/resources/text.js';
import { readMessage } from '../src/lib/resources/message.js';
import { readVocab000, lookupWord, getGroupClass, WordClass } from '../src/lib/resources/vocab000.js';

const reload = (dir) => new Game(readFolder(dir));

async function ok(args) {
  const result = await runCli([...args, '--json']);
  assert.equal(result.code, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  assert.equal(result.json.ok, true);
  return result.json;
}

for (const which of ['sci0', 'sci11']) {
  test(`cli ${which}: convert-syntax, then compile --all succeeds`, async () => {
    const g = tempGame(which);
    try {
      const converted = await ok(['convert-syntax', '-g', g.dir]);
      assert.ok(converted.data.converted.length > 20);
      assert.match(readFileSync(join(g.dir, 'src', 'Main.sc'), 'latin1'), /Sierra Script/);
      assert.match(readFileSync(join(g.dir, 'game.ini'), 'latin1'), /Language=sci/);
      const compiled = await ok(['compile', '--all', '-g', g.dir]);
      assert.ok(compiled.data.compiled.length > 20);
      assert.ok(compiled.data.compiled.every((c) => c.ok));
      assert.deepEqual(compiled.data.errors.filter((e) => e.severity === 'error'), []);
      // The compiled game still reads back cleanly.
      const validate = await ok(['validate', 'script', '-g', g.dir]);
      assert.equal(validate.data.problems.length, 0);
    } finally {
      g.cleanup();
    }
  });
}

test('cli: a syntax error fails compile with exit 1, the file and the line', async () => {
  const g = tempGame('sci0');
  try {
    const path = join(g.dir, 'src', 'rm001.sc');
    const lines = readFileSync(path, 'latin1').split('\n');
    const at = lines.findIndex((l) => l.includes('(method (init)'));
    assert.ok(at > 0);
    lines.splice(at + 1, 0, '\t\t(= ))) oops');
    writeFileSync(path, lines.join('\n'), 'latin1');
    const map = readFileSync(join(g.dir, 'resource.map'));
    const result = await runCli(['compile', 'src/rm001.sc', '-g', g.dir, '--json']);
    assert.equal(result.code, 1, result.stdout);
    assert.equal(result.json.ok, false);
    const errors = result.json.data.errors.filter((e) => e.severity === 'error');
    assert.ok(errors.length > 0);
    assert.equal(errors[0].file, 'src/rm001.sc');
    assert.equal(errors[0].line, at + 2);
    assert.ok(errors[0].col >= 1);
    assert.deepEqual(readFileSync(join(g.dir, 'resource.map')), map, 'a failed compile leaves the resources alone');
    // Text mode: file(line,col): message.
    const text = await runCli(['compile', 'rm001', '-g', g.dir]);
    assert.equal(text.code, 1);
    assert.match(text.stdout, new RegExp(`^src/rm001\\.sc\\(${at + 2},\\d+\\): `, 'm'));
    // compile --all reports it too.
    const all = await runCli(['compile', '-g', g.dir, '--json']);
    assert.equal(all.code, 1);
    assert.ok(all.json.data.compiled.some((c) => c.path === 'src/rm001.sc' && !c.ok));
  } finally {
    g.cleanup();
  }
});

test('cli: decompile a template script, then compile it again', async () => {
  const g = tempGame('sci11');
  try {
    const before = reload(g.dir).getData(ResourceType.Script, 13);
    const printed = await ok(['decompile', '13', '--stdout', '-g', g.dir]);
    assert.match(printed.data.text, /\(script# 13\)/);
    const refused = await runCli(['decompile', '13', '-g', g.dir, '--json']);
    assert.equal(refused.code, 1);
    assert.equal(refused.json.error.code, 'exists');
    const decompiled = await ok(['decompile', 'AboutCode', '--force', '--keep-operator-nesting', '-g', g.dir]);
    assert.ok(decompiled.changes.written.includes('src/AboutCode.sc'));
    assert.ok(decompiled.changes.written.includes('src/AboutCode.sco'));
    assert.match(readFileSync(join(g.dir, 'src', 'AboutCode.sc'), 'latin1'), /Sierra Script/);
    // The game's other sources are still SCI Studio syntax: one decompiled script doesn't switch the game over.
    assert.match(readFileSync(join(g.dir, 'game.ini'), 'latin1'), /Language=sc\b/);
    const compiled = await ok(['compile', 'src/AboutCode.sc', '-g', g.dir]);
    assert.equal(compiled.data.compiled[0].script, 13);
    assert.deepEqual(reload(g.dir).getData(ResourceType.Script, 13), before, 'the recompiled script is the same');
    // Under another name.
    await ok(['decompile', '13', '--force', '--name', 'About2', '-g', g.dir]);
    assert.ok(existsSync(join(g.dir, 'src', 'About2.sc')));
    assert.equal(reload(g.dir).getResourceName(ResourceType.Script, 13), 'About2');
  } finally {
    g.cleanup();
  }
});

test('cli: disasm, outline, find', async () => {
  const dir = tempGame('sci0');
  try {
    const disasm = await runCli(['disasm', '0', '-g', dir.dir]);
    assert.equal(disasm.code, 0);
    assert.match(disasm.stdout, /^\(script 0\)/m);
    const outline = await ok(['outline', 'Main', '-g', dir.dir]);
    assert.equal(outline.data.path, 'src/Main.sc');
    assert.ok(outline.data.entries.some((e) => e.kind === 'method'));
    const found = await ok(['find', 'gEgo', '--whole-word', '-g', dir.dir]);
    assert.ok(found.data.matches.length > 5);
    assert.ok(found.data.matches.every((m) => /gEgo/i.test(m.text) && m.line > 0 && m.col > 0));
    const regex = await ok(['find', 'rm0+1', '--regex', '--path', 'src/', '-g', dir.dir]);
    assert.ok(regex.data.matches.every((m) => m.path.startsWith('src/')));
    const bad = await runCli(['find', '(', '--regex', '-g', dir.dir]);
    assert.equal(bad.code, 2);
    const missing = await runCli(['outline', 'NoSuchScript', '-g', dir.dir]);
    assert.equal(missing.code, 2);
  } finally {
    dir.cleanup();
  }
});

test('cli: new-script creates and compiles a room (SCI1.1: with its message resource)', async () => {
  const g = tempGame('sci11');
  try {
    await ok(['convert-syntax', '-g', g.dir]);
    const room = await ok(['new-script', '--kind', 'room', '--number', '150', '--name', 'Garden', '-g', g.dir]);
    assert.equal(room.data.compile.ok, true);
    assert.equal(room.data.message, 150);
    const game = reload(g.dir);
    assert.ok(game.has(ResourceType.Script, 150) && game.has(ResourceType.Heap, 150) && game.has(ResourceType.Message, 150));
    assert.equal(game.getResourceName(ResourceType.Script, 150), 'Garden');
    assert.ok(game.hasFile('msg/150.shm'));
    const again = await runCli(['new-script', '--number', '150', '--name', 'Other', '-g', g.dir, '--json']);
    assert.equal(again.code, 1);
    assert.equal(again.json.error.code, 'exists');
    const script = await ok(['new-script', '--kind', 'script', '--name', 'Utils', '--number', '60', '-g', g.dir]);
    assert.equal(script.data.path, 'src/Utils.sc');
  } finally {
    g.cleanup();
  }
});

test('cli: text show / set / add / delete', async () => {
  const g = tempGame('sci11');
  try {
    const shown = await ok(['text', 'show', '999', '-g', g.dir]);
    assert.equal(shown.data.strings.length, 3);
    await ok(['text', 'set', 'text:999', '1', 'Line one\\nLine two', '-g', g.dir]);
    await ok(['text', 'add', '999', 'appended', '-g', g.dir]);
    await ok(['text', 'add', '999', 'first', '--at', '0', '-g', g.dir]);
    await ok(['text', 'delete', '999', '3', '-g', g.dir]);
    await ok(['text', 'add', '400', 'a \\ b', '--raw', '-g', g.dir]);
    const game = reload(g.dir);
    assert.deepEqual(readText(game.getData(ResourceType.Text, 999)).strings, ['first', '%s\n[Collection of size %d]', 'Line one\nLine two', 'appended']);
    assert.deepEqual(readText(game.getData(ResourceType.Text, 400)).strings, ['a \\ b']);
    const outOfRange = await runCli(['text', 'set', '999', '9', 'x', '-g', g.dir, '--json']);
    assert.equal(outOfRange.code, 1);
    assert.equal(outOfRange.json.error.code, 'not-found');
    // The txt format through extract / import.
    const out = join(g.root, 'out');
    await ok(['extract', 'text:999', '--out', out, '-g', g.dir]);
    const file = join(out, 'text.999.txt');
    writeFileSync(file, readFileSync(file, 'utf8').replace('appended', 'imported\\tline'));
    await ok(['import', file, '--replace', '-g', g.dir]);
    assert.equal(readText(reload(g.dir).getData(ResourceType.Text, 999)).strings[3], 'imported\tline');
  } finally {
    g.cleanup();
  }
});

test('cli: message list / add / set / delete / define with names or numbers', async () => {
  const g = tempGame('sci11');
  try {
    const listed = await ok(['message', 'list', '0', '--noun', 'N_GAMEINFO', '-g', g.dir]);
    assert.ok(listed.data.entries.length >= 2);
    assert.ok(listed.data.entries.every((e) => e.nounName === 'N_GAMEINFO'));
    await ok(['message', 'define', '0', '--noun', 'STATUE', '--value', '200', '-g', g.dir]);
    assert.match(readFileSync(join(g.dir, 'msg', '0.shm'), 'latin1'), /N_STATUE 200/);
    const added = await ok(['message', 'add', '0', '--noun', 'STATUE', '--verb', 'V_LOOK', '--text', 'A statue.\\nOf marble.', '-g', g.dir]);
    assert.equal(added.data.entry.seq, 1);
    const second = await ok(['message', 'add', '0', '--noun', '200', '--verb', 'LOOK', '--talker', 'NARRATOR', '--text', 'Still there.', '-g', g.dir]);
    assert.equal(second.data.entry.seq, 2, 'continues the sequence');
    await ok(['message', 'set', '0', '--noun', 'N_STATUE', '--verb', 'V_LOOK', '--seq', '2', '--text', 'Still standing.', '--talker', '1', '-g', g.dir]);
    let model = readMessage(reload(g.dir).getData(ResourceType.Message, 0));
    const statue = model.entries.filter((e) => e.noun === 200);
    assert.deepEqual(statue.map((e) => [e.sequence, e.talker, e.text]), [[1, 99, 'A statue.\nOf marble.'], [2, 1, 'Still standing.']]);
    const count = model.entries.length;
    await ok(['message', 'delete', '0', '--noun', 'STATUE', '--verb', 'LOOK', '--seq', '1', '-g', g.dir]);
    model = readMessage(reload(g.dir).getData(ResourceType.Message, 0));
    assert.equal(model.entries.length, count - 1);
    const unknown = await runCli(['message', 'add', '0', '--noun', 'NO_SUCH', '--verb', 'LOOK', '--text', 'x', '-g', g.dir, '--json']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.json.error.message, /Unknown noun/);
    const dup = await runCli(['message', 'add', '0', '--noun', 'STATUE', '--verb', 'LOOK', '--seq', '2', '--text', 'x', '-g', g.dir, '--json']);
    assert.equal(dup.code, 1, 'a duplicate noun / verb / case / seq is refused');
    // A new message resource.
    await ok(['message', 'add', '321', '--noun', '1', '--verb', '1', '--text', 'Fresh.', '-g', g.dir]);
    assert.equal(readMessage(reload(g.dir).getData(ResourceType.Message, 321)).entries[0].text, 'Fresh.');
    // tsv with names through extract / import.
    const out = join(g.root, 'out');
    await ok(['extract', 'message:0', '--names', '--out', out, '-g', g.dir]);
    const file = join(out, 'message.000.tsv');
    assert.match(readFileSync(file, 'utf8'), /^N_STATUE\tV_LOOK\t0\t2\tNOBODY\tStill standing\.$/m);
    writeFileSync(file, readFileSync(file, 'utf8').replace('Still standing.', 'Toppled.'));
    await ok(['import', file, '--replace', '-g', g.dir]);
    assert.ok(readMessage(reload(g.dir).getData(ResourceType.Message, 0)).entries.some((e) => e.text === 'Toppled.'));
  } finally {
    g.cleanup();
  }
});

test('cli: vocab lookup / add / synonym / class / remove and said check', async () => {
  const g = tempGame('sci0');
  try {
    const look = await ok(['vocab', 'lookup', 'look', '-g', g.dir]);
    assert.ok(look.data.results[0].words.includes('examine'));
    const missing = await runCli(['vocab', 'lookup', 'xyzzy', '-g', g.dir, '--json']);
    assert.equal(missing.code, 1);
    await ok(['vocab', 'add', 'gizmo', 'widget', '--class', 'Noun', '-g', g.dir]);
    await ok(['vocab', 'synonym', 'doohickey', '--of', 'gizmo', '-g', g.dir]);
    await ok(['vocab', 'class', 'gizmo', 'Noun', 'Qualifying Adjective', '-g', g.dir]);
    await ok(['vocab', 'add', 'thingy', '--group', 'widget', '-g', g.dir]);
    await ok(['vocab', 'remove', 'widget', '-g', g.dir]);
    let model = readVocab000(reload(g.dir).getData(ResourceType.Vocab, 0), { MainVocabResource: 0 });
    const group = lookupWord(model, 'gizmo');
    assert.equal(lookupWord(model, 'doohickey'), group);
    assert.equal(lookupWord(model, 'thingy'), group);
    assert.equal(lookupWord(model, 'widget'), undefined);
    assert.equal(getGroupClass(model, group), WordClass.Noun | WordClass.QualifyingAdjective);
    const said = await ok(['said', 'check', 'look/gizmo', '-g', g.dir]);
    assert.deepEqual(said.data.results[0].words.map((w) => w.word), ['look', 'gizmo']);
    const badSaid = await runCli(['said', 'check', 'look/xyzzy', '-g', g.dir, '--json']);
    assert.equal(badSaid.code, 1);
    assert.match(badSaid.json.data.results[0].errors[0], /xyzzy/);
    const all = await ok(['said', 'check', '--all', '-g', g.dir]);
    assert.ok(Array.isArray(all.data.results));
    await ok(['vocab', 'remove', '--group', 'gizmo', '-g', g.dir]);
    model = readVocab000(reload(g.dir).getData(ResourceType.Vocab, 0), { MainVocabResource: 0 });
    assert.equal(lookupWord(model, 'thingy'), undefined);
    // SCI1.1 has no parser.
    const sci11 = tempGame('sci11');
    try {
      const none = await runCli(['vocab', 'lookup', 'look', '-g', sci11.dir, '--json']);
      assert.equal(none.code, 1);
      assert.equal(none.json.error.code, 'unsupported');
    } finally {
      sci11.cleanup();
    }
  } finally {
    g.cleanup();
  }
});
