// State shared by one script compilation: symbol lookup (variables, classes, instances, procedures,
// selectors, defines), the .sco files of the scripts in scope, the instruction list, error
// reporting, and the bookkeeping that later patches string / said / object addresses into the
// compiled resource ("sources" and "sinks").
//
// Port of SCICompanion's Compile/CompileContext.{h,cpp}.

import { CodeList } from './scii.js';
import { findSelector, addSelector, selectorName, findKernel, addClass, getSpeciesLocation, getDefaultSelectorNames } from '../vocab99x.js';
import { createSCO, SCOVersion } from '../sco.js';

// Data types. They share a number space with species (class) numbers, counting down from 0xffff.
export const DataType = Object.freeze({
  None: 0xffff, // also "no super class"
  Any: 0xfffe,
  Void: 0xfffd,
  Int: 0xfffc,
  UInt: 0xfffb,
  Bool: 0xfffa,
  Char: 0xfff9,
  String: 0xfff8,
  SaidString: 0xfff7,
  Pointer: 0xfff6,
  Selector: 0xfff5,
  ResourceString: 0xffce,
  Invalid: 0xffbf,
});

const builtInTypeNames = new Map([
  [DataType.Bool, 'bool'], [DataType.Any, 'var'], [DataType.Void, 'void'], [DataType.Int, 'int'],
  [DataType.UInt, 'uint'], [DataType.Char, 'char'], [DataType.String, 'string'],
  [DataType.SaidString, 'said_string'], [DataType.Pointer, 'pointer'], [DataType.Selector, 'selector'],
  [0xffdf, 'k_window'], [0xffde, 'k_list'], [0xffdd, 'k_node'],
]);

export const isPODType = (type) => builtInTypeNames.has(type);
const isNumberType = (type) => type === DataType.Char || type === DataType.Int || type === DataType.UInt;
export const isPointerType = (type) => type === DataType.String || type === DataType.Pointer;

/** What a name refers to (ResolvedToken). */
export const Token = Object.freeze({
  GlobalVariable: 'global',
  ScriptVariable: 'local',
  ScriptString: 'string',
  TempVariable: 'temp',
  Parameter: 'param',
  Class: 'class',
  Instance: 'instance',
  ExportInstance: 'exportInstance',
  ClassProperty: 'property',
  Self: 'self',
  Unknown: 'unknown',
});

export const Proc = Object.freeze({ Unknown: 0, Main: 1, External: 2, Local: 3, Kernel: 4 });

/** Where generated code should leave its value. */
export const OC = Object.freeze({ Stack: 0, Accumulator: 1 });

export const REST_LAST_PARAM = '&rest-after-last-parameter';

// Offsets of the pseudo properties objectInfo, objectName ... (usable like properties inside methods).
const specialSelectors = new Map([
  ['objectFunctionArea', [0xfffc, DataType.Void]],
  ['objectInfo', [0x0004, DataType.UInt]],
  ['objectLocal', [0xfffa, DataType.Void]],
  ['objectName', [0x0006, DataType.String]],
  ['objectSize', [0xfff6, DataType.Int]],
  ['objectSpecies', [0x0000, DataType.Int]],
  ['objectSuperclass', [0x0002, DataType.Int]],
  ['objectTotalProperties', [0xfffe, DataType.Int]],
  ['objectType', [0xfff4, DataType.Int]],
]);

const TEMP_TOKEN_BASE = 2345;
const TEMP_PROC_INDEX = 0x1957;

// Keyword lists (MFCViews/ScriptView.cpp). The originals are searched with a binary search, and the
// SCI Studio code-level list is not quite sorted ("paramTotal" comes last) - which is what keeps
// paramTotal usable as a value. binarySearch() reproduces that.
const keywordLists = {
  sci: {
    top: ['class', 'define', 'enum', 'extern', 'include', 'instance', 'local', 'procedure', 'public', 'script#', 'string', 'synonyms', 'text#', 'use'],
    code: ['&rest', '&sizeof', 'and', 'argc', 'asm', 'break', 'breakif', 'cond', 'contif', 'continue', 'else', 'enum', 'for', 'if', 'mod', 'not', 'of', 'or', 'repeat', 'return', 'scriptNumber', 'self', 'super', 'switch', 'switchto', 'while'],
    value: ['argc', 'objectFunctionArea', 'objectInfo', 'objectLocal', 'objectName', 'objectSize', 'objectSpecies', 'objectSuperclass', 'objectTotalProperties', 'objectType', 'scriptNumber', 'self'],
    classLevel: ['method', 'properties', 'procedure'],
    unimplemented: ['class#', 'classdef', 'extern', 'file#', 'global', 'methods', 'selectors', 'super#'],
  },
  studio: {
    top: ['class', 'define', 'exports', 'include', 'instance', 'local', 'procedure', 'public', 'script', 'string', 'synonyms', 'use', 'version'],
    code: ['and', 'asm', 'break', 'case', 'default', 'do', 'else', 'for', 'if', 'neg', 'not', 'of', 'or', 'rest', 'return', 'scriptNumber', 'self', 'send', 'super', 'switch', 'var', 'while', 'paramTotal'],
    value: ['paramTotal', 'scriptNumber', 'self'],
    classLevel: ['method', 'properties'],
    unimplemented: [],
  },
};

function binarySearch(list, word) {
  let lo = 0;
  let count = list.length;
  while (count > 0) {
    const half = count >> 1;
    if (list[lo + half] < word) { lo += half + 1; count -= half + 1; } else count = half;
  }
  return lo < list.length && !(word < list[lo]);
}

export function isCodeLevelKeyword(language, word) { return binarySearch(keywordLists[language].code, word); }

export function isSCIKeyword(language, word) {
  const lists = keywordLists[language];
  return binarySearch(lists.value, word) || binarySearch(lists.code, word) || binarySearch(lists.top, word)
    || binarySearch(lists.classLevel, word) || binarySearch(lists.unimplemented, word)
    || (language === 'sci' && word === '&tmp');
}

/**
 * @typedef {object} CompileTables  The game-wide tables a compile reads and may extend. Shared across
 *   the scripts of a "compile all"; saved to the game afterwards when dirty.
 * @property {import('../vocab99x.js').SelectorTable} selectors
 * @property {import('../vocab99x.js').ClassTable} classTable
 * @property {import('../vocab99x.js').KernelTable} kernels
 * @property {{ wordToGroup: Map<string, number> }|null} vocab   parser vocabulary index (null if the game has none)
 * @property {boolean} selectorsDirty
 * @property {boolean} classTableDirty
 */

export class CompileContext {
  /**
   * @param {object} init
   * @param {object} init.version            SCI version traits
   * @param {object} init.script             the (lowered, mutable) script tree being compiled
   * @param {CompileTables} init.tables
   * @param {object} init.env                host services, see compiler/index.js `createEnvironment`
   * @param {string} init.file               path of the script (for error messages)
   * @param {Array} init.errors              receives { file, line, col, length, message, severity }
   */
  constructor({ version, script, tables, env, file, errors, compat = {} }) {
    this.version = version;
    /** Quirks of older SCICompanion builds to reproduce (see compileScript's `compat` option). */
    this.compat = compat || {};
    this.script = script;
    this.tables = tables;
    this.env = env;
    this.file = file;
    this.errorFile = file;
    this.errorLanguage = script.language;
    this.errors = errors;
    this.hasErrors = false;
    this.code = new CodeList(version);
    this.code.unsignedImmediates = !!this.compat.unsignedImmediates;
    this.scriptNumber = 0xffff;
    this.autoTextNumber = 0xffff;
    this.resourceStrings = [];

    /** @type {Map<number, object>} script number -> SCO (the own script's SCO is built up during the compile) */
    this.scos = new Map();
    this.instanceSCOs = [];

    this._nextTempToken = TEMP_TOKEN_BASE;
    this._stringTokens = new Map();
    this._saidTokens = new Map();
    this._instanceTokens = new Map();
    this._tokenToSource = new Map();
    this._sinks = []; // { token, offset, heap }
    this._codeSinks = new Set();
    this._scrSinks = new Set();

    this._oc = [OC.Accumulator];
    this._meaning = [];
    this._conditional = [];
    this._queries = [];
    this._varContexts = [];
    this.classProperties = null; // class node whose properties are in scope
    this.className = '';
    this.superClassName = '';
    this.isInstance = false;
    this.variableModifier = 0;
    this._sendCallTypes = [];

    this.defines = new Map(); // name -> value (defines of this script)
    this.headerDefines = new Map();
    this.scriptArraySizes = new Map();
    this.functionForPrescan = null;

    this._localProcs = new Map(); // name -> Instruction (or the list's undetermined marker)
    this._localProcOwner = new Map();
    this._localProcCalls = [];
    this._labelNames = new Set();
    this._labelLocations = new Map();
    this._labelReferences = [];
    this._objectMethods = new Map();
    this.exports = []; // code positions of public procedures, in order
    this.publicInstanceOffsets = [];

    // Load the object files of the scripts this one uses.
    for (const item of script.items) {
      if (item.type !== 'Use') continue;
      const result = env.loadSCO(item.name);
      if (result.sco) this.scos.set(result.sco.scriptNumber, result.sco);
      else this.reportError(item, result.error || `Unable to open '${item.name}.sco': the script it belongs to has not been compiled yet.`);
    }
  }

  // --- errors -------------------------------------------------------------------------------------

  _report(severity, node, message) {
    const pos = node && node.pos;
    let length = 1;
    if (pos && node.end) length = node.end.line === pos.line ? Math.max(1, node.end.col - pos.col) : 1;
    this.errors.push({
      file: (node && node.sourceFile) || this.errorFile,
      line: pos ? Math.max(1, pos.line) : 1,
      col: pos ? Math.max(1, pos.col) : 1,
      length,
      message,
      severity,
    });
  }

  reportError(node, message) {
    this._report('error', node, message);
    this.hasErrors = true;
  }

  reportWarning(node, message) { this._report('warning', node, message); }

  reportTypeError(node, type1, type2, format) {
    let i = 0;
    const names = [this.typeName(type1), this.typeName(type2)];
    this.reportError(node, format.replace(/%s/g, () => names[i++]));
  }

  /** ErrorHelper: "<text> '<identifier>'." plus a hint about which script to use. */
  errorWithUseHint(node, text, identifier, checkUse = true) {
    const use = checkUse ? this.env.findScriptExporting(identifier) : '';
    this.reportError(node, `${text} '${identifier}'.${use ? ` Did you forget to use "${use}"?` : ''}`);
  }

  get language() { return this.errorLanguage; }

  // --- output / meaning / conditional contexts ---------------------------------------------------------

  get outputContext() { return this._oc[this._oc.length - 1]; }

  withOutput(oc, fn) {
    this._oc.push(oc);
    try { return fn(); } finally { this._oc.pop(); }
  }

  hasMeaning() { return this._meaning.length ? this._meaning[this._meaning.length - 1] : false; }

  withMeaning(meaning, fn) {
    this._meaning.push(meaning);
    try { return fn(); } finally { this._meaning.pop(); }
  }

  inConditional() { return this._conditional.length ? this._conditional[this._conditional.length - 1] : false; }

  withConditional(conditional, fn) {
    this._conditional.push(conditional);
    try { return fn(); } finally { this._conditional.pop(); }
  }

  /** Runs fn and reports whether it emitted a send or a procedure call. */
  withQuery(fn) {
    const query = { sendOrProcCall: false };
    this._queries.push(query);
    try { fn(query); } finally { this._queries.pop(); }
    return query;
  }

  notifySendOrProcCall() {
    for (const query of this._queries) query.sendOrProcCall = true;
  }

  withVariables(lookup, fn) {
    this._varContexts.push(lookup);
    try { return fn(); } finally { this._varContexts.pop(); }
  }

  pushVariables(lookup) { this._varContexts.push(lookup); }

  withSendCallType(type, name, fn) {
    this._sendCallTypes.push({ type, name });
    try { return fn(); } finally { this._sendCallTypes.pop(); }
  }

  get sendCallee() { return this._sendCallTypes[this._sendCallTypes.length - 1]; }

  setClassContext(classNode) {
    if (classNode) {
      this.className = classNode.name;
      this.superClassName = classNode.superClass;
      this.isInstance = classNode.isInstance;
      this.classProperties = classNode;
    } else {
      this.className = '';
      this.superClassName = '';
      this.isInstance = false;
      this.classProperties = null;
    }
  }

  // --- selectors, defines, words ---------------------------------------------------------------------------

  /** @returns {number} selector number or -1 */
  lookupSelector(name) { return findSelector(this.tables.selectors, name); }

  defineNewSelector(name) {
    this.tables.selectorsDirty = true;
    return addSelector(this.tables.selectors, name, this.version);
  }

  lookupSelectorAndAdd(name) {
    const existing = this.lookupSelector(name);
    return existing >= 0 ? existing : this.defineNewSelector(name);
  }

  selectorName(index) { return selectorName(this.tables.selectors, index); }

  isDefaultSelector(selector) {
    return getDefaultSelectorNames(this.version).some((name) => findSelector(this.tables.selectors, name) === selector);
  }

  /** @returns {number|undefined} */
  lookupDefine(name) {
    if (name === 'scriptNumber') return this.scriptNumber;
    const local = this.defines.get(name);
    if (local !== undefined) return local;
    return this.headerDefines.get(name);
  }

  addDefine(node, name, value) {
    if (this.defines.has(name) || this.headerDefines.has(name)) this.reportWarning(node, `Duplicate defines: '${name}'`);
    this.defines.set(name, value);
  }

  /** @returns {number|undefined} word group */
  lookupWord(word) {
    return this.tables.vocab ? this.tables.vocab.wordToGroup.get(word) : undefined;
  }

  // --- object files ------------------------------------------------------------------------------------------

  /** The SCO for a script number, creating an empty placeholder when there is none (as the original does). */
  sco(scriptNumber) {
    let sco = this.scos.get(scriptNumber);
    if (!sco) {
      sco = createSCO(0xffff, this.version.SeparateHeapResources ? SCOVersion.SeparateHeap : SCOVersion.SCI0);
      this.scos.set(scriptNumber, sco);
    }
    return sco;
  }

  get scriptSCO() { return this.sco(this.scriptNumber); }

  _loadSCOIfNone(scriptNumber) {
    const existing = this.scos.get(scriptNumber);
    if (existing && existing.scriptNumber !== 0xffff) return;
    const sco = this.env.loadSCOByNumber(scriptNumber);
    if (sco) this.scos.set(scriptNumber, sco);
  }

  /** @returns {number|undefined} species number of a class by name */
  lookupSpeciesIndex(name) {
    for (const sco of this.scos.values()) {
      const c = sco.classes.find((x) => x.name === name);
      if (c) return c.species;
    }
    return undefined;
  }

  /** Like lookupSpeciesIndex, but also knows the built-in type names; '' means "any". */
  lookupTypeSpeciesIndex(name) {
    if (name === '' || name === undefined) return DataType.Any;
    for (const [type, typeName] of builtInTypeNames) if (typeName === name) return type;
    return this.lookupSpeciesIndex(name);
  }

  /** Reports "Unknown type" when a non-empty name cannot be resolved; returns Any in that case. */
  typeOf(name, node) {
    const type = this.lookupTypeSpeciesIndex(name);
    if (type === undefined) {
      if (node) this.reportError(node, `Unknown type '${name}'`);
      return DataType.Any;
    }
    return type;
  }

  _scoObject(species) {
    if (isPODType(species)) return null;
    const location = getSpeciesLocation(this.tables.classTable, species);
    if (!location) return null;
    this._loadSCOIfNone(location.script);
    return this.sco(location.script).classes.find((c) => c.species === species) || { name: '', species: 0, superClass: 0, properties: [], methods: [] };
  }

  typeName(type) {
    const builtIn = builtInTypeNames.get(type);
    if (builtIn) return builtIn;
    const location = getSpeciesLocation(this.tables.classTable, type);
    if (location) {
      this._loadSCOIfNone(location.script);
      const c = this.sco(location.script).classes.find((x) => x.species === type);
      if (c && c.name) return c.name;
    }
    return 'Unknown-type';
  }

  speciesSuperClass(species) {
    const object = this._scoObject(species);
    return object ? object.superClass : DataType.None;
  }

  /** @returns {null | { isMethod: boolean }} whether a class (or one of its super classes) has the selector */
  lookupSpeciesMethodOrProperty(species, selector) {
    let guard = 0;
    for (let object = this._scoObject(species); object && guard < 64; object = this._scoObject(object.superClass), guard++) {
      if (object.methods.includes(selector)) return { isMethod: true };
      if (object.properties.some((p) => p.selector === selector)) return { isMethod: false };
    }
    return null;
  }

  /**
   * The properties of a class, in order: [{ selector, value, type, track }]. Unknown or empty names
   * give the 4 (SCI1.1: 9) system properties.
   */
  speciesProperties(className) {
    if (className) {
      for (const sco of this.scos.values()) {
        const c = sco.classes.find((x) => x.name === className);
        if (c && c.properties.length) return c.properties.map((p) => ({ selector: p.selector, value: p.value, type: DataType.Any, track: false }));
        if (c) break;
      }
    }
    const names = getDefaultSelectorNames(this.version);
    const types = this.version.SeparateHeapResources
      ? [DataType.Any, DataType.Any, DataType.Any, DataType.Any, DataType.Any, DataType.Any, DataType.Any, DataType.UInt, DataType.String]
      : [DataType.Any, DataType.Any, DataType.UInt, DataType.String];
    return names.map((name, i) => ({ selector: Math.max(0, this.lookupSelector(name)), value: 0, type: types[i], track: false }));
  }

  // --- names ---------------------------------------------------------------------------------------------------

  /**
   * Works out what a name refers to.
   * @returns {{ token: string, index: number, type: number, script?: number }}
   */
  lookupToken(node, name) {
    if (name === 'self') {
      return { token: Token.Self, index: 0, type: this.typeOf(this.isInstance ? this.superClassName : this.className, node) };
    }
    if (name === 'super') {
      if (this.className === '') {
        if (node) this.reportError(node, 'super can only be used within a class or instance method.');
      } else if (this.superClassName === '') {
        if (node) this.reportError(node, 'super can only be used within a class that has a super class.');
      } else {
        const species = this.lookupSpeciesIndex(this.superClassName);
        return { token: Token.Class, index: species ?? 0, type: species ?? DataType.Invalid };
      }
      return { token: Token.Class, index: 0, type: DataType.Invalid };
    }
    // Function variables and parameters, then script variables.
    for (let i = this._varContexts.length - 1; i >= 0; i--) {
      const found = this._varContexts[i](name);
      if (found) return found;
    }
    // Globals (the script variables of script 0).
    const globals = this.sco(0).variables;
    const globalIndex = name ? globals.indexOf(name) : -1;
    if (globalIndex >= 0) return { token: Token.GlobalVariable, index: globalIndex, type: DataType.Any };
    if (this.classProperties) {
      const found = this.lookupClassProperty(this.classProperties, name);
      if (found) return found;
    }
    const species = this.lookupSpeciesIndex(name);
    if (species !== undefined) return { token: Token.Class, index: species, type: species };
    for (const item of this.script.items) {
      if (item.type === 'ClassDefinition' && item.isInstance && item.name === name) {
        return { token: Token.Instance, index: this.tempToken('instance', name), type: this.typeOf(item.superClass, node) };
      }
    }
    const special = specialSelectors.get(name);
    if (special) return { token: Token.ClassProperty, index: special[0], type: special[1] };
    return { token: Token.Unknown, index: 0, type: DataType.Invalid };
  }

  /** A property of the class being compiled: the index is its byte offset within the object. */
  lookupClassProperty(classNode, name) {
    const selector = this.lookupSelector(name);
    if (selector < 0) return null;
    const props = this.speciesProperties(classNode.isInstance ? classNode.superClass : classNode.name);
    const index = props.findIndex((p) => p.selector === selector);
    if (index < 0) return null;
    return { token: Token.ClassProperty, index: index * 2, type: props[index].type };
  }

  /**
   * @returns {{ type: number, script?: number, index?: number, classOwner?: string }} what kind of
   *   procedure a name is (kernel function, local, exported by script 0, exported by another script)
   */
  lookupProc(name) {
    const kernel = findKernel(this.tables.kernels, name);
    if (kernel >= 0) return { type: Proc.Kernel, index: kernel };
    if (this._localProcs.has(name)) return { type: Proc.Local, index: TEMP_PROC_INDEX, classOwner: this._localProcOwner.get(name) || '' };
    const main = this.sco(0).exports.find((e) => e.name === name);
    if (main) return { type: Proc.Main, index: main.index };
    let found = null;
    for (const sco of this.scos.values()) {
      const e = sco.exports.find((x) => x.name === name);
      if (e) found = { type: Proc.External, script: sco.scriptNumber, index: e.index };
    }
    if (found) return found;
    // Escape hatches: kernel_NNN, and __procS_I for exports that have no name.
    if (name.startsWith('kernel_')) return { type: Proc.Kernel, index: (parseInt(name.slice(7), 10) || 0) & 0xffff };
    if (name.startsWith('__proc')) {
      const meat = name.slice(6);
      // (The reference searches the whole name here, which always finds the leading underscore.)
      const split = meat.indexOf('_');
      if (split >= 0) {
        return { type: Proc.External, script: (parseInt(meat.slice(0, split), 10) || 0) & 0xffff, index: (parseInt(meat.slice(split + 1), 10) || 0) & 0xffff };
      }
    }
    return { type: Proc.Unknown };
  }

  // --- procedures, methods and labels ------------------------------------------------------------------------------

  /** @returns {boolean} false if a procedure of that name was already declared */
  preScanLocalProc(name, ownerClass) {
    if (this._localProcs.has(name)) return false;
    this._localProcs.set(name, this.code.undetermined);
    this._localProcOwner.set(name, ownerClass);
    return true;
  }

  trackLocalProc(name, where) { this._localProcs.set(name, where); }

  trackMethod(name, where) {
    if (this._localProcs.has(name)) return false;
    this._localProcs.set(name, where);
    return true;
  }

  trackLocalProcCall(name) { this._localProcCalls.push([name, this.code.curPos()]); }

  localProcPos(name) { return this._localProcs.get(name); }

  fixupLocalCalls() {
    for (const [name, call] of this._localProcCalls) this.code.setCallTarget(call, this._localProcs.get(name));
  }

  reportLabelName(node, label) {
    if (this._labelNames.has(label)) this.reportError(node, `Duplicate label '${label}'`);
    else this._labelNames.add(label);
  }

  doesLabelExist(label) { return this._labelNames.has(label); }
  trackAsmLabelLocation(label) { this._labelLocations.set(label, this.code.curPos()); }
  trackAsmLabelReference(label) { this._labelReferences.push([label, this.code.curPos()]); }

  fixupAsmLabelBranches() {
    for (const [label, reference] of this._labelReferences) {
      const location = this._labelLocations.get(label);
      if (location) this.code.setCallTarget(reference, location);
    }
  }

  /** @returns {boolean} false if the object already has a method of that name */
  scanObjectMethod(objectName, selector) {
    let methods = this._objectMethods.get(objectName);
    if (!methods) this._objectMethods.set(objectName, (methods = new Set()));
    if (methods.has(selector)) return false;
    methods.add(selector);
    return true;
  }

  doesScriptObjectHaveMethod(objectName, selector) {
    const methods = this._objectMethods.get(objectName);
    return !!methods && methods.has(selector);
  }

  // --- sources and sinks -------------------------------------------------------------------------------------------

  /**
   * A placeholder number standing for the address of a string, said spec or object. It is written
   * wherever the address is needed ("sink") and replaced once the thing itself has been written
   * ("source").
   * @param {'string'|'said'|'instance'} kind
   */
  tempToken(kind, text) {
    const map = kind === 'string' ? this._stringTokens : kind === 'said' ? this._saidTokens : this._instanceTokens;
    let token = map.get(text);
    if (token === undefined) {
      token = this._nextTempToken++;
      map.set(text, token);
    }
    return token;
  }

  wroteSource(token, offset) { this._tokenToSource.set(token, offset); }

  /** @param {boolean} heap the sink is in the heap resource (SCI1.1) rather than the script resource */
  wroteSink(token, offset, heap) { this._sinks.push({ token, offset, heap }); }

  wroteScrSink(token, offset) {
    this.wroteSink(token, offset, false);
    this._scrSinks.add(offset);
  }

  wroteCodeSink(token, offset) {
    this.wroteScrSink(token, offset);
    this._codeSinks.add(offset);
  }

  /** Sinks ordered by token (then by the order they were written), like the original's multimap. */
  _orderedSinks() {
    return this._sinks.map((s, i) => [s, i]).sort((a, b) => a[0].token - b[0].token || a[1] - b[1]).map((x) => x[0]);
  }

  _wasSinkWritten(token) { return this._sinks.some((s) => s.token === token); }

  /** Strings that are referenced from somewhere, in byte order. */
  stringsThatWereWritten() {
    if (this.compat.allStrings) return [...this._stringTokens.keys()].sort(compareBytes);
    const used = new Set(this._sinks.map((s) => s.token));
    return [...this._stringTokens.keys()].filter((text) => used.has(this._stringTokens.get(text))).sort(compareBytes);
  }

  /** @returns {Map<number, number>} string token -> index of the string among all strings, in byte order */
  stringIndices() {
    return new Map([...this._stringTokens.keys()].sort(compareBytes).map((text, i) => [this._stringTokens.get(text), i]));
  }

  saids() { return [...this._saidTokens.keys()].sort(compareBytes); }

  /** Offsets for the SCI0 relocation section. */
  relocations() {
    const out = [];
    for (const sink of this._orderedSinks()) {
      // With relative lofsa the code needs no relocation.
      if (this.version.lofsaOpcodeIsAbsolute || !this._codeSinks.has(sink.offset)) out.push(sink.offset);
    }
    return out.sort((a, b) => a - b);
  }

  scrSinkOffsets() {
    if (this.compat.pointersByObject) {
      // Older compilers: the export table first, then the code's references to objects (in the order
      // the objects are defined), then its references to strings (in string order).
      const scr = this._sinks.filter((s) => !s.heap);
      const out = scr.filter((s) => !this._codeSinks.has(s.offset)).map((s) => s.offset);
      const objectOrder = new Map(this.unit.classes.map((c, i) => [this._instanceTokens.get(c.name), i]));
      const code = scr.filter((s) => this._codeSinks.has(s.offset));
      const stable = (list, key) => list.map((s, i) => [key(s), i, s]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2].offset);
      out.push(...stable(code.filter((s) => objectOrder.has(s.token)), (s) => objectOrder.get(s.token)));
      const stringOrder = new Map([...this._stringTokens.keys()].sort(compareBytes).map((text, i) => [this._stringTokens.get(text), i]));
      out.push(...stable(code.filter((s) => !objectOrder.has(s.token)), (s) => stringOrder.get(s.token) ?? -1));
      return out;
    }
    return [...this._scrSinks].sort((a, b) => a - b);
  }
  heapSinkOffsets() {
    const offsets = this._orderedSinks().filter((s) => s.heap).map((s) => s.offset);
    return this.compat.heapPointersSorted ? offsets.sort((a, b) => a - b) : offsets;
  }

  /** Replaces every placeholder with the real address. `heap` may be the same array as `scr` (SCI0). */
  fixupSinksAndSources(scr, heap) {
    for (const sink of this._sinks) {
      const source = this._tokenToSource.get(sink.token);
      if (source === undefined) continue; // an error has been reported
      const resource = sink.heap ? heap : scr;
      let value = source;
      if (!this.version.lofsaOpcodeIsAbsolute && this._codeSinks.has(sink.offset)) {
        // Relative to the address after the instruction (the operand is the last thing in it).
        value = (source - (sink.offset + 2)) & 0xffff;
      }
      resource[sink.offset] = value & 0xff;
      resource[sink.offset + 1] = (value >> 8) & 0xff;
    }
  }

  // --- text tuples ---------------------------------------------------------------------------------------------------

  get isAutoText() { return this.autoTextNumber !== 0xffff; }

  addStringResourceTuple(text) {
    this.resourceStrings.push(text);
    return this.resourceStrings.length - 1;
  }

  ensureSpeciesTableEntry(indexInScript) {
    const { species, added } = addClass(this.tables.classTable, this.scriptNumber, indexInScript);
    if (added) this.tables.classTableDirty = true;
    return species;
  }
}

function compareBytes(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

/**
 * Whether a value of type `source` can be used where `dest` is expected (DoesTypeMatch).
 * @param {CompileContext} context
 */
export function doesTypeMatch(context, dest, source) {
  if (source === dest) return true;
  if (dest === DataType.Any) return source !== DataType.Void;
  if (source === DataType.Any) return true;
  if (isNumberType(dest) && isNumberType(source)) return true;
  if (isPointerType(dest) && isPointerType(source)) return true;
  if (dest === DataType.Bool) return source !== DataType.Void;
  if (!isPODType(dest) && !isPODType(source)) {
    let guard = 0;
    for (let s = source; s !== DataType.None && guard < 64; s = context.speciesSuperClass(s), guard++) {
      if (s === dest) return true;
    }
  }
  return false;
}
