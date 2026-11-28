import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tempGame, runCli } from './cli-helpers.js';

test('cli: help, catalog and unknown commands', async () => {
  const help = await runCli(['help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /extract/);
  const catalog = await runCli(['help', '--json']);
  assert.ok(catalog.json.ok);
  assert.ok(catalog.json.data.commands.some((c) => c.name === 'extract'));
  const bad = await runCli(['frobnicate', '--json']);
  assert.equal(bad.code, 2);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.error.code, 'usage');
});

test('cli: info / list / validate', async () => {
  const g = tempGame('sci0');
  try {
    const info = await runCli(['info', '-g', g.dir, '--json']);
    assert.equal(info.code, 0);
    assert.equal(info.json.data.version, 'SCI0 EGA');
    const list = await runCli(['list', 'view', '-g', g.dir, '--json']);
    assert.deepEqual(list.json.data.map((r) => r.resource), ['view:0', 'view:800']);
    const byName = await runCli(['list', 'script:Main', '-g', g.dir, '--json']);
    assert.deepEqual(byName.json.data.map((r) => r.resource), ['script:0']);
    const validate = await runCli(['validate', '-g', g.dir, '--json']);
    assert.equal(validate.code, 0, validate.stdout);
    const missing = await runCli(['list', 'view:5', '-g', g.dir]);
    assert.equal(missing.code, 2);
  } finally {
    g.cleanup();
  }
});

test('cli: extract and re-import patch files; --replace, --dry-run and --backup', async () => {
  const g = tempGame('sci0');
  try {
    const out = join(g.root, 'out');
    const ex = await runCli(['extract', 'view:0', '--format', 'patch', '--out', out, '-g', g.dir, '--json']);
    assert.equal(ex.code, 0, ex.stdout);
    const patch = join(out, 'view.000');
    assert.ok(existsSync(patch));
    const clash = await runCli(['import', patch, '-g', g.dir, '--json']);
    assert.equal(clash.code, 1);
    assert.equal(clash.json.error.code, 'exists');
    const map = readFileSync(join(g.dir, 'resource.map'));
    const dry = await runCli(['import', patch, '--as', 'view:42', '--dry-run', '-g', g.dir, '--json']);
    assert.equal(dry.code, 0, dry.stdout);
    assert.ok(dry.json.changes.dryRun);
    assert.deepEqual(readFileSync(join(g.dir, 'resource.map')), map, 'dry run must not write');
    const real = await runCli(['import', patch, '--as', 'view:42', '--name', 'Copy', '--backup', '-g', g.dir, '--json']);
    assert.equal(real.code, 0, real.stdout);
    assert.ok(existsSync(join(real.json.changes.backupDir, 'resource.map')));
    const list = await runCli(['list', 'view:42', '-g', g.dir, '--json']);
    assert.equal(list.json.data[0].name, 'Copy');
    const raw = await runCli(['extract', 'view:42', '--format', 'raw', '--stdout', '--json', '-g', g.dir]);
    assert.deepEqual(Buffer.from(raw.json.data.base64, 'base64'), readFileSync(patch).subarray(2));
  } finally {
    g.cleanup();
  }
});
