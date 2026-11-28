import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, loadTemplateFiles } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType, resourceInfo } from '../src/lib/core/resource-types.js';
import { ResourceMapFormat } from '../src/lib/core/version.js';
import { zip, unzip } from '../src/lib/core/zip.js';
import { IniFile } from '../src/lib/core/ini.js';

for (const which of ['sci0', 'sci11']) {
  test(`${which}: loads template game`, () => {
    const game = loadTemplateGame(which);
    assert.equal(game.warnings.length, 0, game.warnings.join('\n'));
    assert.equal(game.version.MapFormat, which === 'sci0' ? ResourceMapFormat.SCI0 : ResourceMapFormat.SCI11);
    assert.ok(game.list(ResourceType.View).length > 0);
    assert.ok(game.list(ResourceType.Script).length > 0);
    for (const r of game.resources) assert.equal(r.data.length, r.decompressedSize, r.id);
  });

  test(`${which}: rebuild round-trips every resource`, () => {
    const game = loadTemplateGame(which);
    const before = game.resources.map((r) => [r.id, r.package, Buffer.from(r.data).toString('base64')]);
    const view = game.list(ResourceType.View)[0];
    game.put(ResourceType.View, view.number, view.data); // force a rebuild
    assert.ok(game.hasPendingChanges);
    const { changed } = game.takePendingChanges();
    assert.ok(changed.some((p) => p.toLowerCase() === 'resource.map'));
    const reloaded = new Game(new Map(game.files));
    assert.equal(reloaded.warnings.length, 0, reloaded.warnings.join('\n'));
    const after = reloaded.resources.map((r) => [r.id, r.package, Buffer.from(r.data).toString('base64')]);
    assert.deepEqual(after.sort(), before.sort());
  });

  test(`${which}: put / remove`, () => {
    const game = loadTemplateGame(which);
    const n = game.nextFreeNumber(ResourceType.Text, 500);
    game.put(ResourceType.Text, n, new Uint8Array([72, 105, 0]), { name: 'Greeting' });
    assert.equal(game.getResourceName(ResourceType.Text, n), 'Greeting');
    game.flush();
    let reloaded = new Game(new Map(game.files));
    assert.deepEqual([...reloaded.getData(ResourceType.Text, n)], [72, 105, 0]);
    assert.equal(reloaded.getResourceName(ResourceType.Text, n), 'Greeting');
    assert.ok(game.remove(ResourceType.Text, n));
    game.flush();
    reloaded = new Game(new Map(game.files));
    assert.equal(reloaded.get(ResourceType.Text, n), undefined);
  });
}

test('zip round trip', async () => {
  const files = loadTemplateFiles('sci0');
  const out = await unzip(await zip(files));
  assert.equal(out.size, files.size);
  for (const [name, data] of files) assert.deepEqual(out.get(name), data, name);
});

test('ini round trip', () => {
  const ini = new IniFile('; comment\r\n[Game]\r\nName=New Game\r\n\r\n[View]\r\nn000=Ego\r\n');
  assert.equal(ini.get('game', 'name'), 'New Game');
  ini.set('View', 'n001', 'Door');
  assert.equal(ini.toString(), '; comment\r\n[Game]\r\nName=New Game\r\n\r\n[View]\r\nn000=Ego\r\nn001=Door\r\n');
});

test('summary of template contents', () => {
  for (const which of ['sci0', 'sci11']) {
    const game = loadTemplateGame(which);
    const counts = game.presentTypes().map((t) => `${resourceInfo[t].id}=${game.list(t).length}`).join(' ');
    const methods = [...new Set(game.resources.map((r) => r.method))].join(',');
    console.log(`${which}: ${game.name} [${game.versionLabel}] ${counts} methods=${methods}`);
  }
});
