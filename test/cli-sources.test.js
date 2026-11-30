// CLI: sources find / folders / install / status / remove (readable sources from sluicebox/sci-scripts).
// The repository is a fixture on disk (--from) or a stubbed global fetch; nothing here uses the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempGame, runCli } from './cli-helpers.js';
import { readFolder } from './helpers.js';
import { PROVENANCE_PATH } from '../src/lib/script/readable-sources.js';
import {
  COMMIT, EXACT, CLOSE, OTHER, UNRELATED, buildRepository, fakeFetch, writeRepository,
} from './readable-sources-helpers.js';

const repository = await buildRepository();
const total = repository.scripts.size;

/** A scratch "real game" (the SCI0 template without src/ and game.ini) and the fixture repository on disk. */
function setup() {
  const temp = tempGame('sci0');
  rmSync(join(temp.dir, 'src'), { recursive: true });
  rmSync(join(temp.dir, 'game.ini'));
  const from = writeRepository(repository.files, join(temp.root, 'repository'));
  return { ...temp, from, original: readFolder(temp.dir) };
}

function assertUnchanged(dir, original, message) {
  const now = readFolder(dir);
  assert.deepEqual([...now.keys()].sort(), [...original.keys()].sort(), message);
  for (const [path, bytes] of original) assert.deepEqual(now.get(path), bytes, `${message}: ${path}`);
}

test('sources folders lists the repository and filters by words', async () => {
  const { from, cleanup } = setup();
  try {
    const all = await runCli(['sources', 'folders', '--from', from, '--json']);
    assert.equal(all.code, 0);
    assert.deepEqual(all.json.data.folders.map((f) => f.name).sort(), [UNRELATED, OTHER, CLOSE, EXACT].sort());
    const kq4 = await runCli(['sources', 'folders', 'king', 'rosella', '--from', from]);
    assert.equal(kq4.code, 0);
    assert.match(kq4.stdout, new RegExp(`^${UNRELATED.replaceAll('.', '\\.')}\\s+King's Quest IV: The Perils of Rosella\\n$`));
    const none = await runCli(['sources', 'folders', 'zork', '--from', from]);
    assert.equal(none.code, 1);
    assert.match(none.stdout, /No folder matches "zork"/);
    const bad = await runCli(['sources', 'folders', '--from', join(from, 'nope')]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--from: .* is not a folder/);
  } finally {
    cleanup();
  }
});

test('sources find verifies the candidates and names the best; nothing is written', async () => {
  const { dir, from, original, cleanup } = setup();
  try {
    const found = await runCli(['sources', 'find', '-g', dir, '--from', from, '--json']);
    assert.equal(found.code, 0, found.stdout + found.stderr);
    const data = found.json.data;
    assert.equal(data.best, EXACT);
    assert.equal(data.game.gameId, 'Template');
    assert.equal(data.candidates[0].folder, EXACT);
    assert.equal(data.candidates[0].verdict, 'exact');
    assert.equal(data.candidates[0].checked, 'full');
    assert.equal(data.candidates[0].summary, `${total} of ${total} scripts agree`);
    assert.equal(data.candidates[0].score, 1);
    assert.deepEqual(data.candidates.map((c) => c.folder).sort(), [OTHER, CLOSE, EXACT].sort());
    assert.equal('sources' in data.candidates[0], false);
    assert.equal(found.json.changes, undefined);

    const text = await runCli(['sources', 'find', '-g', dir, '--from', from]);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /Game object "Template", \d+ scripts, version 1\.0 \(script 0\)\./);
    assert.match(text.stdout, new RegExp(`${EXACT.replaceAll('.', '\\.')}\\s+exact\\s+${total} of ${total} scripts agree`));
    assert.match(text.stdout, new RegExp(`Best match: ${EXACT.replaceAll('.', '\\.')} \\(exact\\)\\. Install it with: sources install ${EXACT.replaceAll('.', '\\.')}`));
    assert.match(text.stderr, /Listing the folders/);

    const names = await runCli(['sources', 'find', '--names', '-g', dir, '--from', from, '--json']);
    assert.equal(names.code, 0);
    assert.equal(names.json.data.best, null);
    assert.ok(names.json.data.candidates.every((c) => c.checked === 'none' && c.verdict === 'unknown'));
    assert.equal(names.json.data.candidates[0].folder, EXACT, 'the version in script 0 ranks it first');
    assertUnchanged(dir, original, 'find wrote nothing');
  } finally {
    cleanup();
  }
});

test('sources install auto-detects the folder, writes src/ and game.ini, and remove undoes it', async () => {
  const { dir, from, original, cleanup } = setup();
  try {
    const dry = await runCli(['sources', 'install', '-g', dir, '--from', from, '--dry-run', '--json']);
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.equal(dry.json.data.folder, EXACT);
    assert.equal(dry.json.data.installed, total);
    assert.equal(dry.json.changes.dryRun, true);
    assert.equal(dry.json.changes.written.length, total + 2);
    assertUnchanged(dir, original, '--dry-run wrote nothing');

    const install = await runCli(['sources', 'install', '-g', dir, '--from', from, '--json']);
    assert.equal(install.code, 0, install.stdout + install.stderr);
    assert.deepEqual([install.json.data.verdict, install.json.data.installed, install.json.data.different, install.json.data.kept], ['exact', total, 0, 0]);
    assert.ok(install.json.changes.written.includes('src/Main.sc') && install.json.changes.written.includes('game.ini') && install.json.changes.written.includes(PROVENANCE_PATH));
    assert.equal(readFileSync(join(dir, 'src', 'rm001.sc'), 'latin1'), repository.sources.get(1));
    assert.match(readFileSync(join(dir, 'game.ini'), 'latin1'), /\[Script\]\r\nn000=Main\r\n/);
    // The game's own files are byte for byte what they were: nothing was compiled.
    for (const [path, bytes] of original) assert.deepEqual(new Uint8Array(readFileSync(join(dir, path))), bytes, path);
    assert.equal(readdirSync(join(dir, 'src')).filter((f) => f.endsWith('.sco')).length, 0);

    // The rest of the CLI now sees a game with sources.
    const outline = await runCli(['outline', '1', '-g', dir]);
    assert.equal(outline.code, 0);
    assert.match(outline.stdout, /instance\s+rm001\n.*method\s+rm001::init/);

    const status = await runCli(['sources', 'status', '-g', dir]);
    assert.equal(status.code, 0);
    assert.match(status.stdout, new RegExp(`^${EXACT.replaceAll('.', '\\.')} from https://github\\.com/sluicebox/sci-scripts \\(local\\), installed \\d{4}-\\d\\d-\\d\\d\\.\\nVerdict: exact`));
    assert.match(status.stdout, new RegExp(`${total} sources installed; ${total} verified, 0 different`));
    const statusJson = await runCli(['sources', 'status', '-g', dir, '--json']);
    assert.equal(statusJson.json.data.installed, true);
    assert.equal(statusJson.json.data.folder, EXACT);

    const remove = await runCli(['sources', 'remove', '-g', dir, '--json']);
    assert.equal(remove.code, 0);
    assert.equal(remove.json.data.folder, EXACT);
    assert.equal(remove.json.changes.deleted.length, total + 2, 'the sources, the record and the game.ini it had created');
    assert.equal(existsSync(join(dir, 'game.ini')), false);
    assertUnchanged(dir, original, 'remove restored the folder');

    const nothing = await runCli(['sources', 'remove', '-g', dir]);
    assert.equal(nothing.code, 0);
    assert.match(nothing.stdout, /nothing to remove/);
    assert.match((await runCli(['sources', 'status', '-g', dir])).stdout, /No readable sources are installed/);
  } finally {
    cleanup();
  }
});

test('sources install FOLDER: a close match leaves out what differs, --all and --sco add to it', async () => {
  const { dir, from, cleanup } = setup();
  try {
    const close = await runCli(['sources', 'install', CLOSE, '-g', dir, '--from', from]);
    assert.equal(close.code, 0, close.stdout + close.stderr);
    assert.match(close.stdout, new RegExp(`^${CLOSE.replaceAll('.', '\\.')}: close \\(${total - 1} of ${total} scripts agree; script 1 \\(rm001\\) differs\\)\\.`));
    assert.match(close.stdout, new RegExp(`Installed ${total - 1} sources in src/; 1 script that differs got none \\(--all installs it anyway\\)\\.`));
    assert.match(close.stdout, /script 1 \(rm001\): the string "You are in a bare room" of the source is not in the game/);
    assert.equal(existsSync(join(dir, 'src', 'rm001.sc')), false);
    assert.match((await runCli(['sources', 'status', '-g', dir])).stdout, /script 1 \(rm001\), not installed: the string/);

    const all = await runCli(['sources', 'install', CLOSE, '--all', '-g', dir, '--from', from, '--json']);
    assert.equal(all.code, 0);
    assert.deepEqual([all.json.data.installed, all.json.data.different], [total, 1]);
    assert.match(readFileSync(join(dir, 'src', 'rm001.sc'), 'latin1'), /bare room/);

    // Edited files survive a plain remove.
    writeFileSync(join(dir, 'src', 'Main.sc'), 'my notes');
    const remove = await runCli(['sources', 'remove', '-g', dir]);
    assert.match(remove.stdout, /Kept 1 edited file: src\/Main\.sc \(--force removes it too\)/);
    assert.deepEqual(readdirSync(join(dir, 'src')), ['Main.sc']);
    assert.match(readFileSync(join(dir, 'game.ini'), 'latin1'), /n000=Main/);

    // --sco brings the object files of the scripts that agree; the kept Main.sc is not replaced.
    const sco = await runCli(['sources', 'install', EXACT, '--sco', '-g', dir, '--from', from, '--json']);
    assert.equal(sco.code, 0, sco.stdout + sco.stderr);
    assert.deepEqual([sco.json.data.installed, sco.json.data.kept], [total - 1, 1]);
    assert.equal(readFileSync(join(dir, 'src', 'Main.sc'), 'latin1'), 'my notes');
    assert.equal(readdirSync(join(dir, 'src')).filter((f) => f.endsWith('.sco')).length, total - 1);
    const overwrite = await runCli(['sources', 'install', EXACT, '--overwrite', '-g', dir, '--from', from, '--json']);
    assert.equal(overwrite.json.data.installed, total);
    assert.equal(readFileSync(join(dir, 'src', 'Main.sc'), 'latin1'), repository.sources.get(0));
  } finally {
    cleanup();
  }
});

test('sources install fails cleanly for a folder that is not this game', async () => {
  const { dir, from, original, cleanup } = setup();
  try {
    const other = await runCli(['sources', 'install', OTHER, '-g', dir, '--from', from, '--json']);
    assert.equal(other.code, 1);
    assert.equal(other.json.ok, false);
    assert.equal(other.json.error.code, 'no-match');
    assert.match(other.json.error.message, /does not match this game .*nothing was installed/);
    assert.equal(other.json.error.details.verdict, 'none');
    const missing = await runCli(['sources', 'install', 'template-dos-9.9', '-g', dir, '--from', from]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /has no folder "template-dos-9\.9"/);
    const usage = await runCli(['sources', 'install', EXACT, CLOSE, '-g', dir, '--from', from]);
    assert.equal(usage.code, 2);

    // No folder is named like the game.
    const lonely = join(from, '..', 'lonely');
    mkdirSync(join(lonely, UNRELATED), { recursive: true });
    writeFileSync(join(lonely, UNRELATED, 'game.ini'), '[Script]\r\nn000=Main\r\n');
    const none = await runCli(['sources', 'install', '-g', dir, '--from', lonely]);
    assert.equal(none.code, 1);
    assert.match(none.stderr, /No folder of sluicebox\/sci-scripts is named like this game \(game object "Template"\)/);
    const find = await runCli(['sources', 'find', '-g', dir, '--from', lonely]);
    assert.equal(find.code, 1);
    assert.match(find.stdout, /No folder of sluicebox\/sci-scripts is named like this game/);
    assertUnchanged(dir, original, 'failed installs wrote nothing');
  } finally {
    cleanup();
  }
});

test('without --from the commands use the global fetch; offline is a clean error', async () => {
  const { dir, original, cleanup } = setup();
  const realFetch = globalThis.fetch;
  try {
    const fetchFn = fakeFetch(repository.files);
    globalThis.fetch = fetchFn;
    const install = await runCli(['sources', 'install', '-g', dir, '--dry-run', '--json']);
    assert.equal(install.code, 0, install.stdout + install.stderr);
    assert.equal(install.json.data.folder, EXACT);
    assert.equal(install.json.data.ref, COMMIT, 'files come from the commit that was listed');
    assert.equal(fetchFn.log.api, 1);
    assert.ok(fetchFn.log.requests.length > total);
    // A named folder needs no API request at all.
    const named = fakeFetch(repository.files);
    globalThis.fetch = named;
    assert.equal((await runCli(['sources', 'install', EXACT, '-g', dir, '--dry-run', '--json'])).code, 0);
    assert.equal(named.log.api, 0);

    globalThis.fetch = fakeFetch(repository.files, { offline: true });
    const offline = await runCli(['sources', 'install', '-g', dir, '--json']);
    assert.equal(offline.code, 1);
    assert.equal(offline.json.error.code, 'offline');
    assert.match(offline.json.error.message, /Could not reach api\.github\.com/);
    // The connection drops in the middle of the download: still nothing is written.
    globalThis.fetch = fakeFetch(repository.files, { failAfter: 15 });
    const dropped = await runCli(['sources', 'install', EXACT, '-g', dir]);
    assert.equal(dropped.code, 1);
    assert.match(dropped.stderr, /error: Could not reach raw\.githubusercontent\.com/);
    globalThis.fetch = fakeFetch(repository.files, { rateLimited: true });
    const limited = await runCli(['sources', 'find', '-g', dir, '--json']);
    assert.equal(limited.json.error.code, 'rate-limit');
    assertUnchanged(dir, original, 'failed downloads wrote nothing');
  } finally {
    globalThis.fetch = realFetch;
    cleanup();
  }
});
