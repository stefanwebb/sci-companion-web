// The script compiler: SCI Script / SCI Studio source -> script (+ heap) resources and .sco object
// files, for SCI0, SCI01 / SCI1 and SCI1.1 games.
//
//   compileScript(game, path, options)   -> CompileResult
//   compileAll(game, options)            -> { ok, results, errors }
//   convertGameToSciSyntax(game)         -> { converted, warnings }
//   createNewScript(game, options)       -> { path, text }
//   getScriptOutline(text, options)      -> outline entries for an editor's navigation list
//
// Port of SCICompanion's compiler (Compile/Compile.cpp, CompileContext.cpp, GenerateScriptResource.cpp,
// scii.cpp) and of the surrounding "compile" / "compile all" / "convert game" commands.

import { ResourceType } from '../../core/resource-types.js';
import { parseScript, detectLanguage, isHeaderFilename } from '../syntax/index.js';
import { convertStudioToSci } from '../syntax/convert.js';
import { walk } from '../syntax/visitor.js';
import {
  readSelectorTable, writeSelectorTable, readClassTable, writeClassTable, findSelector, purgeClassTable, getSpeciesOfScript,
  VocabSelectorNames, VocabClassTable,
} from '../vocab99x.js';
import { readSCO, writeSCO } from '../sco.js';
import { GameLookups } from '../lookups.js';
import { readVocab000, buildVocabIndex } from '../../resources/vocab000.js';
import { readText, writeText, AUTOGEN_TEXT_SENTINEL } from '../../resources/text.js';
import { CompileContext } from './context.js';
import { lowerScript } from './codegen.js';
import { generateScriptResource } from './script-resource.js';

export { createNewScript, suggestScriptNumber } from './templates.js';
export { getScriptOutline } from './outline.js';

/**
 * @typedef {object} CompileMessage
 * @property {string} file       path of the file the problem is in (the script, or an included header)
 * @property {number} line       1-based
 * @property {number} col        1-based
 * @property {number} length     characters to underline
 * @property {string} message
 * @property {'error'|'warning'} severity
 *
 * @typedef {object} CompileResult
 * @property {boolean} ok                 no errors (warnings do not count)
 * @property {string} path
 * @property {number} scriptNumber        0xffff when it could not be determined
 * @property {CompileMessage[]} errors    errors and warnings, in the order found
 * @property {object} outputs             only filled in when ok:
 *   script: Uint8Array, heap?: Uint8Array (SCI1.1), sco: Uint8Array,
 *   text?: { number, bytes } (auto-generated text resource), selectors?: Uint8Array (vocab 997, when it
 *   changed), classTable?: Uint8Array (vocab 996, when it changed)
 * @property {{ objects: number, code: number, locals: number, strings: number, saids: number }} stats  bytes per part
 * @property {{ offset: number, line: number }[]} [lines]  code offset -> source line, for debugging tools
 */

/**
 * Quirks of older SCICompanion builds. The compiler's output follows the last SCICompanion release;
 * these switches bring back how earlier builds laid things out, which is what it takes to reproduce
 * the compiled resources shipped with the template games byte for byte. None of them is needed to
 * make a working game.
 *
 * @typedef {object} CompatOptions
 * @property {boolean} [allStrings]             write every string, also those nothing refers to any more (e.g. the name
 *                                              of a define-only string, strings of overridden properties)
 * @property {boolean} [stringsBeforeLocals]    SCI0 - SCI1: the string section comes before the local variables
 * @property {boolean} [unsignedImmediates]     ldi / pushi with a value above 127 takes the word form, also for -1 .. -128
 * @property {boolean} [noConstantFolding]      constant expressions in code are evaluated at run time
 * @property {boolean} [indexedStoreFromStack]  `(= array[i] value)` uses the ss?i opcodes instead of sa?i
 * @property {boolean} [skipEmptyCases]         a switch case without code is left out
 * @property {boolean} [classesBeforeInstances] SCI1.1: classes are written before instances instead of in source order
 * @property {boolean} [pointersByObject]       SCI1.1: order of the script's pointer table: exports, then object
 *                                              references by object, then string references by string (instead of by offset)
 * @property {boolean} [heapPointersSorted]     SCI1.1: the heap's pointer table is sorted by offset
 * @property {boolean} [scoStringIndices]       .sco: a string-valued property default is stored as 0x8000 + string index
 * @property {boolean} [inheritedStringsUntracked] an object that inherits a string-valued property from a class
 *                                              of the same script gets a meaningless number instead of a pointer to the
 *                                              string (every SCICompanion build; this compiler writes the pointer)
 */
export const COMPAT_FLAGS = Object.freeze([
  'allStrings', 'stringsBeforeLocals', 'unsignedImmediates', 'noConstantFolding', 'indexedStoreFromStack', 'skipEmptyCases',
  'classesBeforeInstances', 'pointersByObject', 'heapPointersSorted', 'scoStringIndices', 'inheritedStringsUntracked',
]);

const scriptKey = (number) => `n${String(number).padStart(3, '0')}`;
const titleOf = (path) => path.replace(/^.*\//, '').replace(/\.[^.]*$/, '');

/**
 * A compile session: the game-wide tables and caches shared by the scripts compiled together.
 * compileScript creates one per call unless `options.session` is given; compileAll shares one.
 */
export class CompileSession {
  /**
   * @param {import('../../core/game.js').Game} game
   * @param {{ includes?: Map<string, string>|Record<string, string>, write?: boolean, version?: object }} [options]
   *   version: SCI version traits to compile for instead of game.version (for a game whose detection is off)
   */
  constructor(game, options = {}) {
    this.game = game;
    this.write = options.write !== false;
    const version = options.version || game.version;
    this.version = version;
    const vocab = (number) => {
      try { return game.getData(ResourceType.Vocab, number); } catch { return undefined; }
    };
    const lookups = new GameLookups(game);
    let vocabIndex = null;
    const vocabBytes = version.HasSaidVocab ? vocab(version.MainVocabResource) : undefined;
    if (vocabBytes) {
      try { vocabIndex = buildVocabIndex(readVocab000(vocabBytes, version)); } catch { vocabIndex = null; }
    }
    /** @type {import('./context.js').CompileTables} */
    this.tables = {
      selectors: readSelectorTable(vocab(VocabSelectorNames), version),
      classTable: readClassTable(vocab(VocabClassTable)),
      kernels: lookups.kernels,
      vocab: vocabIndex,
      selectorsDirty: false,
      classTableDirty: false,
    };
    this.includes = new Map();
    const given = options.includes instanceof Map ? options.includes : new Map(Object.entries(options.includes || {}));
    for (const [name, text] of given) this.includes.set(name.replace(/^.*[\\/]/, '').toLowerCase(), text);
    this._headers = new Map(); // lower-case file name -> parsed header info
    this._scos = new Map(); // lower-case script title -> SCO written in this session (when not writing to the game)
    this._exportIndex = null;
  }

  get preprocessorSymbols() { return [this.version.SeparateHeapResources ? 'SCI_1_1' : 'SCI_0']; }

  scoPath(title) { return `src/${title}.sco`; }

  /** @returns {{ sco?: object, error?: string }} */
  loadSCO(title) {
    const cached = this._scos.get(title.toLowerCase());
    if (cached) return { sco: structuredClone(cached) };
    const path = this.scoPath(title);
    const bytes = this.game.readFile(path);
    if (!bytes) return { error: `Unable to open '${path}': compile ${title}.sc first.` };
    try {
      const nameSelector = findSelector(this.tables.selectors, 'name');
      return { sco: readSCO(bytes, nameSelector >= 0 ? { nameSelector } : {}) };
    } catch {
      return { error: `'${path}' is corrupt.` };
    }
  }

  scriptTitle(number) {
    return this.game.ini.get('Script', scriptKey(number)) ?? this.game.ini.get('Script', `n${number}`) ?? null;
  }

  /** The script number game.ini records for a script title, or -1. */
  scriptNumberOf(title) {
    const lower = title.toLowerCase();
    for (const [key, value] of this.game.ini.entries('Script')) {
      if (String(value).toLowerCase() === lower && /^n\d+$/i.test(key)) return parseInt(key.slice(1), 10);
    }
    return -1;
  }

  loadSCOByNumber(number) {
    const title = this.scriptTitle(number);
    return title ? this.loadSCO(title).sco || null : null;
  }

  /** Where an include file lives, and its text. */
  resolveInclude(name) {
    const base = name.replace(/^.*[\\/]/, '');
    const lower = base.toLowerCase();
    if (lower.endsWith('.shm')) return { path: `msg/${base}`, text: this.game.readTextFile(`msg/${base}`) };
    if (lower.endsWith('.shp')) return { path: `poly/${base}`, text: this.game.readTextFile(`poly/${base}`) };
    // The system include files first, then the game's own src folder.
    if (this.includes.has(lower)) return { path: base, text: this.includes.get(lower), system: true };
    return { path: `src/${base}`, text: this.game.readTextFile(`src/${base}`) };
  }

  _header(name) {
    const key = name.toLowerCase();
    if (this._headers.has(key)) return this._headers.get(key);
    const resolved = this.resolveInclude(name);
    let info;
    if (resolved.text === undefined) {
      info = { missing: true, path: resolved.path };
    } else {
      const isHeader = isHeaderFilename(name);
      const parsed = parseScript(resolved.text, { filename: name, language: 'auto', isHeader });
      info = { path: resolved.path, isHeader, script: parsed.script, errors: parsed.errors, text: resolved.text };
    }
    this._headers.set(key, info);
    return info;
  }

  /** Call when a header or the include map changed. */
  invalidateHeaders() { this._headers.clear(); }

  /**
   * PrecompiledHeaders::Update: collects the defines of every header the script includes (directly
   * or through other headers) and merges included non-header files into the unit.
   */
  loadIncludes(ctx, unit) {
    // (File names are case-insensitive: the same header under two spellings is one header.)
    const scanList = new Set();
    const seen = new Set();
    const addName = (name) => {
      if (seen.has(name.toLowerCase())) return;
      seen.add(name.toLowerCase());
      scanList.add(name);
    };
    const includeNodes = new Map();
    for (const include of unit.includes) {
      addName(include.file);
      if (!includeNodes.has(include.file)) includeNodes.set(include.file, include);
    }
    const merged = new Set();
    const symbols = new Set(this.preprocessorSymbols);
    for (let done = false; !done;) {
      const added = [];
      for (const name of [...scanList].sort()) {
        const info = this._header(name);
        const node = includeNodes.get(name) || unit.node;
        if (info.missing) {
          if (!merged.has(`?${name}`)) {
            merged.add(`?${name}`);
            ctx.reportError(node, `Unable to load ${info.path}: the include file does not exist.`);
          }
          continue;
        }
        if (info.errors.length) {
          if (!merged.has(`!${name}`)) {
            merged.add(`!${name}`);
            for (const e of info.errors) {
              ctx.errors.push({ file: info.path, line: e.line, col: e.col, length: Math.max(1, e.length || 1), message: e.message, severity: 'error' });
            }
            ctx.reportError(node, `Parsing errors while loading ${info.path}.`);
          }
          continue;
        }
        if (info.isHeader) {
          for (const item of info.script.items) if (item.type === 'Include') added.push(item.file);
        } else if (!merged.has(name)) {
          // An include that is not a header (e.g. a polygon file): its procedures and variables join this script.
          merged.add(name);
          resolveIfDefs(info.script, symbols);
          const other = lowerScript(info.script, (n, message) => ctx.errors.push({
            file: info.path, line: n.pos ? n.pos.line : 1, col: n.pos ? n.pos.col : 1, length: 1, message, severity: 'error',
          }));
          // (Every node remembers its file, so that errors point into the include.)
          const tag = (root) => walk(root, (n) => { n.sourceFile = info.path; });
          for (const proc of other.procedures) { tag(proc); unit.procedures.push(proc); }
          for (const decl of other.variables) { tag(decl); unit.variables.push(decl); }
        }
      }
      const before = scanList.size;
      for (const name of added) addName(name);
      done = scanList.size === before;
    }
    // Defines: headers in name order; a later define replaces an earlier one of the same name.
    const savedFile = ctx.errorFile;
    const savedLanguage = ctx.errorLanguage;
    for (const name of [...scanList].sort()) {
      const info = this._header(name);
      if (info.missing || info.errors.length || !info.isHeader) continue;
      ctx.errorFile = info.path;
      ctx.errorLanguage = info.script.language;
      info.defines ??= collectHeaderDefines(info.script, symbols);
      for (const define of info.defines) {
        if (ctx.headerDefines.has(define.name)) ctx.reportWarning(define.node, `Duplicate defines: '${define.name}'`);
        ctx.headerDefines.set(define.name, define.value);
      }
    }
    ctx.errorFile = savedFile;
    ctx.errorLanguage = savedLanguage;
  }

  /** For "Did you forget to use ...?" hints: the script that exports a name. */
  findScriptExporting(identifier) {
    if (!this._exportIndex) {
      this._exportIndex = new Map();
      for (const path of this.game.listFiles('src/', '.sco')) {
        let sco;
        try { sco = readSCO(this.game.readFile(path)); } catch { continue; }
        const title = titleOf(path);
        const add = (name) => { if (name && !this._exportIndex.has(name)) this._exportIndex.set(name, sco.scriptNumber === 0 ? 'main' : title); };
        if (sco.scriptNumber === 0) sco.variables.forEach(add);
        sco.exports.forEach((e) => add(e.name));
        sco.classes.forEach((c) => add(c.name));
      }
    }
    return this._exportIndex.get(identifier) || '';
  }

  get maxResourceNumber() { return this.game.maxResourceNumber; }

  /** Writes changed tables (vocab 996 / 997) to the game. @returns {{ selectors?: Uint8Array, classTable?: Uint8Array }} */
  saveTables() {
    const out = {};
    if (this.tables.selectorsDirty) {
      out.selectors = writeSelectorTable(this.tables.selectors, this.version);
      if (this.write) this.game.put(ResourceType.Vocab, VocabSelectorNames, out.selectors);
      this.tables.selectorsDirty = false;
    }
    if (this.tables.classTableDirty) {
      out.classTable = writeClassTable(this.tables.classTable);
      if (this.write) this.game.put(ResourceType.Vocab, VocabClassTable, out.classTable);
      this.tables.classTableDirty = false;
    }
    return out;
  }
}

/** Marks each #ifdef block as active or not for the version compiled for. */
function resolveIfDefs(script, symbols) {
  const visit = (items) => {
    for (const item of items) {
      if (item.type !== 'IfDef') continue;
      item.active = symbols.has(item.name);
      visit(item.items);
    }
  };
  visit(script.items);
}

function collectHeaderDefines(script, symbols) {
  const out = [];
  const add = (item, active) => {
    if (item.type === 'Define') {
      if (active) out.push({ name: item.name, value: item.value, node: item });
    } else if (item.type === 'Enum') {
      let value = item.start ? item.start.value : 0;
      for (const entry of item.entries) {
        if (active) out.push({ name: entry.name, value: value & 0xffff, node: entry });
        value++;
      }
    } else if (item.type === 'IfDef') {
      for (const inner of item.items) add(inner, active && symbols.has(item.name));
    }
  };
  for (const item of script.items) add(item, true);
  return out;
}

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Compiles one script source file.
 *
 * @param {import('../../core/game.js').Game} game
 * @param {string} path  e.g. 'src/Main.sc' (looked up case-insensitively)
 * @param {object} [options]
 * @param {string} [options.text]        source text to compile instead of the file's contents (unsaved editor buffer)
 * @param {'auto'|'sci'|'studio'} [options.language='auto']
 * @param {Map<string, string>|Record<string, string>} [options.includes]  system include files by file
 *        name, e.g. new Map([['sci.sh', text], ['keys.sh', text]]). They take precedence over files of the
 *        same name in the game's src folder, as SCICompanion's include folder does.
 * @param {boolean} [options.write=true] store the outputs in the game: the script (and heap) resource,
 *        src/<name>.sco, vocab 996 / 997 when they changed, the generated text resource, and the script's
 *        name in game.ini. Nothing is written when there are errors.
 * @param {object} [options.version]         SCI version traits to compile for (default: game.version)
 * @param {CompileSession} [options.session]  share tables / caches across several compiles
 * @param {CompatOptions} [options.compat]    reproduce the output of older SCICompanion builds (see COMPAT_FLAGS)
 * @returns {CompileResult}
 */
export function compileScript(game, path, options = {}) {
  const session = options.session || new CompileSession(game, options);
  const realPath = game.findFile(path) ?? path;
  const result = {
    ok: false, path: realPath, scriptNumber: 0xffff, errors: [], outputs: {},
    stats: { objects: 0, code: 0, locals: 0, strings: 0, saids: 0 },
  };
  const fail = (message) => {
    result.errors.push({ file: realPath, line: 1, col: 1, length: 1, message, severity: 'error' });
    return result;
  };
  const text = options.text ?? game.readTextFile(realPath);
  if (text === undefined) return fail(`Unable to open ${path}.`);
  if (isHeaderFilename(realPath)) return fail('Header files can not be compiled.');

  const parsed = parseScript(text, { filename: realPath, language: options.language || 'auto', isHeader: false });
  if (parsed.errors.length) {
    for (const e of parsed.errors) {
      result.errors.push({ file: realPath, line: e.line, col: e.col, length: Math.max(1, e.length || 1), message: e.message, severity: 'error' });
    }
    return result;
  }

  // A failed compile must not leave new selectors or classes behind.
  const tables = session.tables;
  const saved = {
    names: tables.selectors.names.slice(), scripts: tables.classTable.scripts.slice(), reserved: tables.classTable.reserved?.slice(),
    selectorsDirty: tables.selectorsDirty, classTableDirty: tables.classTableDirty,
  };
  const rollback = () => {
    tables.selectors = { names: saved.names };
    tables.classTable = saved.reserved ? { scripts: saved.scripts, reserved: saved.reserved } : { scripts: saved.scripts };
    tables.selectorsDirty = saved.selectorsDirty;
    tables.classTableDirty = saved.classTableDirty;
    return result;
  };

  let generated;
  let ctx;
  try {
    const lowerErrors = [];
    resolveIfDefs(parsed.script, new Set(session.preprocessorSymbols));
    const unit = lowerScript(parsed.script, (node, message) => lowerErrors.push([node, message]));
    ctx = new CompileContext({
      version: session.version, script: parsed.script, tables: session.tables, env: session, file: realPath, errors: result.errors,
      compat: options.compat,
    });
    for (const [node, message] of lowerErrors) ctx.reportError(node, message);
    // Declarations of Sierra's own compiler that SCICompanion parses but does not act on. Forward
    // declarations ((procedure Foo Bar), (methods ...)) need nothing; the others would have declared
    // something, so say that they did not.
    const ignoredHints = {
      Externs: '(extern ...) is ignored: procedures of other scripts come from (use ...).',
      Globals: '(global ...) is ignored: global variables are the local variables of script 0.',
      Selectors: '(selectors ...) is ignored: selectors are added to the game as they are used.',
      ClassDefDeclaration: '(classdef ...) is ignored: classes of other scripts come from (use ...).',
    };
    for (const item of unit.ignored) if (ignoredHints[item.type]) ctx.reportWarning(item, ignoredHints[item.type]);
    generated = generateScriptResource(ctx, unit);
  } catch (e) {
    // (With errors already reported, code generation tripped over something they left behind.)
    if (!ctx || !ctx.hasErrors) fail(`Internal compiler error: ${e && e.message ? e.message : e}`);
    return rollback();
  }
  result.scriptNumber = generated.scriptNumber;
  result.stats = generated.stats;
  if (ctx.hasErrors) return rollback();

  const title = titleOf(realPath);
  const iniNumber = session.scriptNumberOf(title);
  if (iniNumber >= 0 && iniNumber !== generated.scriptNumber) {
    result.errors.push({
      file: realPath, line: 1, col: 1, length: 1, severity: 'warning',
      message: `Script ${iniNumber} (${title}) declared itself as resource ${generated.scriptNumber}`,
    });
  }

  result.ok = true;
  result.lines = generated.lines;
  const outputs = result.outputs;
  outputs.script = Uint8Array.from(generated.script);
  if (generated.heap) outputs.heap = Uint8Array.from(generated.heap);
  outputs.sco = writeSCO(generated.sco);
  if (generated.textStrings && generated.textStrings.length) {
    // Marked as generated by the compiler.
    const bytes = writeText({ strings: [...generated.textStrings, AUTOGEN_TEXT_SENTINEL] }, session.version);
    outputs.text = { number: generated.textNumber, bytes };
  }

  const number = generated.scriptNumber;
  if (session.write) {
    if (outputs.text) {
      const existing = game.getData(ResourceType.Text, outputs.text.number);
      let same = false;
      if (existing) {
        const a = readText(existing, session.version).strings;
        const b = readText(outputs.text.bytes, session.version).strings;
        same = a.length === b.length && a.every((s, i) => s === b[i]);
      }
      if (!same) game.put(ResourceType.Text, outputs.text.number, outputs.text.bytes);
    }
    // (Resources that come out the same are left alone, so that "compile all" only touches what changed.)
    if (!sameBytes(game.getData(ResourceType.Script, number), outputs.script)) game.put(ResourceType.Script, number, outputs.script);
    if (outputs.heap && !sameBytes(game.getData(ResourceType.Heap, number), outputs.heap)) game.put(ResourceType.Heap, number, outputs.heap);
    const scoPath = game.findFile(session.scoPath(title)) ?? session.scoPath(title);
    if (!sameBytes(game.readFile(scoPath), outputs.sco)) game.writeFile(scoPath, outputs.sco);
    if (session.scriptTitle(number) === null) game.setResourceName(ResourceType.Script, number, title);
  } else {
    // (Kept as later compiles of this session would read it from the file.)
    const nameSelector = findSelector(session.tables.selectors, 'name');
    session._scos.set(title.toLowerCase(), readSCO(outputs.sco, nameSelector >= 0 ? { nameSelector } : {}));
  }
  session._exportIndex = null;
  if (!options.session) Object.assign(outputs, session.saveTables());
  return result;
}

/**
 * The scripts of a game: game.ini's [Script] section (number -> name), plus .sc files in src/ that it
 * does not list.
 * @returns {{ number: number|null, title: string, path: string }[]}
 */
export function listScriptSources(game) {
  const out = [];
  const seen = new Set();
  for (const [key, value] of game.ini.entries('Script')) {
    if (!/^n\d+$/i.test(key)) continue;
    const path = game.findFile(`src/${value}.sc`);
    if (!path || seen.has(path.toLowerCase())) continue;
    seen.add(path.toLowerCase());
    out.push({ number: parseInt(key.slice(1), 10), title: String(value), path });
  }
  for (const path of game.listFiles('src/', '.sc')) {
    if (seen.has(path.toLowerCase())) continue;
    seen.add(path.toLowerCase());
    out.push({ number: null, title: titleOf(path), path });
  }
  return out;
}

/**
 * Compiles every script of the game ("Compile all").
 *
 * Scripts are compiled in dependency order: a script comes after the scripts it uses whenever that is
 * possible (scripts that use each other rely on the existing .sco files, as in SCICompanion). When
 * compiling changes a script's object file, scripts that were compiled against the old one are
 * compiled again.
 *
 * @param {import('../../core/game.js').Game} game
 * @param {object} [options]
 * @param {Map<string, string>|Record<string, string>} [options.includes]
 * @param {boolean} [options.write=true]
 * @param {boolean} [options.purgeClassTable=false]  first drop class table entries of classes that no
 *        longer exist ("Rebuild class table"). This renumbers the classes that follow, so every script is
 *        compiled (`paths` is ignored) and a script that then fails to compile is left with stale class
 *        numbers until it is fixed. Not done (with a warning) when a script without source would be affected.
 * @param {(current: number, total: number, path: string) => void} [options.onProgress]
 * @param {string[]} [options.paths]  only these scripts (default: all), still in dependency order
 * @returns {{ ok: boolean, results: CompileResult[], errors: CompileMessage[],
 *   outputs: { selectors?: Uint8Array, classTable?: Uint8Array } }} results in the order compiled (a script
 *   compiled twice appears once, with its final result); outputs: vocab 997 / 996 when they changed
 */
export function compileAll(game, options = {}) {
  const session = new CompileSession(game, options);
  let sources = listScriptSources(game);
  // (Purging the class table renumbers classes: then everything has to be compiled.)
  if (options.paths && !options.purgeClassTable) {
    const wanted = new Set(options.paths.map((p) => (game.findFile(p) ?? p).toLowerCase()));
    sources = sources.filter((s) => wanted.has(s.path.toLowerCase()));
  }

  // What each script uses, and how many classes it defines.
  const info = new Map();
  for (const source of sources) {
    const text = game.readTextFile(source.path) ?? '';
    const { script } = parseScript(text, { filename: source.path, language: 'auto', isHeader: false });
    const uses = [];
    let classCount = 0;
    for (const item of script.items) {
      if (item.type === 'Use') uses.push(item.name.toLowerCase());
      else if (item.type === 'ClassDefinition' && !item.isInstance) classCount++;
    }
    info.set(source.title.toLowerCase(), { source, uses, classCount });
  }

  const notes = [];
  if (options.purgeClassTable) {
    // Scripts with source are counted by their source (they are about to be compiled), the others by
    // their compiled resource.
    const countByNumber = new Map();
    for (const { source, classCount } of info.values()) if (source.number !== null) countByNumber.set(source.number, classCount);
    const lookups = new GameLookups(game);
    const table = session.tables.classTable;
    const withoutSource = [...new Set(table.scripts)].filter((n) => !countByNumber.has(n));
    for (const n of withoutSource) {
      let count = 0;
      try { count = (lookups.getScript(n)?.objects ?? []).filter((o) => !o.isInstance).length; } catch { count = 0; }
      countByNumber.set(n, count);
    }
    const purged = purgeClassTable(table, (script) => countByNumber.get(script) ?? 0);
    if (purged.scripts.length !== table.scripts.length) {
      // Purging renumbers the classes that follow; a script that cannot be recompiled would be left
      // with the old numbers.
      const stuck = withoutSource.filter((n) => countByNumber.get(n) > 0
        && getSpeciesOfScript(table, n).join() !== getSpeciesOfScript(purged, n).join());
      if (stuck.length) {
        notes.push({
          file: 'game.ini', line: 1, col: 1, length: 1, severity: 'warning',
          message: `The class table was not purged: script${stuck.length > 1 ? 's' : ''} ${stuck.join(', ')} `
            + `define${stuck.length > 1 ? '' : 's'} classes that would be renumbered, but ${stuck.length > 1 ? 'have' : 'has'} no source to recompile.`,
        });
      } else {
        session.tables.classTable = purged;
        session.tables.classTableDirty = true;
      }
    }
  }

  // Depth-first ordering: dependencies first; cycles keep the game.ini order.
  const ordered = [];
  const state = new Map();
  const visit = (key) => {
    if (state.has(key) || !info.has(key)) return;
    state.set(key, 'visiting');
    for (const use of info.get(key).uses) visit(use);
    state.set(key, 'done');
    ordered.push(info.get(key).source);
  };
  for (const source of sources) visit(source.title.toLowerCase());

  const results = new Map();
  const total = ordered.length;
  let done = 0;
  let queue = ordered;
  for (let pass = 0; pass < 4 && queue.length; pass++) {
    const compiledAt = new Map();
    const changed = new Set();
    let step = 0;
    for (const source of queue) {
      if (options.onProgress) options.onProgress(Math.min(++done, total), total, source.path);
      const key = source.title.toLowerCase();
      const before = game.readFile(session.scoPath(source.title)) ?? (session._scos.has(key) ? writeSCO(session._scos.get(key)) : undefined);
      const result = compileScript(game, source.path, { ...options, session });
      results.set(key, result);
      compiledAt.set(key, step++);
      if (result.ok && !sameBytes(before, result.outputs.sco)) changed.add(key);
    }
    // Scripts compiled before something they use changed must be compiled again.
    const stale = new Set();
    for (const [key, entry] of info) {
      if (!results.has(key)) continue;
      for (const use of entry.uses) {
        if (!changed.has(use)) continue;
        const at = compiledAt.get(key);
        if (at === undefined || at < compiledAt.get(use) || !results.get(key).ok) stale.add(key);
      }
    }
    queue = ordered.filter((s) => stale.has(s.title.toLowerCase()));
  }
  const tableOutputs = session.saveTables();
  const list = ordered.map((s) => results.get(s.title.toLowerCase()));
  const errors = [...notes];
  for (const r of list) errors.push(...r.errors);
  return { ok: list.every((r) => r.ok), results: list, errors, outputs: tableOutputs };
}

/**
 * Converts every SCI Studio syntax source file of a game to SCI Script (SCICompanion's ConvertGame,
 * which it runs when a new game is created from a template): the scripts listed in game.ini, the
 * headers in src/, the message headers in msg/ and the polygon files in poly/. Sets Language=sci in
 * game.ini. Files that are already SCI Script, or that have syntax errors, are left alone.
 *
 * Whether `(send obj:sel)` becomes `(obj sel?)` or `(obj sel:)` is decided from the game's compiled
 * classes, as the original does: a selector that is a property somewhere and a method nowhere reads
 * as a property.
 *
 * @param {import('../../core/game.js').Game} game
 * @param {{ backup?: boolean }} [options]  backup (default true): keep the original of every converted file
 *        under convert-bak/ (e.g. convert-bak/src/Main.sc), as SCICompanion does
 * @returns {{ converted: string[], backups: string[], warnings: { file: string, message: string }[],
 *   errors: CompileMessage[] }}
 */
export function convertGameToSciSyntax(game, options = {}) {
  const lookups = new GameLookups(game);
  const propSelectors = new Set();
  const methodSelectors = new Set();
  for (const script of lookups.getAllScripts()) {
    for (const object of script.objects) {
      for (const s of object.propertySelectors) propSelectors.add(s);
      for (const s of object.methodSelectors) methodSelectors.add(s);
    }
  }
  const isMethodSelector = (name) => {
    const selector = lookups.findSelector(name);
    if (selector < 0) return undefined;
    return !propSelectors.has(selector) || methodSelectors.has(selector);
  };
  const files = new Set();
  for (const source of listScriptSources(game)) files.add(source.path);
  for (const path of game.listFiles('poly/', '.shp')) files.add(path);
  for (const path of game.listFiles('msg/', '.shm')) files.add(path);
  for (const path of game.listFiles('src/', '.sh')) files.add(path);

  const converted = [];
  const backups = [];
  const warnings = [];
  const errors = [];
  for (const path of files) {
    const text = game.readTextFile(path);
    if (text === undefined || detectLanguage(text) !== 'studio') continue;
    const result = convertStudioToSci(text, { filename: path, isMethodSelector });
    if (result.errors.length) {
      for (const e of result.errors) errors.push({ file: path, line: e.line, col: e.col, length: Math.max(1, e.length || 1), message: e.message, severity: 'error' });
      continue;
    }
    for (const message of result.warnings) warnings.push({ file: path, message });
    if (options.backup !== false) backups.push(game.writeFile(`convert-bak/${path}`, game.readFile(path)));
    game.writeTextFile(path, result.text);
    converted.push(path);
  }
  game.ini.set('Game', 'Language', 'sci');
  game.writeTextFile(game.findFile('game.ini') ?? 'game.ini', game.ini.toString());
  return { converted, backups, warnings, errors };
}
