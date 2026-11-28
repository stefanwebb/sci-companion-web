import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempGame, runCli } from './cli-helpers.js';
import { openGame, readFolder } from '../cli/game-io.js';
import { systemIncludes } from '../cli/assets.js';
import { compileAll } from '../src/lib/script/compiler/index.js';
import { zip } from '../src/lib/core/zip.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { BLANK_RESOURCE_TYPES, createBlankResource } from '../src/lib/project/blank-resources.js';
import { loadTemplateGame } from './helpers.js';

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'sci-cli-project-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const run = async (dir, ...args) => runCli([...args, '-g', dir, '--json']);
const resources = async (dir, ...selectors) => (await run(dir, 'list', ...selectors)).json.data.map((r) => r.resource);

test('cli new-game: SCI1.1 template in Sierra syntax, compiles', async () => {
  const s = scratch();
  try {
    const dir = join(s.root, 'quest');
    const r = await runCli(['new-game', dir, '--template', 'sci11', '--name', 'Test Quest', '--json']);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.data.syntax, 'sierra');
    assert.ok(r.json.data.converted > 50);
    assert.deepEqual(r.json.data.conversionErrors, []);
    const info = await run(dir, 'info');
    assert.equal(info.json.data.name, 'Test Quest');
    assert.equal(info.json.data.version, 'SCI1.1 VGA');
    assert.equal(info.json.data.language, 'sci');
    assert.equal((await run(dir, 'validate')).code, 0);
    assert.match(readFileSync(join(dir, 'src', 'SaveRestoreDialog.sc'), 'latin1'), /\(include game\.sh\)/);
    assert.ok(!existsSync(join(dir, 'convert-bak')), 'no conversion backups in a new game');

    const game = await openGame(dir);
    const result = compileAll(game, { includes: await systemIncludes() });
    const errors = result.errors.filter((e) => e.severity !== 'warning');
    assert.ok(result.ok, errors.slice(0, 5).map((e) => `${e.file}:${e.line} ${e.message}`).join('\n'));

    // A non-empty folder is refused, unless --force.
    const again = await runCli(['new-game', dir, '--json']);
    assert.equal(again.code, 1);
    assert.equal(again.json.error.code, 'exists');
    const forced = await runCli(['new-game', dir, '--force', '--name', 'Other', '--json']);
    assert.equal(forced.code, 0, forced.stdout);
    assert.equal((await run(dir, 'name')).json.data.name, 'Other');
  } finally {
    s.cleanup();
  }
});

test('cli new-game: SCI0 template, SCI Studio syntax kept with --studio-syntax, dry run', async () => {
  const s = scratch();
  try {
    const sierra = join(s.root, 'sierra');
    let r = await runCli(['new-game', sierra, '-t', 'sci0', '--json']);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.data.name, 'sierra');
    const game = await openGame(sierra);
    assert.equal(game.ini.get('Game', 'Language'), 'sci');
    assert.ok(compileAll(game, { includes: await systemIncludes() }).ok);

    const studio = join(s.root, 'studio');
    r = await runCli(['new-game', studio, '-t', 'sci0', '--studio-syntax', '--name', 'Old School', '--json']);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.data.syntax, 'studio');
    const info = await run(studio, 'info');
    assert.equal(info.json.data.version, 'SCI0 EGA');
    assert.equal(info.json.data.language, 'sc');
    assert.equal((await run(studio, 'validate')).code, 0);
    // The game folder is exactly the template plus the name in game.ini.
    const template = loadTemplateGame('sci0');
    const files = await readFolder(studio);
    assert.deepEqual([...files.keys()].sort(), [...template.files.keys()].filter((k) => k !== '.DS_Store').sort());

    const dry = join(s.root, 'dry');
    r = await runCli(['new-game', dry, '--dry-run', '--json']);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(r.json.data.dryRun);
    assert.ok(!existsSync(dry));
  } finally {
    s.cleanup();
  }
});

test('cli new: blank resources of every creatable type', async () => {
  for (const which of ['sci0', 'sci11']) {
    const g = tempGame(which);
    try {
      const types = ['view', 'pic', 'font', 'cursor', 'sound', 'palette', 'text', 'message'];
      for (const type of types) {
        const r = await run(g.dir, 'new', type, '--name', `New ${type}`);
        assert.equal(r.code, 0, `${which} ${type}: ${r.stdout}`);
      }
      const named = (await run(g.dir, 'list', '--named')).json.data.filter((x) => x.name?.startsWith('New '));
      assert.equal(named.length, types.length);
      assert.equal((await run(g.dir, 'validate')).code, 0);
      const r = await run(g.dir, 'new', 'pic', '--number', '42');
      assert.equal(r.json.data.created, 'pic:42');
      const clash = await run(g.dir, 'new', 'pic', '--number', '42');
      assert.equal(clash.code, 1);
      assert.equal(clash.json.error.code, 'exists');
      const unsupported = await run(g.dir, 'new', 'vocab');
      assert.equal(unsupported.json.error.code, 'unsupported');
    } finally {
      g.cleanup();
    }
  }
});

test('cli new: blank resources match the shared factories', () => {
  const game = loadTemplateGame('sci11');
  assert.deepEqual(BLANK_RESOURCE_TYPES.slice().sort((a, b) => a - b), [
    ResourceType.View, ResourceType.Pic, ResourceType.Text, ResourceType.Sound, ResourceType.Font,
    ResourceType.Cursor, ResourceType.Palette, ResourceType.Message,
  ].sort((a, b) => a - b));
  for (const type of BLANK_RESOURCE_TYPES) assert.ok(createBlankResource(game, type) instanceof Uint8Array);
  assert.throws(() => createBlankResource(game, ResourceType.Script), /can't be created from scratch/);
});

test('cli delete / rename / renumber / duplicate', async () => {
  const g = tempGame('sci11');
  try {
    const dir = g.dir;
    // duplicate: copies the heap of an SCI1.1 script, names the copy "<name> copy"
    let r = await run(dir, 'duplicate', 'script:Main', '500');
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.data.created, ['script:500', 'heap:500']);
    assert.equal(r.json.data.name, 'Main copy');
    assert.ok(r.json.data.note);
    assert.deepEqual(await resources(dir, 'script:500', 'heap:500'), ['script:500', 'heap:500']);
    assert.equal((await run(dir, 'duplicate', 'script:0', '500')).json.error.code, 'exists');

    // renumber: the heap moves too, the name stays
    r = await run(dir, 'renumber', 'script:500', '501');
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(await resources(dir, 'script:500-501', 'heap:500-501'), ['script:501', 'heap:501']);
    assert.equal((await run(dir, 'list', 'script:501')).json.data[0].name, 'Main copy');

    // rename
    r = await run(dir, 'rename', 'view:0', 'Hero');
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(await resources(dir, 'view:Hero'), ['view:0']);
    r = await run(dir, 'rename', 'view:0', '');
    assert.equal((await run(dir, 'list', 'view:0')).json.data[0].name, null);

    // delete: an SCI1.1 script takes its heap along
    r = await run(dir, 'delete', 'script:501');
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.data.deleted, ['script:501', 'heap:501']);
    assert.deepEqual(await resources(dir, 'script:501', 'heap:501').catch(() => []), []);
    const views = await resources(dir, 'view');
    r = await run(dir, 'delete', views[views.length - 1], '--backup');
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(await resources(dir, 'view'), views.slice(0, -1));
    assert.equal((await run(dir, 'delete', 'view:654')).code, 2);
    assert.equal((await run(dir, 'validate')).code, 0);

    // renumber a view on SCI0 (no heap)
    const g0 = tempGame('sci0');
    try {
      r = await run(g0.dir, 'renumber', 'view:800', '801');
      assert.equal(r.code, 0, r.stdout);
      assert.deepEqual(await resources(g0.dir, 'view'), ['view:0', 'view:801']);
      assert.equal((await run(g0.dir, 'list', 'view:801')).json.data[0].name, 'Item - Test Object');
    } finally {
      g0.cleanup();
    }
  } finally {
    g.cleanup();
  }
});

test('cli rebuild, name, patch-files and ini', async () => {
  const g = tempGame('sci0');
  try {
    const dir = g.dir;
    const before = await resources(dir);
    let r = await run(dir, 'rebuild', '--consolidate');
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(await resources(dir), before);
    assert.equal((await run(dir, 'validate')).code, 0);
    r = await run(dir, 'rebuild');
    assert.equal(r.code, 0, r.stdout);

    assert.equal((await run(dir, 'name')).json.data.name, 'New Game');
    r = await run(dir, 'name', 'The', 'Quest');
    assert.equal(r.json.data.name, 'The Quest');
    assert.equal((await run(dir, 'ini', 'get', 'Game', 'Name')).json.data.value, 'The Quest');

    r = await run(dir, 'ini', 'set', 'View', 'n000', 'Hero');
    assert.equal(r.code, 0, r.stdout);
    assert.equal((await run(dir, 'list', 'view:0')).json.data[0].name, 'Hero');
    r = await run(dir, 'ini', 'delete', 'View', 'n000');
    assert.equal(r.json.data.deleted, true);
    assert.equal((await run(dir, 'ini', 'get', 'View', 'n000')).code, 1);
    const sections = (await run(dir, 'ini', 'list')).json.data.map((s) => s.section);
    assert.ok(sections.includes('Game') && sections.includes('Script'));

    assert.equal((await run(dir, 'patch-files')).json.data.patchFiles, false);
    r = await run(dir, 'patch-files', 'on');
    assert.equal(r.json.data.patchFiles, true);
    r = await run(dir, 'new', 'view', '--number', '5');
    assert.equal(r.code, 0, r.stdout);
    assert.equal((await run(dir, 'list', 'view:5')).json.data[0].file, 'view.005');
    assert.ok(existsSync(join(dir, 'view.005')));
    await run(dir, 'patch-files', 'off');
    assert.equal((await run(dir, 'ini', 'get', 'Game', 'SaveToPatchFiles')).json.data.value, 'false');
  } finally {
    g.cleanup();
  }
});

test('cli zip / unzip', async () => {
  const g = tempGame('sci11');
  try {
    const out = join(g.root, 'game.zip');
    let r = await run(g.dir, 'zip', out);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(existsSync(out));
    const target = join(g.root, 'unzipped');
    r = await runCli(['unzip', out, target, '--json']);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.data.version, 'SCI1.1 VGA');
    const original = await readFolder(g.dir);
    const unpacked = await readFolder(target);
    assert.deepEqual([...unpacked.keys()].sort(), [...original.keys()].sort());
    for (const [path, bytes] of original) assert.deepEqual(unpacked.get(path), bytes, path);
    assert.deepEqual(await resources(target), await resources(g.dir));

    // Refuses a non-empty folder.
    r = await runCli(['unzip', out, target, '--json']);
    assert.equal(r.json.error.code, 'exists');

    // A zip of the game *folder* (common root) plus macOS clutter.
    const wrapped = new Map([...original].map(([p, b]) => [`MyGame/${p}`, b]));
    wrapped.set('__MACOSX/MyGame/._resource.map', new Uint8Array(4));
    wrapped.set('MyGame/.DS_Store', new Uint8Array(4));
    const wrappedZip = join(g.root, 'wrapped.zip');
    writeFileSync(wrappedZip, await zip(wrapped));
    const target2 = join(g.root, 'wrapped');
    r = await runCli(['unzip', wrappedZip, target2, '--json']);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(existsSync(join(target2, 'resource.map')));
    assert.ok(!readdirSync(target2).includes('__MACOSX'));
    assert.ok(!existsSync(join(target2, '.DS_Store')));

    // Not a game.
    const junk = join(g.root, 'junk.zip');
    writeFileSync(junk, await zip(new Map([['readme.txt', new Uint8Array([65])]])));
    mkdirSync(join(g.root, 'empty'));
    r = await runCli(['unzip', junk, join(g.root, 'empty'), '--json']);
    assert.equal(r.json.error.code, 'not-a-game');
  } finally {
    g.cleanup();
  }
});

test('cli new script: explains or delegates', async () => {
  const g = tempGame('sci11');
  try {
    const r = await run(g.dir, 'new', 'script', '--name', 'Forest', '--number', '120');
    // Either the scripts commands created it, or the command says how scripts are made.
    if (r.code === 0) assert.ok((await resources(g.dir, 'script:120')).length === 1 || existsSync(join(g.dir, 'src', 'Forest.sc')));
    else assert.equal(r.json.error.code, 'unsupported');
  } finally {
    g.cleanup();
  }
});
