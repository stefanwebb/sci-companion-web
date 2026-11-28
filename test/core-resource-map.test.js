import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateFiles } from './helpers.js';
import {
  detectMapFormat, readMapEntries, readMapGap, writeMapEntries, parseSCI1LookupTable,
  readPackageHeader, writePackageHeader, isPackageHeaderPlausible, packageHeaderSize, maxPackagedResourceSize,
  writeMapAndPackages, packageFileName, MAP_SOURCES,
  patchGapSize, parsePatchFile, makePatchFile, makePatchHeader,
} from '../src/lib/core/resource-map.js';
import { ByteWriter } from '../src/lib/core/stream.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import {
  ResourceMapFormat, ResourcePackageFormat, sciVersion0, sciVersion1_Mid, sciVersion1_1,
} from '../src/lib/core/version.js';

const entries = [
  { type: 0, number: 0, package: 1, offset: 0 },
  { type: 0, number: 7, package: 1, offset: 1234 },
  { type: 0, number: 7, package: 2, offset: 64 },
  { type: 2, number: 999, package: 3, offset: 0x1fffe },
  { type: 6, number: 0, package: 1, offset: 77770 },
];

for (const [name, format] of Object.entries(ResourceMapFormat)) {
  if (format === ResourceMapFormat.SCI2) continue;
  test(`map entries round trip: ${name}`, () => {
    // The SCI1.1 map has no package field, and stores offset >> 1.
    const input = format === ResourceMapFormat.SCI11 ? entries.map((e) => ({ ...e, package: 0 })) : entries;
    const map = writeMapEntries(input, format);
    const expectedFormat = format === ResourceMapFormat.SCI0_LayoutSCI1 ? ResourceMapFormat.SCI0 : format; // indistinguishable without the volumes
    assert.equal(detectMapFormat(map), expectedFormat);
    assert.deepEqual(readMapEntries(map, format), input);
    assert.equal(readMapGap(map, format).length, 0);
  });
}

test('SCI0 map layouts differ in where the package number sits', () => {
  const map = writeMapEntries([{ type: 1, number: 5, package: 1, offset: 100 }], ResourceMapFormat.SCI0_LayoutSCI1);
  assert.deepEqual(readMapEntries(map, ResourceMapFormat.SCI0), [{ type: 1, number: 5, package: 4, offset: 100 }]);
  assert.equal(map.length, 12);
  assert.deepEqual([...map.subarray(6)], [255, 255, 255, 255, 255, 255]);
});

test('SCI1 maps: sorted by number within a type, gap bytes kept', () => {
  const gap = new Uint8Array([0x9c, 0x13, 0, 0]); // the stamp SCICompanion writes after the lookup table
  const shuffled = [
    { type: 3, number: 9, package: 0, offset: 10 },
    { type: 0, number: 5, package: 0, offset: 20 },
    { type: 3, number: 2, package: 0, offset: 30 },
    { type: 0, number: 5, package: 1, offset: 40 },
    { type: 0, number: 1, package: 0, offset: 50 },
  ];
  const map = writeMapEntries(shuffled, ResourceMapFormat.SCI1, gap);
  assert.deepEqual(readMapGap(map, ResourceMapFormat.SCI1), gap);
  assert.deepEqual(readMapEntries(map, ResourceMapFormat.SCI1).map((e) => `${e.type}/${e.number}@${e.package}`),
    ['0/1@0', '0/5@0', '0/5@1', '3/2@0', '3/9@0']);
  const { table, tableEnd } = parseSCI1LookupTable(map);
  assert.equal(tableEnd, 9);
  assert.deepEqual(table.map((t) => t.type), [0, 3, 0xff]);
  assert.equal(table.at(-1).offset, map.length);
});

test('map format detection', () => {
  assert.equal(detectMapFormat(loadTemplateFiles('sci0').get('resource.map')), ResourceMapFormat.SCI0);
  assert.equal(detectMapFormat(loadTemplateFiles('sci11').get('resource.map')), ResourceMapFormat.SCI11);
  assert.equal(detectMapFormat(new Uint8Array(0)), null);
  assert.equal(detectMapFormat(new Uint8Array([0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86])), null);
  // SCI2+ lookup tables don't flag the type with 0x80.
  assert.equal(detectMapFormat(new Uint8Array([0x00, 0x06, 0x00, 0xff, 0x0c, 0x00, 1, 0, 0, 0, 0, 0])), ResourceMapFormat.SCI2);
  // An empty SCI0 map is just the terminator.
  assert.equal(detectMapFormat(new Uint8Array(6).fill(0xff)), ResourceMapFormat.SCI0);
  assert.deepEqual(readMapEntries(new Uint8Array(6).fill(0xff), ResourceMapFormat.SCI0), []);
  assert.throws(() => readMapEntries(new Uint8Array(6).fill(0xff), ResourceMapFormat.SCI1), /lookup table/);
});

test('map limits are enforced', () => {
  assert.throws(() => writeMapEntries([{ type: 0, number: 0, package: 64, offset: 0 }], ResourceMapFormat.SCI0), /Package number 64/);
  assert.throws(() => writeMapEntries([{ type: 0, number: 0, package: 1, offset: 2 ** 26 }], ResourceMapFormat.SCI0), /too large/);
  assert.throws(() => writeMapEntries([{ type: 0, number: 4000, package: 1, offset: 0 }], ResourceMapFormat.SCI0), /cannot be stored/);
  assert.throws(() => writeMapEntries([{ type: 0, number: 0, package: 0, offset: 3 }], ResourceMapFormat.SCI11), /word aligned/);
  assert.throws(() => writeMapEntries([{ type: 0, number: 0, package: 16, offset: 0 }], ResourceMapFormat.SCI1), /Package number 16/);
});

test('package headers', () => {
  const blob = { type: ResourceType.Pic, number: 321, raw: new Uint8Array(100), decompressedSize: 250, method: 2 };
  for (const [format, size, stored] of [
    [ResourcePackageFormat.SCI0, 8, 104],
    [ResourcePackageFormat.SCI1, 9, 104],
    [ResourcePackageFormat.SCI11, 9, 100],
  ]) {
    const w = new ByteWriter();
    w.fill(0xee, 3);
    writePackageHeader(w, blob, format);
    w.bytes(blob.raw);
    const pkg = w.toUint8Array();
    assert.equal(packageHeaderSize(format), size);
    assert.equal(pkg.length, 3 + size + 100);
    const h = readPackageHeader(pkg, 3, format);
    assert.deepEqual(h, { type: 1, number: 321, compressedSize: 100, decompressedSize: 250, method: 2, dataOffset: 3 + size });
    assert.equal(pkg[3 + size - 6] | (pkg[3 + size - 5] << 8), stored, 'compressed size as stored');
    assert.ok(isPackageHeaderPlausible(h, pkg));
    assert.ok(!isPackageHeaderPlausible(h, pkg.subarray(0, pkg.length - 1)));
    assert.equal(readPackageHeader(pkg, pkg.length - 4, format), null);
  }
  // A stored (method 0) resource must have equal sizes.
  assert.ok(!isPackageHeaderPlausible({ compressedSize: 5, decompressedSize: 6, method: 0, dataOffset: 0 }, new Uint8Array(10)));
  assert.throws(() => writePackageHeader(new ByteWriter(), { ...blob, raw: new Uint8Array(0xfffd) }, ResourcePackageFormat.SCI1), /too large/);
  assert.equal(maxPackagedResourceSize(sciVersion0), 0xffef);
  assert.equal(maxPackagedResourceSize(sciVersion1_Mid), 0xfffb);
  assert.equal(maxPackagedResourceSize(sciVersion1_1), 0xffff);
});

test('writeMapAndPackages builds a readable game', () => {
  const blobs = [
    { type: 0, number: 1, package: 0, raw: new Uint8Array([1, 2, 3]), decompressedSize: 3, method: 0 },
    { type: 3, number: 2, package: 0, raw: new Uint8Array([4, 5]), decompressedSize: 2, method: 0 },
  ];
  const { map, packages } = writeMapAndPackages(blobs, sciVersion1_1);
  const read = readMapEntries(map, ResourceMapFormat.SCI11);
  assert.deepEqual(read.map((e) => e.offset), [0, 12]); // word aligned: 9 + 3 bytes, then padding
  const pkg = packages.get(0);
  assert.deepEqual([...pkg.subarray(readPackageHeader(pkg, 12, ResourcePackageFormat.SCI11).dataOffset)], [4, 5]);
});

test('file names of the map sources', () => {
  assert.equal(packageFileName(7), 'resource.007');
  assert.equal(MAP_SOURCES.map.volumeFile(1), 'resource.001');
  assert.equal(MAP_SOURCES['message-map'].mapFile, 'message.map');
  assert.equal(MAP_SOURCES['message-map'].volumeFile(3), 'resource.msg');
  assert.equal(MAP_SOURCES['alt-map'].volumeFile(0), 'altres.000');
});

test('patch file headers', () => {
  assert.equal(patchGapSize(0), 0);
  assert.equal(patchGapSize(0x20), 32); // e.g. Sierra's SQ1 VGA patches carry a 32 byte description
  assert.equal(patchGapSize(0x80), 24);
  assert.equal(patchGapSize(0x81), 2);
  assert.equal(patchGapSize(0x84), 8);

  const payload = new Uint8Array([9, 8, 7]);
  // SCI0: 0x80 | type, 0
  let file = makePatchFile(ResourceType.Sound, payload, sciVersion0);
  assert.deepEqual([...file], [0x84, 0, 9, 8, 7]);
  assert.deepEqual(parsePatchFile(file), { type: ResourceType.Sound, header: file.subarray(0, 2), payload: file.subarray(2) });
  assert.equal(parsePatchFile(file, ResourceType.View), null);
  // SCI1.1 views and pics have extra header bytes.
  file = makePatchFile(ResourceType.View, payload, sciVersion1_1);
  assert.equal(file.length, 2 + 24 + 3);
  assert.deepEqual([...file.subarray(0, 2)], [0x80, 0x80]);
  assert.deepEqual([...parsePatchFile(file, ResourceType.View).payload], [9, 8, 7]);
  file = makePatchFile(ResourceType.Pic, payload, sciVersion1_1);
  assert.deepEqual([...file], [0x81, 0x81, 0, 0, 9, 8, 7]);
  assert.deepEqual([...makePatchHeader(ResourceType.Script, sciVersion1_1)], [0x82, 0]);
  assert.deepEqual([...makePatchHeader(ResourceType.View, sciVersion1_Mid)], [0x80, 0]);

  // Tolerated: no 0x80 flag. Rejected: too short, unknown type, header running past the end.
  assert.equal(parsePatchFile(new Uint8Array([0x04, 0, 1])).type, ResourceType.Sound);
  assert.equal(parsePatchFile(new Uint8Array([0x84])), null);
  assert.equal(parsePatchFile(new Uint8Array([0x80 | 25, 0, 1])), null);
  assert.equal(parsePatchFile(new Uint8Array([0x80, 0x20, 1, 2, 3])), null);
});
