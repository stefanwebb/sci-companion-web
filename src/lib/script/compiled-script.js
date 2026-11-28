// Reader for compiled script resources (and SCI1.1 heap resources).
// Port of SCICompanion's Compile/CompiledScript.{h,cpp} (CompiledScript / CompiledObject).
//
// Three on-disk layouts are handled:
//   SCI0 / SCI01 / SCI1 - one resource made of typed sections (objects, code, strings, saids, exports...).
//                         Early SCI0 (HasOldSCI0ScriptHeader) prefixes this with a local variable count.
//   SCI1.1              - a script resource (exports, property/method dictionaries, code) and a heap
//                         resource (local variables, object property values, strings).
// The result is a plain-data model; the helper functions below take the model as their first argument.

import {
  Opcode, rawToOpcode, getInstructionSize, decodeInstruction, isBranchOpcode,
} from './opcodes.js';

export const OBJECT_MAGIC = 0x1234;
export const InfoClassFlag = 0x8000;
export const InfoCloneFlag = 0x0001;
/** KQ5-CD has patch scripts with 0xfffe in the export table. */
export const KQ5CD_BadExport = 0xfffe;

/** Section types of SCI0 - SCI1 script resources. */
export const ScriptSectionType = Object.freeze({
  End: 0,
  Object: 1,
  Code: 2,
  Synonyms: 3,
  Said: 4,
  Strings: 5,
  Class: 6,
  Exports: 7,
  Relocation: 8,
  PreloadText: 9,
  LocalVars: 10,
});

/**
 * @typedef {Object} CompiledVarValue
 * @property {number} value            the 16-bit value
 * @property {boolean} isObjectOrString true when the value is a pointer to a string, said spec or object
 *   (SCI1.1: it is listed in the heap's relocation table; SCI0: it equals a known string/said offset)
 */

/**
 * @typedef {Object} CompiledObject
 * @property {string} name            from the name property, or "Class_<script>_<index>" when unnamed
 * @property {boolean} hasName        false when the name above was generated
 * @property {boolean} isInstance     false for classes
 * @property {boolean} isPublic       referenced by the script's export table
 * @property {number} species         for classes: the species (class) number. For instances this is the raw
 *                                    value of the species slot (SCI0: same as superClass; SCI1.1: 0xffff).
 *                                    Use getObjectSpecies() for "the class that defines this object's properties".
 * @property {number} superClass      species number of the super class (0xffff for a root class)
 * @property {number} info            the -info- property (0x8000 = class)
 * @property {number} offset          offset of the object's 0x1234 marker (SCI0: in the script resource,
 *                                    SCI1.1: in the heap resource)
 * @property {number} posInResource   SCI0: offset just after the marker; SCI1.1: same as `offset`
 * @property {number} pointerOffset   the offset other code uses to refer to this object (lofsa operands,
 *                                    export table entries): offset + 8 in SCI0-SCI1, offset in SCI1.1
 * @property {number[]} propertySelectors selector per property, *including* the 4 (SCI0) / 9 (SCI1.1) system
 *                                    properties. Only classes carry these; empty for instances.
 * @property {CompiledVarValue[]} propertyValues one per property, including the system ones. (In SCI1.1 the
 *                                    first 5 are not stored on disk and read as 0.)
 * @property {number[]} methodSelectors selector per method defined by this object
 * @property {number[]} methodOffsets code offset (in the script resource) per method
 * @property {number} propertyDictOffset SCI1.1: -propDict- (offset of the selector list in the script resource); else 0
 * @property {number} methodDictOffset  offset of the method selector count in the script resource
 */

/**
 * @typedef {Object} CompiledScript
 * @property {number} scriptNumber
 * @property {Object} version              the SCI version traits it was read with
 * @property {Uint8Array} bytes            the script resource (code offsets index into this)
 * @property {Uint8Array|null} heapBytes   the heap resource (SCI1.1) or null
 * @property {boolean} hasSeparateHeap
 * @property {number[]} exports            export table: per export index an offset. A procedure's code offset in
 *                                         `bytes`, or an object's pointerOffset, or 0 for an empty slot.
 * @property {boolean} exportsAreWide      SCI1 "mid" games store 32-bit export entries
 * @property {number[]} exportedObjectOffsets the export values that refer to objects
 * @property {CompiledObject[]} objects    classes and instances in file order
 * @property {CompiledVarValue[]} localVars script variables (for script 0 these are the globals)
 * @property {{offset:number, text:string}[]} strings  offsets are in `bytes` (SCI0) or `heapBytes` (SCI1.1)
 * @property {{offset:number, tokens:number[]}[]} saids  token: 0xf0-0xf9 operator, otherwise a word group number
 * @property {{synonym:number, mainWord:number}[]} synonyms word group pairs (SCI0 section 3)
 * @property {boolean} preloadText
 * @property {{offset:number, type:number, length:number}[]} sections raw section list (SCI0-SCI1 only);
 *                                         offset is of the 4-byte section header, length includes it
 * @property {number[]} relocations        SCI0: offsets (in `bytes`) of words holding pointers (section 8).
 *                                         SCI1.1: offsets in `bytes` of words that point into the heap.
 * @property {number[]} heapRelocations    SCI1.1: offsets in `heapBytes` of words that point into the heap
 * @property {{begin:number, end:number}[]} codeSections ranges of `bytes` that hold byte code
 * @property {number} localVarsOffset      offset of the first local variable value (in bytes / heapBytes), or -1
 * @property {string[]} warnings           non-fatal oddities met while reading
 */

function u16(bytes, pos) { return bytes[pos] | (bytes[pos + 1] << 8); }

function readCString(bytes, pos, limit = bytes.length) {
  let s = '';
  let p = pos;
  while (p < limit) {
    const c = bytes[p++];
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return { text: s, end: p };
}

function generateClassName(scriptNumber, classIndex) { return `Class_${scriptNumber}_${classIndex}`; }

// Known bad exports in Sierra games (script, export index, offset). Only removed on request.
const badExports = [
  { script: 11, index: 1, offset: 0x386 }, // KQ6
  { script: 11, index: 1, offset: 0x2a3 }, // KQ6 CD
];

function isBadExport(script, index, offset) {
  return badExports.some((b) => b.script === script && b.index === index && b.offset === offset);
}

/**
 * Parses a compiled script.
 * @param {Uint8Array} scriptBytes the (decompressed) script resource
 * @param {Uint8Array|null} heapBytes the heap resource for SCI1.1 games (version.SeparateHeapResources), else null
 * @param {Object} version SCI version traits
 * @param {number} scriptNumber
 * @param {{loadExports?: boolean, removeBadExports?: boolean}} [options] `loadExports: false` skips the export
 *   table (SCI0-SCI1; used by version detection); `removeBadExports` zeroes known-corrupt Sierra exports.
 * @returns {CompiledScript}
 * @throws {Error} when the data is not a script of the stated format
 */
export function readCompiledScript(scriptBytes, heapBytes, version, scriptNumber, options = {}) {
  if (!scriptBytes || scriptBytes.length === 0) throw new Error(`Script ${scriptNumber} is empty`);
  const script = {
    scriptNumber,
    version,
    bytes: scriptBytes,
    heapBytes: version.SeparateHeapResources ? heapBytes ?? null : null,
    hasSeparateHeap: !!version.SeparateHeapResources,
    exports: [],
    exportsAreWide: false,
    exportedObjectOffsets: [],
    objects: [],
    localVars: [],
    strings: [],
    saids: [],
    synonyms: [],
    preloadText: false,
    sections: [],
    relocations: [],
    heapRelocations: [],
    codeSections: [],
    localVarsOffset: -1,
    warnings: [],
  };
  if (version.SeparateHeapResources) {
    if (!heapBytes) throw new Error(`Script ${scriptNumber} has no heap resource`);
    loadSCI11(script, options);
  } else {
    loadSCI0(script, options);
  }
  return script;
}

// ---- SCI0 - SCI1 -------------------------------------------------------------------------------

function* iterateSections(bytes, start, warnings) {
  let pos = start;
  while (pos + 2 <= bytes.length) {
    const type = u16(bytes, pos);
    if (type === 0) return;
    if (pos + 4 > bytes.length) {
      warnings?.push(`Truncated section header at $${pos.toString(16)}`);
      return;
    }
    const length = u16(bytes, pos + 2);
    if (length < 4) {
      warnings?.push(`Bad section length ${length} at $${pos.toString(16)}`);
      return;
    }
    yield { offset: pos, type, length };
    pos += length;
  }
}

function readSaids(script, start, end) {
  const bytes = script.bytes;
  let pos = start;
  // "- 1": we need at least a little more data to read (some compilers pad the section).
  while (pos < end - 1) {
    const offset = pos;
    const tokens = [];
    let done = false;
    while (!done) {
      if (pos >= bytes.length) return;
      const b = bytes[pos++];
      if (b === 0xff) {
        done = true;
      } else if (b >= 0xf0) {
        tokens.push(b);
      } else {
        if (pos >= bytes.length) return;
        tokens.push((b << 8) | bytes[pos++]);
      }
    }
    script.saids.push({ offset, tokens });
  }
}

function readStrings(script, start, end) {
  const bytes = script.bytes;
  let pos = start;
  const limit = Math.min(end, bytes.length);
  while (pos < limit) {
    const s = readCString(bytes, pos);
    script.strings.push({ offset: pos, text: s.text });
    pos = s.end;
  }
}

function readObjectSCI0(script, pos, sectionEnd, isClass, classIndex, pointerValues) {
  const bytes = script.bytes;
  const limit = bytes.length;
  if (pos + 8 > limit || u16(bytes, pos) !== OBJECT_MAGIC) return null;
  const obj = newObject();
  obj.isInstance = !isClass;
  obj.offset = pos;
  obj.posInResource = pos + 2;
  obj.pointerOffset = pos + 8;
  let p = pos + 2;
  p += 2; // local variable offset (filled in by the interpreter)
  p += 2; // offset of the function selector list
  const numVars = u16(bytes, p); p += 2;
  for (let i = 0; i < numVars && p + 2 <= limit; i++, p += 2) {
    const value = u16(bytes, p);
    obj.propertyValues.push({ value, isObjectOrString: pointerValues.has(value) });
  }
  let nameOffset = 0;
  if (obj.propertyValues.length >= 3) {
    obj.species = obj.propertyValues[0].value;
    obj.superClass = obj.propertyValues[1].value;
    obj.info = obj.propertyValues[2].value;
    if (obj.propertyValues.length >= 4) nameOffset = obj.propertyValues[3].value;
  }
  if (isClass) {
    for (let i = 0; i < numVars && p + 2 <= limit; i++, p += 2) obj.propertySelectors.push(u16(bytes, p));
  }
  if (p + 2 > limit) return null;
  obj.methodDictOffset = p;
  const numMethods = u16(bytes, p); p += 2;
  for (let i = 0; i < numMethods && p + 2 <= limit; i++, p += 2) obj.methodSelectors.push(u16(bytes, p));
  p += 2; // a zero word separates the selectors from the code pointers
  for (let i = 0; i < numMethods && p + 2 <= limit; i++, p += 2) obj.methodOffsets.push(u16(bytes, p));
  if (obj.methodOffsets.length !== obj.methodSelectors.length) return null;
  if (nameOffset !== 0 && nameOffset < limit) {
    obj.name = readCString(bytes, nameOffset).text;
    obj.hasName = true;
  } else {
    obj.name = generateClassName(script.scriptNumber, classIndex);
  }
  return obj;
}

function newObject() {
  return {
    name: '',
    hasName: false,
    isInstance: false,
    isPublic: false,
    species: 0,
    superClass: 0,
    info: 0,
    offset: 0,
    posInResource: 0,
    pointerOffset: 0,
    propertySelectors: [],
    propertyValues: [],
    methodSelectors: [],
    methodOffsets: [],
    propertyDictOffset: 0,
    methodDictOffset: 0,
  };
}

function loadSCI0(script, options) {
  const { bytes, version } = script;
  let start = 0;
  if (version.HasOldSCI0ScriptHeader) {
    // No local variable section: the first word says how many there are and code initializes them.
    if (bytes.length < 2) throw new Error(`Script ${script.scriptNumber} is too short`);
    const count = u16(bytes, 0);
    for (let i = 0; i < count; i++) script.localVars.push({ value: 0, isObjectOrString: false });
    start = 2;
  }

  // Saids and strings first: we need to know which values are string/said pointers.
  for (const s of iterateSections(bytes, start, null)) {
    if (s.type === ScriptSectionType.Said) readSaids(script, s.offset + 4, s.offset + s.length);
    else if (s.type === ScriptSectionType.Strings) readStrings(script, s.offset + 4, s.offset + s.length);
  }
  const pointerValues = new Set();
  for (const s of script.saids) pointerValues.add(s.offset);
  for (const s of script.strings) pointerValues.add(s.offset);

  let classIndex = 0;
  for (const s of iterateSections(bytes, start, script.warnings)) {
    script.sections.push(s);
    const dataStart = s.offset + 4;
    const dataEnd = Math.min(s.offset + s.length, bytes.length);
    switch (s.type) {
      case ScriptSectionType.Object:
      case ScriptSectionType.Class: {
        const obj = readObjectSCI0(script, dataStart, dataEnd, s.type === ScriptSectionType.Class, classIndex, pointerValues);
        if (obj) script.objects.push(obj);
        else script.warnings.push(`Corrupt object at $${dataStart.toString(16)} skipped`);
        classIndex++;
        break;
      }
      case ScriptSectionType.Code:
        script.codeSections.push({ begin: dataStart, end: dataEnd });
        break;
      case ScriptSectionType.Synonyms:
        for (let p = dataStart; p + 4 <= dataEnd; p += 4) {
          script.synonyms.push({ synonym: u16(bytes, p), mainWord: u16(bytes, p + 2) });
        }
        break;
      case ScriptSectionType.Exports: {
        if (options.loadExports === false || dataStart + 2 > dataEnd) break;
        const count = u16(bytes, dataStart);
        const room = s.length - 6;
        let wide = !!version.IsExportWide;
        if (count > 0) {
          if (room === count * 4) wide = true;
          else if (room === count * 2) wide = false;
        }
        script.exportsAreWide = wide;
        const size = wide ? 4 : 2;
        for (let i = 0, p = dataStart + 2; i < count && p + size <= bytes.length; i++, p += size) {
          let offset = u16(bytes, p);
          if (options.removeBadExports && isBadExport(script.scriptNumber, i, offset)) offset = 0;
          script.exports.push(offset);
        }
        break;
      }
      case ScriptSectionType.Relocation: {
        if (dataStart + 2 > dataEnd) break;
        const count = u16(bytes, dataStart);
        for (let i = 0, p = dataStart + 2; i < count && p + 2 <= dataEnd; i++, p += 2) script.relocations.push(u16(bytes, p));
        break;
      }
      case ScriptSectionType.PreloadText:
        script.preloadText = true;
        break;
      case ScriptSectionType.LocalVars:
        script.localVarsOffset = dataStart;
        for (let p = dataStart; p + 2 <= dataEnd; p += 2) {
          const value = u16(bytes, p);
          script.localVars.push({ value, isObjectOrString: pointerValues.has(value) });
        }
        break;
      default:
        break;
    }
  }

  // Objects are public if the export table points at them (at their first property, 8 bytes in).
  const exported = new Set(script.exports);
  for (const obj of script.objects) {
    obj.isPublic = exported.has(obj.pointerOffset);
    if (obj.isPublic) script.exportedObjectOffsets.push(obj.pointerOffset);
  }
}

// ---- SCI1.1 ------------------------------------------------------------------------------------

function readObjectSCI11(script, heapPos, classIndex, heapPointers) {
  const heap = script.heapBytes;
  const scr = script.bytes;
  const obj = newObject();
  obj.offset = heapPos;
  obj.posInResource = heapPos;
  obj.pointerOffset = heapPos;
  if (heapPos + 10 > heap.length) return null;
  const numVars = u16(heap, heapPos + 2);
  const varOffset = u16(heap, heapPos + 4);
  const methodsOffset = u16(heap, heapPos + 6);
  if (heapPos + numVars * 2 > heap.length) return null;
  obj.propertyDictOffset = varOffset;
  obj.methodDictOffset = methodsOffset;
  // The first five properties (-objID-, -size-, -propDict-, -methDict-, -classScript-) are the header
  // words themselves and are represented as zero, as in SCICompanion.
  let nameValue = null;
  for (let i = 0; i < numVars; i++) {
    if (i < 5) {
      obj.propertyValues.push({ value: 0, isObjectOrString: false });
      continue;
    }
    const p = heapPos + i * 2;
    const pv = { value: u16(heap, p), isObjectOrString: heapPointers.has(p) };
    obj.propertyValues.push(pv);
    if (i === 5) obj.species = pv.value;
    else if (i === 6) obj.superClass = pv.value;
    else if (i === 7) obj.info = pv.value;
    else if (i === 8) nameValue = pv;
  }
  obj.isInstance = (obj.info & InfoClassFlag) === 0;
  // Property selectors exist only for classes (an instance's -propDict- is not a usable list).
  if (!obj.isInstance) {
    for (let i = 0, p = varOffset; i < numVars && p + 2 <= scr.length; i++, p += 2) obj.propertySelectors.push(u16(scr, p));
  }
  if (methodsOffset + 2 <= scr.length) {
    const numMethods = u16(scr, methodsOffset);
    for (let i = 0, p = methodsOffset + 2; i < numMethods && p + 4 <= scr.length; i++, p += 4) {
      obj.methodSelectors.push(u16(scr, p));
      obj.methodOffsets.push(u16(scr, p + 2));
    }
    obj.endInScript = methodsOffset + 2 + obj.methodSelectors.length * 4;
  } else {
    obj.endInScript = 0;
    script.warnings.push(`Object at heap $${heapPos.toString(16)} has a method dictionary outside the script`);
  }
  // Known issue shared with SCICompanion: a class without a name property (e.g. SQ5 script 943) has some other
  // property in slot 8. A real name is always a relocated heap pointer, which filters most of those out.
  if (nameValue && nameValue.value !== 0 && nameValue.value < heap.length && nameValue.isObjectOrString) {
    obj.name = readCString(heap, nameValue.value).text;
    obj.hasName = true;
  } else {
    obj.name = generateClassName(script.scriptNumber, classIndex);
  }
  return obj;
}

function loadSCI11(script, options) {
  const scr = script.bytes;
  const heap = script.heapBytes;
  if (scr.length < 8 || heap.length < 4) throw new Error(`Script ${script.scriptNumber} is too short`);

  // Script resource: [0] offset of the list of script words that point into the heap (= end of code),
  // [2] zero, [4] preload-text flag, [6] export count, exports...
  const heapPointerListOffset = u16(scr, 0);
  const scriptPointers = new Set();
  if (heapPointerListOffset + 2 <= scr.length) {
    const count = u16(scr, heapPointerListOffset);
    for (let i = 0, p = heapPointerListOffset + 2; i < count && p + 2 <= scr.length; i++, p += 2) {
      const offset = u16(scr, p);
      scriptPointers.add(offset);
      script.relocations.push(offset);
    }
  } else {
    script.warnings.push('Script relocation table is outside the resource');
  }
  script.preloadText = u16(scr, 4) !== 0;

  let earliestCode = 0xffff;
  const numExports = u16(scr, 6);
  let pos = 8;
  for (let i = 0; i < numExports && pos + 2 <= scr.length; i++, pos += 2) {
    const isHeapPointer = scriptPointers.has(pos);
    let offset = u16(scr, pos);
    if (options.removeBadExports && isBadExport(script.scriptNumber, i, offset)) offset = 0;
    script.exports.push(offset);
    if (isHeapPointer) script.exportedObjectOffsets.push(offset);
    else if (offset !== 0) earliestCode = Math.min(earliestCode, offset);
  }
  let addressAfterLastObject = pos;

  // Heap resource: [0] offset of the heap relocation table (= end of strings), [2] local count, locals,
  // objects (each starting with 0x1234), a zero word, strings.
  const heapPointerOffsetsOffset = u16(heap, 0);
  const heapPointers = new Set();
  if (heapPointerOffsetsOffset + 2 <= heap.length) {
    const count = u16(heap, heapPointerOffsetsOffset);
    for (let i = 0, p = heapPointerOffsetsOffset + 2; i < count && p + 2 <= heap.length; i++, p += 2) {
      const offset = u16(heap, p);
      heapPointers.add(offset);
      script.heapRelocations.push(offset);
    }
  } else {
    script.warnings.push('Heap relocation table is outside the resource');
  }
  const stringsEnd = Math.min(heapPointerOffsetsOffset, heap.length);

  const localsCount = u16(heap, 2);
  let hp = 4;
  script.localVarsOffset = hp;
  for (let i = 0; i < localsCount && hp + 2 <= heap.length; i++, hp += 2) {
    script.localVars.push({ value: u16(heap, hp), isObjectOrString: heapPointers.has(hp) });
  }

  const exportedObjects = new Set(script.exportedObjectOffsets);
  let classIndex = 0;
  let objectsIntact = true;
  while (hp + 2 <= heap.length && u16(heap, hp) === OBJECT_MAGIC) {
    const obj = readObjectSCI11(script, hp, classIndex, heapPointers);
    if (!obj) {
      // Without the object's size the rest of the heap (further objects, strings) cannot be located.
      script.warnings.push(`Corrupt object at heap offset $${hp.toString(16)}; the rest of the heap was not read`);
      objectsIntact = false;
      break;
    }
    obj.isPublic = exportedObjects.has(hp);
    addressAfterLastObject = Math.max(addressAfterLastObject, obj.endInScript);
    delete obj.endInScript;
    for (const codePointer of obj.methodOffsets) earliestCode = Math.min(earliestCode, codePointer);
    script.objects.push(obj);
    hp += Math.max(obj.propertyValues.length, 5) * 2;
    classIndex++;
  }
  hp += 2; // the zero terminator after the objects

  // Strings. Empty strings are kept, except a bogus one produced by the word alignment at the end.
  while (objectsIntact && hp < stringsEnd) {
    const s = readCString(heap, hp, stringsEnd);
    if (s.text.length || s.end < stringsEnd) script.strings.push({ offset: hp, text: s.text });
    hp = s.end;
  }

  // Everything between the object dictionaries and the relocation table is code.
  if (addressAfterLastObject < heapPointerListOffset && heapPointerListOffset <= scr.length) {
    script.codeSections.push({ begin: addressAfterLastObject, end: heapPointerListOffset });
    if (version0ExportValid(script.version)) {
      // SCI2+: a zero export means "the start of the code".
      script.exports = script.exports.map((e) => (e === 0 ? addressAfterLastObject : e));
    }
  }
  if (earliestCode !== 0xffff && earliestCode < addressAfterLastObject && !version0ExportValid(script.version)) {
    script.warnings.push(`Code pointer $${earliestCode.toString(16)} lies before the end of the object dictionaries`);
  }
}

function version0ExportValid(version) { return !!version.IsZeroExportValid; }

// ---- queries -----------------------------------------------------------------------------------

/**
 * The species whose class defines this object's property list: the object's own species for a class,
 * its super class for an instance.
 */
export function getObjectSpecies(obj) { return obj.isInstance ? obj.superClass : obj.species; }

/** Number of system properties at the start of every object: 9 with separate heap resources, else 4. */
export function getNumberOfDefaultSelectors(version) { return version.SeparateHeapResources ? 9 : 4; }

/**
 * As above, but one less when the `name` selector isn't among the first properties (some Sierra classes
 * have no name, e.g. QFG2 script 86).
 */
export function getNumberOfDefaultSelectorsFor(version, propertySelectors, nameSelector) {
  const count = getNumberOfDefaultSelectors(version);
  for (let i = 0; i < Math.min(count, propertySelectors.length); i++) {
    if (propertySelectors[i] === nameSelector) return count;
  }
  return count - 1;
}

export function isExportAnObject(script, offset) { return script.exportedObjectOffsets.includes(offset); }

/**
 * True when an export table value is the code offset of a public procedure: not an object, not an empty
 * slot, and inside a code section. (Sierra scripts mark unused slots with assorted junk: 0, 0xfffe, 0xf9ff,
 * 0xf000... SCICompanion only knows the first two and prints "CORRUPT SCRIPT" for the rest.)
 */
export function isExportAProcedure(script, offset) {
  return !isExportAnObject(script, offset)
    && (offset !== 0 || !!script.version.IsZeroExportValid)
    && offset !== KQ5CD_BadExport
    && containingCodeSection(script, offset) !== null;
}

/** @returns {CompiledObject|null} the object an export table value (or lofsa operand) refers to */
export function getObjectForExport(script, exportPointer) {
  return script.objects.find((o) => o.pointerOffset === exportPointer) ?? null;
}

/** @returns {CompiledObject|null} */
export function findObjectByName(script, name) {
  return script.objects.find((o) => o.name === name) ?? null;
}

/** @returns {CompiledObject|null} the class (not instance) in this script with the given species number */
export function findClassBySpecies(script, species) {
  return script.objects.find((o) => !o.isInstance && o.species === species) ?? null;
}

/**
 * What a script/heap offset (a lofsa/lofss operand or a pointer property value) refers to.
 * @returns {{type:'string', text:string, index:number}|{type:'said', index:number, tokens:number[]}
 *   |{type:'object', object:CompiledObject}|null}
 */
export function lookupOffset(script, offset) {
  let i = script.strings.findIndex((s) => s.offset === offset);
  if (i >= 0) return { type: 'string', text: script.strings[i].text, index: i };
  i = script.saids.findIndex((s) => s.offset === offset);
  if (i >= 0) return { type: 'said', index: i, tokens: script.saids[i].tokens };
  const object = getObjectForExport(script, offset);
  if (object) return { type: 'object', object };
  // Sierra's compilers wrote an empty string as two bytes, so a string after an empty one appears to start
  // one byte late; accept a pointer one past a string start.
  i = script.strings.findIndex((s) => s.offset + 1 === offset);
  if (i >= 0) return { type: 'string', text: script.strings[i].text.slice(1), index: i };
  return null;
}

/** The string or said at exactly this offset (no object / off-by-one handling), or null. */
export function getStringOrSaidFromOffset(script, offset) {
  let i = script.strings.findIndex((s) => s.offset === offset);
  if (i >= 0) return { type: 'string', text: script.strings[i].text, index: i };
  i = script.saids.findIndex((s) => s.offset === offset);
  if (i >= 0) return { type: 'said', index: i, tokens: script.saids[i].tokens };
  return null;
}

/** SCI1.1: is the heap word at `heapOffset` a relocated pointer? */
export function isHeapPointer(script, heapOffset) { return script.heapRelocations.includes(heapOffset); }

/** Main word group -> the word groups declared as its synonyms. */
export function getSynonymMap(script) {
  const map = new Map();
  for (const { synonym, mainWord } of script.synonyms) {
    if (!map.has(mainWord)) map.set(mainWord, []);
    map.get(mainWord).push(synonym);
  }
  return map;
}

function containingCodeSection(script, offset) {
  return script.codeSections.find((s) => offset >= s.begin && offset < s.end) ?? null;
}

/**
 * Scans all code for `call` instructions and returns the sorted, de-duplicated target offsets
 * (the script's local procedures, plus any exported procedure that is also called locally).
 * @returns {number[]}
 */
export function findInternalCalls(script) {
  const { bytes, version } = script;
  const targets = new Set();
  for (const section of script.codeSections) {
    let pos = section.begin;
    const end = Math.min(section.end, bytes.length);
    while (pos < end) {
      const raw = bytes[pos];
      const size = getInstructionSize(version, raw, bytes, pos);
      if (rawToOpcode(version, raw) === Opcode.CALL && pos + size <= end) {
        const byteForm = (raw & 1) === 1;
        let rel = byteForm ? bytes[pos + 1] : u16(bytes, pos + 1);
        if (byteForm && rel > 127) rel |= 0xff00;
        targets.add((pos + size + rel) & 0xffff);
      }
      pos += size;
    }
  }
  return [...targets].sort((a, b) => a - b);
}

/**
 * @typedef {Object} CodeEntry
 * @property {number} offset   code offset in script.bytes
 * @property {number} end      exclusive end of the function's extent: the next entry point or the end of
 *                             the code section (may include alignment padding after the final ret)
 * @property {'method'|'export'|'local'} kind  method of an object, public procedure, or call target
 * @property {string} name     "method_<hex offset>" or "proc_<hex offset>" (the names SCICompanion's disassembly
 *                             uses; selector and export names need the lookups, see `selector` / `exportIndex`)
 * @property {CompiledObject} [object]   for methods
 * @property {number} [objectIndex]      index into script.objects
 * @property {number} [selector]         method selector
 * @property {number} [methodIndex]      index into object.methodSelectors
 * @property {number} [exportIndex]      for public procedures (the first export slot holding this offset)
 * @property {boolean} valid   false when the offset is not inside a code section
 */

/**
 * Lists every known function in the script, sorted by offset: object methods, exported procedures and
 * local procedures (targets of `call`). Extents are computed as in SCICompanion: a function runs to the
 * next known entry point or the end of its code section.
 * When several things share a code offset (a method reused by two objects, an export that is also called
 * locally) one entry is returned per use, all with the same extent.
 * @returns {CodeEntry[]}
 */
export function getCodeEntryPoints(script) {
  const entries = [];
  script.objects.forEach((object, objectIndex) => {
    object.methodOffsets.forEach((offset, methodIndex) => {
      entries.push({
        offset, end: offset, kind: 'method', name: `method_${hex4(offset)}`, object, objectIndex,
        selector: object.methodSelectors[methodIndex], methodIndex, valid: false,
      });
    });
  });
  const exportOffsets = new Set();
  script.exports.forEach((offset, exportIndex) => {
    if (!isExportAProcedure(script, offset) || exportOffsets.has(offset)) return;
    exportOffsets.add(offset);
    entries.push({ offset, end: offset, kind: 'export', name: `proc_${hex4(offset)}`, exportIndex, valid: false });
  });
  const allExports = new Set(script.exports);
  for (const offset of findInternalCalls(script)) {
    if (allExports.has(offset)) continue;
    entries.push({ offset, end: offset, kind: 'local', name: `proc_${hex4(offset)}`, valid: false });
  }
  const starts = [...new Set(entries.map((e) => e.offset))].sort((a, b) => a - b);
  for (const e of entries) {
    const section = containingCodeSection(script, e.offset);
    if (!section) continue;
    e.valid = true;
    const next = starts[lowerBound(starts, e.offset + 1)];
    e.end = next === undefined ? section.end : Math.min(next, section.end);
  }
  const order = { method: 0, export: 1, local: 2 };
  return entries.sort((a, b) => a.offset - b.offset || order[a.kind] - order[b.kind]);
}

function lowerBound(sorted, value) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function hex4(n) { return n.toString(16).padStart(4, '0'); }

/**
 * The sorted set of function start offsets (methods, exported procedures, internal call targets):
 * SCICompanion's `codePointersTO`.
 */
export function getCodePointers(script) {
  const set = new Set();
  for (const o of script.objects) for (const m of o.methodOffsets) set.add(m);
  for (const e of script.exports) if (isExportAProcedure(script, e)) set.add(e);
  const allExports = new Set(script.exports);
  for (const c of findInternalCalls(script)) if (!allExports.has(c)) set.add(c);
  return [...set].sort((a, b) => a - b);
}

/**
 * Extent of the function starting at `offset`, given the sorted list from getCodePointers().
 * @returns {{begin:number, end:number}|null} null when the offset isn't inside a code section
 */
export function findFunctionExtent(script, offset, codePointers = getCodePointers(script)) {
  const section = containingCodeSection(script, offset);
  if (!section) return null;
  const next = codePointers[lowerBound(codePointers, offset + 1)];
  return { begin: offset, end: next === undefined ? section.end : Math.min(next, section.end) };
}

/**
 * Finds where the function starting at `begin` really ends: just past the first `ret` that no earlier
 * branch jumps beyond (the rule SCICompanion's decompiler uses). Bytes between that and the extent end
 * are alignment padding or unreachable.
 * @returns {number} exclusive end offset (<= end)
 */
export function findFunctionCodeEnd(script, begin, end) {
  const { bytes, version } = script;
  const limit = Math.min(end, bytes.length);
  let pos = begin;
  let maxTarget = -1;
  while (pos < limit) {
    let inst;
    try {
      inst = decodeInstruction(limit === bytes.length ? bytes : bytes.subarray(0, limit), pos, version);
    } catch {
      return pos;
    }
    if (isBranchOpcode(inst.opcode) && inst.branchTarget > maxTarget) maxTarget = inst.branchTarget;
    pos += inst.length;
    if (inst.opcode === Opcode.RET && maxTarget < pos) return pos;
  }
  return pos;
}

// ---- version detection helpers -----------------------------------------------------------------

/**
 * Early SCI0 scripts (KQ4-era) begin with a word (the local variable count) before the first section.
 * Mirrors SCICompanion's _HasEarlySCI0Scripts; apply it to script 0 of an SCI0 game.
 */
export function detectEarlySCI0Script(bytes) {
  let offset = 2;
  while (bytes.length > offset + 1) {
    const type = u16(bytes, offset);
    if (type === 0) return offset + 2 === bytes.length;
    if (type >= 17 || offset + 4 > bytes.length) return false;
    const skip = u16(bytes, offset + 2);
    if (skip < 2) return false;
    offset += skip;
  }
  return false;
}

/**
 * Whether a section-format script stores 32-bit export entries. Returns null when the export section is
 * missing or ambiguous. (SCICompanion checks script 0 of games with an SCI1 resource map.)
 * @returns {boolean|null}
 */
export function detectIfExportsAreWide(bytes, version) {
  const start = version?.HasOldSCI0ScriptHeader ? 2 : 0;
  for (const s of iterateSections(bytes, start, null)) {
    if (s.type !== ScriptSectionType.Exports || s.offset + 6 > bytes.length) continue;
    const count = u16(bytes, s.offset + 4);
    const room = s.length - 6;
    if (count === 0) return null;
    if (room === count * 2) return false;
    if (room === count * 4) return true;
    return null;
  }
  return null;
}

/**
 * Tells which kernel numbering a script was compiled for, from how it calls NewList (the one kernel function
 * called with no arguments that every game uses): number 0x32 in SCI0, 0x2e from SCI01 on. Needed only to pick
 * the right built-in name list for a game without vocab 999.
 * @param {CompiledScript} script
 * @returns {'sci0'|'sci1'|null} null when the script never calls it
 */
export function detectKernelLayout(script) {
  const { bytes, version } = script;
  for (const section of script.codeSections) {
    let pos = section.begin;
    const end = Math.min(section.end, bytes.length);
    while (pos < end) {
      const raw = bytes[pos];
      const size = getInstructionSize(version, raw, bytes, pos);
      if (pos + size > end) break;
      if (rawToOpcode(version, raw) === Opcode.CALLK && bytes[pos + size - 1] === 0) {
        const kernel = (raw & 1) ? bytes[pos + 1] : u16(bytes, pos + 1);
        if (kernel === 0x32) return 'sci0';
        if (kernel === 0x2e) return 'sci1';
      }
      pos += size;
    }
  }
  return null;
}

/**
 * Works out whether lofsa/lofss operands are absolute offsets (SCI1 middle and later) or pc-relative (SCI0,
 * SCI01) by counting the operands that only make sense one way. (SCICompanion stops at the first such
 * operand; counting them all keeps a stale script left over from another interpreter from deciding.)
 * @param {Iterable<Uint8Array>} scripts script resources (section format) to examine
 * @param {Object} version (lofsaOpcodeIsAbsolute is ignored)
 * @returns {boolean|null} null when no script settles it (SCICompanion then assumes relative)
 */
export function detectLofsaAbsolute(scripts, version) {
  let absolute = 0;
  let relative = 0;
  for (const bytes of scripts) {
    let script;
    try {
      script = readCompiledScript(bytes, null, { ...version, SeparateHeapResources: false }, 0, { loadExports: false });
    } catch {
      continue;
    }
    // Without exports we only know the methods, exactly as in SCICompanion's InspectScriptCode.
    const pointers = getCodePointers(script);
    for (const object of script.objects) {
      for (const start of object.methodOffsets) {
        const extent = findFunctionExtent(script, start, pointers);
        if (!extent) continue;
        let pos = extent.begin;
        while (pos < extent.end && pos < bytes.length) {
          const raw = bytes[pos];
          const size = getInstructionSize(version, raw, bytes, pos);
          if (pos + size > bytes.length) break;
          const opcode = rawToOpcode(version, raw);
          if (opcode === Opcode.LOFSA || opcode === Opcode.LOFSS) {
            const operand = (raw & 1) ? bytes[pos + 1] : u16(bytes, pos + 1);
            if (operand > bytes.length) {
              relative++; // out of bounds as an absolute offset
            } else {
              const signed = operand > 0x7fff ? operand - 0x10000 : operand;
              const target = pos + size + signed;
              if (target < 0 || target >= bytes.length) absolute++; // out of bounds as a relative one
            }
          }
          pos += size;
        }
      }
    }
  }
  if (absolute === relative) return null;
  return absolute > relative;
}
