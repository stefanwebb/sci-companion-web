// Readable sources (src/lib/script/readable-sources.js): the repository is faked from the SCI0 template game's
// own sources (see readable-sources-helpers.js); nothing here uses the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { bytesToString, stringToBytes } from '../src/lib/core/stream.js';
import { GameLookups } from '../src/lib/script/lookups.js';
import { findScriptSource } from '../src/lib/script/project-tasks.js';
import {
  SOURCE_REPOSITORY, PROVENANCE_PATH, SourceFetchError, parseFolderName, listSourceFolders, sourceFileUrl, fetchSourceIndex,
  fetchSources, describeGame, rankFolders, compareScript, verifySources, checkFolder, findReadableSources, candidateSummary,
  installSources, removeSources, getReadableSources, readableSourceStatus, hasScriptsWithoutSource, locateInSource,
  extractNames, variableNameAt, mapScriptToSource,
} from '../src/lib/script/readable-sources.js';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import {
  COMMIT, EXACT, CLOSE, OTHER, UNRELATED, buildRepository, realGame, fakeFetch, changeRoomText,
} from './readable-sources-helpers.js';

const repository = await buildRepository();

// ---- folder names ----------------------------------------------------------------------------------

test('parseFolderName splits game, platform, language, version and the rest', () => {
  const cases = {
    'kq4-dos-1.006.004': { game: 'kq4', platform: 'dos', language: null, version: '1.006.004', edition: [], tags: [] },
    'brain1-amiga-german-1.0': { game: 'brain1', platform: 'amiga', language: 'german', version: '1.0' },
    'camelot-atari-st-1.019.000': { game: 'camelot', platform: 'atari-st', version: '1.019.000' },
    'kq5-cd-dos-1.000.052': { game: 'kq5', edition: ['cd'], platform: 'dos', version: '1.000.052' },
    'lsl6-hires-dos-french-1.000.000': { game: 'lsl6', edition: ['hires'], language: 'french', version: '1.000.000' },
    'brain1-dos-ega-1.000': { game: 'brain1', version: '1.000', tags: ['ega'] },
    'qfg1vga-dos-2.000-patched': { game: 'qfg1vga', version: '2.000', tags: ['patched'] },
    'gk1-dos-1.0-1993-11-22': { game: 'gk1', version: '1.0', tags: ['1993', '11', '22'] },
    'hoyle1-amiga-1,000.139': { game: 'hoyle1', version: '1,000.139' },
    'sq3-dos-1.0u': { game: 'sq3', version: '1.0u' },
    'sq4-dos-beta': { game: 'sq4', version: null, tags: ['beta'] },
    'cnick-kq-dos': { game: 'cnick-kq', platform: 'dos', version: null },
    'goosevga-cd-fmtowns-japanese': { game: 'goosevga', edition: ['cd'], platform: 'fmtowns', language: 'japanese', version: null },
    'hoyle5-laptop-win-1995-11-04': { game: 'hoyle5', edition: ['laptop'], platform: 'win', version: null },
  };
  for (const [name, expected] of Object.entries(cases)) {
    const parsed = parseFolderName(name);
    assert.ok(parsed, name);
    assert.equal(parsed.name, name);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(parsed[key], value, `${name}: ${key}`);
  }
  assert.equal(parseFolderName('kq4-dos-1.006.004').title, 'King\'s Quest IV: The Perils of Rosella');
  assert.equal(parseFolderName('cnick-kq-dos').title, 'Crazy Nick\'s Software Picks');
  assert.equal(parseFolderName('README.md'), null);
  assert.equal(parseFolderName('.editorconfig'), null);
});

// ---- the repository ----------------------------------------------------------------------------------

test('listSourceFolders makes one API request and returns the commit and the game folders', async () => {
  const fetchFn = fakeFetch(repository.files);
  const listing = await listSourceFolders(fetchFn);
  assert.equal(listing.commit, COMMIT);
  assert.deepEqual(listing.folders.map((f) => f.name).sort(), [UNRELATED, OTHER, CLOSE, EXACT].sort());
  assert.equal(listing.folders.find((f) => f.name === EXACT).sha, `sha-${EXACT}`);
  assert.deepEqual(fetchFn.log.requests, [`${SOURCE_REPOSITORY.api}/git/trees/main`]);
});

test('download failures become errors a user can act on', async () => {
  await assert.rejects(listSourceFolders(fakeFetch(repository.files, { offline: true })), (e) => e instanceof SourceFetchError && e.code === 'offline' && /api\.github\.com/.test(e.message) && /nothing was changed/.test(e.message));
  await assert.rejects(listSourceFolders(fakeFetch(repository.files, { rateLimited: true })), (e) => e.code === 'rate-limit' && /resets at \d\d:\d\d UTC/.test(e.message) && /name the folder/.test(e.message));
  await assert.rejects(fetchSourceIndex(fakeFetch(repository.files), 'nosuch-dos-1.0'), (e) => e.code === 'not-found' && /no folder "nosuch-dos-1\.0"/.test(e.message));
  await assert.rejects(fetchSourceIndex(fakeFetch(repository.files), '../etc'), (e) => e.code === 'not-found');
  await assert.rejects(listSourceFolders(null), /fetch function/);
});

test('fetchSourceIndex reads the script names from the folder\'s game.ini', async () => {
  const fetchFn = fakeFetch(repository.files);
  const index = await fetchSourceIndex(fetchFn, EXACT, { ref: COMMIT });
  assert.equal(index.folder, EXACT);
  assert.equal(index.ref, COMMIT);
  assert.equal(index.language, 'sci');
  assert.equal(index.scripts.get(0), 'Main');
  assert.equal(index.scripts.get(1), 'rm001');
  assert.equal(index.scripts.size, repository.scripts.size);
  assert.deepEqual(fetchFn.log.requests, [sourceFileUrl(EXACT, 'game.ini', COMMIT)]);
  assert.equal(sourceFileUrl('a b', 'src/x y.sc'), `${SOURCE_REPOSITORY.raw}/main/a%20b/src/x%20y.sc`);
});

test('fetchSources downloads every source with bounded concurrency and reports progress', async () => {
  const fetchFn = fakeFetch(repository.files, { delay: 1 });
  const progress = [];
  const sources = await fetchSources(fetchFn, EXACT, { ref: COMMIT, concurrency: 3, onProgress: (p) => progress.push(p) });
  assert.equal(sources.files.size, repository.scripts.size);
  assert.equal(bytesToString(sources.files.get('src/rm001.sc')), repository.sources.get(1));
  assert.deepEqual(sources.missing, []);
  assert.ok(fetchFn.log.maxActive <= 3 && fetchFn.log.maxActive > 1, `max ${fetchFn.log.maxActive} requests at once`);
  assert.equal(fetchFn.log.api, 0, 'no API request: file names come from game.ini');
  assert.deepEqual(progress[0], { done: 0, total: repository.scripts.size, path: '', folder: EXACT });
  assert.equal(progress.at(-1).done, repository.scripts.size);
  assert.ok(progress.every((p, i) => i === 0 || p.done === progress[i - 1].done + 1));

  // Object files on request; a subset of scripts; a shared cache avoids repeated downloads.
  const cache = new Map();
  const some = await fetchSources(fetchFn, EXACT, { ref: COMMIT, scripts: [0, 1, 4242], objectFiles: true, cache });
  assert.deepEqual([...some.files.keys()], ['src/Main.sc', 'src/Main.sco', 'src/rm001.sc', 'src/rm001.sco']);
  assert.deepEqual(some.fetched, [0, 1]);
  const before = fetchFn.log.requests.length;
  await fetchSources(fetchFn, EXACT, { ref: COMMIT, scripts: [0, 1], objectFiles: true, cache });
  assert.equal(fetchFn.log.requests.length, before);
});

test('a source the repository lacks is reported as missing, not as a failure', async () => {
  const files = new Map(repository.files);
  files.delete(`${EXACT}/src/rm001.sc`);
  const sources = await fetchSources(fakeFetch(files), EXACT);
  assert.deepEqual(sources.missing, [1]);
  assert.equal(sources.files.has('src/rm001.sc'), false);
  const verification = verifySources(realGame(), sources);
  assert.equal(verification.verdict, 'close');
  assert.deepEqual(verification.mismatches.map((m) => [m.number, m.status]), [[1, 'missing']]);
});

test('fetchSources can be cancelled, and a connection lost midway rejects the whole download', async () => {
  const controller = new AbortController();
  const fetchFn = fakeFetch(repository.files, { delay: 2 });
  const pending = fetchSources(fetchFn, EXACT, { signal: controller.signal, onProgress: (p) => { if (p.done === 4) controller.abort(); } });
  await assert.rejects(pending, (e) => e.code === 'aborted' && e.name === 'AbortError');
  assert.ok(fetchFn.log.requests.length < repository.scripts.size, 'stopped early');

  const already = new AbortController();
  already.abort();
  const untouched = fakeFetch(repository.files);
  await assert.rejects(fetchSources(untouched, EXACT, { signal: already.signal }), (e) => e.code === 'aborted');
  assert.equal(untouched.log.requests.length, 0);

  await assert.rejects(fetchSources(fakeFetch(repository.files, { failAfter: 10 }), EXACT), (e) => e.code === 'offline');
});

// ---- ranking -----------------------------------------------------------------------------------------

test('describeGame reads the game object\'s name and version hints from the game itself', () => {
  const signals = describeGame(realGame(), { hint: 'My Template' });
  assert.equal(signals.gameId, 'Template');
  assert.deepEqual(signals.versions, [{ value: '1.0', source: 'script 0' }]);
  assert.equal(signals.separateHeap, false);
  assert.equal(signals.platform, 'dos');
  assert.equal(signals.scriptNumbers.length, repository.scripts.size);
  assert.equal(signals.scriptPatches, 0);

  // A VERSION file and a QA file are hints too; loose script patch files are counted.
  const files = new Map([...loadTemplateGame('sci0').files]);
  files.set('VERSION', stringToBytes('v1.002.011\r\n'));
  files.set('QAFILE', stringToBytes('Space Quest ]I[\r\nDate: 4-13-89\r\nVersion: 1.0 U\r\n'));
  const game = new Game(files);
  game.put(ResourceType.Script, 1, game.getData(ResourceType.Script, 1), { source: 'patch' });
  const more = describeGame(game);
  assert.deepEqual(more.versions.map((v) => v.value).sort(), ['1.0', '1.002.011', '1.0u']);
  assert.equal(more.scriptPatches, 0, 'an existing packaged script is replaced in place');
});

test('rankFolders keeps this game\'s folders and orders them by version, platform and language', () => {
  const folders = [
    'kq4-amiga-1.023', 'kq4-dos-1.000.111', 'kq4-dos-1.006.004', 'kq4-atari-st-1.003.006', 'sq3-dos-1.018', 'kq5-dos-0.000.062',
    'qfg1-dos-1.200', 'qfg1-dos-1.102', 'qfg1vga-dos-2.000', 'qfg1vga-dos-2.000-patched', 'qfg3-dos-1.1', 'pq2-dos-1.002.011', 'pq2-dos-german-9.9',
  ].map(parseFolderName);
  const signals = (extra) => ({ gameId: null, versions: [], separateHeap: false, platform: 'dos', scriptNumbers: [], scriptPatches: 0, hint: '', ...extra });
  const names = (ranked) => ranked.map((r) => r.folder.name);

  const kq4 = rankFolders(folders, signals({ gameId: 'KQ4', versions: [{ value: '1.006.004', source: 'script 0' }] }));
  assert.deepEqual(names(kq4), ['kq4-dos-1.006.004', 'kq4-dos-1.000.111', 'kq4-amiga-1.023', 'kq4-atari-st-1.003.006']);
  assert.match(kq4[0].reasons.join('; '), /game object is called "KQ4".*script 0 says 1\.006\.004/);

  // Sierra's own names: "Glory" is QFG1 (or its SCI1.1 remake, told apart by the heap resources), "PQ" is PQ2.
  assert.deepEqual(names(rankFolders(folders, signals({ gameId: 'Glory', versions: [{ value: '1.200', source: 'script 0' }] }))), ['qfg1-dos-1.200', 'qfg1-dos-1.102']);
  assert.deepEqual(names(rankFolders(folders, signals({ gameId: 'HQ' }))).sort(), ['qfg1-dos-1.102', 'qfg1-dos-1.200']);
  const remake = rankFolders(folders, signals({ gameId: 'Glory', separateHeap: true, versions: [{ value: '2.000', source: 'the VERSION file' }], scriptPatches: 3 }));
  assert.deepEqual(names(remake), ['qfg1vga-dos-2.000-patched', 'qfg1vga-dos-2.000', 'qfg3-dos-1.1']);
  assert.deepEqual(names(rankFolders(folders, signals({ gameId: 'Glory', separateHeap: true, versions: [{ value: '2.000', source: 'the VERSION file' }] }))).slice(0, 2), ['qfg1vga-dos-2.000', 'qfg1vga-dos-2.000-patched']);
  assert.deepEqual(names(rankFolders(folders, signals({ gameId: 'PQ' }))), ['pq2-dos-1.002.011', 'pq2-dos-german-9.9']);

  // No usable game object: the caller's hint (a folder name) can still name the game.
  assert.deepEqual(names(rankFolders(folders, signals({ hint: 'sierra/sq3' }))), ['sq3-dos-1.018']);
  assert.deepEqual(rankFolders(folders, signals({ gameId: 'Zork' })), []);
});

// ---- comparing a source with a compiled script ----------------------------------------------------------

test('compareScript: a script\'s own source matches, in Sierra and in SCI Studio syntax', () => {
  const game = realGame();
  const lookups = new GameLookups(game);
  for (const [number, text] of repository.sources) {
    const result = compareScript(lookups, number, text);
    assert.deepEqual(result.differences, [], `script ${number}`);
    assert.equal(result.status, 'match');
    assert.equal(result.depth, 'code');
    assert.equal(result.functionsAgree, result.functions);
  }
  const studio = loadTemplateGame('sci0');
  for (const number of [0, 1, 994, 999]) {
    const path = findScriptSource(studio, number);
    assert.equal(compareScript(lookups, number, studio.readTextFile(path)).status, 'match', path);
  }
});

test('compareScript tells what differs', () => {
  const game = realGame();
  const lookups = new GameLookups(game);
  const room = repository.sources.get(1);
  const expectDifference = (text, pattern, number = 1) => {
    const result = compareScript(lookups, number, text);
    assert.equal(result.status, 'mismatch');
    assert.match(result.differences.join('\n'), pattern);
    return result;
  };
  const edit = (text, from, to) => {
    assert.ok(text.includes(from), `fixture lost "${from}"`);
    return text.replace(from, to);
  };
  expectDifference(changeRoomText(room), /string "You are in a bare room" of the source is not in the game/);
  expectDifference(edit(room, '(SetUpEgo)', '(SetUpEgo)\n\t\t(SetUpEgo)'), /method rm001::init: 5 calls and sends in the game, 6 in the source/);
  expectDifference(edit(room, '(gEgo posn: 150 130 loop: 1)', '(gEgo posn: 150 130)'), /method rm001::init: call or send 3 of 5 differs/);
  // The same calls in another order.
  expectDifference(edit(edit(room, '(SetUpEgo)\n', '(gEgo init:)\n'), '\t\t(gEgo init:)\n\n', '\t\t(SetUpEgo)\n\n'), /method rm001::init: call or send 4 of 5 differs/);
  expectDifference(edit(room, 'north 0', 'north 7'), /instance rm001: north is 0 in the game, 7 in the source/);
  expectDifference(edit(room, '(method (handleEvent pEvent)', '(method (doit pEvent)'), /instance RoomScript: methods handleEvent in the game, doit in the source/);
  expectDifference(edit(room, '(method (init)', '(method (init &tmp [buffer 20])'), /method rm001::init: 0 temporary variables in the game, 20 in the source/);
  expectDifference(edit(room, '(instance RoomScript of Script', '(instance OtherScript of Script'), /instance "RoomScript" of the game is not in the source/);
  expectDifference(`${room}\n(local\n\textra\n)\n`, /0 script variables in the game, 1 in the source/);
  expectDifference(edit(room, '(Said \'look\')', '(or (Said \'look\') (Said \'smell\'))'), /1 said specs in the game, 2 in the source/);
  expectDifference(edit(room, '(public\n\trm001 0\n)', '(public\n\trm001 0\n\tRoomScript 1\n)'), /1 exports in the game, 2 in the source/);
  expectDifference(room, /the source is script 1/, 800);

  const main = repository.sources.get(0);
  expectDifference(edit(main, 'gNormalCursor = 999', 'gNormalCursor = 998'), /variable gNormalCursor starts as 999 in the game, 998 in the source/, 0);
  expectDifference(edit(main, '(= gVersion {1.0})', '(= gVersion {1.1})'), /string "1\.1" of the source is not in the game/, 0);
  // A procedure the source lacks; one the source has in addition (never called) is tolerated.
  const withoutProc = main.replace(/\(procedure \(PrintOK\)[\s\S]*?\n\)\n/, '');
  assert.notEqual(withoutProc, main);
  expectDifference(withoutProc, /procedures in the game, \d+ in the source/, 0);
  const withUnused = edit(main, '(procedure (PrintOK)', '(procedure (neverCalled a)\n\t(return (+ a 1))\n)\n\n(procedure (PrintOK)');
  assert.equal(compareScript(lookups, 0, withUnused).status, 'match');

  assert.match(compareScript(lookups, 4242, room).differences[0], /script 4242 of the game cannot be read/);
  assert.equal(compareScript(lookups, 0, main, { maxDifferences: 1 }).differences.length, 0);
  const many = compareScript(lookups, 1, main, { maxDifferences: 2 });
  assert.equal(many.differences.length, 2);
  assert.ok(many.differenceCount > 2);
});

test('compareScript falls back to names and counts for a source the parser rejects', () => {
  const lookups = new GameLookups(realGame());
  // `(([args i]) isKindOf: Collect)` is how the repository writes a send to an array element; our parser rejects it.
  const odd = repository.sources.get(1).replace('(SetUpEgo)', '(([gEgo 0]) isKindOf: Rm)');
  const result = compareScript(lookups, 1, odd);
  assert.equal(result.depth, 'structure');
  assert.equal(result.status, 'match');
  const renamed = compareScript(lookups, 1, odd.replace('(method (handleEvent pEvent)', '(method (doit pEvent)'));
  assert.equal(renamed.status, 'mismatch');
  assert.match(renamed.differences[0], /methods handleEvent in the game, doit in the source/);
});

test('compareScript understands how the repository writes names and calls', () => {
  // Built like a repository file: names sanitized, equal names suffixed, an unused procedure, &rest in front.
  const game = realGame();
  const lookups = new GameLookups(game);
  const room = repository.sources.get(1);
  assert.equal(compareScript(lookups, 1, room.replace('(Print {You are in an empty room})', '(Print &rest {You are in an empty room})')).status, 'match', '&rest takes no argument slot');
  assert.equal(compareScript(lookups, 1, room.replace('(Print {You are in an empty room})', '(Print &rest pEvent {You are in an empty room})')).status, 'match', '&rest param names a parameter');
  assert.equal(compareScript(lookups, 1, room.replace('(Print {You are in an empty room})', '(Print &rest dsCOORD {You are in an empty room})')).status, 'mismatch', 'a name that is no parameter is an argument');
  assert.equal(compareScript(lookups, 1, room.replace(/RoomScript/g, 'RoomScript_a')).status, 'match', 'suffix for duplicate names');
});

// ---- verification and search ------------------------------------------------------------------------------

test('verifySources: exact, close (with the script that differs) and none', async () => {
  const game = realGame();
  const fetchFn = fakeFetch(repository.files);
  const total = repository.scripts.size;

  const exact = verifySources(game, await fetchSources(fetchFn, EXACT));
  assert.equal(exact.verdict, 'exact');
  assert.equal(exact.score, 1);
  assert.equal(exact.summary, `${total} of ${total} scripts agree`);
  assert.equal(exact.sampled, false);
  assert.deepEqual([exact.compared, exact.agree, exact.scriptsInGame, exact.scriptsInFolder], [total, total, total, total]);
  assert.deepEqual(exact.mismatches, []);

  const close = verifySources(game, await fetchSources(fetchFn, CLOSE));
  assert.equal(close.verdict, 'close');
  assert.equal(close.agree, total - 1);
  assert.equal(close.summary, `${total - 1} of ${total} scripts agree; script 1 (rm001) differs`);
  assert.deepEqual(close.mismatches.map((m) => [m.number, m.name, m.status]), [[1, 'rm001', 'mismatch']]);
  assert.match(close.mismatches[0].differences[0], /You are in a bare room/);
  assert.equal(close.onlyPatchesDiffer, false);

  const none = verifySources(game, await fetchSources(fetchFn, OTHER));
  assert.equal(none.verdict, 'none');
  assert.equal(none.agree, 0);
  assert.equal(none.onlyInGame.length, total - none.scriptsInFolder);
  assert.match(none.summary, /0 of \d+ scripts agree.*scripts of the game are not in the folder/);

  // A sample is never called exact.
  const sample = verifySources(game, await fetchSources(fetchFn, EXACT, { scripts: [0, 1] }), { scripts: [0, 1] });
  assert.equal(sample.verdict, 'close');
  assert.equal(sample.sampled, true);
  assert.equal(sample.summary, '2 of 2 sampled scripts agree');
});

test('verifySources: a game patched with loose script files is recognised as such', async () => {
  const game = realGame();
  // The game takes script 1 from a patch file whose code is not the release's.
  game.remove(ResourceType.Script, 1);
  game.put(ResourceType.Script, 1, game.getData(ResourceType.Script, 800), { source: 'patch' });
  const verification = verifySources(game, await fetchSources(fakeFetch(repository.files), EXACT));
  assert.equal(verification.verdict, 'close');
  assert.equal(verification.onlyPatchesDiffer, true);
  assert.deepEqual(verification.mismatches.map((m) => [m.number, m.patched]), [[1, true]]);
  assert.match(verification.summary, /script 1 \(rm001\) differs \(the game has a patch file for it\)/);
  assert.equal(describeGame(game).scriptPatches, 1);
});

test('findReadableSources ranks by name, verifies against the compiled scripts and finds the exact folder', async () => {
  const game = realGame();
  const fetchFn = fakeFetch(repository.files);
  const events = [];
  const found = await findReadableSources(game, fetchFn, { onProgress: (e) => events.push(e) });
  assert.equal(found.ref, COMMIT);
  assert.equal(found.signals.gameId, 'Template');
  assert.equal(found.best.folder.name, EXACT);
  assert.equal(found.best.verdict, 'exact');
  assert.equal(found.best.checked, 'full');
  assert.equal(found.best.summary, `${repository.scripts.size} of ${repository.scripts.size} scripts agree`);
  assert.equal(found.best.sources.files.size, repository.scripts.size, 'the verified sources are ready to install');
  assert.equal(found.best.sources.ref, COMMIT);
  // The other game is never a candidate; the search stopped at the exact one.
  assert.deepEqual(found.candidates.map((c) => c.folder.name).sort(), [OTHER, CLOSE, EXACT].sort());
  assert.equal(found.candidates[0], found.best);
  assert.equal(fetchFn.log.api, 1, 'one API request');
  assert.ok(fetchFn.log.requests.every((url) => !url.includes(UNRELATED)));
  assert.equal(new Set(fetchFn.log.requests).size, fetchFn.log.requests.length, 'nothing is downloaded twice');
  assert.deepEqual(events[0], { stage: 'list' });
  assert.ok(events.some((e) => e.stage === 'sample' && e.folder === EXACT) && events.some((e) => e.stage === 'full' && e.folder === EXACT && e.done === e.total));

  const summary = candidateSummary(found.best);
  assert.equal(summary.folder, EXACT);
  assert.equal(summary.verdict, 'exact');
  assert.deepEqual(summary.mismatches, []);
  assert.doesNotThrow(() => JSON.stringify(found.candidates.map(candidateSummary)));
});

test('findReadableSources: without the exact folder the close one wins and says what differs', async () => {
  const files = new Map([...repository.files].filter(([path]) => !path.startsWith(`${EXACT}/`)));
  const game = realGame();
  const fetchFn = fakeFetch(files);
  const listing = await listSourceFolders(fetchFn);
  const found = await findReadableSources(game, fetchFn, { folders: listing.folders, ref: listing.commit });
  assert.equal(fetchFn.log.api, 1, 'a cached folder list saves the API request');
  assert.equal(found.best.folder.name, CLOSE);
  assert.equal(found.best.verdict, 'close');
  assert.equal(found.best.checked, 'full');
  assert.deepEqual(found.best.verification.mismatches.map((m) => m.number), [1]);
  const other = found.candidates.find((c) => c.folder.name === OTHER);
  assert.equal(other.verdict, 'none');
  assert.equal(other.checked, 'sample');
  assert.equal(other.sources, null);

  // Nothing matches: no best.
  const onlyOther = new Map([...repository.files].filter(([path]) => path.startsWith(`${OTHER}/`)));
  const nothing = await findReadableSources(game, fakeFetch(onlyOther));
  assert.equal(nothing.best, null);
  assert.deepEqual(nothing.candidates.map((c) => c.verdict), ['none']);
  // No folder is named like the game: nothing to check.
  const unrelated = new Map([...repository.files].filter(([path]) => path.startsWith(`${UNRELATED}/`)));
  const empty = await findReadableSources(game, fakeFetch(unrelated));
  assert.deepEqual(empty.candidates, []);
  assert.equal(empty.best, null);
});

test('findReadableSources offline: a clear error and an untouched game', async () => {
  const game = realGame();
  const before = new Map(game.files);
  await assert.rejects(findReadableSources(game, fakeFetch(repository.files, { offline: true })), (e) => e.code === 'offline');
  // The list arrives, then the connection drops while sources download.
  await assert.rejects(findReadableSources(game, fakeFetch(repository.files, { failAfter: 12 })), (e) => e.code === 'offline');
  assert.deepEqual([...game.files.keys()], [...before.keys()]);
  assert.equal(game.hasPendingChanges, false);
  assert.equal(getReadableSources(game), null);
});

test('checkFolder verifies a folder the user named', async () => {
  const game = realGame();
  const fetchFn = fakeFetch(repository.files);
  const candidate = await checkFolder(game, fetchFn, CLOSE);
  assert.equal(candidate.folder.name, CLOSE);
  assert.equal(candidate.folder.version, '0.900');
  assert.equal(candidate.verdict, 'close');
  assert.equal(candidate.checked, 'full');
  assert.equal(fetchFn.log.api, 0);
  const sampled = await checkFolder(game, fetchFn, EXACT, { full: false, sampleSize: 3 });
  assert.equal(sampled.checked, 'sample');
  assert.equal(sampled.verification.compared, 3);
  assert.ok(sampled.verification.scripts.some((s) => s.number === 0), 'script 0 is always sampled');
  assert.equal(sampled.sources, null);
  await assert.rejects(checkFolder(game, fetchFn, 'template-dos-9.9'), (e) => e.code === 'not-found');
});

// ---- installing and removing ----------------------------------------------------------------------------

function snapshot(game) {
  return new Map([...game.files].map(([path, bytes]) => [path, bytesToString(bytes)]));
}

test('installSources stores verified sources like a project\'s own, without touching the scripts', async () => {
  const game = realGame();
  const before = snapshot(game);
  const scriptBytes = new Map(game.list(ResourceType.Script).map((b) => [b.number, b.data.slice()]));
  assert.equal(hasScriptsWithoutSource(game), true);
  const found = await findReadableSources(game, fakeFetch(repository.files));
  const events = [];
  game.addEventListener('change', (e) => events.push(e.detail));
  const result = installSources(game, found.best.sources, { verification: found.best.verification, now: new Date('2026-01-02T03:04:05Z') });

  const total = repository.scripts.size;
  assert.deepEqual([result.installed, result.different, result.kept, result.missing], [total, 0, 0, 0]);
  assert.equal(result.written.length, total + 2, 'the sources, game.ini and the record');
  assert.equal(events.length, 1, 'one change event for the whole install');
  // The script editor finds the source of every script, by the names now in game.ini.
  for (const [number, name] of repository.scripts) {
    assert.equal(game.getResourceName(ResourceType.Script, number), name);
    assert.equal(findScriptSource(game, number), `src/${name}.sc`);
    assert.equal(game.readTextFile(`src/${name}.sc`), repository.sources.get(number));
  }
  assert.equal(game.ini.get('Game', 'Language'), 'sci');
  assert.equal(hasScriptsWithoutSource(game), false);
  assert.equal(game.listFiles('src/', '.sco').length, 0, 'no object files unless asked for');
  // The game's resources are exactly what they were.
  for (const path of before.keys()) assert.equal(bytesToString(game.files.get(path)), before.get(path), path);
  for (const blob of game.list(ResourceType.Script)) assert.deepEqual(blob.data, scriptBytes.get(blob.number));
  assert.equal(game._resourcesDirty, false);

  // The record.
  const record = getReadableSources(game);
  assert.deepEqual(record, result.provenance);
  assert.equal(record.format, 1);
  assert.equal(record.repository, SOURCE_REPOSITORY.url);
  assert.equal(record.folder, EXACT);
  assert.equal(record.ref, COMMIT);
  assert.equal(record.installed, '2026-01-02T03:04:05.000Z');
  assert.equal(record.verdict, 'exact');
  assert.equal(record.files.length, total);
  assert.equal(record.ini.created, true);
  assert.deepEqual(record.ini.language, { previous: null });
  assert.equal(record.ini.names.length, total);
  assert.deepEqual(readableSourceStatus(game, 1), { folder: EXACT, verdict: 'exact', number: 1, name: 'rm001', status: 'verified', file: 'src/rm001.sc', differences: [] });
  assert.equal(readableSourceStatus(game, 'SRC/RM001.SC').number, 1);
  assert.equal(readableSourceStatus(game, 'src/game.sh'), null);
  assert.equal(readableSourceStatus(game, 4242), null);

  // Removing restores the folder exactly.
  const removed = removeSources(game);
  assert.equal(removed.folder, EXACT);
  assert.equal(removed.removed.length, total + 1);
  assert.deepEqual(removed.kept, []);
  assert.equal(removed.names, total);
  assert.deepEqual(snapshot(game), before);
  assert.equal(getReadableSources(game), null);
  assert.deepEqual(removeSources(game), { folder: null, removed: [], kept: [], names: 0 });
});

test('installSources leaves a script whose source differs without one, unless asked', async () => {
  const game = realGame();
  const candidate = await checkFolder(game, fakeFetch(repository.files), CLOSE);
  const result = installSources(game, candidate.sources, { verification: candidate.verification });
  const total = repository.scripts.size;
  assert.deepEqual([result.installed, result.different], [total - 1, 1]);
  assert.equal(game.hasFile('src/rm001.sc'), false);
  assert.equal(findScriptSource(game, 1), undefined, 'the disassembly keeps being shown for it');
  assert.equal(game.getResourceName(ResourceType.Script, 1), 'rm001', 'but it has its name');
  const status = readableSourceStatus(game, 1);
  assert.equal(status.status, 'different');
  assert.equal(status.file, null);
  assert.match(status.differences[0], /bare room/);
  assert.equal(getReadableSources(game).verdict, 'close');

  // Installing again with includeMismatched replaces the first install and marks the script.
  const again = installSources(game, candidate.sources, { verification: candidate.verification, includeMismatched: true });
  assert.deepEqual([again.installed, again.different], [total, 1]);
  assert.match(game.readTextFile('src/rm001.sc'), /bare room/);
  assert.equal(readableSourceStatus(game, 'src/rm001.sc').status, 'different');
  assert.equal(getReadableSources(game).files.length, total);
});

test('installSources refuses a folder that is not this game, and a sample', async () => {
  const game = realGame();
  const fetchFn = fakeFetch(repository.files);
  const other = await checkFolder(game, fetchFn, OTHER);
  assert.equal(other.verdict, 'none');
  assert.throws(() => installSources(game, other.sources, { verification: other.verification }), /does not match this game.*nothing was installed/);
  const sampled = await checkFolder(game, fetchFn, EXACT, { full: false });
  const full = await fetchSources(fetchFn, EXACT);
  assert.throws(() => installSources(game, full, { verification: sampled.verification }), /Only a sample/);
  const unrelated = await fetchSources(fetchFn, UNRELATED);
  unrelated.scripts.delete(0);
  assert.throws(() => installSources(game, unrelated), /no script in common/);
  assert.equal(game.hasPendingChanges, false);
  // Without a verification one is made.
  assert.equal(installSources(game, full).provenance.verdict, 'exact');
});

test('installSources keeps sources and names the game already has; removeSources keeps edited files', async () => {
  const files = realGame().files;
  files.set('game.ini', stringToBytes('[Game]\r\nName=Mine\r\nLanguage=sc\r\n[Script]\r\nn001=FirstRoom\r\nn800=Title\r\n[View]\r\nn000=Ego\r\n'));
  files.set('src/FirstRoom.sc', stringToBytes('// my own notes\n'));
  const game = new Game(files);
  game.takePendingChanges();
  const before = snapshot(game);
  const sources = await fetchSources(fakeFetch(repository.files), EXACT, { objectFiles: true });
  const result = installSources(game, sources);
  const total = repository.scripts.size;
  assert.deepEqual([result.installed, result.kept], [total - 1, 1]);
  assert.equal(game.readTextFile('src/FirstRoom.sc'), '// my own notes\n');
  assert.equal(game.getResourceName(ResourceType.Script, 1), 'FirstRoom', 'a script with a source keeps its name');
  assert.equal(game.getResourceName(ResourceType.Script, 800), 'TitleScreen', 'a name without a source is replaced');
  assert.equal(game.hasFile('src/rm001.sc'), false);
  assert.equal(game.ini.get('Game', 'Language'), 'sc', 'a game with sources of its own keeps its language');
  assert.equal(game.name, 'Mine');
  assert.equal(readableSourceStatus(game, 1).status, 'kept');
  assert.equal(game.listFiles('src/', '.sco').length, total - 1, 'object files of the installed scripts');
  const record = getReadableSources(game);
  assert.equal(record.ini.created, false);
  assert.equal(record.ini.language, null);
  assert.deepEqual(record.ini.names.find((n) => n.key === 'n800'), { key: 'n800', value: 'TitleScreen', previous: 'Title' });

  // An edited file survives removal, with its name; --force takes it too.
  game.writeTextFile('src/Main.sc', `${game.readTextFile('src/Main.sc')}\n; my comment\n`);
  const removed = removeSources(game);
  assert.deepEqual(removed.kept, ['src/Main.sc']);
  assert.equal(game.getResourceName(ResourceType.Script, 0), 'Main');
  assert.equal(game.getResourceName(ResourceType.Script, 800), 'Title', 'the earlier name is back');
  assert.equal(game.getResourceName(ResourceType.Script, 999), null);
  assert.equal(game.hasFile('src/Obj.sc'), false);
  assert.equal(getReadableSources(game), null);

  installSources(game, sources, { overwrite: true });
  assert.equal(game.readTextFile('src/rm001.sc'), repository.sources.get(1), 'overwrite replaces the game\'s own source');
  assert.equal(game.readTextFile('src/Main.sc'), repository.sources.get(0), 'and the edited file that had been kept');
  assert.equal(readableSourceStatus(game, 0).status, 'verified');
  game.writeTextFile('src/Main.sc', 'edited');
  const forced = removeSources(game, { force: true });
  assert.deepEqual(forced.kept, []);
  assert.equal(game.hasFile('src/Main.sc'), false);
  assert.equal(game.readTextFile('game.ini').includes('n999'), false);
  assert.equal(before.get('src/FirstRoom.sc'), '// my own notes\n');
});

test('a record that cannot be read is ignored, and removable', () => {
  const game = realGame();
  game.writeTextFile(PROVENANCE_PATH, '{ not json');
  assert.equal(getReadableSources(game), null);
  assert.equal(readableSourceStatus(game, 0), null);
  assert.deepEqual(removeSources(game), { folder: null, removed: [PROVENANCE_PATH], kept: [], names: 0 });
  assert.equal(game.hasFile(PROVENANCE_PATH), false);
});

// ---- for the debugger: places and names ------------------------------------------------------------------

const SAMPLE = `;;; Sierra Script 1.0 - (do not remove this comment)
;;; Decompiled by sluicebox
(script# 0)
(include sci.sh)
(use Interface)

(public
	KQ4 0
	HandsOff 8
	proc0_11 11
)

(local
	; 0
	gEgo
	gGame
	[gInvFlags 4] = [1 2 3 4]
	gSpeed = 6 ; (method (fake) in a comment
	gVersion = {(procedure (alsoFake))}
	; 8
	global8
)

(procedure (HandsOff &tmp temp0 [temp1 40])
	(User canControl: 0 canInput: 0) ; "hands off)"
	(gEgo setMotion: 0)
)

(procedure (proc0_11 param1 param2)
	(return (+ param1 param2))
)

(procedure (localproc_0) ; UNUSED
	(Print {a ( b} \`( 'look/tree')
)

(class newInvItem of InvI
	(properties
		said 0
	)

	(procedure (localproc_1 param1)
		(return param1)
	)

	(method (showSelf)
		(Print 0 1)
	)
)

(instance Silver_Flute of newInvItem
	(properties)
)

(instance KQ4 of Game
	(properties)

	(method (init &tmp temp0)
		(super init:)
	)

	(method (doit)
		(super doit:)
		(HandsOff)
	)
)
`;

test('locateInSource finds methods, procedures and exports by their lines', () => {
  const lineOf = (text) => SAMPLE.split('\n').findIndex((l) => l.includes(text)) + 1;
  assert.deepEqual(locateInSource(SAMPLE, { object: 'KQ4', method: 'doit' }), { line: lineOf('(method (doit)'), endLine: lineOf('\t\t(HandsOff)') + 1, name: 'doit', kind: 'method' });
  assert.deepEqual(locateInSource(SAMPLE, { object: 'KQ4', method: 'init' }), { line: lineOf('(method (init &tmp temp0)'), endLine: lineOf('(method (init &tmp temp0)') + 2, name: 'init', kind: 'method' });
  assert.deepEqual(locateInSource(SAMPLE, { procedure: 'HandsOff' }), { line: lineOf('(procedure (HandsOff'), endLine: lineOf('(procedure (HandsOff') + 3, name: 'HandsOff', kind: 'procedure' });
  assert.deepEqual(locateInSource(SAMPLE, { exportIndex: 8 }), locateInSource(SAMPLE, { procedure: 'HandsOff' }));
  assert.equal(locateInSource(SAMPLE, { exportIndex: 11 }).name, 'proc0_11');
  // An exported instance, a whole object, and the compiled script's spelling of a name.
  assert.deepEqual(locateInSource(SAMPLE, { exportIndex: 0 }), { line: lineOf('(instance KQ4 of Game'), endLine: SAMPLE.split('\n').length - 1, name: 'KQ4', kind: 'instance' });
  assert.equal(locateInSource(SAMPLE, { object: 'newInvItem' }).kind, 'class');
  assert.equal(locateInSource(SAMPLE, { object: 'Silver Flute' }).name, 'Silver_Flute');
  assert.equal(locateInSource(SAMPLE, { objectIndex: 2, method: 'doit' }).name, 'doit');
  // A procedure declared inside a class body.
  assert.equal(locateInSource(SAMPLE, { procedure: 'localproc_1' }).line, lineOf('(procedure (localproc_1'));
  // Nothing in comments or strings is mistaken for code.
  assert.equal(locateInSource(SAMPLE, { procedure: 'alsoFake' }), null);
  assert.equal(locateInSource(SAMPLE, { object: 'KQ4', method: 'fake' }), null);
  assert.equal(locateInSource(SAMPLE, { object: 'Nobody', method: 'doit' }), null);
  assert.equal(locateInSource(SAMPLE, { exportIndex: 3 }), null);
  assert.equal(locateInSource(SAMPLE, {}), null);
  assert.equal(locateInSource('', { procedure: 'x' }), null);
});

test('extractNames lists variables by slot, procedures with export indices and objects with methods', () => {
  const names = extractNames(SAMPLE);
  assert.equal(names.parsed, true);
  assert.equal(names.scriptNumber, 0);
  assert.deepEqual(names.locals, [
    { name: 'gEgo', index: 0, size: 1 }, { name: 'gGame', index: 1, size: 1 }, { name: 'gInvFlags', index: 2, size: 4 },
    { name: 'gSpeed', index: 6, size: 1 }, { name: 'gVersion', index: 7, size: 1 }, { name: 'global8', index: 8, size: 1 },
  ]);
  assert.deepEqual(names.globals, names.locals, 'script 0\'s variables are the globals');
  assert.deepEqual(names.exports, [{ name: 'KQ4', index: 0 }, { name: 'HandsOff', index: 8 }, { name: 'proc0_11', index: 11 }]);
  assert.deepEqual(names.procedures.map((p) => [p.name, p.exportIndex, p.object]), [
    ['HandsOff', 8, null], ['proc0_11', 11, null], ['localproc_0', null, null], ['localproc_1', null, 'newInvItem'],
  ]);
  assert.deepEqual(names.procedures[0].temps, [{ name: 'temp0', index: 0, size: 1 }, { name: 'temp1', index: 1, size: 40 }]);
  assert.deepEqual(names.procedures[1].params, ['param1', 'param2']);
  assert.deepEqual(names.objects.map((o) => [o.name, o.isInstance, o.superClass, o.methods.map((m) => m.name)]), [
    ['newInvItem', false, 'InvI', ['showSelf']], ['Silver_Flute', true, 'newInvItem', []], ['KQ4', true, 'Game', ['init', 'doit']],
  ]);
  assert.equal('node' in names.objects[0], false);
  assert.doesNotThrow(() => structuredClone(names));

  assert.equal(variableNameAt(names.globals, 0), 'gEgo');
  assert.equal(variableNameAt(names.globals, 2), 'gInvFlags');
  assert.equal(variableNameAt(names.globals, 4), 'gInvFlags[2]');
  assert.equal(variableNameAt(names.globals, 6), 'gSpeed');
  assert.equal(variableNameAt(names.globals, 9), null);
  assert.equal(variableNameAt(names.procedures[0].temps, 40), 'temp1[39]');

  // Only script 0 declares globals. A file that names its script with a define can be told the number.
  assert.deepEqual(extractNames(SAMPLE.replace('(script# 0)', '(script# 7)')).globals, []);
  const symbolic = SAMPLE.replace('(script# 0)', '(script# MAIN_SCRIPT)');
  assert.equal(extractNames(symbolic).scriptNumber, null);
  assert.equal(extractNames(symbolic, { scriptNumber: 0 }).globals.length, 6);
});

test('the fallback scanner finds what the parser finds', () => {
  const strip = (names) => ({ ...names, parsed: null });
  assert.deepEqual(strip(extractNames(SAMPLE, { scanner: true })), strip(extractNames(SAMPLE)));
  assert.equal(extractNames(SAMPLE, { scanner: true }).parsed, false);
  for (const [number, text] of repository.sources) {
    const parsed = extractNames(text);
    assert.equal(parsed.parsed, true, `script ${number} parses`);
    const scanned = extractNames(text, { scanner: true });
    // The template writes (script# MAIN_SCRIPT) and friends, which only the parser... also cannot resolve.
    assert.deepEqual(strip(scanned), strip(parsed), `script ${number}`);
  }
  // A file the parser rejects still yields its outline, and places.
  const broken = SAMPLE.replace('(super doit:)', '(([gEgo 0]) isKindOf: Collect)');
  const names = extractNames(broken);
  assert.equal(names.parsed, false);
  assert.deepEqual(names.objects.map((o) => o.name), ['newInvItem', 'Silver_Flute', 'KQ4']);
  assert.deepEqual(locateInSource(broken, { object: 'KQ4', method: 'doit' }), locateInSource(SAMPLE, { object: 'KQ4', method: 'doit' }));
  assert.equal(extractNames('(((').parsed, false);
  assert.deepEqual(extractNames('').objects, []);
});

test('mapScriptToSource ties every compiled function to its lines in the source', () => {
  const game = realGame();
  const lookups = new GameLookups(game);
  const text = repository.sources.get(1);
  const map = mapScriptToSource(lookups, 1, text);
  assert.equal(map.status, 'match');
  assert.deepEqual(map.differences, []);
  const script = lookups.getScript(1);
  const lines = text.split('\n');
  assert.equal(map.functions.length, 2);
  for (const fn of map.functions) {
    assert.equal(fn.kind, 'method');
    assert.equal(fn.matches, true);
    assert.ok(fn.end > fn.offset);
    assert.match(lines[fn.line - 1], new RegExp(`\\(method \\(${fn.name}\\b`));
    assert.deepEqual(locateInSource(text, { object: fn.object, method: fn.name }), { line: fn.line, endLine: fn.endLine, name: fn.name, kind: 'method' });
    assert.equal(script.objects[fn.objectIndex].methodOffsets.includes(fn.offset), true);
  }
  assert.deepEqual(map.functions.map((f) => `${f.object}::${f.name}`).sort(), ['RoomScript::handleEvent', 'rm001::init']);
  assert.ok(map.functions[0].offset < map.functions[1].offset, 'sorted by code offset');
  assert.equal(map.names.exports[0].name, 'rm001');

  // Script 0: public procedures carry their export index and the name the source gives them.
  const main = mapScriptToSource(lookups, 0, repository.sources.get(0));
  assert.equal(main.status, 'match');
  const setUpEgo = main.functions.find((f) => f.kind === 'procedure' && f.exportIndex === 1);
  assert.equal(setUpEgo.name, 'SetUpEgo');
  assert.equal(setUpEgo.offset, lookups.getScript(0).exports[1]);
  assert.ok(main.functions.every((f) => f.line !== null && f.matches));
  assert.ok(main.names.globals.some((g) => g.name === 'gEgo' && g.index === 0));

  // A source that is not this script's: functions are still listed, flagged.
  const wrong = mapScriptToSource(lookups, 1, changeRoomText(text).replace('(SetUpEgo)', ''));
  assert.equal(wrong.status, 'mismatch');
  assert.equal(wrong.functions.find((f) => f.name === 'init').matches, false);
  assert.equal(wrong.functions.find((f) => f.name === 'handleEvent').matches, true);
});

// ---- opt-in: real games against a local copy of the repository -------------------------------------------
// SCI_TEST_GAMES=<folder of game folders> SCI_TEST_SOURCES=<clone of sluicebox/sci-scripts>

const extraGames = listExtraGameFolders();
const sourcesDir = process.env.SCI_TEST_SOURCES;

test('real games find their folder in a local copy of the repository', { skip: !extraGames.length || !sourcesDir || !existsSync(sourcesDir) }, async () => {
  const names = readdirSync(sourcesDir).filter((name) => existsSync(join(sourcesDir, name, 'game.ini')));
  const local = async (url) => {
    if (url.startsWith(SOURCE_REPOSITORY.api)) return { ok: true, status: 200, json: async () => ({ sha: 'local', tree: names.map((path) => ({ path, type: 'tree', sha: null })) }) };
    const path = join(sourcesDir, ...url.slice(SOURCE_REPOSITORY.raw.length + 1).split('/').slice(1).map(decodeURIComponent));
    if (!existsSync(path)) return { ok: false, status: 404 };
    const bytes = new Uint8Array(readFileSync(path));
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer };
  };
  let checked = 0;
  for (const dir of extraGames) {
    const game = new Game(readFolder(dir));
    const found = await findReadableSources(game, local);
    if (!found.candidates.some((c) => c.checked !== 'none' && !c.error)) continue; // its folders are not in the local copy
    checked++;
    assert.ok(found.best, `${dir}: no folder matches (${found.candidates.map((c) => `${c.folder.name}: ${c.summary}`).join('; ')})`);
    assert.ok(found.best.score > 0.9, `${dir}: ${found.best.folder.name} ${found.best.summary}`);
    // Scripts that differ are only ever ones the game patches.
    if (found.best.verdict !== 'exact') assert.equal(found.best.verification.onlyPatchesDiffer, true, `${dir}: ${found.best.summary}`);
  }
  assert.ok(checked > 0, 'none of the games has its folder in SCI_TEST_SOURCES');
});
