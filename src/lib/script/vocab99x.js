// The "99x" vocab resources that describe a game's script system:
//   vocab 997 - selector names          (readSelectorTable / writeSelectorTable)
//   vocab 999 - kernel function names   (readKernelTable; built-in lists when the resource is absent)
//   vocab 998 - opcode names            (readOpcodeNameTable; informational only)
//   vocab 996 - class (species) table   (readClassTable / writeClassTable): species number -> script number
// Port of SCICompanion's Resources/Vocab99x.{h,cpp}. The built-in kernel name lists originate from ScummVM.

import { ByteReader, ByteWriter } from '../core/stream.js';
import { KernelSet } from '../core/version.js';

export const VocabClassTable = 996;
export const VocabSelectorNames = 997;
export const VocabOpcodeNames = 998;
export const VocabKernelNames = 999;

export const BAD_SELECTOR = 'BAD SELECTOR';

const sci0sci1KernelNames = Object.freeze([
  'Load', 'UnLoad', 'ScriptID', 'DisposeScript', 'Clone', 'DisposeClone', 'IsObject', 'RespondsTo', 'DrawPic',
  'Show', 'PicNotValid', 'Animate', 'SetNowSeen', 'NumLoops', 'NumCels', 'CelWide', 'CelHigh', 'DrawCel', 'AddToPic',
  'NewWindow', 'GetPort', 'SetPort', 'DisposeWindow', 'DrawControl', 'HiliteControl', 'EditControl', 'TextSize',
  'Display', 'GetEvent', 'GlobalToLocal', 'LocalToGlobal', 'MapKeyToDir', 'DrawMenuBar', 'MenuSelect', 'AddMenu',
  'DrawStatus', 'Parse', 'Said', 'SetSynonyms', 'HaveMouse', 'SetCursor', 'SaveGame', 'RestoreGame', 'RestartGame',
  'GameIsRestarting', 'DoSound', 'NewList', 'DisposeList', 'NewNode', 'FirstNode', 'LastNode', 'EmptyList',
  'NextNode', 'PrevNode', 'NodeValue', 'AddAfter', 'AddToFront', 'AddToEnd', 'FindKey', 'DeleteKey', 'Random', 'Abs',
  'Sqrt', 'GetAngle', 'GetDistance', 'Wait', 'GetTime', 'StrEnd', 'StrCat', 'StrCmp', 'StrLen', 'StrCpy', 'Format',
  'GetFarText', 'ReadNumber', 'BaseSetter', 'DirLoop', 'CantBeHere', 'OnControl', 'InitBresen', 'DoBresen',
  'Platform', 'SetJump', 'SetDebug', 'InspectObj', 'ShowSends', 'ShowObjs', 'ShowFree', 'MemoryInfo', 'StackUsage',
  'Profiler', 'GetMenu', 'SetMenu', 'GetSaveFiles', 'GetCWD', 'CheckFreeSpace', 'ValidPath', 'CoordPri', 'StrAt',
  'DeviceInfo', 'GetSaveDir', 'CheckSaveGame', 'ShakeScreen', 'FlushResources', 'SinMult', 'CosMult', 'SinDiv',
  'CosDiv', 'Graph', 'Joystick', 'ShiftScreen', 'Palette', 'MemorySegment', 'PalVary', 'Memory', 'ListOps', 'FileIO',
  'DoAudio', 'DoSync', 'AvoidPath', 'Sort', 'ATan', 'Lock', 'StrSplit', 'Message', 'IsItSkip', 'MergePoly',
  'ResCheck', 'AssertPalette', 'TextColors', 'TextFonts', 'Record', 'PlayBack', 'ShowMovie', 'SetVideoMode',
  'SetQuitStr', 'DbugStr',
]);

const sci2KernelNames = Object.freeze([
  'Load', 'UnLoad', 'ScriptID', 'DisposeScript', 'Lock', 'ResCheck', 'Purge', 'Clone', 'DisposeClone', 'RespondsTo',
  'SetNowSeen', 'NumLoops', 'NumCels', 'CelWide', 'CelHigh', 'GetHighPlanePri', 'GetHighItemPri', 'ShakeScreen',
  'OnMe', 'ShowMovie', 'SetVideoMode', 'AddScreenItem', 'DeleteScreenItem', 'UpdateScreenItem', 'FrameOut',
  'AddPlane', 'DeletePlane', 'UpdatePlane', 'RepaintPlane', 'SetShowStyle', 'ShowStylePercent', 'SetScroll',
  'AddMagnify', 'DeleteMagnify', 'IsHiRes', 'Graph', 'InvertRect', 'TextSize', 'Message', 'TextColors', 'TextFonts',
  'Dummy', 'SetQuitStr', 'EditText', 'InputText', 'CreateTextBitmap', 'DisposeTextBitmap', 'GetEvent',
  'GlobalToLocal', 'LocalToGlobal', 'MapKeyToDir', 'HaveMouse', 'SetCursor', 'VibrateMouse', 'SaveGame',
  'RestoreGame', 'RestartGame', 'GameIsRestarting', 'MakeSaveCatName', 'MakeSaveFileName', 'GetSaveFiles',
  'GetSaveDir', 'CheckSaveGame', 'CheckFreeSpace', 'DoSound', 'DoAudio', 'DoSync', 'NewList', 'DisposeList',
  'NewNode', 'FirstNode', 'LastNode', 'EmptyList', 'NextNode', 'PrevNode', 'NodeValue', 'AddAfter', 'AddToFront',
  'AddToEnd', 'Dummy', 'Dummy', 'FindKey', 'Dummy', 'Dummy', 'Dummy', 'DeleteKey', 'Dummy', 'Dummy', 'ListAt',
  'ListIndexOf', 'ListEachElementDo', 'ListFirstTrue', 'ListAllTrue', 'Random', 'Abs', 'Sqrt', 'GetAngle',
  'GetDistance', 'ATan', 'SinMult', 'CosMult', 'SinDiv', 'CosDiv', 'GetTime', 'Platform', 'BaseSetter', 'DirLoop',
  'CantBeHere', 'InitBresen', 'DoBresen', 'SetJump', 'AvoidPath', 'InPolygon', 'MergePoly', 'SetDebug',
  'InspectObject', 'MemoryInfo', 'Profiler', 'Record', 'PlayBack', 'MonoOut', 'SetFatalStr', 'GetCWD', 'ValidPath',
  'FileIO', 'Dummy', 'DeviceInfo', 'Palette', 'PalVary', 'PalCycle', 'Array', 'String', 'RemapColors',
  'IntegrityChecking', 'CheckIntegrity', 'ObjectIntersect', 'MarkMemory', 'TextWidth', 'PointSize', 'AddLine',
  'DeleteLine', 'UpdateLine', 'AddPolygon', 'DeletePolygon', 'UpdatePolygon', 'Bitmap', 'ScrollWindow', 'SetFontRes',
  'MovePlaneItems', 'PreloadResource', 'Dummy', 'ResourceTrack', 'CheckCDisc', 'GetSaveCDisc', 'TestPoly', 'WinHelp',
  'LoadChunk', 'SetPalStyleRange', 'AddPicAt', 'MessageBox',
]);

const sci21KernelNames = Object.freeze([
  'Load', 'UnLoad', 'ScriptID', 'DisposeScript', 'Lock', 'ResCheck', 'Purge', 'SetLanguage', 'Dummy', 'Dummy',
  'Clone', 'DisposeClone', 'RespondsTo', 'FindSelector', 'FindClass', 'Dummy', 'Dummy', 'Dummy', 'Dummy', 'Dummy',
  'SetNowSeen', 'NumLoops', 'NumCels', 'IsOnMe', 'AddMagnify', 'DeleteMagnify', 'CelRect', 'BaseLineSpan', 'CelWide',
  'CelHigh', 'AddScreenItem', 'DeleteScreenItem', 'UpdateScreenItem', 'FrameOut', 'CelInfo', 'Bitmap', 'CelLink',
  'Dummy', 'Dummy', 'Dummy', 'AddPlane', 'DeletePlane', 'UpdatePlane', 'RepaintPlane', 'GetHighPlanePri',
  'GetHighItemPri', 'SetShowStyle', 'ShowStylePercent', 'SetScroll', 'MovePlaneItems', 'ShakeScreen', 'Dummy',
  'Dummy', 'Dummy', 'Dummy', 'IsHiRes', 'SetVideoMode', 'ShowMovie', 'Robot', 'CreateTextBitmap', 'Random', 'Abs',
  'Sqrt', 'GetAngle', 'GetDistance', 'ATan', 'SinMult', 'CosMult', 'SinDiv', 'CosDiv', 'Text', 'Dummy', 'Message',
  'Font', 'EditText', 'InputText', 'ScrollWindow', 'Dummy', 'Dummy', 'Dummy', 'GetEvent', 'GlobalToLocal',
  'LocalToGlobal', 'MapKeyToDir', 'HaveMouse', 'SetCursor', 'VibrateMouse', 'Dummy', 'Dummy', 'Dummy', 'List',
  'Array', 'String', 'FileIO', 'BaseSetter', 'DirLoop', 'CantBeHere', 'InitBresen', 'DoBresen', 'SetJump',
  'AvoidPath', 'InPolygon', 'MergePoly', 'ObjectIntersect', 'Dummy', 'MemoryInfo', 'DeviceInfo', 'Palette',
  'PalVary', 'PalCycle', 'RemapColors', 'AddLine', 'DeleteLine', 'UpdateLine', 'AddPolygon', 'DeletePolygon',
  'UpdatePolygon', 'DoSound', 'DoAudio', 'DoSync', 'Save', 'GetTime', 'Platform', 'CD', 'SetQuitStr', 'GetConfig',
  'Table', 'WinHelp', 'Dummy', 'Dummy', 'Dummy', 'PrintDebug', 'Dummy', 'Dummy', 'Dummy', 'Dummy', 'Dummy', 'Dummy',
  'LoadChunk', 'SetPalStyleRange', 'AddPicAt', 'Dummy', 'NewRoom', 'Dummy', 'Priority', 'MorphOn', 'PlayVMD',
  'SetHotRectangles', 'MulDiv', 'GetSierraProfileInt', 'GetSierraProfileString', 'SetWindowsOption',
  'GetWindowsOption', 'WinDLL', 'Dummy', 'Dummy', 'DeletePic', 'Dummy', 'WebConnect', 'Dummy', 'PlayDuck',
]);

/** The property selectors every object starts with (4 in SCI0-SCI1, 9 with separate heap resources). */
export const defaultSelectorNamesSCI0 = Object.freeze(['species', 'superClass', '-info-', 'name']);
export const defaultSelectorNamesSCI11 = Object.freeze([
  '-objID-', '-size-', '-propDict-', '-methDict-', '-classScript-', '-script-', '-super-', '-info-', 'name',
]);

export function getDefaultSelectorNames(version) {
  return version.SeparateHeapResources ? defaultSelectorNamesSCI11 : defaultSelectorNamesSCI0;
}

/**
 * Reads a length-prefixed vocab string at `pos`: u16 length followed by that many characters. The string
 * also ends at a NUL (the .sco flavour counts a trailing NUL in its length).
 * @returns {{text: string, end: number}|null} null when it runs past the end of the data
 */
export function readCountedString(bytes, pos) {
  if (pos < 0 || pos + 2 > bytes.length) return null;
  let size = bytes[pos] | (bytes[pos + 1] << 8);
  let p = pos + 2;
  let text = '';
  while (size) {
    if (p >= bytes.length) return null;
    const b = bytes[p++];
    if (b === 0) break;
    text += String.fromCharCode(b);
    size--;
  }
  return { text, end: p };
}

// ---- selectors (vocab 997) ---------------------------------------------------------------------

/**
 * @typedef {Object} SelectorTable
 * @property {(string|null)[]} names  indexed by selector number; null marks an unused slot (stored in the
 *   resource as a pointer to the shared "BAD SELECTOR" string).
 */

/**
 * @param {Uint8Array} bytes vocab 997
 * @param {Object} version
 * @returns {SelectorTable}
 */
export function readSelectorTable(bytes, version) {
  const names = [];
  if (!bytes || bytes.length < 2) return { names };
  const total = (bytes[0] | (bytes[1] << 8)) + 1;
  let firstBadOffset = 0;
  for (let i = 0; i < total; i++) {
    const p = 2 + i * 2;
    if (p + 2 > bytes.length) break;
    const offset = bytes[p] | (bytes[p + 1] << 8);
    if (offset === firstBadOffset) {
      names.push(null);
    } else {
      const s = readCountedString(bytes, offset);
      if (s) {
        if (s.text === BAD_SELECTOR) {
          names.push(null);
          firstBadOffset = offset;
        } else {
          names.push(s.text);
        }
      }
      // (an unreadable entry is dropped, as in the original)
    }
    // Early SCI0 (the KQ4-era script format) only uses even selector numbers.
    if (version?.HasOldSCI0ScriptHeader) names.push(null);
  }
  return { names };
}

/**
 * Serializes a selector table. Layout matches SCICompanion (and Sierra's own files): the max index, one
 * offset per selector, "BAD SELECTOR" first if any slot is unused, then each name as u16 length + characters.
 * @param {SelectorTable} table
 * @returns {Uint8Array}
 */
export function writeSelectorTable(table, version) {
  let names = table.names;
  if (version?.HasOldSCI0ScriptHeader) names = names.filter((_, i) => (i & 1) === 0);
  const w = new ByteWriter(4096);
  w.u16(names.length - 1);
  let offset = 2 + names.length * 2;
  const needBad = names.some((n) => n === null || n === undefined);
  let badOffset = 0xffff;
  if (needBad) {
    badOffset = offset;
    offset += BAD_SELECTOR.length + 2;
  }
  for (const name of names) {
    if (name === null || name === undefined) {
      w.u16(badOffset);
    } else {
      w.u16(offset);
      offset += name.length + 2;
    }
  }
  if (needBad) w.u16(BAD_SELECTOR.length).string(BAD_SELECTOR);
  for (const name of names) {
    if (name !== null && name !== undefined) w.u16(name.length).string(name);
  }
  return w.toUint8Array();
}

/** Name of a selector: the stored name, 'BAD SELECTOR' for an unused slot, `sel_<n>` beyond the table. */
export function selectorName(table, index) {
  if (index >= 0 && index < table.names.length) return table.names[index] ?? BAD_SELECTOR;
  return `sel_${index}`;
}

const selectorIndexCache = new WeakMap();

function selectorIndex(table) {
  let entry = selectorIndexCache.get(table);
  if (!entry || entry.names !== table.names || entry.length !== table.names.length) {
    const map = new Map();
    table.names.forEach((name, i) => { if (name !== null && name !== undefined) map.set(name, i); });
    entry = { names: table.names, length: table.names.length, map };
    selectorIndexCache.set(table, entry);
  }
  return entry.map;
}

/**
 * Selector number for a name, or -1. (When a name occurs twice the highest number wins, as in the original.)
 * A reverse index is cached per table; change `table.names` only through addSelector() or by replacing the array.
 */
export function findSelector(table, name) {
  return selectorIndex(table).get(name) ?? -1;
}

export function isSelectorName(table, name) { return selectorIndex(table).has(name); }

/** ["12 (0xc): doit", ...] for every named selector. */
export function getSelectorNamesForDisplay(table) {
  const out = [];
  table.names.forEach((name, i) => {
    if (name !== null && name !== undefined) out.push(`${i} (0x${i.toString(16)}): ${name}`);
  });
  return out;
}

/**
 * Adds a selector (the compiler does this for new property/method names). The name takes the first unused
 * slot if there is one, otherwise it is appended. Returns the existing number if the name is already present.
 * @returns {number} the selector number
 */
export function addSelector(table, name, version) {
  const existing = findSelector(table, name);
  if (existing >= 0) return existing;
  const names = table.names;
  const step = version?.HasOldSCI0ScriptHeader ? 2 : 1;
  let slot = -1;
  for (let i = 0; i < names.length; i += step) {
    if (names[i] === null || names[i] === undefined) { slot = i; break; }
  }
  if (slot < 0) {
    slot = names.length;
    names.push(name);
    if (step === 2) names.push(null);
  } else {
    names[slot] = name;
  }
  const entry = selectorIndexCache.get(table);
  if (entry && entry.names === names) {
    entry.map.set(name, slot);
    entry.length = names.length;
  }
  return slot;
}

/** Selector numbers of the default (species, superClass, -info-, name, ...) properties present in the table. */
export function getDefaultSelectors(table, version) {
  const out = new Set();
  for (const name of getDefaultSelectorNames(version)) {
    const i = findSelector(table, name);
    if (i >= 0) out.add(i);
  }
  return out;
}

// ---- kernels (vocab 999) -----------------------------------------------------------------------

const MISSING_KERNEL = 113;
const MISSING_KERNEL_NAME = 'Joystick';

// SCI0 interpreters number their kernel functions differently from SCI01/SCI1: four file functions follow
// SetCursor, two functions go by older names, and the table ends at Joystick (adjustments as in ScummVM).
const sci0KernelNames = (() => {
  const names = [...sci0sci1KernelNames];
  names.splice(0x29, 0, 'FOpen', 'FPuts', 'FGets', 'FClose');
  names[0x51] = 'CanBeHere';
  names[0x55] = 'DoAvoider';
  names.length = 0x72;
  return Object.freeze(names);
})();

/**
 * The built-in kernel name list for games that don't ship vocab 999.
 * @param {Object} version `version.Kernels` selects the SCI2 / SCI2.1 lists
 * @param {{sci0?: boolean}} [options] `sci0: true` selects the SCI0 numbering (see detectKernelLayout in
 *   compiled-script.js; GameLookups works this out by itself)
 */
export function getDefaultKernelNames(version, options = {}) {
  switch (version?.Kernels) {
    case KernelSet.SCI2: return sci2KernelNames;
    case KernelSet.SCI21: return sci21KernelNames;
    default: return options.sci0 ? sci0KernelNames : sci0sci1KernelNames;
  }
}

/**
 * @typedef {Object} KernelTable
 * @property {string[]} names   indexed by kernel function number
 * @property {'vocab'|'vocab-strings'|'builtin'} source where the names came from
 */

/**
 * @param {Uint8Array|null|undefined} bytes vocab 999, or nothing to use the built-in list for `version.Kernels`
 * @param {Object} version
 * @param {{sci0?: boolean}} [options] passed to getDefaultKernelNames when the built-in list is used
 * @returns {KernelTable}
 */
export function readKernelTable(bytes, version, options = {}) {
  if (!bytes || bytes.length === 0) return { names: [...getDefaultKernelNames(version, options)], source: 'builtin' };
  // Normal form: count, offsets, counted strings. (The count is taken literally here, unlike vocab 997:
  // SCI0 games say 113 and the 114th name, Joystick, is garbage.)
  const names = [];
  let ok = bytes.length >= 2;
  if (ok) {
    const count = bytes[0] | (bytes[1] << 8);
    for (let i = 0; i < count && ok; i++) {
      const p = 2 + i * 2;
      if (p + 2 > bytes.length) { ok = false; break; }
      const s = readCountedString(bytes, bytes[p] | (bytes[p + 1] << 8));
      if (!s) { ok = false; break; }
      names.push(s.text);
    }
  }
  if (ok) return { names, source: 'vocab' };
  // KQ1-style: plain NUL-terminated strings.
  const r = new ByteReader(bytes);
  const alt = [];
  while (!r.eof) alt.push(r.cstring());
  return { names: alt, source: 'vocab-strings' };
}

/** Name of a kernel function; `kernel_<n>` when unknown (113 is always Joystick). */
export function kernelName(table, index) {
  if (index >= 0 && index < table.names.length) return table.names[index];
  if (index === MISSING_KERNEL) return MISSING_KERNEL_NAME;
  return `kernel_${index}`;
}

/** Kernel number for a name, or -1. */
export function findKernel(table, name) {
  const i = table.names.indexOf(name);
  if (i >= 0) return i;
  return name === MISSING_KERNEL_NAME ? MISSING_KERNEL : -1;
}

// ---- opcode names (vocab 998) ------------------------------------------------------------------

/**
 * Vocab 998 lists the interpreter's opcode names (for Sierra's debugger). Nothing in the tool chain depends
 * on it; opcodes.js has the authoritative table.
 * @returns {{entries: {type:number, name:string}[], trailing?: number[]}}
 */
export function readOpcodeNameTable(bytes) {
  const entries = [];
  if (!bytes || bytes.length < 2) return { entries };
  const count = bytes[0] | (bytes[1] << 8);
  let end = 2 + count * 2;
  for (let i = 0; i < count; i++) {
    const p = 2 + i * 2;
    if (p + 2 > bytes.length) break;
    const offset = bytes[p] | (bytes[p + 1] << 8);
    if (offset + 4 > bytes.length) break;
    const length = bytes[offset] | (bytes[offset + 1] << 8);
    const type = bytes[offset + 2] | (bytes[offset + 3] << 8);
    let name = '';
    for (let j = 0; j < length - 2 && offset + 4 + j < bytes.length; j++) name += String.fromCharCode(bytes[offset + 4 + j]);
    entries.push({ type, name });
    end = Math.max(end, offset + 2 + length);
  }
  const table = { entries };
  // Sierra's files end with a stray Ctrl-Z; keep whatever follows the last entry so the table round-trips.
  if (entries.length === count && end < bytes.length) table.trailing = [...bytes.subarray(end)];
  return table;
}

export function writeOpcodeNameTable(table) {
  const w = new ByteWriter(2048);
  const entries = table.entries;
  w.u16(entries.length);
  let offset = 2 + entries.length * 2;
  for (const e of entries) { w.u16(offset); offset += 4 + e.name.length; }
  for (const e of entries) w.u16(e.name.length + 2).u16(e.type).string(e.name);
  if (table.trailing) w.bytes(table.trailing);
  return w.toUint8Array();
}

// ---- class table (vocab 996) -------------------------------------------------------------------

/**
 * @typedef {Object} ClassTable
 * @property {number[]} scripts   indexed by species (class) number: the script that defines the class.
 *   The n-th occurrence of a script number is that script's n-th class.
 * @property {number[]} [reserved] the first word of each entry (a pointer the interpreter fills in at run time);
 *   only present when some entry has a non-zero value, so unusual files still round-trip.
 */

/** @returns {ClassTable} */
export function readClassTable(bytes) {
  const scripts = [];
  const reserved = [];
  let anyReserved = false;
  if (bytes) {
    for (let p = 0; p + 4 <= bytes.length; p += 4) {
      const r = bytes[p] | (bytes[p + 1] << 8);
      if (r) anyReserved = true;
      reserved.push(r);
      scripts.push(bytes[p + 2] | (bytes[p + 3] << 8));
    }
  }
  const table = { scripts };
  if (anyReserved) table.reserved = reserved;
  return table;
}

/** @param {ClassTable} table */
export function writeClassTable(table) {
  const w = new ByteWriter(Math.max(16, table.scripts.length * 4));
  table.scripts.forEach((script, i) => w.u16(table.reserved?.[i] ?? 0).u16(script));
  return w.toUint8Array();
}

/** Species number of the `classIndexInScript`-th class of a script, or -1. */
export function getSpeciesIndex(table, script, classIndexInScript) {
  let n = 0;
  for (let i = 0; i < table.scripts.length; i++) {
    if (table.scripts[i] !== script) continue;
    if (n === classIndexInScript) return i;
    n++;
  }
  return -1;
}

/** @returns {{script:number, classIndexInScript:number}|null} */
export function getSpeciesLocation(table, species) {
  if (species < 0 || species >= table.scripts.length) return null;
  const script = table.scripts[species];
  let n = 0;
  for (let i = 0; i < species; i++) if (table.scripts[i] === script) n++;
  return { script, classIndexInScript: n };
}

/** All species numbers defined by a script, in class order. */
export function getSpeciesOfScript(table, script) {
  const out = [];
  table.scripts.forEach((s, i) => { if (s === script) out.push(i); });
  return out;
}

/**
 * Species number for a script's n-th class, appending a new entry to the table if it has none yet
 * (SCICompanion's MaybeAddSpeciesIndex).
 * @returns {{species:number, added:boolean}}
 */
export function addClass(table, script, classIndexInScript) {
  const existing = getSpeciesIndex(table, script, classIndexInScript);
  if (existing >= 0) return { species: existing, added: false };
  table.scripts.push(script);
  if (table.reserved) table.reserved.push(0);
  return { species: table.scripts.length - 1, added: true };
}

/**
 * Drops entries for classes that no longer exist (SCICompanion's PurgeOldClasses).
 * NOTE: this renumbers every later species, so all scripts must be recompiled afterwards.
 * @param {(script:number) => number} getClassCount number of classes the script currently defines
 *   (0 or negative if the script doesn't exist)
 * @returns {ClassTable} a new table
 */
export function purgeClassTable(table, getClassCount) {
  const scripts = [];
  const seen = new Map();
  for (const script of table.scripts) {
    const indexInScript = seen.get(script) ?? 0;
    seen.set(script, indexInScript + 1);
    if (indexInScript < getClassCount(script)) scripts.push(script);
  }
  return { scripts };
}
