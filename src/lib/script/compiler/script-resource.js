// Builds the compiled script resource (SCI0 - SCI1: one resource made of sections; SCI1.1: a script
// and a heap resource) and the .sco object file from a compile unit.
//
// Port of SCICompanion's Compile/GenerateScriptResource.cpp. Layout, ordering and padding follow
// the original exactly so that the output is byte-identical.

import { tokenizeSaid } from '../../resources/said.js';
import { SCOVersion } from '../sco.js';
import { DataType, isSCIKeyword } from './context.js';
import {
  preScanUnit, trackArraySizes, foldConstants, fixCaseStatements, evaluate, genProcedure, genClassMethods,
  scriptVariables, sizeOf,
} from './codegen.js';

const pushWord = (out, w) => { out.push(w & 0xff, (w >> 8) & 0xff); };
const writeWord = (out, index, w) => { out[index] = w & 0xff; out[index + 1] = (w >> 8) & 0xff; };
const pushChars = (out, text) => { for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i) & 0xff); };

const EXPORT_TEMP_MARKER = 0x5845;
const METHOD_CODE_OFFSET_MARKER = 0x454d;
const SPECIES_SELECTOR_SCI1 = 0x1005;

// --- exports ---------------------------------------------------------------------------------------------------

/**
 * The export table: public objects first, then public procedures, unless the script lists its
 * exports explicitly ((public ...) / (exports ...)), in which case those slots are honoured.
 * @returns {{ type: 'empty'|'procedure'|'object', refIndex: number, node: object|null, name: string }[]}
 */
export function getExportTableOrder(unit) {
  const nameToSlots = new Map();
  const explicit = new Set();
  let maxSlot = -1;
  for (const entry of unit.exports) {
    maxSlot = Math.max(maxSlot, entry.slot);
    explicit.add(entry.slot);
    if (!nameToSlots.has(entry.name)) nameToSlots.set(entry.name, []);
    nameToSlots.get(entry.name).push(entry.slot);
  }
  const freeSlots = [];
  for (let i = 0; i < maxSlot; i++) if (!explicit.has(i)) freeSlots.push(i);
  const table = [];
  for (let i = 0; i <= maxSlot; i++) table.push({ type: 'empty', refIndex: -1, node: null, name: '' });
  const add = (entry, name) => {
    const slots = nameToSlots.get(name);
    if (slots && slots.length) for (const slot of slots) table[slot] = entry;
    else if (freeSlots.length) table[freeSlots.shift()] = entry;
    else table.push(entry);
  };
  let classRef = 0;
  for (const c of unit.classes) {
    if (c.public) add({ type: 'object', refIndex: classRef++, node: c, name: c.name }, c.name);
  }
  let procRef = 0;
  for (const p of unit.procedures) {
    if (p.public) add({ type: 'procedure', refIndex: procRef++, node: p, name: p.name }, p.name);
  }
  return table;
}

// --- object file contents ------------------------------------------------------------------------------------------

/** The (properties ...) a class or instance declares, resolved to selector / value pairs. */
function getOverriddenProperties(ctx, classNode) {
  const out = [];
  for (const prop of classNode.properties) {
    let selector = ctx.lookupSelector(prop.name);
    if (selector < 0) {
      if (classNode.isInstance) {
        ctx.reportError(prop, `Unknown property '${prop.name}'.  Instances can not define new properties.`);
        selector = 0;
      } else {
        selector = ctx.defineNewSelector(prop.name);
      }
    }
    let value = 0;
    let track = false;
    const v = prop.value;
    if (v.type === 'PropertyValue') {
      switch (v.kind) {
        case 'number': value = v.value; break;
        case 'string': case 'resourceString':
          value = ctx.tempToken('string', v.value);
          track = true;
          break;
        case 'said':
          value = ctx.tempToken('said', v.value);
          track = true;
          break;
        case 'selector': {
          const s = ctx.lookupSelector(v.value);
          if (s < 0) ctx.reportError(v, `Unknown selector '${v.value}'.`);
          else value = s;
          break;
        }
        case 'pointer':
          ctx.reportError(v, 'Pointers are not allowed as property values.');
          break;
        default:
          ctx.reportError(v, `Unknown token '${v.value}' is not allowed as a property value.`);
          break;
      }
    } else {
      const constant = evaluate(ctx, v, (node, message) => ctx.reportError(node, message));
      if (constant !== undefined) value = constant;
      else ctx.reportError(prop, `The value for ${prop.name} is not a constant expression.`);
    }
    out.push({ selector, value, track });
  }
  return out;
}

/**
 * Creates the object-file entries for the script's classes and instances (and new class table
 * entries). Done before any code is generated, because code looks classes up through them.
 */
function generateSCOObjects(ctx, unit) {
  const speciesOfClass = [];
  for (const c of unit.classes) {
    if (c.isInstance) continue;
    speciesOfClass.push(ctx.ensureSpeciesTableEntry(speciesOfClass.length));
    // A placeholder, so that classes of this script can refer to each other.
    ctx.scriptSCO.classes.push({ name: c.name, species: 0, superClass: 0, properties: [], methods: [], isPublic: false });
  }
  const sci11 = ctx.version.SeparateHeapResources;
  let classIndex = 0;
  for (const c of unit.classes) {
    let superClass;
    if (!c.superClass) {
      superClass = DataType.None; // 0xffff: no super class
    } else {
      const species = ctx.lookupSpeciesIndex(c.superClass);
      if (species !== undefined) superClass = species;
      else {
        superClass = 0x50fe;
        ctx.errorWithUseHint(c, 'Unknown class', c.superClass);
      }
    }
    const sco = { name: c.name, species: 0, superClass, properties: [], methods: [], isPublic: !!c.public };
    sco.species = c.isInstance ? superClass : speciesOfClass[classIndex++];
    const speciesProps = ctx.speciesProperties(c.superClass);
    const newProps = getOverriddenProperties(ctx, c);
    const nameToken = ctx.tempToken('string', c.name);
    let nameIndex;
    if (sci11) {
      for (let i = 0; i < 5 && i < speciesProps.length; i++) speciesProps[i].value = 0;
      if (speciesProps.length >= 9) {
        speciesProps[5].value = sco.species;
        speciesProps[6].value = superClass;
        speciesProps[7].value = c.isInstance ? 0x0000 : 0x8000; // -info-
        speciesProps[8].value = nameToken;
      }
      nameIndex = 8;
    } else {
      if (speciesProps.length >= 4) {
        speciesProps[0].value = sco.species;
        speciesProps[1].value = superClass;
        speciesProps[2].value = c.isInstance ? 0x0000 : 0x8000; // -info-
        speciesProps[3].value = nameToken;
      }
      nameIndex = 3;
    }
    // A string default inherited from a class of this same script is still a pointer. (SCICompanion
    // forgets that and writes the placeholder number. Defaults inherited from other scripts cannot be
    // fixed this way: an .sco file does not say what the string was.)
    const localSuper = ctx.compat.inheritedStringsUntracked ? null : ctx.scriptSCO.classes.find((x) => x.name === c.superClass);
    speciesProps.forEach((speciesProp, i) => {
      let value = speciesProp.value;
      let needsReloc = i === nameIndex; // the name is a string
      if (localSuper && i !== nameIndex && localSuper.properties[i] && localSuper.properties[i].needsReloc
        && localSuper.properties[i].selector === speciesProp.selector) needsReloc = true;
      const overridden = newProps.find((p) => p.selector === speciesProp.selector);
      if (overridden) {
        value = overridden.value;
        needsReloc = overridden.track;
      }
      sco.properties.push({ selector: speciesProp.selector, value, needsReloc });
    });
    for (const newProp of newProps) {
      if (speciesProps.some((p) => p.selector === newProp.selector)) continue;
      if (ctx.isDefaultSelector(newProp.selector)) {
        ctx.reportError(c, "Can't override default selectors.");
      } else if (c.isInstance) {
        ctx.reportError(c, `Instances can not declare new properties: '${ctx.selectorName(newProp.selector)}'.`);
      } else {
        sco.properties.push({ selector: newProp.selector, value: newProp.value, needsReloc: newProp.track });
      }
    }
    for (const method of c.methods) sco.methods.push(ctx.lookupSelectorAndAdd(method.name));
    if (c.isInstance) {
      ctx.instanceSCOs.push(sco);
    } else {
      const classes = ctx.scriptSCO.classes;
      const at = classes.findIndex((x) => x.name === sco.name);
      if (at >= 0) classes[at] = sco; else classes.push(sco);
    }
  }
}

function generateSCOPublics(ctx, unit, exportTable) {
  exportTable.forEach((entry, index) => {
    if (entry.type === 'procedure') ctx.scriptSCO.exports.push({ name: entry.name, index });
    else if (entry.type === 'object') {
      if (entry.node.superClass && ctx.lookupTypeSpeciesIndex(entry.node.superClass) === undefined) {
        ctx.reportError(entry.node, `Unknown superclass: ${entry.node.superClass}.`);
      }
      ctx.scriptSCO.exports.push({ name: entry.name, index });
    }
  });
}

function generateSCOVariables(ctx, unit) {
  for (const decl of unit.variables) {
    ctx.scriptSCO.variables.push(decl.name);
    // Array slots keep the indices right.
    for (let i = 1; i < sizeOf(decl); i++) ctx.scriptSCO.variables.push('');
  }
}

// --- preparation ---------------------------------------------------------------------------------------------------

/** CommonScriptPrep: includes, script number, defines, pre-scan and constant folding. */
function commonScriptPrep(ctx, unit) {
  ctx.env.loadIncludes(ctx, unit);

  // The script number may be a define.
  let number = 0xffff;
  if (!unit.scriptNumber) {
    ctx.reportError(unit.node, ctx.language === 'studio'
      ? 'This script has no (script N) statement, so its number is unknown.'
      : 'This script has no (script# N) statement, so its number is unknown.');
  } else if (unit.scriptNumber.kind === 'number') {
    number = unit.scriptNumber.value;
  } else {
    const value = ctx.headerDefines.get(unit.scriptNumber.value);
    if (value === undefined) ctx.reportError(unit.scriptNumber, `Couldn't determine script number: '${unit.scriptNumber.value}' is undefined.`);
    else number = value;
  }
  const max = ctx.env.maxResourceNumber;
  if (number !== 0xffff && max !== undefined && number > max) ctx.reportError(unit.scriptNumber || unit.node, `Script number must be less than ${max}: ${number}`);
  ctx.scriptNumber = number;
  const own = ctx.sco(number);
  own.scriptNumber = number;
  own.exports = [];
  own.classes = [];
  own.variables = [];

  for (const define of unit.defines) {
    if (isSCIKeyword(ctx.language, define.name)) {
      ctx.reportError(define.node, `'${define.name}' is a reserved keyword and cannot be used as a define.`);
    } else {
      ctx.addDefine(define.node, define.name, define.value);
    }
  }

  // (text# n): double-quoted strings become entries of text resource n.
  if (unit.genText) {
    const g = unit.genText;
    let value = g.kind === 'number' ? g.value : ctx.lookupDefine(g.value);
    if (value === undefined && g.value === 'true') value = 1;
    if (value !== undefined) ctx.autoTextNumber = value;
    else ctx.reportError(g, `Can't resolve '${g.value}' to a number.`);
  }

  trackArraySizes(ctx, unit);
  preScanUnit(ctx, unit);
  foldConstants(ctx, unit);
  if (unit.language === 'studio') fixCaseStatements(ctx, unit);
}

// --- sections ---------------------------------------------------------------------------------------------------------

function section3Synonyms(ctx, unit, out, stats) {
  const begin = out.length;
  if (unit.synonyms.length) {
    pushWord(out, 3);
    let size = 4 + 2;
    for (const clause of unit.synonyms) size += 4 * clause.synonyms.length;
    pushWord(out, size);
    for (const clause of unit.synonyms) {
      for (const synonym of clause.synonyms) {
        let group = ctx.lookupWord(synonym);
        if (group === undefined) { ctx.reportError(clause, `'${synonym}' is not in the vocabulary.`); group = 0; }
        pushWord(out, group);
        group = ctx.lookupWord(clause.mainWord);
        if (group === undefined) { ctx.reportError(clause, `'${clause.mainWord}' is not in the vocabulary.`); group = 0; }
        pushWord(out, group);
      }
    }
    pushWord(out, 0xffff);
  }
  stats.saids += out.length - begin;
}

function section2Code(ctx, unit, out, separateHeap, stats) {
  const begin = out.length;
  ctx.pushVariables(scriptVariables(unit));
  for (const proc of unit.procedures) {
    const savedFile = ctx.errorFile;
    if (proc.sourceFile) ctx.errorFile = proc.sourceFile;
    genProcedure(ctx, proc);
    ctx.errorFile = savedFile;
  }
  for (const c of unit.classes) genClassMethods(ctx, c);
  ctx.fixupLocalCalls();
  ctx.fixupAsmLabelBranches();
  let codeSize = ctx.code.calcSize();
  const roundUp = codeSize % 2 === 1;
  if (roundUp) codeSize++;
  if (!separateHeap) {
    pushWord(out, 2);
    pushWord(out, codeSize + 4);
  }
  const startOfCode = out.length;
  const lines = ctx.code.write(out, (token, offset) => ctx.wroteCodeSink(token, offset));
  if (roundUp) out.push(0);
  if (out.length - startOfCode !== codeSize) {
    ctx.reportError(unit.node, "There was an error generating the script resource. Calculated code size didn't match output code size.");
  }
  stats.code += out.length - begin;
  return { startOfCode, lines };
}

function section4Saids(ctx, out, stats) {
  const begin = out.length;
  const saids = ctx.saids();
  if (saids.length) {
    pushWord(out, 4);
    const sizeIndex = out.length;
    pushWord(out, 0);
    for (const said of saids) {
      ctx.wroteSource(ctx.tempToken('said', said), out.length);
      for (const token of tokenizeSaid(said)) {
        if (token.type === 'operator') out.push(token.code);
        else {
          const group = ctx.lookupWord(token.text);
          // Big-endian, unlike everything else. (An unknown word was reported during the pre-scan.)
          if (group !== undefined) out.push((group >> 8) & 0xff, group & 0xff);
        }
      }
      out.push(0xff);
    }
    let size = out.length - sizeIndex + 2;
    if (size % 2) { size++; out.push(0); }
    writeWord(out, sizeIndex, size);
  }
  stats.saids += out.length - begin;
}

function section5Strings(ctx, out, withHeader, stats) {
  const begin = out.length;
  const strings = ctx.stringsThatWereWritten();
  if (strings.length) {
    let size = 0;
    for (const s of strings) size += s.length + 1;
    size &= 0xffff;
    const roundUp = size % 2 === 1;
    if (roundUp) size++;
    if (withHeader) {
      pushWord(out, 5);
      pushWord(out, size + 4);
    }
    for (const s of strings) {
      ctx.wroteSource(ctx.tempToken('string', s), out.length);
      pushChars(out, s);
      out.push(0);
    }
    if (roundUp) out.push(0);
  }
  stats.strings += out.length - begin;
}

function section10LocalVariables(ctx, unit, out, separateHeap, stats) {
  const begin = out.length;
  if (unit.variables.length) {
    if (!separateHeap) pushWord(out, 10);
    const sizeIndex = out.length;
    pushWord(out, 0);
    for (const decl of unit.variables) {
      let size = 0;
      for (const value of decl.initializers) {
        if (value.type === 'PropertyValue' && !value.indexer) {
          if (value.kind === 'resourceString' && ctx.isAutoText) {
            // A text resource tuple takes two slots.
            const index = ctx.addStringResourceTuple(value.value);
            pushWord(out, ctx.autoTextNumber);
            pushWord(out, index);
            size++;
          } else {
            switch (value.kind) {
              case 'resourceString': case 'string':
                ctx.wroteSink(ctx.tempToken('string', value.value), out.length, true);
                pushWord(out, 0);
                break;
              case 'said':
                ctx.wroteSink(ctx.tempToken('said', value.value), out.length, true);
                pushWord(out, 0);
                break;
              case 'number':
                pushWord(out, value.value);
                break;
              default:
                ctx.reportError(value, `${value.value} is not a valid token for an array initializer.`);
                pushWord(out, 0);
                break;
            }
          }
        } else {
          ctx.reportError(value, 'Array initializers must only contain constant expressions.');
        }
        size++;
      }
      const declared = sizeOf(decl);
      if (declared < size) ctx.reportError(decl, `Initializer too large (${size}) for array size (${declared}).`);
      else for (let i = size; i < declared; i++) pushWord(out, 0);
    }
    if (separateHeap) writeWord(out, sizeIndex, (out.length - (sizeIndex + 2)) / 2); // number of variables
    else writeWord(out, sizeIndex, out.length - sizeIndex + 2); // section size
  } else if (separateHeap) {
    pushWord(out, 0);
  }
  stats.locals += out.length - begin;
}

/** An SCI0 class (section 6) or instance (section 1). */
function writeClassOrInstance(ctx, object, isInstance, out) {
  const begin = out.length;
  pushWord(out, isInstance ? 1 : 6);
  const sizeIndex = out.length;
  pushWord(out, 0);
  pushWord(out, 0x1234); // magic
  pushWord(out, 0); // local variable offset, filled in by the interpreter
  const count = object.properties.length;
  pushWord(out, 2 + (isInstance ? 2 : 4) * count); // offset of the method selectors
  pushWord(out, count);
  // Pointers to the object point here.
  const objectPointer = out.length;
  ctx.wroteSource(ctx.tempToken('instance', object.name), objectPointer);
  if (object.isPublic) ctx.publicInstanceOffsets.push(objectPointer);
  for (const prop of object.properties) {
    if (prop.needsReloc) ctx.wroteSink(prop.value, out.length, true);
    pushWord(out, prop.value);
  }
  if (!isInstance) for (const prop of object.properties) pushWord(out, prop.selector);
  pushWord(out, object.methods.length);
  for (const selector of object.methods) pushWord(out, selector);
  pushWord(out, 0);
  for (const selector of object.methods) {
    const pos = ctx.localProcPos(`${object.name}::${ctx.selectorName(selector)}`);
    pushWord(out, pos && !pos.isEnd ? pos.finalOffset : 0);
  }
  writeWord(out, sizeIndex, out.length - begin);
}

function exportsPart2(ctx, out, startOfCode, exportTable, offsetOfExports) {
  const width = ctx.version.IsExportWide ? 4 : 2;
  let at = offsetOfExports;
  for (const entry of exportTable) {
    if (entry.type === 'empty') writeWord(out, at, 0);
    else if (entry.type === 'procedure') {
      const pos = ctx.exports[entry.refIndex];
      writeWord(out, at, pos ? startOfCode + ctx.code.offsetOf(pos) : 0);
    } else {
      writeWord(out, at, ctx.publicInstanceOffsets[entry.refIndex] ?? 0);
    }
    at += width;
  }
}

// --- SCI0 - SCI1 ----------------------------------------------------------------------------------------------------------

function generateSCI0(ctx, unit, results) {
  const out = [];
  const stats = results.stats;
  section3Synonyms(ctx, unit, out, stats);
  commonScriptPrep(ctx, unit);
  results.scriptNumber = ctx.scriptNumber;

  const exportTable = getExportTableOrder(unit);
  let offsetOfExports = 0;
  if (exportTable.length) {
    // (An empty export section upsets some interpreters.)
    const width = ctx.version.IsExportWide ? 4 : 2;
    pushWord(out, 7);
    pushWord(out, exportTable.length * width + 4 + 2);
    pushWord(out, exportTable.length);
    offsetOfExports = out.length;
    for (let i = 0; i < exportTable.length * width; i++) out.push(0);
  }

  generateSCOObjects(ctx, unit);
  generateSCOPublics(ctx, unit, exportTable);
  generateSCOVariables(ctx, unit);

  const { startOfCode, lines } = section2Code(ctx, unit, out, false, stats);
  section4Saids(ctx, out, stats);
  const objectsBegin = out.length;
  for (const c of ctx.scriptSCO.classes) writeClassOrInstance(ctx, c, false, out);
  for (const i of ctx.instanceSCOs) writeClassOrInstance(ctx, i, true, out);
  stats.objects += out.length - objectsBegin;
  if (exportTable.length) exportsPart2(ctx, out, startOfCode, exportTable, offsetOfExports);
  if (ctx.compat.stringsBeforeLocals) {
    section5Strings(ctx, out, true, stats);
    section10LocalVariables(ctx, unit, out, false, stats);
  } else {
    section10LocalVariables(ctx, unit, out, false, stats);
    // Strings come after everything that can refer to one: only referenced strings are written.
    section5Strings(ctx, out, true, stats);
  }

  // Section 8: relocation table.
  const wideCount = ctx.version.lofsaOpcodeIsAbsolute;
  const relocations = ctx.relocations();
  pushWord(out, 8);
  pushWord(out, (wideCount ? 8 : 6) + relocations.length * 2);
  pushWord(out, relocations.length);
  if (wideCount) pushWord(out, 0);
  for (const offset of relocations) pushWord(out, offset);

  pushWord(out, 0);
  ctx.fixupSinksAndSources(out, out);
  results.script = out;
  results.lines = lines;
}

// --- SCI1.1 ------------------------------------------------------------------------------------------------------------------

function generateSCI11(ctx, unit, results) {
  const scr = [];
  const heap = [];
  const stats = results.stats;
  commonScriptPrep(ctx, unit);
  results.scriptNumber = ctx.scriptNumber;
  if (ctx.hasErrors) return;
  ctx.scriptSCO.sciVersion = SCOVersion.SeparateHeap;

  pushWord(scr, 0); // offset of the "after the code" table, filled in later
  pushWord(scr, 0);
  pushWord(scr, 0); // preload text flag

  const exportTable = getExportTableOrder(unit);
  pushWord(scr, exportTable.length);
  const offsetOfExports = scr.length;
  for (const entry of exportTable) {
    let token = EXPORT_TEMP_MARKER;
    if (entry.type === 'object') {
      token = ctx.tempToken('instance', entry.name);
      ctx.wroteScrSink(token, scr.length);
    }
    pushWord(scr, token);
  }

  generateSCOObjects(ctx, unit);
  generateSCOPublics(ctx, unit, exportTable);
  generateSCOVariables(ctx, unit);

  // Objects are written in source order, classes and instances interleaved.
  const byName = new Map();
  for (const c of ctx.scriptSCO.classes) byName.set(c.name, c);
  for (const i of ctx.instanceSCOs) byName.set(i.name, i);
  const empty = { name: '', properties: [], methods: [], isPublic: false };
  const objectOf = (classNode) => byName.get(classNode.name) || empty;

  // (Older compilers wrote the classes first, then the instances.)
  const objects = ctx.compat.classesBeforeInstances
    ? [...unit.classes.filter((c) => !c.isInstance), ...unit.classes.filter((c) => c.isInstance)]
    : unit.classes;

  // Property and method selector tables go into the script resource, ahead of the code.
  let selectorOffsetInScr = scr.length;
  const methodPointerOffsets = [];
  for (const c of objects) {
    const begin = scr.length;
    const object = objectOf(c);
    if (!c.isInstance) for (const prop of object.properties) pushWord(scr, prop.selector);
    pushWord(scr, object.methods.length);
    for (const selector of object.methods) {
      pushWord(scr, selector);
      methodPointerOffsets.push(scr.length);
      pushWord(scr, METHOD_CODE_OFFSET_MARKER);
    }
    stats.objects += scr.length - begin;
  }

  const { startOfCode, lines } = section2Code(ctx, unit, scr, true, stats);
  writeWord(scr, 0, scr.length);

  let pointerIndex = 0;
  for (const c of objects) {
    const object = objectOf(c);
    for (const selector of object.methods) {
      const pos = ctx.localProcPos(`${object.name}::${ctx.selectorName(selector)}`);
      writeWord(scr, methodPointerOffsets[pointerIndex++], pos && !pos.isEnd ? pos.finalOffset : 0);
    }
  }

  // The heap resource: local variables, objects, strings, and the table of pointers to relocate.
  pushWord(heap, 0); // offset of the relocation table, filled in later
  section10LocalVariables(ctx, unit, heap, true, stats);
  for (const c of objects) {
    const begin = heap.length;
    const object = objectOf(c);
    const objectPointer = heap.length;
    ctx.wroteSource(ctx.tempToken('instance', object.name), objectPointer);
    if (object.isPublic) ctx.publicInstanceOffsets.push(objectPointer);
    pushWord(heap, 0x1234);
    const count = object.properties.length;
    pushWord(heap, count);
    pushWord(heap, selectorOffsetInScr);
    selectorOffsetInScr += c.isInstance ? 0 : count * 2;
    pushWord(heap, selectorOffsetInScr);
    selectorOffsetInScr += 2 + 4 * object.methods.length;
    pushWord(heap, 0);
    for (let i = 5; i < count; i++) {
      const prop = object.properties[i];
      let value = prop.value;
      // Instances have 0xffff where classes have their species.
      if (prop.selector === SPECIES_SELECTOR_SCI1 && c.isInstance) value = 0xffff;
      if (prop.needsReloc) ctx.wroteSink(value, heap.length, true);
      pushWord(heap, value);
    }
    stats.objects += heap.length - begin;
  }
  pushWord(heap, 0);
  section5Strings(ctx, heap, false, stats);
  writeWord(heap, 0, heap.length);
  const heapSinks = ctx.heapSinkOffsets();
  pushWord(heap, heapSinks.length);
  for (const offset of heapSinks) pushWord(heap, offset);

  // Back in the script resource: the offsets of everything that points into the heap.
  const scrSinks = ctx.scrSinkOffsets();
  pushWord(scr, scrSinks.length);
  for (const offset of scrSinks) pushWord(scr, offset);
  exportsPart2(ctx, scr, startOfCode, exportTable, offsetOfExports);
  ctx.fixupSinksAndSources(scr, heap);
  results.script = scr;
  results.heap = heap;
  results.lines = lines;
}

/**
 * Compiles a unit with a prepared context.
 * @returns {{ script: number[]|null, heap: number[]|null, sco: object, scriptNumber: number,
 *   textStrings: string[]|null, textNumber: number, stats: object, lines: object[] }}
 */
export function generateScriptResource(ctx, unit) {
  const results = {
    script: null, heap: null, sco: null, scriptNumber: 0xffff, textStrings: null, textNumber: 0xffff, lines: [],
    stats: { objects: 0, locals: 0, code: 0, strings: 0, saids: 0 },
  };
  ctx.unit = unit;
  if (ctx.version.SeparateHeapResources) generateSCI11(ctx, unit, results);
  else generateSCI0(ctx, unit, results);
  results.sco = ctx.scriptSCO;
  if (ctx.compat.scoStringIndices) {
    // Older compilers stored 0x8000 + the string's index (in string order) for a string-valued property.
    const order = ctx.stringIndices();
    for (const c of results.sco.classes) {
      for (const prop of c.properties) {
        if (prop.needsReloc && order.has(prop.value) && ctx.selectorName(prop.selector) !== 'name') prop.value = 0x8000 | order.get(prop.value);
      }
    }
  }
  if (ctx.isAutoText) {
    results.textStrings = ctx.resourceStrings.slice();
    results.textNumber = ctx.autoTextNumber;
  }
  return results;
}
