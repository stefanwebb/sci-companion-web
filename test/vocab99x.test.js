import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { KernelSet, sciVersion0 } from '../src/lib/core/version.js';
import {
  readSelectorTable, writeSelectorTable, selectorName, findSelector, isSelectorName, addSelector,
  getSelectorNamesForDisplay, getDefaultSelectors, getDefaultSelectorNames, BAD_SELECTOR,
  readKernelTable, kernelName, findKernel, getDefaultKernelNames,
  readOpcodeNameTable, writeOpcodeNameTable,
  readClassTable, writeClassTable, getSpeciesIndex, getSpeciesLocation, getSpeciesOfScript, addClass, purgeClassTable,
  readCountedString, VocabSelectorNames, VocabKernelNames, VocabClassTable, VocabOpcodeNames,
} from '../src/lib/script/vocab99x.js';
import { opcodeNames } from '../src/lib/script/opcodes.js';

const vocab = (game, n) => game.getData(ResourceType.Vocab, n);

for (const which of ['sci0', 'sci11']) {
  test(`${which}: selector table (vocab 997) round-trips byte-exact`, () => {
    const game = loadTemplateGame(which);
    const bytes = vocab(game, VocabSelectorNames);
    const table = readSelectorTable(bytes, game.version);
    assert.deepEqual(writeSelectorTable(table, game.version), bytes);
    assert.ok(table.names.length > 300);
    // The system properties are where the rest of the tool chain expects them.
    for (const name of getDefaultSelectorNames(game.version)) assert.ok(findSelector(table, name) >= 0, name);
    assert.equal(getDefaultSelectors(table, game.version).size, which === 'sci0' ? 4 : 9);
    for (const name of ['init', 'doit', 'dispose', 'handleEvent', 'name', 'x', 'y', 'view']) {
      const index = findSelector(table, name);
      assert.ok(index >= 0, name);
      assert.equal(selectorName(table, index), name);
      assert.ok(isSelectorName(table, name));
    }
    assert.equal(findSelector(table, 'noSuchSelector'), -1);
    assert.equal(selectorName(table, 60000), 'sel_60000');
    const display = getSelectorNamesForDisplay(table);
    assert.equal(display.length, table.names.filter((n) => n !== null).length);
    const init = findSelector(table, 'init');
    assert.ok(display.includes(`${init} (0x${init.toString(16)}): init`));
  });

  test(`${which}: class table (vocab 996) round-trips byte-exact`, () => {
    const game = loadTemplateGame(which);
    const bytes = vocab(game, VocabClassTable);
    const table = readClassTable(bytes);
    assert.deepEqual(writeClassTable(table), bytes);
    assert.equal(table.scripts.length, bytes.length / 4);
    assert.equal(table.reserved, undefined);
    // Location <-> species are inverse.
    table.scripts.forEach((script, species) => {
      const loc = getSpeciesLocation(table, species);
      assert.equal(loc.script, script);
      assert.equal(getSpeciesIndex(table, loc.script, loc.classIndexInScript), species);
    });
    assert.equal(getSpeciesLocation(table, table.scripts.length), null);
    assert.equal(getSpeciesIndex(table, 12345, 0), -1);
    // Species 0 is Obj/Object in script 999 in both templates.
    assert.equal(table.scripts[0], 999);
    assert.equal(getSpeciesOfScript(table, 999)[0], 0);
  });

  test(`${which}: opcode names (vocab 998) round-trip and agree with the opcode table`, () => {
    const game = loadTemplateGame(which);
    const bytes = vocab(game, VocabOpcodeNames);
    const table = readOpcodeNameTable(bytes);
    assert.deepEqual(writeOpcodeNameTable(table), bytes);
    assert.equal(table.entries.length, 128);
    // Sierra's names match ours wherever ours is a real opcode (a few spellings differ).
    let same = 0;
    table.entries.forEach((e, i) => { if (e.name === opcodeNames[i]) same++; });
    assert.ok(same > 100, `only ${same} opcode names agree`);
    assert.equal(table.entries[0].name, 'bnot');
  });
}

test('selector slots: BAD SELECTOR and addSelector', () => {
  const sci11 = loadTemplateGame('sci11');
  const table = readSelectorTable(vocab(sci11, VocabSelectorNames), sci11.version);
  // SCI1.1 tables are padded with unused slots up to the system selectors at 4096+.
  assert.equal(findSelector(table, '-objID-'), 4096);
  assert.equal(findSelector(table, '-info-'), 4103);
  const firstFree = table.names.indexOf(null);
  assert.ok(firstFree > 0 && firstFree < 4096);
  assert.equal(selectorName(table, firstFree), BAD_SELECTOR);
  const lengthBefore = table.names.length;
  assert.equal(addSelector(table, 'myNewSelector', sci11.version), firstFree);
  assert.equal(addSelector(table, 'myNewSelector', sci11.version), firstFree, 'adding twice returns the same number');
  assert.equal(addSelector(table, 'anotherOne', sci11.version), firstFree + 1);
  assert.equal(table.names.length, lengthBefore);
  assert.equal(findSelector(table, 'anotherOne'), firstFree + 1);
  const reread = readSelectorTable(writeSelectorTable(table, sci11.version), sci11.version);
  assert.deepEqual(reread, table);

  // SCI0 tables have no free slots: new selectors are appended.
  const sci0 = loadTemplateGame('sci0');
  const t0 = readSelectorTable(vocab(sci0, VocabSelectorNames), sci0.version);
  assert.equal(t0.names.indexOf(null), -1);
  const n = t0.names.length;
  assert.equal(addSelector(t0, 'brandNew', sci0.version), n);
  assert.equal(addSelector(t0, 'init', sci0.version), findSelector(t0, 'init'));
  const bytes = writeSelectorTable(t0, sci0.version);
  assert.equal(bytes[0] | (bytes[1] << 8), n, 'header holds the highest index');
  assert.deepEqual(readSelectorTable(bytes, sci0.version), t0);
});

test('selector table: early SCI0 uses only even selector numbers', () => {
  const version = { ...sciVersion0, HasOldSCI0ScriptHeader: true };
  const plain = writeSelectorTable({ names: ['species', 'superClass', '-info-'] }, sciVersion0);
  const table = readSelectorTable(plain, version);
  assert.deepEqual(table.names, ['species', null, 'superClass', null, '-info-', null]);
  assert.equal(findSelector(table, 'superClass'), 2);
  assert.deepEqual(writeSelectorTable(table, version), plain);
  assert.equal(addSelector(table, 'name', version), 6);
  assert.deepEqual(table.names.slice(6), ['name', null]);
  assert.deepEqual(readSelectorTable(writeSelectorTable(table, version), version), table);
});

test('selector table: tolerates damage', () => {
  assert.deepEqual(readSelectorTable(undefined, sciVersion0), { names: [] });
  assert.deepEqual(readSelectorTable(new Uint8Array(1), sciVersion0), { names: [] });
  const good = writeSelectorTable({ names: ['a', 'bc', null, 'def'] }, sciVersion0);
  assert.deepEqual(readSelectorTable(good, sciVersion0).names, ['a', 'bc', null, 'def']);
  // Truncated in the middle of the strings: readable entries survive, nothing throws.
  const cut = readSelectorTable(good.subarray(0, good.length - 2), sciVersion0);
  assert.deepEqual(cut.names.slice(0, 3), ['a', 'bc', null]);
  assert.equal(readCountedString(good, good.length), null);
});

test('kernel table', () => {
  const sci0 = loadTemplateGame('sci0');
  const k0 = readKernelTable(vocab(sci0, VocabKernelNames), sci0.version);
  assert.equal(k0.source, 'vocab');
  assert.equal(k0.names.length, 113);
  assert.equal(kernelName(k0, 0), 'Load');
  assert.equal(kernelName(k0, 0x25), 'Said');
  assert.equal(kernelName(k0, 113), 'Joystick', 'SCI0 vocab 999 omits Joystick');
  assert.equal(kernelName(k0, 500), 'kernel_500');
  assert.equal(findKernel(k0, 'Said'), 0x25);
  assert.equal(findKernel(k0, 'Joystick'), 113);
  assert.equal(findKernel(k0, 'Nope'), -1);
  // The built-in SCI0 numbering reproduces the game's own vocab 999 (plus Joystick at 113).
  const builtin = getDefaultKernelNames(sci0.version, { sci0: true });
  assert.equal(builtin.length, 114);
  assert.deepEqual(k0.names, builtin.slice(0, 113));
  assert.equal(builtin[113], 'Joystick');
  assert.equal(readKernelTable(null, sci0.version, { sci0: true }).names[0x32], 'NewList');
  // The default built-in list is the SCI01/SCI1 numbering (no FOpen & co after SetCursor).
  assert.equal(getDefaultKernelNames(sci0.version)[0x29], 'SaveGame');
  assert.equal(getDefaultKernelNames(sci0.version)[0x2e], 'NewList');

  // SCI1.1 template ships no vocab 999: built-in names.
  const sci11 = loadTemplateGame('sci11');
  assert.equal(vocab(sci11, VocabKernelNames), undefined);
  const k11 = readKernelTable(undefined, sci11.version);
  assert.equal(k11.source, 'builtin');
  assert.equal(k11.names.length, 0x89);
  assert.equal(kernelName(k11, 0x00), 'Load');
  assert.equal(kernelName(k11, 0x6d), 'Joystick');
  assert.equal(kernelName(k11, 0x7c), 'Message');
  assert.equal(kernelName(k11, 0x88), 'DbugStr');
  assert.equal(getDefaultKernelNames({ Kernels: KernelSet.SCI2 })[0], 'Load');
  assert.ok(getDefaultKernelNames({ Kernels: KernelSet.SCI21 }).length > 100);
  assert.notDeepEqual(getDefaultKernelNames({ Kernels: KernelSet.SCI2 }), getDefaultKernelNames({ Kernels: KernelSet.SCI21 }));

  // Some games store plain NUL-terminated names instead of the offset table.
  const plain = Uint8Array.from([...'Load\0UnLoad\0ScriptID\0'].map((c) => c.charCodeAt(0)));
  const alt = readKernelTable(plain, sci0.version);
  assert.equal(alt.source, 'vocab-strings');
  assert.deepEqual(alt.names, ['Load', 'UnLoad', 'ScriptID']);
});

test('class table operations', () => {
  const table = readClassTable(Uint8Array.from([0, 0, 0xe7, 3, 0, 0, 0xe7, 3, 0, 0, 5, 0, 0, 0, 0xe7, 3]));
  assert.deepEqual(table.scripts, [999, 999, 5, 999]);
  assert.equal(getSpeciesIndex(table, 999, 2), 3);
  assert.deepEqual(getSpeciesLocation(table, 3), { script: 999, classIndexInScript: 2 });
  assert.deepEqual(getSpeciesOfScript(table, 999), [0, 1, 3]);
  assert.deepEqual(addClass(table, 5, 0), { species: 2, added: false });
  assert.deepEqual(addClass(table, 5, 1), { species: 4, added: true });
  assert.deepEqual(addClass(table, 42, 0), { species: 5, added: true });
  assert.deepEqual(table.scripts, [999, 999, 5, 999, 5, 42]);
  assert.deepEqual(readClassTable(writeClassTable(table)), table);
  // Purge: script 999 now only has 2 classes, script 42 is gone.
  const purged = purgeClassTable(table, (script) => ({ 999: 2, 5: 2 }[script] ?? 0));
  assert.deepEqual(purged.scripts, [999, 999, 5, 5]);
  // Non-zero first words survive a round trip.
  const odd = Uint8Array.from([0x34, 0x12, 1, 0, 0, 0, 2, 0]);
  const t2 = readClassTable(odd);
  assert.deepEqual(t2.reserved, [0x1234, 0]);
  assert.deepEqual(writeClassTable(t2), odd);
  assert.deepEqual(readClassTable(undefined), { scripts: [] });
});

// ---- opt-in: real games --------------------------------------------------------------------------

const extra = listExtraGameFolders();
test('extra games: vocab 996/997/999 read and round-trip', { skip: extra.length === 0 && 'SCI_TEST_GAMES not set' }, () => {
  for (const dir of extra) {
    const game = new Game(readFolder(dir));
    const get = (n) => { try { return vocab(game, n); } catch { return undefined; } };
    const v996 = get(VocabClassTable);
    if (v996) assert.deepEqual(writeClassTable(readClassTable(v996)), v996.subarray(0, v996.length & ~3), `${dir}: class table`);
    const v997 = get(VocabSelectorNames);
    if (v997) {
      // Sierra's own files order the strings differently, so the round trip is semantic rather than byte-exact.
      const table = readSelectorTable(v997, game.version);
      assert.ok(table.names.length > 100, `${dir}: selector count`);
      assert.deepEqual(readSelectorTable(writeSelectorTable(table, game.version), game.version), table, `${dir}: selectors`);
    }
    const kernels = readKernelTable(get(VocabKernelNames), game.version);
    assert.ok(kernels.names.length >= 100, `${dir}: ${kernels.names.length} kernels (${kernels.source})`);
    assert.equal(kernelName(kernels, 0), 'Load', dir);
  }
});
