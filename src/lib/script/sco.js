// .sco object files: what the compiler writes next to each script so other scripts can link against it
// (public procedure / instance names, class layouts, script variable names).
// Port of SCICompanion's Compile/SCO.{h,cpp}.
//
// Layout:
//   "SCO", major, minor, build, sciVersion, alignment(0)
//   u16 scriptNumber
//   u16 exportCount,   u16 offset of exports   (0 when there are none)
//   u16 classCount,    u16 offset of classes
//   u16 variableCount, u16 offset of variables
//   exports:   { u16 exportIndex, string name }
//   classes:   { string name, u16 propertyCount (excluding the system properties), u16 methodCount,
//                u16 species, u16 superClass, { u16 selector, u16 value } * propertyCount, u16 selector * methodCount }
//   variables: { string name }            (index implied by order; array slots after the first are "")
// A string is u16 (length + 1), the characters, NUL.

import { ByteWriter } from '../core/stream.js';
import { readCountedString } from './vocab99x.js';
import {
  getObjectSpecies, isExportAnObject, isExportAProcedure,
} from './compiled-script.js';

export const SCOVersion = Object.freeze({ SCI0: 0, SeparateHeap: 1 });

/** Selector numbers SCICompanion gives the 9 system properties of SCI1.1 objects in .sco files. */
export const SCI11_SYSTEM_SELECTOR_BASE = 4096;
const DEFAULT_NAME_SELECTOR_SCI0 = 23;
const DEFAULT_NAME_SELECTOR_SCI11 = 20;

/**
 * @typedef {Object} SCOClass
 * @property {string} name
 * @property {number} species
 * @property {number} superClass
 * @property {{selector:number, value:number, needsReloc?:boolean}[]} properties  ALL properties, starting with
 *   the system ones (4 for SCOVersion.SCI0: species, superClass, -info-, name; 9 for SeparateHeap), which are
 *   synthesized on read and not stored in the file. A class lacking the `name` property has one fewer.
 * @property {number[]} methods  selectors of the methods the class itself defines
 * @property {boolean} [isPublic] not stored in the file
 */

/**
 * @typedef {Object} SCOFile
 * @property {number} majorVersion  1
 * @property {number} minorVersion  0
 * @property {number} build         0
 * @property {number} sciVersion    SCOVersion.SCI0 or SCOVersion.SeparateHeap
 * @property {number} alignment     0
 * @property {number} scriptNumber
 * @property {{name:string, index:number}[]} exports  public procedures and public instances/classes
 * @property {SCOClass[]} classes
 * @property {string[]} variables   script variable names by index ('' for the extra slots of an array)
 */

/** @returns {SCOFile} an empty object file */
export function createSCO(scriptNumber, sciVersion = SCOVersion.SCI0) {
  return {
    majorVersion: 1, minorVersion: 0, build: 0, sciVersion, alignment: 0, scriptNumber, exports: [], classes: [], variables: [],
  };
}

function systemProperties(sciVersion, species, superClass, nameSelector) {
  if (sciVersion === SCOVersion.SCI0) {
    return [
      { selector: 0, value: species }, // species
      { selector: 1, value: superClass }, // superClass
      { selector: 2, value: 0x8000 }, // -info-: always a class
      { selector: nameSelector, value: 0 }, // name: meaningless here
    ];
  }
  const b = SCI11_SYSTEM_SELECTOR_BASE;
  return [
    { selector: b, value: 0 }, // -objID-
    { selector: b + 1, value: 0 }, // -size-
    { selector: b + 2, value: 0 }, // -propDict-
    { selector: b + 3, value: 0 }, // -methDict-
    { selector: b + 4, value: 0 }, // -classScript-
    { selector: b + 5, value: species }, // -script- (holds the species)
    { selector: b + 6, value: superClass }, // -super-
    { selector: b + 7, value: 0x8000 }, // -info-
    { selector: nameSelector, value: 0 }, // name
  ];
}

export function getSCOSystemPropertyCount(sciVersion) { return sciVersion === SCOVersion.SCI0 ? 4 : 9; }

/**
 * @param {Uint8Array} bytes
 * @param {{nameSelector?: number}} [options] selector number of `name` (from the game's selector table). Defaults
 *   to the template games' values (23 for SCI0, 20 for SCI1.1).
 * @returns {SCOFile}
 * @throws {Error} if the data isn't an .sco file or is truncated
 */
export function readSCO(bytes, options = {}) {
  if (bytes.length < 22 || bytes[0] !== 0x53 || bytes[1] !== 0x43 || bytes[2] !== 0x4f) {
    throw new Error('Not an .sco object file (missing "SCO" signature)');
  }
  const u16 = (p) => {
    if (p + 2 > bytes.length) throw new Error('Truncated .sco object file');
    return bytes[p] | (bytes[p + 1] << 8);
  };
  const str = (p) => {
    const s = readCountedString(bytes, p);
    if (!s) throw new Error('Truncated .sco object file');
    return s;
  };
  const sco = createSCO(u16(8), bytes[6]);
  sco.majorVersion = bytes[3];
  sco.minorVersion = bytes[4];
  sco.build = bytes[5];
  sco.alignment = bytes[7];
  const nameSelector = options.nameSelector
    ?? (sco.sciVersion === SCOVersion.SCI0 ? DEFAULT_NAME_SELECTOR_SCI0 : DEFAULT_NAME_SELECTOR_SCI11);

  const exportCount = u16(10);
  let p = u16(12);
  for (let i = 0; i < exportCount; i++) {
    const index = u16(p);
    const s = str(p + 2);
    sco.exports.push({ name: s.text, index });
    p = s.end;
  }

  const classCount = u16(14);
  p = u16(16);
  for (let i = 0; i < classCount; i++) {
    const s = str(p);
    p = s.end;
    const propertyCount = u16(p);
    const methodCount = u16(p + 2);
    const species = u16(p + 4);
    const superClass = u16(p + 6);
    p += 8;
    const properties = systemProperties(sco.sciVersion, species, superClass, nameSelector);
    if (propertyCount === 0xffff) {
      // One property fewer than the system set: the class has no name (seen in a few Sierra SCI1.1 scripts).
      properties.pop();
    } else {
      for (let j = 0; j < propertyCount; j++, p += 4) properties.push({ selector: u16(p), value: u16(p + 2) });
    }
    const methods = [];
    for (let j = 0; j < methodCount; j++, p += 2) methods.push(u16(p));
    sco.classes.push({ name: s.text, species, superClass, properties, methods });
  }

  const variableCount = u16(18);
  p = u16(20);
  for (let i = 0; i < variableCount; i++) {
    const s = str(p);
    sco.variables.push(s.text);
    p = s.end;
  }
  return sco;
}

function pushString(w, s) { w.u16(s.length + 1).string(s).u8(0); }

/**
 * @param {SCOFile} sco
 * @returns {Uint8Array}
 */
export function writeSCO(sco) {
  const w = new ByteWriter(1024);
  w.string('SCO').u8(sco.majorVersion ?? 1).u8(sco.minorVersion ?? 0).u8(sco.build ?? 0).u8(sco.sciVersion).u8(sco.alignment ?? 0);
  w.u16(sco.scriptNumber);
  w.u16(sco.exports.length);
  const exportsAt = w.tell(); w.u16(0);
  w.u16(sco.classes.length);
  const classesAt = w.tell(); w.u16(0);
  w.u16(sco.variables.length);
  const variablesAt = w.tell(); w.u16(0);
  // An empty group keeps a zero offset.
  if (sco.exports.length) {
    w.setU16(exportsAt, w.tell());
    for (const e of sco.exports) { w.u16(e.index); pushString(w, e.name); }
  }
  if (sco.classes.length) {
    w.setU16(classesAt, w.tell());
    const systemCount = getSCOSystemPropertyCount(sco.sciVersion);
    for (const c of sco.classes) {
      pushString(w, c.name);
      if (c.properties.length < systemCount - 1) {
        throw new Error(`Class ${c.name} has ${c.properties.length} properties; an .sco class needs at least ${systemCount - 1}`);
      }
      const extra = c.properties.length < systemCount ? 0xffff : c.properties.length - systemCount;
      w.u16(extra).u16(c.methods.length).u16(c.species).u16(c.superClass);
      if (extra !== 0xffff) {
        for (let i = systemCount; i < c.properties.length; i++) w.u16(c.properties[i].selector).u16(c.properties[i].value);
      }
      for (const m of c.methods) w.u16(m);
    }
  }
  if (sco.variables.length) {
    w.setU16(variablesAt, w.tell());
    for (const v of sco.variables) pushString(w, v);
  }
  return w.toUint8Array();
}

// ---- queries -----------------------------------------------------------------------------------

/** Name of script variable `index`, or '' (unknown, or an unnamed array slot). */
export function getSCOVariableName(sco, index) { return sco.variables[index] ?? ''; }

/** Name of the export with table index `index` (not its position in sco.exports), or ''. */
export function getSCOExportName(sco, index) {
  return sco.exports.find((e) => e.index === index)?.name ?? '';
}

/** Export table index for a public name, or -1. */
export function getSCOExportIndex(sco, name) {
  return sco.exports.find((e) => e.name === name)?.index ?? -1;
}

/** Index of a script variable by name, or -1. */
export function getSCOVariableIndex(sco, name) { return name ? sco.variables.indexOf(name) : -1; }

/** @returns {SCOClass|null} */
export function getSCOClass(sco, name) { return sco.classes.find((c) => c.name === name) ?? null; }

/** @returns {SCOClass|null} */
export function getSCOClassBySpecies(sco, species) { return sco.classes.find((c) => c.species === species) ?? null; }

/** Adds or replaces (by name) a class. */
export function setSCOClass(sco, scoClass) {
  const i = sco.classes.findIndex((c) => c.name === scoClass.name);
  if (i >= 0) sco.classes[i] = scoClass;
  else sco.classes.push(scoClass);
}

export function scoEquals(a, b) {
  const x = writeSCO(a);
  const y = writeSCO(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** Human-readable dump (SCICompanion's CSCOFile::DebugOut). */
export function describeSCO(sco) {
  const lines = ['SCO object file.'];
  lines.push(`version ${sco.majorVersion}-${sco.minorVersion}-${sco.build}-${sco.sciVersion}`);
  lines.push(`script ${sco.scriptNumber}`, '', '');
  lines.push(`${sco.exports.length} exports`);
  for (const e of sco.exports) lines.push(`${e.name} at ${e.index}`);
  lines.push('', `${sco.classes.length} classes`);
  for (const c of sco.classes) {
    lines.push(`class ${c.name}`, `    species: ${c.species}  super: ${c.superClass}`, `${c.properties.length} properties:`);
    for (const p of c.properties) lines.push(`${p.selector} = ${p.value}`);
    lines.push('', `${c.methods.length} methods:`, c.methods.join(' '));
  }
  lines.push('', `${sco.variables.length} variables`);
  for (const v of sco.variables) lines.push(v);
  return lines.join('\n') + '\n';
}

/**
 * Builds an .sco for an already compiled script (SCICompanion's SCOFromScriptAndCompiledScript; the decompiler
 * uses it so freshly decompiled scripts can be linked against). Names that only exist in source are supplied
 * by the caller, in source order.
 * @param {import('./compiled-script.js').CompiledScript} compiledScript
 * @param {Object} source
 * @param {{name:string, size?:number}[]} [source.variables] script variables in order (size > 1 for arrays)
 * @param {string[]} [source.classNames] names of the classes to include, in source order (default: every class
 *   in the compiled script)
 * @param {string[]} [source.publicObjectNames] names of public instances/classes in source order (default: taken
 *   from the compiled objects flagged public)
 * @param {string[]} [source.publicProcedureNames] names of public procedures in source order
 * @returns {SCOFile}
 */
export function scoFromCompiledScript(compiledScript, source = {}) {
  const sco = createSCO(
    compiledScript.scriptNumber,
    compiledScript.version.SeparateHeapResources ? SCOVersion.SeparateHeap : SCOVersion.SCI0,
  );
  for (const v of source.variables ?? []) {
    sco.variables.push(v.name);
    for (let i = 1; i < (v.size ?? 1); i++) sco.variables.push('');
  }
  const byName = new Map(compiledScript.objects.map((o) => [o.name, o]));
  const classNames = source.classNames ?? compiledScript.objects.filter((o) => !o.isInstance).map((o) => o.name);
  for (const name of classNames) {
    const obj = byName.get(name);
    if (!obj || obj.isInstance) continue;
    sco.classes.push({
      name,
      isPublic: obj.isPublic,
      species: getObjectSpecies(obj),
      superClass: obj.superClass,
      methods: [...obj.methodSelectors],
      properties: obj.propertySelectors.map((selector, i) => ({ selector, value: obj.propertyValues[i]?.value ?? 0 })),
    });
  }
  const objectNames = source.publicObjectNames ?? compiledScript.objects.filter((o) => o.isPublic).map((o) => o.name);
  const procNames = source.publicProcedureNames ?? [];
  let objectIndex = 0;
  let procIndex = 0;
  compiledScript.exports.forEach((offset, exportIndex) => {
    if (isExportAnObject(compiledScript, offset)) {
      // (An instance can occupy several export slots; it is only written once.)
      if (objectIndex < objectNames.length) sco.exports.push({ name: objectNames[objectIndex++], index: exportIndex });
    } else if (isExportAProcedure(compiledScript, offset)) {
      sco.exports.push({ name: procNames[procIndex++] ?? `proc${compiledScript.scriptNumber}_${exportIndex}`, index: exportIndex });
    }
  });
  return sco;
}
