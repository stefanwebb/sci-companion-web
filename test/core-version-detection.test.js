import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, loadTemplateFiles } from './helpers.js';
import { detectVersion, detectVersionDetailed, determineAudioMapVersion } from '../src/lib/core/version-detection.js';
import { writeMapAndPackages, writeMapEntries, packageFileName } from '../src/lib/core/resource-map.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { IniFile } from '../src/lib/core/ini.js';
import {
  ResourceMapFormat, ResourcePackageFormat, CompressionFormat, ViewFormat, PicFormat, SoundFormat, KernelSet,
  AudioVolumeName, AudioMapVersion, MessageMapSource,
  sciVersion0, sciVersion1_Early, sciVersion1_Mid, sciVersion1_1, cloneVersion, versionsEqual,
} from '../src/lib/core/version.js';

// ---- builders for synthetic games --------------------------------------------------------------

const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const bytes = (...parts) => Uint8Array.from(parts.flat());
const res = (type, number, data, extra = {}) => ({ type, number, package: 0, raw: data, decompressedSize: data.length, method: 0, ...extra });

/** Packs blobs into resource.map + resource.NNN files laid out for `version`. */
function buildGame(version, blobs, extraFiles = {}) {
  const { map, packages } = writeMapAndPackages(blobs, version);
  const files = new Map([['resource.map', map]]);
  for (const [n, pkg] of packages) files.set(packageFileName(n), pkg);
  for (const [name, data] of Object.entries(extraFiles)) files.set(name, data);
  return files;
}

/** An SCI0-format script: a chain of (type, size, data) sections ending with a zero word. */
function script(sections, { localCount } = {}) {
  const out = localCount === undefined ? [] : [...le16(localCount)];
  for (const [type, data] of sections) out.push(...le16(type), ...le16(data.length + 4), ...data);
  out.push(0, 0);
  return Uint8Array.from(out);
}

const exportsSection = (offsets, wide = false) => [7, [...le16(offsets.length), ...offsets.flatMap((o) => (wide ? [...le16(o), 0, 0] : le16(o)))]];

/**
 * A script with one class (species 0) that has a single method, whose code is `code`.
 * Layout: [class section][code section][string section].
 */
function classScript(name, methodSelector, code) {
  const numVars = 4;
  const classBody = 2 + 2 + 2 + 2 + numVars * 2 + numVars * 2 + 2 + 2 + 2 + 2;
  const codeAt = 4 + classBody + 4;
  const nameAt = codeAt + code.length + 4;
  const klass = [
    ...le16(0x1234), ...le16(0), ...le16(0), ...le16(numVars),
    ...le16(0), ...le16(0xffff), ...le16(0x8000), ...le16(nameAt), // species, superclass, -info-, name
    ...le16(0), ...le16(1), ...le16(2), ...le16(3), // property selectors
    ...le16(1), ...le16(methodSelector), ...le16(0), ...le16(codeAt),
  ];
  assert.equal(klass.length, classBody);
  return script([[6, klass], [2, [...code]], [5, [...name].map((c) => c.charCodeAt(0)).concat(0)]]);
}

/** vocab 997: u16 highest index, offsets, then length-prefixed names. */
function selectorVocab(names) {
  const table = 2 + names.length * 2;
  const out = [...le16(names.length - 1)];
  const strings = [];
  for (const name of names) {
    out.push(...le16(table + strings.length));
    strings.push(...le16(name.length), ...[...name].map((c) => c.charCodeAt(0)));
  }
  return Uint8Array.from([...out, ...strings]);
}

/** vocab 996: species -> script number. */
const classTable = (scripts) => Uint8Array.from(scripts.flatMap((s) => [0, 0, ...le16(s)]));

const egaView = bytes(le16(1), le16(0), [0, 0, 0, 0], le16(10), le16(1), le16(0), le16(16), le16(1), le16(1), [0, 0, 0], [0x10]);

// ---- the template games ------------------------------------------------------------------------

test('SCI0 template game is detected as the stock SCI0 version', () => {
  const game = loadTemplateGame('sci0');
  assert.ok(versionsEqual(game.version, sciVersion0), JSON.stringify(game.version));
  assert.equal(game.versionLabel, 'SCI0 EGA');
});

test('SCI1.1 template game', () => {
  const game = loadTemplateGame('sci11');
  // The stock SCI1.1 description, except for what this particular game's files say.
  assert.deepEqual(game.version, {
    ...sciVersion1_1,
    GrayScaleCursors: true,
    AudioVolumeName: AudioVolumeName.Both, // it ships resource.aud and resource.sfx
    HasSyncResources: true,
    Base36AudioMapVersion: AudioMapVersion.SyncMapLate,
  });
  assert.equal(game.versionLabel, 'SCI1.1 VGA');
});

test('detectVersion accepts a Map, an accessor object, or a lookup function', () => {
  const files = loadTemplateFiles('sci0');
  const expected = detectVersion(files);
  assert.deepEqual(detectVersion({ get: (n) => files.get(n), names: () => [...files.keys()] }), expected);
  assert.deepEqual(detectVersion((n) => files.get(n)), expected);
  // Case-insensitive file names when given a Map.
  const upper = new Map([...files].map(([k, v]) => [k.toUpperCase(), v]));
  assert.deepEqual(detectVersion(upper), expected);
  const { version, notes } = detectVersionDetailed(files);
  assert.deepEqual(version, expected);
  assert.deepEqual(notes, []);
});

test('not an SCI0 - SCI1.1 game', () => {
  assert.throws(() => detectVersion(new Map()), /No resource\.map/);
  assert.throws(() => detectVersion(new Map([['resource.map', new Uint8Array([1, 2, 3, 0x80, 5, 6, 7])]])), /SCI2|Unrecognized/);
  assert.throws(() => detectVersion(new Map([['resource.map', new Uint8Array([0x85, 2, 3, 4, 5, 6, 7])]])), /Unrecognized/);
  assert.throws(() => detectVersion(new Map([['resource.map', new Uint8Array([0x00, 0x06, 0x00, 0xff, 0x0c, 0x00, 1, 0, 0, 0, 0, 0])]])), /SCI2/);
});

test('game.ini can override UsesPolygons', () => {
  const files = loadTemplateFiles('sci0');
  assert.equal(detectVersion(files).UsesPolygons, false);
  assert.equal(detectVersion(files, { ini: new IniFile('[Version]\r\nUsesPolygons=true\r\n') }).UsesPolygons, true);
  const sci11 = loadTemplateFiles('sci11');
  assert.equal(detectVersion(sci11, { ini: new IniFile('[Version]\r\nUsesPolygons=false\r\n') }).UsesPolygons, false);
});

// ---- map / package formats ---------------------------------------------------------------------

test('SCI0 map with the SCI1 bit layout', () => {
  // Volume 1 in the 28-bit layout reads as volume 4 in the 26-bit one, and resource.004 doesn't exist.
  const version = { ...sciVersion0, MapFormat: ResourceMapFormat.SCI0_LayoutSCI1 };
  const files = buildGame(version, [res(ResourceType.View, 0, egaView, { package: 1 }), res(ResourceType.Text, 1, bytes([72, 105, 0]), { package: 1 })]);
  const detected = detectVersion(files);
  assert.equal(detected.MapFormat, ResourceMapFormat.SCI0_LayoutSCI1);
  assert.equal(detected.PackageFormat, ResourcePackageFormat.SCI0);
  assert.equal(detected.DefaultVolumeFile, 1);
});

test('a multi-volume SCI0 game with a missing volume is still SCI0', () => {
  const blobs = [res(ResourceType.View, 0, egaView, { package: 1 }), res(ResourceType.Text, 1, bytes([72, 105, 0]), { package: 2 }), res(ResourceType.Text, 2, bytes([0]), { package: 5 })];
  const files = buildGame(sciVersion0, blobs);
  files.delete('resource.002');
  let detected = detectVersion(files);
  assert.equal(detected.MapFormat, ResourceMapFormat.SCI0);
  assert.equal(detected.PackageFormat, ResourcePackageFormat.SCI0);
  // Even when the first volume is the missing one...
  const files2 = buildGame(sciVersion0, blobs);
  files2.delete('resource.001');
  detected = detectVersion(files2);
  assert.equal(detected.MapFormat, ResourceMapFormat.SCI0);
});

test('when the usual format heuristics are fooled, the map entries decide', () => {
  // Junk at the start of the first volume breaks the "chain of headers" walk the original relies on.
  const junk = new Uint8Array(64).fill(0xaa);
  const data = bytes([72, 105, 0]);
  const pkg = bytes([...junk], le16((ResourceType.Text << 11) | 1), le16(data.length + 4), le16(data.length), le16(0), [...data]);
  const files = new Map([
    ['resource.map', writeMapEntries([{ type: ResourceType.Text, number: 1, package: 1, offset: junk.length }], ResourceMapFormat.SCI0)],
    ['resource.001', pkg],
  ]);
  const { version, notes } = detectVersionDetailed(files);
  assert.equal(version.MapFormat, ResourceMapFormat.SCI0);
  assert.equal(version.PackageFormat, ResourcePackageFormat.SCI0);
  assert.equal(notes.length, 1);
});

for (const [name, version, expectedPackage] of [
  ['SCI1 map + SCI1 packages', sciVersion1_Mid, ResourcePackageFormat.SCI1],
  ['SCI1 map + SCI1.1 packages', { ...sciVersion1_Mid, PackageFormat: ResourcePackageFormat.SCI11 }, ResourcePackageFormat.SCI11],
  ['SCI1.1 map', sciVersion1_1, ResourcePackageFormat.SCI11],
]) {
  test(`format detection: ${name}`, () => {
    const files = buildGame(version, [
      res(ResourceType.Text, 1, bytes([72, 105, 0])),
      res(ResourceType.Text, 2, bytes([72, 0])),
      res(ResourceType.Vocab, 5, bytes([1, 2, 3, 4, 5])),
    ]);
    const detected = detectVersion(files);
    assert.equal(detected.MapFormat, version.MapFormat);
    assert.equal(detected.PackageFormat, expectedPackage);
    assert.equal(detected.DefaultVolumeFile, 0);
    assert.equal(detected.Kernels, KernelSet.SCI0SCI1); // no vocab 999
    assert.equal(detected.MainVocabResource, 900);
    assert.equal(detected.HasSaidVocab, false);
  });
}

// ---- traits read from resources ----------------------------------------------------------------

test('compression format: a view with method >= 2, or trial decompression', () => {
  // An LZW1 stream for "ABABABA": the 9-bit codes A, B, 0x102, 0x104, 0x101 (end) packed MSB first.
  const bits = [0x41, 0x42, 0x102, 0x104, 0x101].map((c) => c.toString(2).padStart(9, '0')).join('').padEnd(48, '0');
  const lzw1 = Uint8Array.from(bits.match(/.{8}/g), (b) => parseInt(b, 2));
  const text = res(ResourceType.Text, 1, lzw1, { method: 2, decompressedSize: 7 });
  // The first views are stored, so the original's check sees nothing: the method 2 text settles it.
  let files = buildGame(sciVersion0, [res(ResourceType.View, 0, egaView, { package: 1 }), { ...text, package: 1 }]);
  let { version, notes } = detectVersionDetailed(files);
  assert.equal(version.CompressionFormat, CompressionFormat.SCI1);
  assert.equal(notes.length, 1);
  // A view with method 3 is the regular way to tell (no note).
  files = buildGame(sciVersion0, [res(ResourceType.View, 0, new Uint8Array(40), { package: 1, method: 3, decompressedSize: 80 })]);
  ({ version, notes } = detectVersionDetailed(files));
  assert.equal(version.CompressionFormat, CompressionFormat.SCI1);
  assert.deepEqual(notes, []);
});

test('palette + views decide EGA vs VGA; pic header decides VGA1 vs VGA1.1', () => {
  const vgaView = bytes([1, 0x80], le16(0), le16(0), le16(0), le16(10), le16(1), le16(0), le16(16), le16(1), le16(1), [0, 0, 0, 0], [0xc1]);
  const palette = new Uint8Array(1284);
  const vga1Pic = bytes([0xfe, 0x02, 0, 0, 0xff]);
  const vga11Pic = bytes(le16(0x26), new Array(0x30).fill(0));
  const make = (view, pic, withPalette) => buildGame(sciVersion1_Early, [
    res(ResourceType.View, 0, view, { package: 1 }),
    res(ResourceType.Pic, 1, pic, { package: 1 }),
    ...(withPalette ? [res(ResourceType.Palette, 999, palette, { package: 1 })] : []),
  ]);

  let v = detectVersion(make(vgaView, vga1Pic, true));
  assert.deepEqual([v.HasPalette, v.ViewFormat, v.PicFormat, v.SoundFormat, v.GrayScaleCursors, v.FontExtendedChars, v.UsesPolygons, v.sci11Palettes],
    [true, ViewFormat.VGA1, PicFormat.VGA1, SoundFormat.SCI1, true, true, true, false]);

  v = detectVersion(make(vgaView, vga11Pic, true));
  assert.equal(v.PicFormat, PicFormat.VGA1_1);

  // A palette left over in an EGA game (the view's second byte isn't 0x80).
  v = detectVersion(make(egaView, bytes([0xff]), true));
  assert.deepEqual([v.HasPalette, v.ViewFormat, v.PicFormat, v.SoundFormat, v.UsesPolygons], [true, ViewFormat.EGA, PicFormat.EGA, SoundFormat.SCI0, false]);

  // VGA-looking views without any palette resource stay EGA, as in the original.
  v = detectVersion(make(vgaView, vga1Pic, false));
  assert.equal(v.ViewFormat, ViewFormat.EGA);
});

test('VGA1.1 views need five views in a row with the big headers', () => {
  const vga11View = () => { const d = new Uint8Array(64); d[0] = 16; d[12] = 16; d[13] = 36; return d; };
  const blobs = (n) => [
    ...Array.from({ length: n }, (_, i) => res(ResourceType.View, i, vga11View())),
    res(ResourceType.Palette, 999, new Uint8Array(1284)),
    res(ResourceType.Heap, 0, new Uint8Array(8)),
  ];
  assert.equal(detectVersion(buildGame(sciVersion1_1, blobs(5))).ViewFormat, ViewFormat.VGA1_1);
  assert.equal(detectVersion(buildGame(sciVersion1_1, blobs(5))).sci11Palettes, true);
  assert.equal(detectVersion(buildGame(sciVersion1_1, blobs(4))).ViewFormat, ViewFormat.VGA1);
});

test('old SCI0 script header', () => {
  const sections = [exportsSection([0x20]), [2, [0x48]]];
  const modern = buildGame(sciVersion0, [res(ResourceType.Script, 0, script(sections), { package: 1 })]);
  assert.equal(detectVersion(modern).HasOldSCI0ScriptHeader, false);
  const early = buildGame(sciVersion0, [res(ResourceType.Script, 0, script(sections, { localCount: 3 }), { package: 1 })]);
  assert.equal(detectVersion(early).HasOldSCI0ScriptHeader, true);
  // A patch file for script 0 takes precedence over the packaged one.
  early.set('script.000', bytes([0x82, 0], [...script(sections)]));
  assert.equal(detectVersion(early).HasOldSCI0ScriptHeader, false);
});

test('export table width', () => {
  const code = [2, [0x48]];
  const game = (version, wide) => buildGame(version, [res(ResourceType.Script, 0, script([exportsSection([0x10, 0x20], wide), code]), { package: version.MapFormat === ResourceMapFormat.SCI1 ? 0 : 1 })]);
  assert.equal(detectVersion(game(sciVersion1_Mid, true)).IsExportWide, true);
  assert.equal(detectVersion(game(sciVersion1_Mid, false)).IsExportWide, false);
  // Plain SCI0 games never have wide exports, whatever their script 0 looks like.
  assert.equal(detectVersion(game(sciVersion0, true)).IsExportWide, false);
  // Games with heap resources neither.
  const withHeap = game(sciVersion1_Mid, true);
  const files = buildGame(sciVersion1_Mid, [res(ResourceType.Script, 0, script([exportsSection([0x10, 0x20], true), code])), res(ResourceType.Heap, 0, new Uint8Array(8))]);
  assert.equal(detectVersion(files).SeparateHeapResources, true);
  assert.equal(detectVersion(files).IsExportWide, false);
  assert.equal(detectVersion(withHeap).SeparateHeapResources, false);
});

test('lofsa: absolute or relative, from the code', () => {
  // lofsa (word operand) followed by ret. The method starts at offset 40 of a 56 byte script.
  const game = (operand) => buildGame(sciVersion1_Mid, [res(ResourceType.Script, 5, classScript('Thing', 9, [0x72, ...le16(operand), 0x48]))]);
  assert.equal(classScript('Thing', 9, [0x72, 0, 0, 0x48]).length, 56);
  // 0x30 is inside the script as an absolute offset, but pc + 0x30 is past the end: absolute.
  assert.equal(detectVersion(game(0x30)).lofsaOpcodeIsAbsolute, true);
  // 0xfff0 can only be a (negative) relative offset.
  assert.equal(detectVersion(game(0xfff0)).lofsaOpcodeIsAbsolute, false);
  // Ambiguous: the original guesses "relative".
  assert.equal(detectVersion(game(0x0004)).lofsaOpcodeIsAbsolute, false);
  // Plain SCI0 is never absolute, SCI1.1 always is; neither looks at the code.
  assert.equal(detectVersion(buildGame(sciVersion0, [res(ResourceType.Script, 5, classScript('Thing', 9, [0x72, ...le16(0x30), 0x48]), { package: 1 })])).lofsaOpcodeIsAbsolute, false);
  assert.equal(detectVersion(buildGame(sciVersion1_1, [res(ResourceType.Script, 5, new Uint8Array(4))])).lofsaOpcodeIsAbsolute, true);
});

test('sound format of EGA games with newer containers comes from Sound::play', () => {
  const game = (pushiValue) => buildGame(sciVersion1_Mid, [
    res(ResourceType.Vocab, 997, selectorVocab(['a', 'b', 'c', 'play'])),
    res(ResourceType.Vocab, 996, classTable([7])),
    // pushi <value>; callk 45 (DoSound), 2 args; ret
    res(ResourceType.Script, 7, classScript('Sound', 3, [0x39, pushiValue, 0x43, 45, 2, 0x48])),
  ]);
  assert.equal(detectVersion(game(1)).SoundFormat, SoundFormat.SCI0);
  assert.equal(detectVersion(game(8)).SoundFormat, SoundFormat.SCI1);
  // No class table: nothing to go by, the format stays SCI0.
  const files = buildGame(sciVersion1_Mid, [res(ResourceType.Script, 7, classScript('Sound', 3, [0x39, 8, 0x43, 45, 2, 0x48]))]);
  assert.equal(detectVersion(files).SoundFormat, SoundFormat.SCI0);
});

test('vocab resources: parser vocab and kernel names', () => {
  let v = detectVersion(buildGame(sciVersion0, [res(ResourceType.Vocab, 0, bytes([1, 2]), { package: 1 }), res(ResourceType.Vocab, 999, bytes([0, 0]), { package: 1 })]));
  assert.deepEqual([v.MainVocabResource, v.HasSaidVocab, v.Kernels], [0, true, KernelSet.Provided]);
  v = detectVersion(buildGame(sciVersion0, [res(ResourceType.Vocab, 900, bytes([1, 2]), { package: 1 })]));
  assert.deepEqual([v.MainVocabResource, v.HasSaidVocab, v.Kernels], [900, true, KernelSet.SCI0SCI1]);
  // Vocab 0 only as a patch file: it is the main vocab, but "has said vocab" looks at the packages only.
  const files = buildGame(sciVersion0, [res(ResourceType.Text, 1, bytes([0]), { package: 1 })], { 'vocab.000': bytes([0x86, 0, 1, 2]) });
  v = detectVersion(files);
  assert.deepEqual([v.MainVocabResource, v.HasSaidVocab], [0, false]);
});

test('messages and audio', () => {
  const base = [res(ResourceType.Text, 1, bytes([0])), res(ResourceType.Heap, 0, new Uint8Array(8))];
  let v = detectVersion(buildGame(sciVersion1_1, base));
  assert.deepEqual([v.SupportsMessages, v.MessageMapSource, v.AudioVolumeName, v.HasSyncResources, v.AudioMapResourceNumber],
    [true, MessageMapSource.Included, AudioVolumeName.None, false, 65535]);

  v = detectVersion(buildGame(sciVersion1_Mid, [res(ResourceType.Text, 1, bytes([0]))], { 'MESSAGE.MAP': new Uint8Array(6) }));
  assert.deepEqual([v.SupportsMessages, v.MessageMapSource], [true, MessageMapSource.MessageMap]);
  v = detectVersion(buildGame(sciVersion1_Mid, [res(ResourceType.Text, 1, bytes([0]))], { 'altres.map': new Uint8Array(6) }));
  assert.deepEqual([v.SupportsMessages, v.MessageMapSource], [true, MessageMapSource.AltResMap]);
  v = detectVersion(buildGame(sciVersion1_Mid, [res(ResourceType.Message, 1, bytes([0]))]));
  assert.deepEqual([v.SupportsMessages, v.MessageMapSource], [true, MessageMapSource.Included]);
  v = detectVersion(buildGame(sciVersion1_Mid, [res(ResourceType.Text, 1, bytes([0]))]));
  assert.equal(v.SupportsMessages, false);

  // Audio volumes and maps. The main map is 65535 (here as a patch file); another map means sync resources.
  const map65535 = bytes([0x90, 0], le16(1), [0, 0, 0, 0], new Array(6).fill(0xff));
  const syncMap = bytes([1, 2, 3, 4, 0, 0, 0, 0, 0, 0], new Array(10).fill(0xff));
  v = detectVersion(buildGame(sciVersion1_1, [...base, res(ResourceType.AudioMap, 110, syncMap)], { 'resource.aud': new Uint8Array(4), '65535.map': map65535 }));
  assert.deepEqual([v.AudioVolumeName, v.AudioIsWav, v.AudioMapResourceNumber, v.MainAudioMapVersion, v.Base36AudioMapVersion, v.HasSyncResources],
    [AudioVolumeName.Aud, false, 65535, AudioMapVersion.SixBytes, AudioMapVersion.SyncMapEarly, true]);
  // LB2 floppy style: the main map is number 0, with 8 byte entries.
  const map0 = bytes(le16(5), [0xff, 0xff], [0, 0, 0, 0], new Array(8).fill(0xff));
  v = detectVersion(buildGame(sciVersion1_1, [...base, res(ResourceType.AudioMap, 0, map0)], { 'resource.sfx': bytes([0x52, 0x49, 0x46, 0x46, 0, 0]) }));
  assert.deepEqual([v.AudioVolumeName, v.AudioIsWav, v.AudioMapResourceNumber, v.MainAudioMapVersion, v.HasSyncResources],
    [AudioVolumeName.Sfx, true, 0, AudioMapVersion.EightBytes, false]);
  v = detectVersion(buildGame(sciVersion1_1, base, { 'resource.aud': new Uint8Array(4), 'resource.sfx': new Uint8Array(4) }));
  assert.deepEqual([v.AudioVolumeName, v.MainAudioMapVersion], [AudioVolumeName.Both, AudioMapVersion.None]);
});

test('audio map versions', () => {
  const ff = (n) => bytes([1, 2, 3], new Array(n).fill(0xff));
  assert.equal(determineAudioMapVersion(65535, 65535, ff(5)), AudioMapVersion.FiveBytes);
  assert.equal(determineAudioMapVersion(65535, 65535, ff(6)), AudioMapVersion.SixBytes);
  assert.equal(determineAudioMapVersion(0, 0, ff(8)), AudioMapVersion.EightBytes);
  assert.equal(determineAudioMapVersion(100, 65535, ff(10)), AudioMapVersion.SyncMapEarly);
  assert.equal(determineAudioMapVersion(100, 65535, ff(11)), AudioMapVersion.SyncMapLate);
  assert.throws(() => determineAudioMapVersion(65535, 65535, ff(4)), /Unknown audio map format/);
  assert.throws(() => determineAudioMapVersion(100, 65535, ff(9)), /Unknown audio map format/);
});

test('detection never throws on damaged resources', () => {
  const garbage = new Uint8Array(300).map((_, i) => (i * 37 + 11) & 0xff);
  for (const version of [sciVersion0, sciVersion1_Mid, sciVersion1_1]) {
    const pkg = version.MapFormat === ResourceMapFormat.SCI0 ? 1 : 0;
    const blobs = [];
    for (const type of [ResourceType.View, ResourceType.Pic, ResourceType.Script, ResourceType.Vocab, ResourceType.Palette, ResourceType.Heap, ResourceType.AudioMap, ResourceType.Message]) {
      if (version.MapFormat === ResourceMapFormat.SCI0 && type > 15) continue;
      for (const number of [0, 1, 996, 997, 999]) blobs.push(res(type, number, garbage, { package: pkg, method: number === 1 ? 2 : 0, decompressedSize: number === 1 ? 5000 : garbage.length }));
    }
    const files = buildGame(version, blobs, { 'resource.aud': new Uint8Array(2), '65535.map': bytes([0x90, 0x7f, 1]), 'script.000': bytes([0x82]) });
    const v = detectVersion(files);
    assert.equal(v.MapFormat, version.MapFormat);
    // Truncate every volume: entries now point outside the files.
    for (const [name, data] of files) if (/resource\.0/.test(name)) files.set(name, data.subarray(0, 100));
    assert.doesNotThrow(() => detectVersion(files));
  }
  assert.ok(cloneVersion(sciVersion0) !== sciVersion0);
});

test('an SCI0 map that lost its terminator is still usable', () => {
  const files = buildGame(sciVersion0, [
    res(ResourceType.View, 0, egaView, { package: 1 }),
    res(ResourceType.Text, 1, bytes([72, 105, 0]), { package: 1 }),
    res(ResourceType.Text, 2, bytes([72, 0]), { package: 1 }),
  ]);
  const map = files.get('resource.map');
  files.set('resource.map', map.subarray(0, map.length - 7)); // the terminator and a bit of the last entry
  const { version, notes } = detectVersionDetailed(files);
  assert.equal(version.MapFormat, ResourceMapFormat.SCI0);
  assert.equal(version.PackageFormat, ResourcePackageFormat.SCI0);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /damaged/);
  // ...but garbage that merely doesn't look like an SCI1 map is not.
  files.set('resource.map', new Uint8Array(60).fill(0x31));
  assert.throws(() => detectVersion(files), /SCI2|Unrecognized/);
});
