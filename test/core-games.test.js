// Opt-in suite against real games: SCI_TEST_GAMES=<folder of game folders> node --test test/core-games.test.js
// For every game: load it, decompress every resource, and check that saving never damages anything.
import test from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { listExtraGameFolders, readFolder } from './helpers.js';
import { Game, ResourceSource } from '../src/lib/core/game.js';
import { ResourceType, resourceInfo } from '../src/lib/core/resource-types.js';
import {
  ResourceMapFormat as Map_, ResourcePackageFormat as Pkg, CompressionFormat as Comp, ViewFormat, PicFormat,
  SoundFormat, MessageMapSource, AudioVolumeName, AudioMapVersion, KernelSet,
} from '../src/lib/core/version.js';
import { compressionMethodName } from '../src/lib/core/codecs.js';

const folders = listExtraGameFolders();

// What we know about the freely distributable demos hosted by ScummVM (keyed by folder name).
// Only the listed traits are asserted.
const sci0 = { MapFormat: Map_.SCI0, PackageFormat: Pkg.SCI0, CompressionFormat: Comp.SCI0, ViewFormat: ViewFormat.EGA, PicFormat: PicFormat.EGA, SoundFormat: SoundFormat.SCI0, HasPalette: false, lofsaOpcodeIsAbsolute: false, IsExportWide: false, SeparateHeapResources: false, SupportsMessages: false, UsesPolygons: false };
// SCI01 / SCI1 EGA: SCI0 map and package layouts, but SCI1 compression numbering and SCI1 sound resources.
const sci01 = { ...sci0, CompressionFormat: Comp.SCI1, SoundFormat: SoundFormat.SCI1 };
const sci1vga = { CompressionFormat: Comp.SCI1, ViewFormat: ViewFormat.VGA1, PicFormat: PicFormat.VGA1, SoundFormat: SoundFormat.SCI1, HasPalette: true, lofsaOpcodeIsAbsolute: true, SeparateHeapResources: false, MainVocabResource: 900, GrayScaleCursors: true, FontExtendedChars: true, UsesPolygons: true };
const sci1map = { ...sci1vga, MapFormat: Map_.SCI1, PackageFormat: Pkg.SCI1 };
const sci11 = { MapFormat: Map_.SCI11, PackageFormat: Pkg.SCI11, CompressionFormat: Comp.SCI1, ViewFormat: ViewFormat.VGA1_1, PicFormat: PicFormat.VGA1_1, SoundFormat: SoundFormat.SCI1, HasPalette: true, lofsaOpcodeIsAbsolute: true, IsExportWide: false, SeparateHeapResources: true, SupportsMessages: true, sci11Palettes: true, HasSaidVocab: false, MainVocabResource: 900, Kernels: undefined, UsesPolygons: true };
const known = {
  // SCI0 EGA
  xmas88: { ...sci0, HasOldSCI0ScriptHeader: true, MainVocabResource: 0, Kernels: KernelSet.Provided },
  christmas1988: { ...sci0, HasOldSCI0ScriptHeader: true, MainVocabResource: 0, Kernels: KernelSet.Provided },
  kq4sci: { ...sci0, HasOldSCI0ScriptHeader: false, MainVocabResource: 0, HasSaidVocab: true, Kernels: KernelSet.Provided },
  lsl2: { ...sci0, MainVocabResource: 0 },
  funseeker: { ...sci0, MainVocabResource: 0 },
  iceman: { ...sci0, MainVocabResource: 0, DefaultVolumeFile: 1 },
  lsl3: { ...sci0, MainVocabResource: 0 },
  kq1sci: { ...sci0 },
  // SCI01 / SCI1 EGA: SCI0 containers, SCI1 compression numbering
  qfg2: { ...sci01, MainVocabResource: 0, HasSaidVocab: true },
  xmas90ega: { ...sci01, HasPalette: true, MainVocabResource: 900 },
  // SCI1 early VGA: still an SCI0-style map
  xmas90vga: { ...sci1vga, MapFormat: Map_.SCI0, PackageFormat: Pkg.SCI0, lofsaOpcodeIsAbsolute: false /* too little code to tell; the original guesses too */ },
  lsl1sci: { ...sci1vga, PackageFormat: Pkg.SCI0, IsExportWide: true },
  sq1sci: { ...sci1vga, MapFormat: Map_.SCI0_LayoutSCI1, PackageFormat: Pkg.SCI0, IsExportWide: true },
  lsl5: { ...sci1vga, MapFormat: Map_.SCI0_LayoutSCI1, PackageFormat: Pkg.SCI0, IsExportWide: true },
  msastrochicken: { ...sci1vga, MapFormat: Map_.SCI0_LayoutSCI1, PackageFormat: Pkg.SCI0, IsExportWide: true, MainVocabResource: 0 },
  longbow: { ...sci1vga, CompressionFormat: undefined, MapFormat: Map_.SCI0_LayoutSCI1, PackageFormat: Pkg.SCI0, IsExportWide: true },
  // SCI1 middle / late VGA: SCI1 map
  castlebrain: { ...sci1map, IsExportWide: true },
  hoyle3: { ...sci1map, IsExportWide: true, DefaultVolumeFile: 1 },
  fairytales: { ...sci1map, IsExportWide: true },
  pq3: { ...sci1map, IsExportWide: true, SupportsMessages: false },
  // SCI1 late with SCI1.1 style scripts (heap resources), but still VGA1 views and pics
  ecoquest: { ...sci1map, SeparateHeapResources: true, SupportsMessages: true, IsExportWide: false },
  laurabow2: { ...sci1map, SeparateHeapResources: true, SupportsMessages: true, IsExportWide: false },
  qfg1vga: { ...sci1map, SeparateHeapResources: true, SupportsMessages: true, IsExportWide: false },
  // SCI1.1
  ecoquest2: { ...sci11, MessageMapSource: MessageMapSource.Included, AudioVolumeName: AudioVolumeName.None },
  islandbrain: { ...sci11, AudioVolumeName: AudioVolumeName.Aud, AudioMapResourceNumber: 65535, MainAudioMapVersion: AudioMapVersion.SixBytes },
  freddypharkas: { ...sci11, AudioVolumeName: AudioVolumeName.Aud, AudioMapResourceNumber: 65535, MainAudioMapVersion: AudioMapVersion.SixBytes, MessageMapSource: MessageMapSource.Included },
  kq6: { ...sci11, MessageMapSource: MessageMapSource.MessageMap, AudioVolumeName: AudioVolumeName.Aud, AudioMapResourceNumber: 65535 },
  slater: { ...sci11, MessageMapSource: MessageMapSource.MessageMap, AudioVolumeName: AudioVolumeName.Aud, AudioMapResourceNumber: 65535, MainAudioMapVersion: AudioMapVersion.SixBytes, Base36AudioMapVersion: AudioMapVersion.SyncMapEarly, HasSyncResources: true },
  christmas1992: { ...sci11, AudioVolumeName: AudioVolumeName.Aud, MainAudioMapVersion: AudioMapVersion.SixBytes },
  inn: { ...sci11, AudioVolumeName: AudioVolumeName.None },
};

const digest = (bytes) => createHash('sha1').update(bytes).digest('hex');
/** [source, file, id, sha1 of the decompressed data] for every resource. */
const snapshot = (game) => game.resources.map((r) => `${r.source}|${r.file.toLowerCase()}|${r.id}|${digest(r.data)}`).sort();
const reload = (game) => new Game(new Map(game.files));

function describe(game) {
  const v = game.version;
  const traits = [
    `map=${Object.keys(Map_)[v.MapFormat]}`, `pkg=${Object.keys(Pkg)[v.PackageFormat]}`,
    `comp=${Object.keys(Comp)[v.CompressionFormat]}`, `view=${Object.keys(ViewFormat)[v.ViewFormat]}`,
    `pic=${Object.keys(PicFormat)[v.PicFormat]}`, `sound=${Object.keys(SoundFormat)[v.SoundFormat]}`,
    v.HasPalette ? 'palette' : '', v.lofsaOpcodeIsAbsolute ? 'lofsa-abs' : 'lofsa-rel',
    v.HasOldSCI0ScriptHeader ? 'old-script-header' : '', v.IsExportWide ? 'wide-exports' : '',
    v.SeparateHeapResources ? 'heap' : '', `vocab=${v.MainVocabResource}${v.HasSaidVocab ? '' : '(none)'}`,
    v.SupportsMessages ? `msg=${Object.keys(MessageMapSource)[v.MessageMapSource]}` : '',
    v.AudioVolumeName ? `audio=${Object.keys(AudioVolumeName)[v.AudioVolumeName]}/map${v.AudioMapResourceNumber}/${Object.keys(AudioMapVersion)[v.MainAudioMapVersion]}/${Object.keys(AudioMapVersion)[v.Base36AudioMapVersion]}` : '',
    `kernels=${Object.keys(KernelSet)[v.Kernels]}`, `vol=${v.DefaultVolumeFile}`,
  ].filter(Boolean).join(' ');
  const counts = game.presentTypes().map((t) => `${resourceInfo[t].id}=${game.list(t).length}`).join(' ');
  const methods = new Map();
  for (const r of game.resources) {
    const key = r.source === ResourceSource.Patch ? 'patch-file' : compressionMethodName(r.method, v);
    methods.set(key, (methods.get(key) ?? 0) + 1);
  }
  return `[${game.versionLabel}] ${traits} | ${game.resources.length} resources: ${counts} | ${[...methods].map(([k, n]) => `${k}x${n}`).join(' ')}`;
}

// ---- independent structural checks on decompressed data ----------------------------------------
// Nothing here shares code with the decoders: if a codec produced plausible-looking garbage, these would trip.

const u16 = (d, p) => d[p] | (d[p + 1] << 8);

/** SCI0-format scripts are a chain of (type, size) sections ending in a zero word. */
function checkScript(d, v) {
  let pos = v.HasOldSCI0ScriptHeader ? 2 : 0;
  for (let n = 0; n < 5000; n++) {
    if (pos + 2 > d.length) return 'section chain runs off the end';
    const type = u16(d, pos);
    if (type === 0) return true;
    if (type > 17) return `bad section type ${type} at ${pos}`;
    const size = u16(d, pos + 2);
    if (size < 4) return `bad section size at ${pos}`;
    pos += size;
  }
  return 'too many sections';
}

function checkText(d) {
  if (!d.length) return true;
  let printable = 0;
  for (const c of d) if (c === 0 || c === 9 || c === 10 || c === 13 || c >= 32) printable++;
  return (printable / d.length > 0.97 && d[d.length - 1] === 0) || 'not NUL-terminated text';
}

/**
 * Every cel's RLE data must decode to exactly width x height pixels. (Cels that lie beyond the end of the
 * resource are skipped: Sierra shipped a few truncated views in its demos.)
 */
function checkView(d, v) {
  const vga = v.ViewFormat === ViewFormat.VGA1;
  const loops = d[0];
  if (!loops || loops > 60) return `${loops} loops`;
  let truncated = false;
  for (let l = 0; l < loops; l++) {
    const loop = u16(d, 8 + l * 2);
    if (loop + 4 > d.length) { truncated = true; continue; }
    const cels = u16(d, loop);
    if (!cels || cels > 200) return `loop ${l} has ${cels} cels`;
    for (let c = 0; c < cels; c++) {
      const cel = u16(d, loop + 4 + c * 2);
      if (cel + 8 > d.length) { truncated = true; continue; }
      const total = u16(d, cel) * u16(d, cel + 2);
      if (!total || total > 400 * 300) return `cel ${l}/${c} has a bad size`;
      let p = cel + (vga ? 8 : 7);
      let n = 0;
      while (n < total && p < d.length) {
        const b = d[p++];
        if (!vga) n += b >> 4;
        else if ((b & 0x80) === 0) { n += b; p += b; } // literal run
        else { n += b & 0x3f; if ((b & 0x40) === 0) p++; } // 0x80: fill (colour follows), 0xc0: skip
      }
      if (p >= d.length && n < total) { truncated = true; continue; } // runs off the end of the resource
      if (n !== total || p > d.length) return `cel ${l}/${c}: RLE gives ${n} of ${total} pixels`;
    }
  }
  if (vga) {
    // An embedded palette is the last 1284 bytes: a 256 byte map, a 4 byte stamp and 256 x 4 colour bytes.
    const palette = u16(d, 6);
    if (palette && !truncated && palette + 1284 !== d.length) return 'embedded palette is not where the header says';
  }
  return true;
}

/** EGA pics are an opcode stream that must end, exactly at the end of the resource, with 0xFF. */
function checkEgaPic(d) {
  let p = 0;
  let texture = false;
  const more = () => p < d.length && d[p] < 0xf0;
  while (p < d.length) {
    const op = d[p++];
    if (op === 0xff) return p === d.length || `terminator at ${p - 1} of ${d.length}`;
    if (op < 0xf0) return `data where an opcode was expected at ${p - 1}`;
    switch (op) {
      case 0xf0: case 0xf2: case 0xfb: p++; break; // set colour / priority / control
      case 0xf9: texture = (d[p++] & 0x20) !== 0; break; // set pattern
      case 0xf4: if (texture) p++; p += 3; while (more()) p += texture ? 2 : 1; break; // short patterns
      case 0xf5: p += 3; while (more()) p += 2; break; // medium lines
      case 0xf6: case 0xf8: while (more()) p += 3; break; // long lines, fills
      case 0xf7: p += 3; while (more()) p += 1; break; // short lines
      case 0xfa: while (more()) p += texture ? 4 : 3; break; // absolute patterns
      case 0xfd: if (texture) p++; p += 3; while (more()) p += texture ? 3 : 2; break; // medium patterns
      case 0xfe: {
        const sub = d[p++];
        if (sub === 0) while (more()) p += 2;
        else if (sub === 1 || sub === 2) p += 41;
        else if (sub === 3 || sub === 5) p += 1;
        else if (sub === 7) p += 5 + u16(d, p + 3);
        else if (sub === 8) p += 14;
        else if (sub !== 4 && sub !== 6) return `unknown extended opcode ${sub}`;
        break;
      }
      default: break; // 0xf1, 0xf3, 0xfc: no operands
    }
  }
  return 'no terminator';
}

/** A reordered (method 4) VGA pic: palette opcode first, and an embedded bitmap whose RLE decodes to w x h. */
function checkReorderedPic(d) {
  if (d[0] !== 0xfe || d[1] !== 2) return 'does not start with a palette';
  for (let p = 1286; p + 15 < d.length; p++) {
    if (d[p] !== 0xfe || d[p + 1] !== 1 || d[p + 2] || d[p + 3] || d[p + 4]) continue;
    const size = u16(d, p + 5) - 8;
    const total = u16(d, p + 7) * u16(d, p + 9);
    if (!total || total > 320 * 200) continue;
    let q = p + 15;
    let n = 0;
    while (n < total && q < d.length) {
      const b = d[q++];
      if ((b & 0x80) === 0) { n += b; q += b; } else { n += b & 0x3f; if ((b & 0x40) === 0) q++; }
    }
    if (n === total && q === p + 15 + size) return true;
  }
  return 'no embedded bitmap whose data decodes to width x height';
}

function structuralCheck(r, v) {
  if (r.source === ResourceSource.Patch) return true;
  const d = r.data;
  if (r.type === ResourceType.Script && !v.SeparateHeapResources) return checkScript(d, v);
  if (r.type === ResourceType.Text) return checkText(d);
  if (r.type === ResourceType.View && v.ViewFormat !== ViewFormat.VGA1_1) return checkView(d, v);
  if (r.type === ResourceType.Pic && v.PicFormat === PicFormat.EGA) return checkEgaPic(d);
  if (r.type === ResourceType.Pic && compressionMethodName(r.method, v) === 'LZW_Pic') return checkReorderedPic(d);
  return null; // not checked
}

test('extra games', { skip: folders.length === 0 && 'set SCI_TEST_GAMES to a folder of game folders to run' }, async (t) => {
  for (const folder of folders) {
    const name = basename(folder);
    await t.test(name, () => {
      const files = readFolder(folder);
      const game = new Game(new Map(files));
      console.log(`${name}: ${describe(game)}`);
      assert.deepEqual(game.warnings, [], 'loads without warnings');
      assert.ok(game.resources.length > 0);

      // Every resource decompresses to exactly the size its header promises.
      for (const r of game.resources) {
        assert.equal(r.data.length, r.decompressedSize, `${r.id} in ${r.file}`);
        assert.notEqual(compressionMethodName(r.method, game.version), 'Unknown', `${r.id}: method ${r.method}`);
      }

      // Detected traits.
      for (const [trait, expected] of Object.entries(known[name] ?? {})) {
        if (expected !== undefined) assert.equal(game.version[trait], expected, `${name}: version.${trait}`);
      }

      // For the demos we know, the decompressed data must also make sense as scripts, text, views and pics.
      if (known[name]) {
        const checked = new Map();
        for (const r of game.resources) {
          const result = structuralCheck(r, game.version);
          if (result === null) continue;
          assert.equal(result, true, `${name}: ${r.id} (${r.compression}) ${result}`);
          checked.set(r.compression, (checked.get(r.compression) ?? 0) + 1);
        }
        console.log(`   content checks passed: ${[...checked].map(([k, n]) => `${k}x${n}`).join(' ')}`);
      }

      const before = snapshot(game);

      // 1. Re-save one packaged resource per source: only its volume and map may change, and after a reload
      //    everything still decompresses to the same bytes.
      const touched = new Set();
      for (const source of [ResourceSource.Map, ResourceSource.MessageMap, ResourceSource.AltMap]) {
        const victim = game.resources.find((r) => r.source === source && r.method !== 0) ?? game.resources.find((r) => r.source === source);
        if (!victim) continue;
        for (const copy of game.copies(victim.type, victim.number)) touched.add(copy.file.toLowerCase());
        touched.add({ map: 'resource.map', 'message-map': 'message.map', 'alt-map': 'altres.map' }[source]);
        game.put(victim.type, victim.number, victim.data);
      }
      assert.ok(game.hasPendingChanges);
      const { changed, deleted } = game.takePendingChanges();
      assert.deepEqual(deleted, []);
      for (const path of changed) assert.ok(touched.has(path.toLowerCase()), `${path} should not have been written`);
      for (const [path, bytes] of files) {
        if (!touched.has(path.toLowerCase())) assert.equal(game.files.get(path), bytes, `${path} must be left untouched`);
      }
      let reloaded = reload(game);
      assert.deepEqual(reloaded.warnings, []);
      assert.deepEqual(reloaded.version, game.version, 'the rewritten game is detected the same way');
      assert.deepEqual(snapshot(reloaded), before);

      // 2. Add a new resource, then remove it again.
      const number = game.nextFreeNumber(ResourceType.Text, 900);
      const text = new Uint8Array([72, 101, 108, 108, 111, 0]);
      game.put(ResourceType.Text, number, text, { source: ResourceSource.Map });
      game.flush();
      reloaded = reload(game);
      assert.deepEqual(reloaded.warnings, []);
      assert.deepEqual([...reloaded.getData(ResourceType.Text, number)], [...text]);
      assert.deepEqual(snapshot(reloaded).filter((s) => !s.includes(`|text:${number}|`)), before);
      assert.ok(reloaded.remove(ResourceType.Text, number));
      reloaded.flush();
      reloaded = reload(reloaded);
      assert.deepEqual(reloaded.warnings, []);
      assert.deepEqual(snapshot(reloaded), before);
      assert.deepEqual(reloaded.version, game.version);
    });
  }
});
