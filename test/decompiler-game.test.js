// Decompiling a whole game: names for scripts, object files, global variable names that are settled over
// several passes, and writing the results into the game.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { GameLookups } from '../src/lib/script/lookups.js';
import {
  decompileGame, decompileScript, assignScriptNames, DEFAULT_GAME_SH, DEFAULT_DECOMPILER_INI,
} from '../src/lib/script/decompiler/index.js';
import { parseScript } from '../src/lib/script/syntax/index.js';
import { readSCO, getSCOExportName } from '../src/lib/script/sco.js';

/** A template game as one gets a Sierra game: no sources, no object files, no script names. */
function bareGame(which) {
  const game = loadTemplateGame(which);
  for (const path of game.listFiles('src/')) game.deleteFile(path);
  for (const [key] of [...game.ini.entries('Script')]) game.ini.delete('Script', key);
  game.takePendingChanges();
  return game;
}

test('decompileGame: results, statistics, headers; nothing is written by default', () => {
  const game = loadTemplateGame('sci0');
  const before = [...game.files.keys()].sort().join('|');
  const progress = [];
  const { results, headers, errors, stats, written, scos, aborted } = decompileGame(game, {
    onProgress: (done, total, scriptNumber) => progress.push([done, total, scriptNumber]),
  });
  assert.equal(results.size, 31);
  assert.deepEqual(errors, []);
  assert.equal(aborted, false);
  assert.deepEqual(stats, {
    scripts: 31, functions: 393, decompiled: 393, fallback: 0, decompiledBytes: stats.decompiledBytes, fallbackBytes: 0,
  });
  assert.deepEqual(Object.keys(headers), ['game.sh', 'Decompiler.ini']);
  assert.equal(headers['game.sh'], DEFAULT_GAME_SH);
  assert.equal(headers['Decompiler.ini'], DEFAULT_DECOMPILER_INI);
  assert.deepEqual(written, []);
  assert.equal([...game.files.keys()].sort().join('|'), before);
  assert.equal(game.hasPendingChanges, false);
  // Ascending order; the game has names and object files already, so one pass is enough.
  assert.deepEqual(progress.map((p) => p[2]), [...results.keys()]);
  assert.deepEqual(progress[0], [0, 31, 0]);
  assert.deepEqual(progress.at(-1).slice(0, 2), [30, 31]);
  assert.equal(scos.size, 31);
  for (const [number, result] of results) {
    assert.equal(result.sco.scriptNumber, number);
    assert.deepEqual(parseScript(result.text, { language: 'sci' }).errors, [], `script ${number}`);
  }
});

test('decompileGame: a subset of scripts, a script that does not exist, aborting', () => {
  const game = loadTemplateGame('sci11');
  const subset = decompileGame(game, { scripts: [999, 0, 4242] });
  assert.deepEqual([...subset.results.keys()], [0, 999]);
  assert.deepEqual(subset.errors, [{ scriptNumber: 4242, message: 'Script 4242 does not exist.' }]);
  let polls = 0;
  const stopped = decompileGame(game, { isAborted: () => ++polls > 3 });
  assert.equal(stopped.aborted, true);
  assert.equal(stopped.results.size, 3);
});

test('assignScriptNames: the first class of a script, or its public instance', () => {
  const names = assignScriptNames(bareGame('sci0'));
  assert.equal(names.get(0), 'Main');
  assert.equal(names.get(1), 'rm001'); // a public instance
  assert.equal(names.get(999), 'Obj');
  assert.equal(names.get(985), 'Timer');
  assert.equal(names.get(994), 'Game'); // not the first class of the script, but the important one
  assert.equal(new Set([...names.values()].map((n) => n.toUpperCase())).size, names.size);
  // Without names in game.ini a single script is decompiled with these names too.
  const text = decompileScript(bareGame('sci0'), 1).text;
  assert.match(text, /\(use Main\)\n\(use \w+\)\n\(use Game\)\n\(use Obj\)\n/);
});

for (const which of ['sci0', 'sci11']) {
  test(`${which}: decompiling a bare game names its globals consistently and can write everything out`, (t) => {
    const game = bareGame(which);
    let calls = 0;
    let lastTotal = 0;
    const {
      results, errors, scriptNames, scos, written, stats,
    } = decompileGame(game, { write: true, onProgress: (done, total) => { calls++; lastTotal = total; } });
    assert.deepEqual(errors, []);
    const count = results.size;
    assert.equal(stats.scripts, count);
    assert.equal(scriptNames.get(0), 'Main');

    // Some scripts were decompiled again, because a later script gave a name to a global they use.
    assert.ok(calls > count, `${calls} > ${count}`);
    assert.equal(calls, lastTotal);
    const main = scos.get(0);
    const named = main.variables.filter((name, i) => name && name !== `global${i}`);
    assert.ok(named.length >= 20, `${named.length} globals were named`);
    assert.ok(named.includes('gEgo') || named.includes('gGame') || named.some((n) => /^g[A-Z]/.test(n)));
    // In the end no script calls a global globalN that script 0 has a name for ...
    for (const [number, result] of results) {
      for (const index of result.unnamedGlobals) {
        assert.ok(!main.variables[index] || main.variables[index] === `global${index}`, `script ${number} global${index}`);
      }
    }
    // ... and script 0 declares them under the names the others use.
    const mainText = results.get(0).text;
    const locals = mainText.slice(mainText.indexOf('(local'), mainText.indexOf('\n)', mainText.indexOf('(local')));
    for (const name of named) assert.ok(new RegExp(`\\n\\t\\[?${name}\\b`).test(locals), `${name} is declared in Main`);

    // Written: game.ini, the two headers, a source and an object file per script.
    assert.equal(written.length, 3 + 2 * count);
    assert.equal(game.readTextFile('src/game.sh'), DEFAULT_GAME_SH);
    assert.equal(game.readTextFile('src/Decompiler.ini'), DEFAULT_DECOMPILER_INI);
    assert.equal(game.ini.get('Game', 'Language'), 'sci');
    assert.equal(game.ini.get('Script', 'n000'), 'Main');
    assert.match(game.readTextFile('game.ini'), /\[Script\][\s\S]*\nn000=Main\r?\n/);
    for (const [number, result] of results) {
      // (A script without classes or public instances gets no name: its files are called n<number>.)
      const key = `n${String(number).padStart(3, '0')}`;
      const title = scriptNames.get(number) ?? key;
      assert.equal(result.name, title);
      assert.equal(game.ini.get('Script', key), scriptNames.get(number));
      assert.equal(game.readTextFile(`src/${title}.sc`), result.text);
      const sco = readSCO(game.readFile(`src/${title}.sco`));
      assert.equal(sco.scriptNumber, number);
      assert.deepEqual(sco.variables, scos.get(number).variables);
      assert.deepEqual(parseScript(result.text, { language: 'sci' }).errors, []);
    }
    // Public procedures have no names in a compiled game: procN_M, the same in the script and in its callers.
    const exporter = [...results].find(([number, r]) => number !== 0 && r.sco.exports.some((e) => /^proc\d+_\d+$/.test(e.name)));
    if (exporter) {
      const [number, result] = exporter;
      const procName = result.sco.exports.find((e) => /^proc\d+_\d+$/.test(e.name)).name;
      assert.match(result.text, new RegExp(`\\(procedure \\(${procName}\\b`));
      assert.equal(getSCOExportName(result.sco, Number(/_(\d+)$/.exec(procName)[1])), procName);
      assert.equal(procName.startsWith(`proc${number}_`), true);
    }
    // A second run finds the names and the object files, and has nothing left to settle.
    let again = 0;
    const second = decompileGame(game, { onProgress: () => { again++; } });
    assert.equal(again, count);
    for (const [number, result] of second.results) assert.equal(result.text, results.get(number).text, `script ${number}`);
    t.diagnostic(`${which}: ${count} scripts in ${calls} decompilations, ${named.length} globals named`);
  });
}

test('decompileScript: object files given in options take precedence and receive the new ones', () => {
  const game = loadTemplateGame('sci0');
  const lookups = new GameLookups(game);
  const main = structuredClone(lookups.getSCO(0));
  main.variables[0] = 'gHero';
  const scos = new Map([[0, main]]);
  const result = decompileScript(game, 1, { lookups, scos });
  assert.match(result.text, /\(gHero posn: 150 130 loop: 1\)/);
  assert.equal(scos.get(1), result.sco);
  assert.equal(game.hasPendingChanges, false);
});

// ---- opt-in: real games ------------------------------------------------------------------------------

const extra = listExtraGameFolders();
test('extra games: every script of every game decompiles into source that parses', { skip: extra.length === 0 && 'SCI_TEST_GAMES not set' }, (t) => {
  const totals = { games: 0, scripts: 0, functions: 0, decompiled: 0, fallback: 0, ms: 0 };
  for (const dir of extra) {
    const game = new Game(readFolder(dir));
    const started = performance.now();
    let slowest = 0;
    let last = started;
    const { results, errors, stats } = decompileGame(game, {
      onProgress: () => { const now = performance.now(); slowest = Math.max(slowest, now - last); last = now; },
    });
    const ms = performance.now() - started;
    assert.deepEqual(errors, [], dir);
    assert.ok(results.size > 0, dir);
    for (const [number, result] of results) {
      assert.ok(result.script, `${dir} script ${number}`);
      assert.deepEqual(parseScript(result.text, { language: 'sci' }).errors, [], `${dir} script ${number}`);
    }
    assert.ok(stats.decompiled >= stats.functions * 0.9, `${dir}: ${stats.decompiled} of ${stats.functions} functions structured`);
    assert.ok(slowest < 2000, `${dir}: a script took ${slowest.toFixed(0)} ms`);
    totals.games++;
    totals.ms += ms;
    for (const key of ['scripts', 'functions', 'decompiled', 'fallback']) totals[key] += stats[key];
    t.diagnostic(`${dir.split('/').pop()}: ${stats.scripts} scripts, ${stats.functions} functions, `
      + `${(100 * stats.decompiled / Math.max(1, stats.functions)).toFixed(1)}% structured (${stats.fallback} asm), ${ms.toFixed(0)} ms`);
  }
  t.diagnostic(`total: ${totals.games} games, ${totals.scripts} scripts, ${totals.functions} functions, `
    + `${(100 * totals.decompiled / Math.max(1, totals.functions)).toFixed(2)}% structured (${totals.fallback} asm), ${totals.ms.toFixed(0)} ms`);
});
