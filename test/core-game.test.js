// Game: resource sources (packages, message map, patch files), saving, and tolerance of damaged games.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, loadTemplateFiles } from './helpers.js';
import { Game, ResourceSource, ResourceBlob, parsePatchFile, makePatchFile } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import {
  writeMapAndPackages, writeMapEntries, readMapEntries, readPackageHeader, packageFileName,
} from '../src/lib/core/resource-map.js';
import { DecompressionError } from '../src/lib/core/codecs.js';
import {
  ResourceMapFormat, ResourcePackageFormat, MessageMapSource, sciVersion0, sciVersion1_Mid, sciVersion1_1,
} from '../src/lib/core/version.js';

const bytes = (...parts) => Uint8Array.from(parts.flat());
const b64 = (data) => Buffer.from(data).toString('base64');
const snapshot = (game) => game.resources.map((r) => `${r.source}|${r.file}|${r.id}|${b64(r.data)}`).sort();
const reload = (game) => new Game(new Map(game.files));
const asBlob = (r, overrides = {}) => ({ type: r.type, number: r.number, package: r.package, raw: r.raw, decompressedSize: r.decompressedSize, method: r.method, ...overrides });

function buildFiles(version, blobs, extraFiles = {}) {
  const { map, packages } = writeMapAndPackages(blobs, version);
  const files = new Map([['resource.map', map]]);
  for (const [n, pkg] of packages) files.set(packageFileName(n), pkg);
  for (const [name, data] of Object.entries(extraFiles)) files.set(name, data);
  return files;
}

/** The SCI0 template spread over three volumes (views in 1, scripts in 2, the rest in 3). */
function multiVolumeFiles() {
  const template = loadTemplateGame('sci0');
  const volumeOf = (r) => (r.type === ResourceType.View ? 1 : r.type === ResourceType.Script ? 2 : 3);
  const files = buildFiles(sciVersion0, template.resources.map((r) => asBlob(r, { package: volumeOf(r) })));
  files.set('game.ini', template.readFile('game.ini'));
  return { files, template };
}

// ---- loading ---------------------------------------------------------------------------------

test('a folder without a usable resource.map is rejected with a clear message', () => {
  assert.throws(() => new Game(new Map()), /No resource\.map/);
  assert.throws(() => new Game(new Map([['resource.map', new Uint8Array(0)]])), /Unrecognized resource\.map/);
  assert.throws(() => new Game(new Map([['resource.map', new Uint8Array(100).fill(0x41)]])), /only SCI0 to SCI1\.1/);
});

test('an empty game loads', () => {
  const game = new Game(new Map([['resource.map', new Uint8Array(6).fill(0xff)]]));
  assert.deepEqual(game.resources, []);
  assert.deepEqual(game.warnings, []);
  game.put(ResourceType.Text, 1, bytes([72, 105, 0]));
  game.flush();
  assert.deepEqual([...reload(game).getData(ResourceType.Text, 1)], [72, 105, 0]);
  assert.ok(game.hasFile('resource.001'));
});

test('resource blobs describe where they live', () => {
  const sci0 = loadTemplateGame('sci0');
  const view = sci0.list(ResourceType.View)[0];
  assert.ok(view instanceof ResourceBlob);
  assert.deepEqual([view.source, view.file, view.isPatch, view.compression, view.path], [ResourceSource.Map, 'resource.001', false, 'None', null]);
  const sci11 = loadTemplateGame('sci11');
  assert.ok(sci11.resources.some((r) => r.compression === 'DCL' && r.file === 'resource.000'));
  assert.equal(sci11.maxResourceSize, 0xffff);
  assert.equal(sci0.maxResourceSize, 0xffef);
  // Audio maps pass through like any other packaged resource.
  assert.ok(sci11.list(ResourceType.AudioMap).length >= 1);
});

test('multi-volume game with a missing volume: loads with a warning, and saving keeps the map intact', () => {
  const { files, template } = multiVolumeFiles();
  const complete = new Game(new Map(files));
  assert.deepEqual(complete.warnings, []);
  assert.equal(complete.resources.length, template.resources.length);

  files.delete('resource.002');
  const game = new Game(new Map(files));
  assert.equal(game.version.MapFormat, ResourceMapFormat.SCI0);
  const scripts = template.list(ResourceType.Script).length;
  assert.deepEqual(game.warnings, [`Missing resource.002: ${scripts} resources listed in resource.map are unavailable`]);
  assert.equal(game.list(ResourceType.Script).length, 0);
  assert.equal(game.resources.length, template.resources.length - scripts);
  const before = snapshot(game);

  // Change a view (volume 1) and add a text (default volume: 1).
  const view = game.list(ResourceType.View)[0];
  game.put(ResourceType.View, view.number, bytes([...view.data, 0]));
  game.put(ResourceType.Text, 500, bytes([72, 105, 0]));
  const { changed, deleted } = game.takePendingChanges();
  assert.deepEqual(changed.sort(), ['resource.001', 'resource.map']);
  assert.deepEqual(deleted, []);
  assert.equal(game.readFile('resource.003'), files.get('resource.003'), 'untouched volume is the very same bytes');

  // The map still lists the scripts of the missing volume, at their old offsets.
  const original = readMapEntries(files.get('resource.map'), ResourceMapFormat.SCI0).filter((e) => e.package === 2);
  const rewritten = readMapEntries(game.readFile('resource.map'), ResourceMapFormat.SCI0).filter((e) => e.package === 2);
  assert.deepEqual(rewritten, original);

  const reloaded = reload(game);
  assert.deepEqual(reloaded.warnings, game.warnings);
  assert.deepEqual(snapshot(reloaded).filter((s) => !s.includes('|text:500|') && !s.includes(`|view:${view.number}|`)),
    before.filter((s) => !s.includes(`|view:${view.number}|`)));
  // Put the volume back: everything is there again.
  reloaded.writeFile('resource.002', loadMissing());
  const restored = reload(reloaded);
  assert.deepEqual(restored.warnings, []);
  assert.equal(restored.list(ResourceType.Script).length, scripts);
  for (const s of template.list(ResourceType.Script)) assert.deepEqual(restored.getData(ResourceType.Script, s.number), s.data);

  // Adding to the missing volume is refused rather than silently orphaning its resources.
  assert.throws(() => game.put(ResourceType.Text, 501, bytes([0]), { package: 2 }), /resource\.002.*missing/);

  function loadMissing() {
    return multiVolumeFiles().files.get('resource.002');
  }
});

test('corrupt and exotic map entries are reported, not fatal, and survive a save where possible', () => {
  const template = loadTemplateGame('sci0');
  const good = template.resources.slice(0, 6).map((r) => asBlob(r));
  const { map, packages } = writeMapAndPackages(good, sciVersion0);
  const pkg = packages.get(1);
  const entries = readMapEntries(map, ResourceMapFormat.SCI0);
  // An entry pointing past the end of the volume, one with an unknown resource type (but a sane header),
  // and an exact duplicate of a good entry.
  const exotic = { type: 20, number: 5, package: 1, offset: entries[1].offset };
  const all = [...entries, { type: ResourceType.Pic, number: 77, package: 1, offset: pkg.length + 500 }, exotic, { ...entries[0] }];
  const files = new Map([['resource.map', writeMapEntries(all, ResourceMapFormat.SCI0)], ['resource.001', pkg]]);

  const game = new Game(new Map(files));
  assert.equal(game.resources.length, good.length);
  assert.deepEqual(game.warnings, ['Corrupt map entry for pic 77: it points outside resource.001']);
  const before = snapshot(game);

  // Saving a change in another volume leaves resource.001 and all of its entries alone.
  game.put(ResourceType.Text, 300, bytes([65, 0]), { package: 2 });
  game.flush();
  assert.equal(game.readFile('resource.001'), pkg);
  assert.equal(readMapEntries(game.readFile('resource.map'), ResourceMapFormat.SCI0).length, all.length + 1);
  let reloaded = reload(game);
  assert.deepEqual(reloaded.warnings, game.warnings);

  // Rewriting resource.001 itself drops what can't be located (the corrupt entry) and the duplicate,
  // but carries the unknown-type resource along.
  const first = reloaded.resources.find((r) => r.package === 1);
  reloaded.put(first.type, first.number, first.data);
  reloaded.flush();
  const finalEntries = readMapEntries(reloaded.readFile('resource.map'), ResourceMapFormat.SCI0);
  assert.equal(finalEntries.length, good.length + 1 + 1);
  const kept = finalEntries.find((e) => e.type === 20);
  assert.ok(kept);
  const header = readPackageHeader(reloaded.readFile('resource.001'), kept.offset, ResourcePackageFormat.SCI0);
  assert.equal(header.number, entries[1].number);
  reloaded = reload(reloaded);
  assert.deepEqual(reloaded.warnings, []);
  assert.deepEqual(snapshot(reloaded).filter((s) => !s.includes('|text:300|')), before);
});

test('SCI0 maps may list old versions of a resource: the first entry wins', () => {
  // What SCI Studio / SCICompanion produce when a resource is saved again: the new copy is appended to the
  // volume, and its entry goes in front of the old one.
  const older = { type: ResourceType.Text, number: 4, package: 1, raw: bytes([79, 76, 68, 0]), decompressedSize: 4, method: 0 };
  const newer = { ...older, raw: bytes([78, 69, 87, 0]) };
  const other = { type: ResourceType.Text, number: 5, package: 1, raw: bytes([88, 0]), decompressedSize: 2, method: 0 };
  // writeMapAndPackages sorts stably, so `newer` is first in both the volume and the map.
  const files = buildFiles(sciVersion0, [newer, older, other]);
  assert.equal(readMapEntries(files.get('resource.map'), ResourceMapFormat.SCI0).length, 3);
  const game = new Game(files);
  assert.deepEqual(game.warnings, []);
  assert.equal(game.copies(ResourceType.Text, 4).length, 1);
  assert.deepEqual([...game.getData(ResourceType.Text, 4)], [78, 69, 87, 0]);
  // Rewriting the volume purges the stale copy.
  game.put(ResourceType.Text, 5, bytes([89, 0]));
  game.flush();
  assert.equal(readMapEntries(game.readFile('resource.map'), ResourceMapFormat.SCI0).length, 2);
  const reloaded = reload(game);
  assert.deepEqual([...reloaded.getData(ResourceType.Text, 4)], [78, 69, 87, 0]);
  assert.deepEqual([...reloaded.getData(ResourceType.Text, 5)], [89, 0]);
});

test('a resource that fails to decompress throws when read, not when the game is loaded', () => {
  const bad = { type: ResourceType.Text, number: 1, package: 1, raw: bytes([1, 2, 3, 4, 5, 6, 7, 8]), decompressedSize: 400, method: 1 };
  const unknown = { type: ResourceType.Text, number: 2, package: 1, raw: bytes([1, 2, 3]), decompressedSize: 9, method: 9 };
  const fine = { type: ResourceType.Text, number: 3, package: 1, raw: bytes([72, 105, 0]), decompressedSize: 3, method: 0 };
  const game = new Game(buildFiles(sciVersion0, [bad, unknown, fine]));
  assert.equal(game.resources.length, 3);
  const blob = game.get(ResourceType.Text, 1);
  assert.throws(() => blob.data, DecompressionError);
  assert.ok(blob.error instanceof DecompressionError);
  assert.throws(() => game.getData(ResourceType.Text, 2), /Unsupported compression method 9/);
  // Saving something else keeps the undecodable resources exactly as they were.
  game.put(ResourceType.Text, 3, bytes([66, 121, 101, 0]));
  game.flush();
  const reloaded = reload(game);
  assert.deepEqual(reloaded.get(ResourceType.Text, 1).raw, bad.raw);
  assert.deepEqual([reloaded.get(ResourceType.Text, 1).method, reloaded.get(ResourceType.Text, 1).decompressedSize], [1, 400]);
  assert.deepEqual(reloaded.get(ResourceType.Text, 2).raw, unknown.raw);
});

// ---- saving ----------------------------------------------------------------------------------

test('flush only rewrites the volumes that changed', () => {
  const { files } = multiVolumeFiles();
  const game = new Game(new Map(files));
  const before = snapshot(game);
  assert.equal(game.flush(), false);
  const script = game.list(ResourceType.Script)[0];
  game.put(ResourceType.Script, script.number, script.data);
  assert.ok(game.hasPendingChanges);
  assert.equal(game.flush(), true);
  assert.equal(game.flush(), false);
  assert.deepEqual([...game.changedFiles].sort(), ['resource.002', 'resource.map']);
  assert.equal(game.readFile('resource.001'), files.get('resource.001'));
  assert.equal(game.readFile('resource.003'), files.get('resource.003'));
  assert.deepEqual(snapshot(reload(game)), before);
  // New resources go to the default volume unless told otherwise; an emptied volume file is removed.
  game.put(ResourceType.Text, 700, bytes([0]), { package: 9 });
  game.flush();
  assert.equal(reload(game).get(ResourceType.Text, 700).file, 'resource.009');
  game.remove(ResourceType.Text, 700);
  game.takePendingChanges();
  game.flush();
  assert.equal(game.hasFile('resource.009'), false);
  assert.deepEqual(snapshot(reload(game)), before);
});

test('put validates its input and oversized resources are refused before anything is written', () => {
  const game = loadTemplateGame('sci0');
  assert.throws(() => game.put(99, 1, new Uint8Array(1)), /Invalid resource type/);
  assert.throws(() => game.put(ResourceType.View, 1000, new Uint8Array(1)), /between 0 and 999/);
  assert.throws(() => game.put(ResourceType.View, 1.5, new Uint8Array(1)), /between 0 and 999/);
  assert.throws(() => game.put(ResourceType.Pic, 5, new Uint8Array(0xfff0)), /over the 65519 byte limit/);
  assert.equal(game.hasPendingChanges, false);
  // As a patch file there is no such limit.
  game.put(ResourceType.Pic, 5, new Uint8Array(0x12000), { source: ResourceSource.Patch });
  assert.equal(game.readFile('pic.005').length, 0x12000 + 2);
});

test('SCI1 map: several volumes, entries stay sorted', () => {
  const blobs = [];
  for (let n = 0; n < 6; n++) blobs.push({ type: ResourceType.Text, number: n * 3, package: n % 2, raw: bytes([65 + n, 0]), decompressedSize: 2, method: 0 });
  blobs.push({ type: ResourceType.Vocab, number: 999, package: 1, raw: bytes([1, 2, 3]), decompressedSize: 3, method: 0 });
  const game = new Game(buildFiles(sciVersion1_Mid, blobs));
  assert.deepEqual(game.warnings, []);
  assert.equal(game.version.MapFormat, ResourceMapFormat.SCI1);
  assert.equal(game.version.PackageFormat, ResourcePackageFormat.SCI1);
  const volume1 = game.readFile('resource.001');
  game.put(ResourceType.Text, 4, bytes([33, 0])); // new, between existing numbers; default volume 0
  game.put(ResourceType.Text, 6, bytes([34, 0])); // existing (volume 0)
  game.flush();
  assert.equal(game.readFile('resource.001'), volume1);
  const entries = readMapEntries(game.readFile('resource.map'), ResourceMapFormat.SCI1).filter((e) => e.type === ResourceType.Text);
  assert.deepEqual(entries.map((e) => e.number), [0, 3, 4, 6, 9, 12, 15]);
  const reloaded = reload(game);
  assert.deepEqual(reloaded.warnings, []);
  assert.deepEqual([...reloaded.getData(ResourceType.Text, 4)], [33, 0]);
  assert.deepEqual([...reloaded.getData(ResourceType.Text, 6)], [34, 0]);
  assert.deepEqual([...reloaded.getData(ResourceType.Text, 9)], [68, 0]);
});

test('SCI1.1: resources stay word aligned and the map keeps its stamp', () => {
  const game = loadTemplateGame('sci11');
  const mapBefore = game.readFile('resource.map');
  const before = snapshot(game);
  game.put(ResourceType.Text, 950, bytes([1, 2, 0])); // odd size
  game.put(ResourceType.Text, 951, bytes([1, 0]), { package: 3 }); // the SCI1.1 map has no package field
  game.flush();
  const map = game.readFile('resource.map');
  const entries = readMapEntries(map, ResourceMapFormat.SCI11);
  assert.ok(entries.every((e) => e.offset % 2 === 0));
  assert.equal(entries.length, readMapEntries(mapBefore, ResourceMapFormat.SCI11).length + 2);
  const firstEntryAt = (m) => m[1] | (m[2] << 8);
  const tableLength = (m) => { let p = 0; while (m[p] !== 0xff) p += 3; return p + 3; };
  assert.deepEqual(map.subarray(tableLength(map), firstEntryAt(map)), mapBefore.subarray(tableLength(mapBefore), firstEntryAt(mapBefore)));
  const reloaded = reload(game);
  assert.equal(reloaded.get(ResourceType.Text, 951).file, 'resource.000');
  assert.deepEqual(snapshot(reloaded).filter((s) => !/\|text:95[01]\|/.test(s)), before);
  // The audio volumes were not touched.
  assert.ok(!game.changedFiles.has('resource.aud') && !game.changedFiles.has('resource.sfx'));
});

// ---- patch files -----------------------------------------------------------------------------

test('patch files override packaged resources and are saved in place', () => {
  const files = loadTemplateFiles('sci0');
  const original = new Game(new Map(files));
  const view = original.list(ResourceType.View)[0];
  const patched = bytes([...view.data].reverse());
  // A Sierra-style patch with a 3 byte gap after the header.
  files.set(`VIEW.${String(view.number).padStart(3, '0')}`, bytes([0x80, 3, 0xaa, 0xbb, 0xcc], [...patched]));
  files.set('sound.txt', bytes([1, 2, 3])); // not a patch file name
  files.set('text.900', bytes([0x83])); // named like one, but too short
  files.set('src/view.001', bytes([0x80, 0, 1])); // not in the game folder itself

  const game = new Game(new Map(files));
  assert.deepEqual(game.warnings, ['text.900 is named like a patch file but doesn\'t have a valid resource header; ignored']);
  const copies = game.copies(ResourceType.View, view.number);
  assert.deepEqual(copies.map((c) => c.source).sort(), [ResourceSource.Map, ResourceSource.Patch]);
  const effective = game.get(ResourceType.View, view.number);
  assert.deepEqual([effective.source, effective.isPatch, effective.file, effective.compression], [ResourceSource.Patch, true, `VIEW.${String(view.number).padStart(3, '0')}`, 'None']);
  assert.deepEqual(effective.data, patched);
  assert.equal(game.list(ResourceType.View).find((r) => r.number === view.number), effective);
  assert.equal(game.list(ResourceType.View).length, original.list(ResourceType.View).length);
  assert.equal(game.has(ResourceType.View, 1), original.has(ResourceType.View, 1));

  // Saving updates every copy; the patch file keeps its own header.
  const updated = bytes([9, 9, 9, 9]);
  game.put(ResourceType.View, view.number, updated);
  assert.deepEqual([...game.readFile(effective.path)], [0x80, 3, 0xaa, 0xbb, 0xcc, 9, 9, 9, 9]);
  game.flush();
  const reloaded = reload(game);
  for (const copy of reloaded.copies(ResourceType.View, view.number)) assert.deepEqual(copy.data, updated);
  // Removing deletes the patch file as well as the packaged copy.
  reloaded.remove(ResourceType.View, view.number);
  const { deleted } = reloaded.takePendingChanges();
  assert.deepEqual(deleted, [effective.path]);
  assert.equal(reload(reloaded).has(ResourceType.View, view.number), false);
});

test('the patch header, not the file name, decides the resource type', () => {
  const files = loadTemplateFiles('sci0');
  files.set('pic.123', bytes([0x83, 0, 72, 105, 0])); // header says "text"
  const game = new Game(files);
  assert.equal(game.warnings.length, 1);
  assert.match(game.warnings[0], /pic\.123 is named like a pic patch but its header says text/);
  assert.deepEqual([...game.getData(ResourceType.Text, 123)], [72, 105, 0]);
  assert.equal(game.has(ResourceType.Pic, 123), false);
});

test('SaveToPatchFiles: new resources become patch files, named for the game version', () => {
  const sci0 = loadTemplateGame('sci0');
  assert.equal(sci0.savesToPatchFiles, false);
  sci0.savesToPatchFiles = true;
  assert.match(sci0.readTextFile('game.ini'), /SaveToPatchFiles=true/);
  const blob = sci0.put(ResourceType.Sound, 42, bytes([1, 2, 3]));
  assert.deepEqual([blob.source, blob.path], [ResourceSource.Patch, 'sound.042']);
  assert.deepEqual([...sci0.readFile('sound.042')], [0x84, 0, 1, 2, 3]);
  assert.equal(sci0.flush(), false, 'nothing packaged changed');
  assert.deepEqual([...reload(sci0).getData(ResourceType.Sound, 42)], [1, 2, 3]);
  assert.equal(reload(sci0).savesToPatchFiles, true);
  // An explicit source wins over the setting.
  assert.equal(sci0.put(ResourceType.Sound, 43, bytes([1]), { source: 'package' }).source, ResourceSource.Map);

  const sci11 = loadTemplateGame('sci11');
  const view = sci11.list(ResourceType.View)[0];
  const patch = sci11.put(ResourceType.View, 777, view.data, { source: ResourceSource.Patch });
  assert.equal(patch.path, '777.v56');
  const file = sci11.readFile('777.v56');
  assert.deepEqual([file[0], file[1], file.length], [0x80, 0x80, view.data.length + 26]);
  assert.deepEqual(reload(sci11).getData(ResourceType.View, 777), view.data);
  // makePatchFile / parsePatchFile are the same helpers.
  assert.deepEqual(makePatchFile(ResourceType.View, view.data, sci11.version), file);
  assert.deepEqual(parsePatchFile(file, ResourceType.View).payload, view.data);
});

// ---- message.map / altres.map ------------------------------------------------------------------

/** The SCI1.1 template with its messages moved out into a second map + volume pair. */
function withMessageMap(mapName, volumeName) {
  const template = loadTemplateGame('sci11');
  const messages = template.list(ResourceType.Message);
  assert.ok(messages.length > 2);
  const moved = messages.slice(1); // leave one message in resource.map
  const movedNumbers = new Set(moved.map((m) => m.number));
  const files = buildFiles(sciVersion1_1, template.resources
    .filter((r) => !(r.type === ResourceType.Message && movedNumbers.has(r.number)))
    .map((r) => asBlob(r)));
  const { map, packages } = writeMapAndPackages([
    ...moved.map((r) => asBlob(r)),
    { type: ResourceType.Text, number: 1, package: 0, raw: bytes([1, 2, 3, 0]), decompressedSize: 4, method: 0 }, // not a message
  ], sciVersion1_1);
  files.set(mapName, map);
  files.set(volumeName, packages.get(0));
  for (const name of ['game.ini', 'resource.aud', 'resource.sfx']) files.set(name, template.readFile(name));
  return { files, template, moved, kept: messages[0] };
}

for (const [mapName, volumeName, source, mapSource] of [
  ['message.map', 'resource.msg', ResourceSource.MessageMap, MessageMapSource.MessageMap],
  ['altres.map', 'altres.000', ResourceSource.AltMap, MessageMapSource.AltResMap],
]) {
  test(`messages in ${mapName} / ${volumeName}`, () => {
    const { files, template, moved, kept } = withMessageMap(mapName, volumeName);
    const game0 = new Game(new Map(files));
    assert.equal(game0.version.MessageMapSource, mapSource);
    assert.equal(game0.messageSource, source);
    assert.deepEqual(game0.warnings, []);
    assert.equal(game0.list(ResourceType.Message).length, template.list(ResourceType.Message).length);
    for (const m of moved) {
      const blob = game0.get(ResourceType.Message, m.number);
      assert.deepEqual([blob.source, blob.file], [source, volumeName]);
      assert.deepEqual(blob.data, m.data);
    }
    assert.equal(game0.get(ResourceType.Message, kept.number).source, ResourceSource.Map);
    // Only messages are taken from the message map.
    assert.equal(game0.copies(ResourceType.Text, 1).filter((c) => c.source === source).length, 0);

    const before = snapshot(game0);
    const mainVolume = game0.readFile('resource.000');
    const mainMap = game0.readFile('resource.map');

    // Editing a message writes it back to the message volume, and nowhere else.
    const target = moved[0];
    const edited = bytes([...target.data, 0, 0]);
    game0.put(ResourceType.Message, target.number, edited);
    // A new message goes to the message map too; a new text goes to resource.map.
    const freeMessage = game0.nextFreeNumber(ResourceType.Message, 800);
    assert.equal(game0.put(ResourceType.Message, freeMessage, bytes([4, 5, 6])).source, source);
    const { changed } = game0.takePendingChanges();
    assert.deepEqual(changed.sort(), [mapName, volumeName].sort());
    assert.equal(game0.readFile('resource.000'), mainVolume);
    assert.equal(game0.readFile('resource.map'), mainMap);

    const reloaded = reload(game0);
    assert.deepEqual(reloaded.warnings, []);
    assert.deepEqual(reloaded.getData(ResourceType.Message, target.number), edited);
    assert.deepEqual([...reloaded.getData(ResourceType.Message, freeMessage)], [4, 5, 6]);
    assert.equal(reloaded.get(ResourceType.Message, freeMessage).file, volumeName);
    const skip = (s) => !s.includes(`|message:${target.number}|`) && !s.includes(`|message:${freeMessage}|`);
    assert.deepEqual(snapshot(reloaded).filter(skip), before.filter(skip));
    // The non-message entry of the message map is still there.
    assert.equal(readMapEntries(reloaded.readFile(mapName), ResourceMapFormat.SCI11).filter((e) => e.type === ResourceType.Text).length, 1);

    // A message stored in both maps: the message map's copy is the effective one, and put updates both.
    const both = withMessageMap(mapName, volumeName).files;
    both.set('resource.map', files.get('resource.map'));
    both.set('resource.000', files.get('resource.000'));
    const stale = { type: ResourceType.Message, number: kept.number, package: 0, raw: bytes([8, 8]), decompressedSize: 2, method: 0 };
    const second = writeMapAndPackages([...moved.map((r) => asBlob(r)), stale], sciVersion1_1);
    both.set(mapName, second.map);
    both.set(volumeName, second.packages.get(0));
    const dup = new Game(both);
    assert.equal(dup.copies(ResourceType.Message, kept.number).length, 2);
    assert.equal(dup.get(ResourceType.Message, kept.number).source, source);
    assert.deepEqual([...dup.getData(ResourceType.Message, kept.number)], [8, 8]);
    assert.equal(dup.list(ResourceType.Message).find((m) => m.number === kept.number).source, source);
    dup.put(ResourceType.Message, kept.number, bytes([7]));
    dup.flush();
    for (const copy of reload(dup).copies(ResourceType.Message, kept.number)) assert.deepEqual([...copy.data], [7]);
  });
}

test('SCI1.1 template: every source round-trips through remove + flush', () => {
  const game = loadTemplateGame('sci11');
  const total = game.resources.length;
  const victim = game.list(ResourceType.Font)[0];
  assert.ok(game.remove(ResourceType.Font, victim.number));
  assert.equal(game.remove(ResourceType.Font, victim.number), false);
  game.flush();
  const reloaded = reload(game);
  assert.deepEqual(reloaded.warnings, []);
  assert.equal(reloaded.resources.length, total - 1);
  assert.equal(reloaded.has(ResourceType.Font, victim.number), false);
  assert.deepEqual(reloaded.version, game.version);
});

test('rebuild compacts the volumes; consolidate gathers everything in the default volume', () => {
  // A volume with an unreferenced lump in the middle, a superseded resource and a corrupt map entry.
  const older = { type: ResourceType.Text, number: 4, package: 1, raw: bytes([79, 76, 68, 0]), decompressedSize: 4, method: 0 };
  const newer = { ...older, raw: bytes([78, 69, 87, 0]) };
  const other = { type: ResourceType.Text, number: 5, package: 2, raw: bytes([88, 0]), decompressedSize: 2, method: 0 };
  const copy = { ...other, package: 1 }; // the same resource on two "disks"
  const files = buildFiles(sciVersion0, [newer, older, other, copy]);
  const entries = readMapEntries(files.get('resource.map'), ResourceMapFormat.SCI0);
  files.set('resource.map', writeMapEntries([...entries, { type: ResourceType.Pic, number: 9, package: 1, offset: 5000 }], ResourceMapFormat.SCI0));
  const game = new Game(new Map(files));
  assert.equal(game.warnings.length, 1);
  assert.equal(game.resources.length, 3);
  const before = snapshot(game);

  assert.equal(game.rebuild(), true);
  assert.equal(readMapEntries(game.readFile('resource.map'), ResourceMapFormat.SCI0).length, 3);
  assert.ok(game.readFile('resource.001').length < files.get('resource.001').length);
  let reloaded = reload(game);
  assert.deepEqual(reloaded.warnings, []);
  assert.deepEqual(snapshot(reloaded), before);

  assert.equal(reloaded.rebuild({ consolidate: true }), true);
  assert.equal(reloaded.hasFile('resource.002'), false);
  reloaded = reload(reloaded);
  assert.deepEqual(reloaded.warnings, []);
  assert.deepEqual(reloaded.resources.map((r) => `${r.id}@${r.package}`).sort(), ['text:4@1', 'text:5@1']);
  assert.deepEqual([...reloaded.getData(ResourceType.Text, 4)], [78, 69, 87, 0]);
  assert.deepEqual([...reloaded.getData(ResourceType.Text, 5)], [88, 0]);

  // On the template games a rebuild changes nothing a player could notice.
  for (const which of ['sci0', 'sci11']) {
    const template = loadTemplateGame(which);
    const snap = snapshot(template);
    template.rebuild({ consolidate: true });
    const again = reload(template);
    assert.deepEqual(again.warnings, []);
    assert.deepEqual(snapshot(again), snap);
    assert.deepEqual(again.version, template.version);
  }
});
