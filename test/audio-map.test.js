import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { AudioMapVersion, AudioVolumeName, sciVersion1_1 } from '../src/lib/core/version.js';
import {
  readAudioMap, writeAudioMap, detectAudioMapVersion, isMainAudioMap, detectAudioTraits, listAudio, getAudioClip, findAudio,
  rebuildAudio, putAudioClip, removeAudioClip, formatBase36Name, parseBase36Name, getAudioVolumeFile,
} from '../src/lib/resources/audio-map.js';
import { readAudio, writeAudioClip, createAudio, getAudioDuration } from '../src/lib/resources/audio.js';

const ff = (n) => new Array(n).fill(0xff);

test('every map layout reads and writes back byte for byte', () => {
  const cases = [
    // [bytes, map number, main map number, expected version, expected entries]
    [[1, 0, 0, 0, 0, 0x34, 0x12, 0x10, 0, 0, 2, 0, 0, 0, 1, ...ff(5)], 65535, 65535, AudioMapVersion.FiveBytes,
      [{ number: 1, offset: 0 }, { number: 0x1234, offset: 0x10 }, { number: 2, offset: 0x10010 }]],
    [[0xd9, 7, 0, 0, 0, 0, 0xf4, 3, 0x63, 0x59, 1, 0, ...ff(6)], 65535, 65535, AudioMapVersion.SixBytes,
      [{ number: 2009, offset: 0 }, { number: 1012, offset: 0x15963 }]],
    [[5, 0, 0xff, 0xff, 0x44, 0x33, 0x22, 0x11, ...ff(8)], 0, 0, AudioMapVersion.EightBytes,
      [{ number: 5, offset: 0x11223344 }]],
    [[2, 1, 0, 1, 0x10, 0, 0, 0, 0xb3, 0, 3, 4, 5, 0x42, 0x00, 0x01, 0, 0, 0, 0, ...ff(10)], 110, 65535, AudioMapVersion.SyncMapEarly,
      [{ number: 110, noun: 2, verb: 1, condition: 0, sequence: 1, offset: 0x10, syncSize: 0xb3, rawSyncSize: 0 },
        { number: 110, noun: 3, verb: 4, condition: 5, sequence: 2, flags: 0x40, offset: 0x100, syncSize: 0, rawSyncSize: 0 }]],
    [[0x00, 0x10, 0, 0, 2, 1, 0, 1, 0, 0, 0, 3, 1, 0, 0x82, 0x20, 0, 0, 0x30, 0, 4, 1, 0, 0xc1, 0, 1, 0, 8, 0, 9, 0, ...ff(11)], 110, 65535, AudioMapVersion.SyncMapLate,
      [{ number: 110, noun: 2, verb: 1, condition: 0, sequence: 1, offset: 0x1000, syncSize: 0, rawSyncSize: 0 },
        { number: 110, noun: 3, verb: 1, condition: 0, sequence: 2, offset: 0x1020, syncSize: 0x30, rawSyncSize: 0 },
        { number: 110, noun: 4, verb: 1, condition: 0, sequence: 1, offset: 0x1120, syncSize: 8, rawSyncSize: 9 }]],
  ];
  for (const [raw, number, mainMapNumber, mapVersion, entries] of cases) {
    const bytes = Uint8Array.from(raw);
    assert.equal(detectAudioMapVersion(bytes, number, mainMapNumber), mapVersion);
    const map = readAudioMap(bytes, { AudioMapResourceNumber: mainMapNumber }, number);
    assert.equal(map.version, mapVersion);
    assert.equal(map.isMain, isMainAudioMap(mapVersion));
    assert.deepEqual(map.entries, entries);
    assert.deepEqual(Buffer.from(writeAudioMap(map)), Buffer.from(bytes), `map version ${mapVersion}`);
  }
  // Empty maps are just the terminator.
  for (const [version, size, number] of [[AudioMapVersion.FiveBytes, 5, 65535], [AudioMapVersion.SyncMapLate, 11, 3], [AudioMapVersion.SyncMapEarly, 10, 3]]) {
    const bytes = writeAudioMap({ number, version, entries: [] });
    assert.deepEqual([...bytes], ff(size));
    assert.deepEqual(readAudioMap(bytes, sciVersion1_1, number, { mapVersion: version }).entries, []);
  }
  assert.throws(() => detectAudioMapVersion(Uint8Array.of(1, 2, 3), 65535), /Unknown audio map format/);
  // 24-bit deltas: offsets must ascend.
  assert.throws(() => writeAudioMap({ number: 65535, version: AudioMapVersion.FiveBytes, entries: [{ number: 1, offset: 50 }, { number: 2, offset: 10 }] }), /16MB/);
});

test('base 36 file names', () => {
  assert.equal(formatBase36Name(110, { noun: 2, verb: 1, cond: 0, seq: 1 }), '@0320201.001');
  assert.equal(formatBase36Name(999, { noun: 35, verb: 36, cond: 71, seq: 36 }, 'sync'), '#0RR0Z10.1Z0');
  assert.deepEqual(parseBase36Name('@0320201.001'), { kind: 'audio', number: 110, base36: { noun: 2, verb: 1, cond: 0, seq: 1 } });
  assert.deepEqual(parseBase36Name('#0rr0z10.1z0'), { kind: 'sync', number: 999, base36: { noun: 35, verb: 36, cond: 71, seq: 36 } });
  assert.equal(parseBase36Name('65535.map'), null);
});

test('sci1.1 template: traits, clip list, decoding', () => {
  const game = loadTemplateGame('sci11');
  assert.deepEqual(detectAudioTraits(game), {
    AudioVolumeName: AudioVolumeName.Both,
    AudioIsWav: false,
    AudioMapResourceNumber: 65535,
    MainAudioMapVersion: AudioMapVersion.FiveBytes,
    Base36AudioMapVersion: AudioMapVersion.SyncMapLate,
    HasSyncResources: true,
  });
  assert.equal(getAudioVolumeFile(game, true), 'resource.aud');
  assert.equal(getAudioVolumeFile(game, false), 'resource.sfx');
  for (const blob of game.list(ResourceType.AudioMap)) {
    const map = readAudioMap(blob.data, game.version, blob.number);
    assert.deepEqual(Buffer.from(writeAudioMap(map, game.version)), Buffer.from(blob.data));
  }
  const list = listAudio(game);
  assert.deepEqual(list, [
    { number: 110, base36: { noun: 2, verb: 1, cond: 0, seq: 1 }, volume: 'resource.aud', offset: 0, size: 31057, hasSync: false, syncSize: 0, mapNumber: 110 },
    { number: 1, base36: null, volume: 'resource.sfx', offset: 0, size: 93451, hasSync: false, syncSize: 0, mapNumber: 65535 },
  ]);
  const report = [];
  for (const entry of list) {
    const audio = readAudio(getAudioClip(game, entry), game.version, { syncSize: entry.syncSize });
    const duration = getAudioDuration(audio);
    assert.ok(audio.samples.length > 1000 && duration > 0.5 && duration < 10, `clip ${entry.number}: ${duration}s`);
    report.push(`${entry.base36 ? formatBase36Name(entry.number, entry.base36) : entry.number}: ${audio.frequency}Hz ${audio.bitsPerSample}-bit ${duration.toFixed(2)}s`);
  }
  console.log(`template audio: ${report.join('; ')}`);
  assert.equal(findAudio(game, 1).volume, 'resource.sfx');
  assert.equal(findAudio(game, 110, { noun: 2, verb: 1, cond: 0, seq: 1 }).volume, 'resource.aud');
  assert.equal(findAudio(game, 110), undefined);
  assert.deepEqual(listAudio(loadTemplateGame('sci0')), []);
});

test('rebuilding: unchanged volumes come out identical; add, replace, remove', () => {
  const game = loadTemplateGame('sci11');
  const before = { aud: game.readFile('resource.aud').slice(), sfx: game.readFile('resource.sfx').slice() };
  const maps = game.list(ResourceType.AudioMap).map((b) => [b.number, b.data.slice()]);
  assert.deepEqual(rebuildAudio(game, {}), { maps: [110, 65535], volumes: ['resource.aud', 'resource.sfx'], clips: 2 });
  assert.deepEqual(Buffer.from(game.readFile('resource.aud')), Buffer.from(before.aud));
  assert.deepEqual(Buffer.from(game.readFile('resource.sfx')), Buffer.from(before.sfx));
  for (const [number, bytes] of maps) assert.deepEqual(Buffer.from(game.getData(ResourceType.AudioMap, number)), Buffer.from(bytes));

  const beep = createAudio({ frequency: 11025, bitsPerSample: 8, samples: Uint8Array.from({ length: 3000 }, (_, i) => 128 + Math.round(50 * Math.sin(i / 4))) });
  const speech = { ...beep, sync: { entries: [{ tick: 0, cel: 0 }, { tick: 8, cel: 2 }], rawData: null } };
  const speechClip = writeAudioClip(speech, game.version);
  const tuple = { noun: 9, verb: 4, cond: 0, seq: 1 };

  // Add a sound effect, a speech clip with lip-sync in an existing map, and one in a brand new map.
  putAudioClip(game, { number: 7 }, writeAudioClip(beep, game.version).bytes);
  rebuildAudio(game, { put: [
    { number: 110, base36: tuple, bytes: speechClip.bytes },
    { number: 20, base36: { noun: 1, verb: 1, cond: 1, seq: 36 }, bytes: speechClip.bytes, syncSize: speechClip.syncSize },
  ] });
  game.flush();
  let reloaded = new Game(new Map(game.files));
  assert.equal(reloaded.warnings.length, 0, reloaded.warnings.join('\n'));
  let list = listAudio(reloaded);
  assert.equal(list.length, 5);
  const added = findAudio(reloaded, 110, tuple);
  assert.equal(added.syncSize, speechClip.syncSize);
  assert.equal(added.hasSync, true);
  assert.equal(added.volume, 'resource.aud');
  const decoded = readAudio(getAudioClip(reloaded, added), reloaded.version, { syncSize: added.syncSize });
  assert.deepEqual(decoded.sync.entries, speech.sync.entries);
  assert.deepEqual(decoded.samples, beep.samples);
  assert.equal(findAudio(reloaded, 20, { noun: 1, verb: 1, cond: 1, seq: 36 }).mapNumber, 20);
  assert.deepEqual(readAudio(getAudioClip(reloaded, findAudio(reloaded, 7)), reloaded.version).samples, beep.samples);
  // The original clips are untouched.
  assert.deepEqual(Buffer.from(getAudioClip(reloaded, findAudio(reloaded, 1))), Buffer.from(before.sfx));
  assert.deepEqual(Buffer.from(getAudioClip(reloaded, findAudio(reloaded, 110, { noun: 2, verb: 1, cond: 0, seq: 1 }))), Buffer.from(before.aud));
  // The new map takes the game's base 36 map layout.
  assert.equal(readAudioMap(reloaded.getData(ResourceType.AudioMap, 20), reloaded.version, 20).version, AudioMapVersion.SyncMapLate);

  // Replace (drop the lip-sync data) and remove.
  rebuildAudio(reloaded, {
    put: [{ number: 110, base36: tuple, bytes: writeAudioClip(beep, reloaded.version).bytes }],
    remove: [{ number: 1, base36: null }, { number: 20, base36: { noun: 1, verb: 1, cond: 1, seq: 36 } }],
  });
  removeAudioClip(reloaded, { number: 4242 }); // not there: nothing happens
  reloaded.flush();
  reloaded = new Game(new Map(reloaded.files));
  list = listAudio(reloaded);
  assert.deepEqual(list.map((e) => [e.number, e.base36 ? e.base36.noun : null, e.syncSize]), [[110, 2, 0], [110, 9, 0], [7, null, 0]]);
  assert.equal(findAudio(reloaded, 1), undefined);
  assert.equal(reloaded.readFile('resource.sfx').length, findAudio(reloaded, 7).size);
  assert.throws(() => rebuildAudio(reloaded, { put: [{ number: 3, base36: null, bytes: speechClip.bytes }] }), /lip-sync/);
});

test('extra games: maps round-trip, all clips decode, volumes are fully covered', { skip: listExtraGameFolders().length === 0 }, () => {
  let clips = 0;
  for (const folder of listExtraGameFolders()) {
    const game = new Game(readFolder(folder));
    const traits = detectAudioTraits(game);
    for (const blob of game.list(ResourceType.AudioMap)) {
      const map = readAudioMap(blob.data, game.version, blob.number, { mainMapNumber: traits.AudioMapResourceNumber });
      assert.deepEqual(Buffer.from(writeAudioMap(map, game.version)), Buffer.from(blob.data), `${folder} map ${blob.number}`);
    }
    const covered = new Map();
    for (const entry of listAudio(game)) {
      const audio = readAudio(getAudioClip(game, entry), game.version, { syncSize: entry.syncSize });
      const duration = getAudioDuration(audio);
      assert.ok(audio.samples.length > 0 && duration > 0.005 && duration < 600, `${folder} clip ${entry.number}: ${duration}s`);
      assert.ok(audio.frequency >= 3000 && audio.frequency <= 48000, `${folder} clip ${entry.number}: ${audio.frequency}Hz`);
      covered.set(entry.volume, (covered.get(entry.volume) ?? 0) + entry.size);
      clips++;
    }
    for (const [volume, bytes] of covered) assert.equal(bytes, game.readFile(volume).length, `${folder} ${volume}`);
    if (covered.size) {
      const files = [...covered.keys()].map((v) => game.readFile(v).slice());
      rebuildAudio(game, {});
      [...covered.keys()].forEach((v, i) => assert.deepEqual(Buffer.from(game.readFile(v)), Buffer.from(files[i]), `${folder} ${v} rebuild`));
    }
  }
  console.log(`audio clips checked: ${clips}`);
});
