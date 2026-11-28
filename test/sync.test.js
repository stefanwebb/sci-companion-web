import test from 'node:test';
import assert from 'node:assert/strict';
import { listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import {
  readSync, writeSync, createSync, getCelAtTick, getSyncMaxTicks, syncToText, syncFromText, getRawSyncText, SYNC_MARKER,
} from '../src/lib/resources/sync.js';

test('sync resource round trip', () => {
  const bytes = Uint8Array.from([0, 0, 0, 0, 5, 0, 2, 0, 0x0b, 0, 7, 0, 0x14, 1, 0, 0, 0xff, 0xff]);
  const sync = readSync(bytes);
  assert.deepEqual(sync.entries, [{ tick: 0, cel: 0 }, { tick: 5, cel: 2 }, { tick: 11, cel: 7 }, { tick: 276, cel: 0 }]);
  assert.equal(sync.rawData, null);
  assert.deepEqual(Buffer.from(writeSync(sync)), Buffer.from(bytes));
  assert.equal(getSyncMaxTicks(sync), 276);
  assert.equal(getCelAtTick(sync, 0), 0);
  assert.equal(getCelAtTick(sync, 5), 2);
  assert.equal(getCelAtTick(sync, 10), 2);
  assert.equal(getCelAtTick(sync, 9999), 0);
  assert.equal(getCelAtTick(createSync(), 3), 0);
});

test('raw lip-sync data and the embedded marker', () => {
  const raw = [...Buffer.from('{{hello}}')];
  const bare = Uint8Array.from([2, 0, 1, 0, 0xff, 0xff, ...raw]);
  const sync = readSync(bare);
  assert.deepEqual(sync.entries, [{ tick: 2, cel: 1 }]);
  assert.equal(getRawSyncText(sync), '{{hello}}');
  assert.deepEqual(Buffer.from(writeSync(sync)), Buffer.from(bare));

  // In an audio volume the block starts with 0x8E 0x00.
  const embedded = Uint8Array.from([SYNC_MARKER, 0, ...bare]);
  const fromVolume = readSync(embedded, undefined, { marker: true });
  assert.deepEqual(fromVolume.entries, [{ tick: 2, cel: 1 }]);
  assert.deepEqual(Buffer.from(writeSync(fromVolume)), Buffer.from(embedded));
  assert.deepEqual(Buffer.from(writeSync(fromVolume, undefined, { marker: false })), Buffer.from(bare));
  // A block without the marker only holds raw data.
  const rawOnly = readSync(Uint8Array.from([1, 2, 3, 4]), undefined, { marker: true });
  assert.deepEqual(rawOnly.entries, []);
  assert.deepEqual([...rawOnly.rawData], [1, 2, 3, 4]);
  assert.deepEqual([...writeSync(rawOnly)], [1, 2, 3, 4]);
  assert.equal(getRawSyncText(rawOnly), null);
  // Truncated data is kept as it is.
  const cut = Uint8Array.from([1, 0, 2, 0, 3, 0]);
  assert.deepEqual(Buffer.from(writeSync(readSync(cut))), Buffer.from(cut));
});

test('text import / export', () => {
  const sync = { entries: [{ tick: 0, cel: 3 }, { tick: 14, cel: 1 }], rawData: null };
  assert.equal(syncToText(sync), '0\t3\n14\t1\n');
  assert.deepEqual(syncFromText(syncToText(sync)).entries, sync.entries);
  assert.deepEqual(syncFromText('  7 2\r\n9   4  ').entries, [{ tick: 7, cel: 2 }, { tick: 9, cel: 4 }]);
});

test('extra games: every sync resource round-trips', { skip: listExtraGameFolders().length === 0 }, () => {
  let total = 0;
  for (const folder of listExtraGameFolders()) {
    const game = new Game(readFolder(folder));
    for (const blob of game.list(ResourceType.Sync)) {
      const sync = readSync(blob.data, game.version);
      assert.deepEqual(Buffer.from(writeSync(sync, game.version)), Buffer.from(blob.data), `${folder} sync ${blob.number}`);
      for (let i = 1; i < sync.entries.length; i++) assert.ok(sync.entries[i].tick >= sync.entries[i - 1].tick);
      total++;
    }
  }
  console.log(`sync resources checked: ${total}`);
});
