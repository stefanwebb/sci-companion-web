// Game-wide lookup services for compiled scripts: selector / kernel / class names, the class table,
// other scripts (loaded on demand and cached), names from .sco object files and parser words.
// Equivalent of SCICompanion's GlobalCompiledScriptLookups + ObjectFileScriptLookups, and (via forScript)
// the per-script ICompiledScriptSpecificLookups / IPrivateSpeciesLookups that the disassembler and
// decompiler consult.

import { ResourceType } from '../core/resource-types.js';
import { ResourceMapFormat } from '../core/version.js';
import {
  readSelectorTable, readKernelTable, readClassTable, selectorName, kernelName, findSelector, findKernel,
  VocabSelectorNames, VocabKernelNames, VocabClassTable,
} from './vocab99x.js';
import {
  readCompiledScript, findClassBySpecies, getObjectSpecies, lookupOffset,
  detectEarlySCI0Script, detectIfExportsAreWide, detectLofsaAbsolute, detectKernelLayout,
} from './compiled-script.js';
import { readSCO, getSCOVariableName, getSCOExportName } from './sco.js';
import { readVocab000, buildVocabIndex, lookupGroupName } from '../resources/vocab000.js';
import { saidSequenceToString } from '../resources/said.js';

const UNKNOWN_PROPERTY = '--UNKNOWN-PROP-NAME--';

// ---- script trait detection -----------------------------------------------------------------------

/**
 * Detects the script-format traits of a game by examining its scripts, the way SCICompanion's
 * SniffSCIVersion does: HasOldSCI0ScriptHeader, IsExportWide and lofsaOpcodeIsAbsolute.
 * SeparateHeapResources is also reported: true when scripts come with heap resources (SCI1.1 script format),
 * which some games with an SCI1-format resource map do (e.g. the QFG1VGA and Laura Bow 2 demos).
 * @param {import('../core/game.js').Game} game
 * @returns {{SeparateHeapResources:boolean, HasOldSCI0ScriptHeader:boolean, IsExportWide:boolean,
 *   lofsaOpcodeIsAbsolute:boolean}}
 */
export function detectScriptTraits(game) {
  const version = game.version;
  const traits = {
    SeparateHeapResources: !!version.SeparateHeapResources,
    HasOldSCI0ScriptHeader: !!version.HasOldSCI0ScriptHeader,
    IsExportWide: !!version.IsExportWide,
    lofsaOpcodeIsAbsolute: !!version.lofsaOpcodeIsAbsolute,
  };
  if (!traits.SeparateHeapResources && version.MapFormat > ResourceMapFormat.SCI0) {
    // In the SCI1.1 script format every script has a heap twin (and heap resources exist in no other format).
    const scripts = game.list(ResourceType.Script);
    const heaps = new Set(game.list(ResourceType.Heap).map((r) => r.number));
    const paired = scripts.filter((r) => heaps.has(r.number)).length;
    traits.SeparateHeapResources = paired > 0 && paired * 2 >= scripts.length;
  }
  if (traits.SeparateHeapResources || version.MapFormat >= ResourceMapFormat.SCI11) {
    return { SeparateHeapResources: true, HasOldSCI0ScriptHeader: false, IsExportWide: false, lofsaOpcodeIsAbsolute: true };
  }
  const tryData = (blob) => { try { return blob?.data; } catch { return undefined; } };
  const script0 = tryData(game.get(ResourceType.Script, 0));
  if (version.MapFormat === ResourceMapFormat.SCI0) {
    traits.HasOldSCI0ScriptHeader = script0 ? detectEarlySCI0Script(script0) : false;
  }
  const probe = { ...version, ...traits };
  // (SCICompanion only checks games with an SCI1 resource map, but SCI1 demos shipped with SCI0-style maps
  // have 32-bit exports too; the section size settles it either way.)
  traits.IsExportWide = script0 ? detectIfExportsAreWide(script0, probe) === true : false;
  const scripts = [];
  for (const blob of game.list(ResourceType.Script)) {
    const data = tryData(blob);
    if (data) scripts.push(data);
  }
  traits.lofsaOpcodeIsAbsolute = detectLofsaAbsolute(scripts, probe) === true;
  return traits;
}

// ---- GameLookups ----------------------------------------------------------------------------------

/**
 * Lazy, cached lookups over a Game. Nothing is read until first asked for. Call invalidate() after the
 * game's scripts, vocabs or .sco files change.
 */
export class GameLookups {
  /**
   * @param {import('../core/game.js').Game} game
   * @param {{version?: Object, detectTraits?: boolean}} [options]
   *   `version`: the version traits to read scripts with (default: game.version).
   *   `detectTraits: true`: instead refine game.version with detectScriptTraits(game) on first use, for a Game
   *   whose version detection is suspect (the result is then a frozen copy, see the `version` property).
   */
  constructor(game, options = {}) {
    this.game = game;
    this._version = options.version ?? (options.detectTraits ? undefined : game.version);
    this.invalidate();
  }

  /** The SCI version traits scripts are read with (game.version unless overridden / refined, see constructor). */
  get version() {
    this._version ??= Object.freeze({ ...this.game.version, ...detectScriptTraits(this.game) });
    return this._version;
  }

  /** Drops cached data: everything, or just one script (and its .sco). */
  invalidate(scriptNumber) {
    if (scriptNumber === undefined) {
      this._selectors = undefined;
      this._kernels = undefined;
      this._classTable = undefined;
      this._scripts = new Map();
      this._scos = new Map();
      this._vocabIndex = undefined;
      this._nameToSpecies = undefined;
      this._nameSelector = undefined;
      /** Messages for scripts that could not be read: script number -> Error. */
      this.scriptErrors = new Map();
    } else {
      this._scripts.delete(scriptNumber);
      this._scos.delete(scriptNumber);
      this.scriptErrors.delete(scriptNumber);
      this._nameToSpecies = undefined;
    }
  }

  _vocab(number) {
    try {
      return this.game.getData(ResourceType.Vocab, number);
    } catch {
      return undefined;
    }
  }

  /** @returns {import('./vocab99x.js').SelectorTable} vocab 997 (empty table when missing) */
  get selectors() {
    this._selectors ??= readSelectorTable(this._vocab(VocabSelectorNames), this.version);
    return this._selectors;
  }

  /**
   * Kernel function names: vocab 999, or the built-in list when the game has none. For the latter the
   * SCI0 or SCI01+ numbering is chosen by looking at how the scripts call NewList.
   * @returns {import('./vocab99x.js').KernelTable}
   */
  get kernels() {
    if (!this._kernels) {
      const bytes = this._vocab(VocabKernelNames);
      let sci0 = false;
      if (!bytes && !this.version.SeparateHeapResources) {
        // The system script (999, List/Collection) settles it; fall back to the others.
        const numbers = this.getScriptNumbers();
        for (const n of [999, ...numbers.filter((x) => x !== 999)]) {
          const script = numbers.includes(n) ? this.getScript(n) : null;
          const layout = script ? detectKernelLayout(script) : null;
          if (layout) { sci0 = layout === 'sci0'; break; }
        }
      }
      this._kernels = readKernelTable(bytes, this.version, { sci0 });
    }
    return this._kernels;
  }

  /** @returns {import('./vocab99x.js').ClassTable} vocab 996 */
  get classTable() {
    this._classTable ??= readClassTable(this._vocab(VocabClassTable));
    return this._classTable;
  }

  /** Selector name; 'BAD SELECTOR' for unused slots and `sel_<n>` beyond the table (never empty). */
  selectorName(index) { return selectorName(this.selectors, index); }
  /** @returns {number} selector number or -1 */
  findSelector(name) { return findSelector(this.selectors, name); }
  /** Selector number of `name` (the 4th / 9th system property), or -1. */
  get nameSelector() {
    this._nameSelector ??= this.findSelector('name');
    return this._nameSelector;
  }

  kernelName(index) { return kernelName(this.kernels, index); }
  findKernel(name) { return findKernel(this.kernels, name); }

  /** Script numbers present in the game (with a heap too, for SCI1.1), ascending. */
  getScriptNumbers() {
    const numbers = this.game.list(ResourceType.Script).map((r) => r.number);
    if (!this.version.SeparateHeapResources) return numbers;
    const heaps = new Set(this.game.list(ResourceType.Heap).map((r) => r.number));
    return numbers.filter((n) => heaps.has(n));
  }

  /**
   * The parsed script, or null if it doesn't exist or can't be read (see scriptErrors).
   * @returns {import('./compiled-script.js').CompiledScript|null}
   */
  getScript(number) {
    if (this._scripts.has(number)) return this._scripts.get(number);
    let script = null;
    try {
      const bytes = this.game.getData(ResourceType.Script, number);
      if (bytes) {
        const heap = this.version.SeparateHeapResources ? this.game.getData(ResourceType.Heap, number) : null;
        script = readCompiledScript(bytes, heap ?? null, this.version, number);
      }
    } catch (e) {
      this.scriptErrors.set(number, e);
      script = null;
    }
    this._scripts.set(number, script);
    return script;
  }

  /** Every readable script (loads them all). */
  getAllScripts() {
    return this.getScriptNumbers().map((n) => this.getScript(n)).filter(Boolean);
  }

  /** Script number that defines a species according to the class table, or -1. */
  getSpeciesScriptNumber(species) {
    const scripts = this.classTable.scripts;
    return species >= 0 && species < scripts.length ? scripts[species] : -1;
  }

  /**
   * The class with this species number (loading its script if needed).
   * @returns {{script: import('./compiled-script.js').CompiledScript, object: import('./compiled-script.js').CompiledObject}|null}
   */
  getClass(species) {
    const scriptNumber = this.getSpeciesScriptNumber(species);
    if (scriptNumber < 0) return null;
    const script = this.getScript(scriptNumber);
    if (!script) return null;
    const object = findClassBySpecies(script, species);
    return object ? { script, object } : null;
  }

  /** Class name for a species number; '' when the class isn't known. */
  className(species) { return this.getClass(species)?.object.name ?? ''; }

  /** Property selectors of a class (including the system properties), or null. */
  getSpeciesPropertySelectors(species) { return this.getClass(species)?.object.propertySelectors ?? null; }

  /** @returns {{selectors:number[], values:import('./compiled-script.js').CompiledVarValue[]}|null} */
  getSpeciesProperties(species) {
    const c = this.getClass(species);
    return c ? { selectors: c.object.propertySelectors, values: c.object.propertyValues } : null;
  }

  _classNameIndex() {
    if (!this._nameToSpecies) {
      this._nameToSpecies = new Map();
      const scripts = this.classTable.scripts;
      for (const scriptNumber of new Set(scripts)) {
        const script = this.getScript(scriptNumber);
        if (!script) continue;
        for (const obj of script.objects) {
          if (!obj.isInstance && scripts[obj.species] === scriptNumber) this._nameToSpecies.set(obj.name, obj.species);
        }
      }
    }
    return this._nameToSpecies;
  }

  /** Species number of a class by name, or -1. (Loads every script that defines classes.) */
  findSpeciesByName(name) { return this._classNameIndex().get(name) ?? -1; }

  /** All classes in the class table: [{species, name, scriptNumber, superClass}], by species. */
  getClasses() {
    const out = [];
    this.classTable.scripts.forEach((scriptNumber, species) => {
      const c = this.getClass(species);
      if (c) out.push({ species, name: c.object.name, scriptNumber, superClass: c.object.superClass });
    });
    return out;
  }

  /** Species numbers of all direct and indirect subclasses of `species`. */
  getSubclassesOf(species) {
    const out = [];
    for (const c of this.getClasses()) {
      let sup = c.superClass;
      for (let guard = 0; sup !== 0xffff && guard < 64; guard++) {
        if (sup === species) { out.push(c.species); break; }
        const parent = this.getClass(sup);
        if (!parent) break;
        sup = parent.object.superClass;
      }
    }
    return out;
  }

  // ---- object files ----

  /** Path of the .sco for a script ("src/<Title>.sco", title from game.ini's [Script] section). */
  getSCOPath(scriptNumber) {
    const title = this.game.getResourceName(ResourceType.Script, scriptNumber)
      ?? `n${String(scriptNumber).padStart(3, '0')}`;
    return `src/${title}.sco`;
  }

  /** @returns {import('./sco.js').SCOFile|null} the script's object file, if the game folder has one */
  getSCO(scriptNumber) {
    if (this._scos.has(scriptNumber)) return this._scos.get(scriptNumber);
    let sco = null;
    const bytes = this.game.readFile(this.getSCOPath(scriptNumber));
    if (bytes) {
      try {
        const nameSelector = this.nameSelector;
        sco = readSCO(bytes, nameSelector >= 0 ? { nameSelector } : {});
      } catch {
        sco = null;
      }
    }
    this._scos.set(scriptNumber, sco);
    return sco;
  }

  /** Name of global variable `index` from script 0's .sco; '' when unknown. */
  globalVariableName(index) {
    const sco = this.getSCO(0);
    return sco ? getSCOVariableName(sco, index) : '';
  }

  /** Name of local variable `index` of a script from its .sco; '' when unknown. */
  localVariableName(scriptNumber, index) {
    const sco = this.getSCO(scriptNumber);
    return sco ? getSCOVariableName(sco, index) : '';
  }

  /** Name of a public procedure / instance by export index, from the script's .sco; '' when unknown. */
  publicExportName(scriptNumber, exportIndex) {
    const sco = this.getSCO(scriptNumber);
    return sco ? getSCOExportName(sco, exportIndex) : '';
  }

  // ---- parser words ----

  /**
   * Index of the parser vocabulary (vocab 000, or 900 in SCI1), see resources/vocab000.js buildVocabIndex().
   * Empty when the game has none.
   * @returns {import('../resources/vocab000.js').VocabIndex}
   */
  get vocabIndex() {
    if (!this._vocabIndex) {
      let model = { words: [] };
      const bytes = this._vocab(this.version.MainVocabResource ?? 0);
      if (bytes) {
        try {
          model = readVocab000(bytes, this.version);
        } catch {
          model = { words: [] };
        }
      }
      this._vocabIndex = buildVocabIndex(model);
    }
    return this._vocabIndex;
  }

  /** All words of a group joined with " | ", or "--invalid--". */
  wordGroupName(group) { return lookupGroupName(this.vocabIndex, group); }

  /** Source form of a said spec, e.g. "look/tree" (without the surrounding quotes). */
  saidToString(tokens) { return saidSequenceToString(tokens, this.vocabIndex); }

  /**
   * Lookups in the context of one script: adds the script's own strings / saids / objects and falls back
   * to classes private to the script (not in the class table) for class and property names.
   * @param {import('./compiled-script.js').CompiledScript} script
   * @returns {ScriptLookups}
   */
  forScript(script) { return new ScriptLookups(this, script); }
}

/**
 * Per-script view of the lookups (see GameLookups.forScript). Everything the disassembler needs to turn
 * operands into names; the decompiler's DecompileLookups builds on the same calls.
 */
export class ScriptLookups {
  constructor(global, script) {
    /** @type {GameLookups} */
    this.global = global;
    /** @type {import('./compiled-script.js').CompiledScript} */
    this.script = script;
    this.version = script.version;
  }

  selectorName(index) { return this.global.selectorName(index); }
  kernelName(index) { return this.global.kernelName(index); }

  /** Class name by species: the game's class table first, then classes private to this script; '' if unknown. */
  className(species) {
    return this.global.className(species) || (findClassBySpecies(this.script, species)?.name ?? '');
  }

  /** Property selector list of a species (global, then script-private), or null. */
  getSpeciesPropertySelectors(species) {
    return this.global.getSpeciesPropertySelectors(species)
      ?? findClassBySpecies(this.script, species)?.propertySelectors ?? null;
  }

  /** @returns {{selectors:number[], values:Object[]}|null} */
  getSpeciesProperties(species) {
    const g = this.global.getSpeciesProperties(species);
    if (g) return g;
    const c = findClassBySpecies(this.script, species);
    return c ? { selectors: c.propertySelectors, values: c.propertyValues } : null;
  }

  /**
   * Name of the property a pToa/aTop/... operand refers to inside a method of `object`.
   * @param {import('./compiled-script.js').CompiledObject} object the object whose method is being read
   * @param {number} propertyOffset the operand (byte offset: property index * 2)
   */
  propertyName(object, propertyOffset) {
    const selectors = this.getSpeciesPropertySelectors(getObjectSpecies(object)) ?? object.propertySelectors;
    const index = propertyOffset >> 1;
    return index < selectors.length ? this.global.selectorName(selectors[index]) : UNKNOWN_PROPERTY;
  }

  /**
   * What a lofsa/lofss target or pointer property refers to.
   * @returns {{type:'string'|'said'|'object', name:string}|null} name is the string text, the said spec in
   *   source form, or the object's name
   */
  objectNameAt(offset) {
    const hit = lookupOffset(this.script, offset);
    if (!hit) return null;
    if (hit.type === 'string') return { type: 'string', name: hit.text };
    if (hit.type === 'said') return { type: 'said', name: this.global.saidToString(hit.tokens) };
    return { type: 'object', name: hit.object.name };
  }

  saidToString(tokens) { return this.global.saidToString(tokens); }
  wordGroupName(group) { return this.global.wordGroupName(group); }

  /** '' when there is no .sco name. */
  globalVariableName(index) { return this.global.globalVariableName(index); }
  localVariableName(index) { return this.global.localVariableName(this.script.scriptNumber, index); }
  /** Name of an export of any script ('' if unknown). */
  publicExportName(scriptNumber, exportIndex) { return this.global.publicExportName(scriptNumber, exportIndex); }
  /** Name of one of this script's own exports ('' if unknown). */
  exportName(exportIndex) { return this.global.publicExportName(this.script.scriptNumber, exportIndex); }
}
