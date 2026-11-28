// Name lookups and bookkeeping for decompiling one script. Port of the DecompileLookups class of SCICompanion's
// Compile/DecompilerCore.{h,cpp}: it answers "what is selector / class / variable n called" and tracks what
// the code that has been decompiled so far uses (variables, other scripts, local procedures, &rest).

import { ResourceType } from '../../core/resource-types.js';
import {
  getObjectSpecies, lookupOffset, findClassBySpecies,
} from '../compiled-script.js';
import { getSCOExportName, getSCOClassBySpecies } from '../sco.js';
import { readText } from '../../resources/text.js';
import { VarScope } from './instructions.js';
import { INVALID_LOOKUP } from './ast-builder.js';

const gameFacts = new WeakMap();

/**
 * Facts about all the scripts of a game, computed once per GameLookups: which selectors are used as property
 * and as method names, and which scripts / exports exist.
 * @param {import('../lookups.js').GameLookups} gameLookups
 */
export function getGameFacts(gameLookups) {
  let facts = gameFacts.get(gameLookups);
  if (!facts) {
    facts = {
      propertySelectors: new Set(), methodSelectors: new Set(), scripts: new Set(), exports: new Set(),
    };
    for (const script of gameLookups.getAllScripts()) {
      facts.scripts.add(script.scriptNumber);
      for (const object of script.objects) {
        for (const selector of object.propertySelectors) facts.propertySelectors.add(selector);
        for (const selector of object.methodSelectors) facts.methodSelectors.add(selector);
      }
      script.exports.forEach((offset, index) => {
        if (offset !== 0) facts.exports.add(script.scriptNumber * 0x10000 + index);
      });
    }
    gameFacts.set(gameLookups, facts);
  }
  return facts;
}

/** Forgets the cached facts (after the game's scripts changed). */
export function invalidateGameFacts(gameLookups) { gameFacts.delete(gameLookups); }

export function getPublicProcedureName(scriptNumber, index) { return `proc${scriptNumber}_${index}`; }
export function getLocalProcedureName(offset) { return `localproc_${(offset & 0xffff).toString(16).padStart(4, '0')}`; }

/**
 * Occasionally a script has objects with duplicate names (two objects whose name property was given
 * explicitly, e.g. _MapInSection.sc in QFG2). They get unique names: "foo_a", "foo_b" ...
 * @returns {Map<Object, string>} compiled object -> the name used for it in source
 */
export function fixDuplicateObjectNames(script) {
  const counts = new Map();
  for (const object of script.objects) counts.set(object.name, (counts.get(object.name) ?? 0) + 1);
  const suffixes = new Map();
  const names = new Map();
  for (const object of script.objects) {
    if (counts.get(object.name) > 1) {
      const suffix = suffixes.get(object.name) ?? 0;
      suffixes.set(object.name, suffix + 1);
      names.set(object, `${object.name}_${String.fromCharCode(97 + (suffix % 26))}${suffix >= 26 ? Math.floor(suffix / 26) : ''}`);
    } else {
      names.set(object, object.name);
    }
  }
  return names;
}

export class DecompileLookups {
  /**
   * @param {Object} init
   * @param {import('../lookups.js').GameLookups} init.gameLookups
   * @param {import('../compiled-script.js').CompiledScript} init.script
   * @param {import('./config.js').DecompilerConfig|null} init.config
   * @param {(scriptNumber: number) => (import('../sco.js').SCOFile|null)} init.getSCO existing object files
   * @param {string[]} init.warnings
   */
  constructor({ gameLookups, script, config, getSCO, warnings }) {
    this.gameLookups = gameLookups;
    this.script = script;
    this.scriptLookups = gameLookups.forScript(script);
    this.version = script.version;
    this.scriptNumber = script.scriptNumber;
    this.config = config;
    this.getSCO = getSCO;
    this.warnings = warnings;
    this.facts = getGameFacts(gameLookups);
    this.objectNames = fixDuplicateObjectNames(script);
    for (const object of script.objects) {
      if (object.isInstance) continue;
      const scoName = this.scoClassName(script.scriptNumber, object.species);
      if (scoName && ![...this.objectNames.values()].includes(scoName)) this.objectNames.set(object, scoName);
    }

    /** The object whose properties the code being decompiled can access (null in a plain procedure). */
    this.propertyContext = null;
    this.requestedProperty = false;
    /** State of the function being decompiled: { params: string[], tempUsage: Map, rests: [] }. */
    this.func = null;
    this.hints = { returnsValue: false };

    /** @type {Map<number, boolean>} script variable index -> used with an index */
    this.localVarUsage = new Map();
    /** @type {Map<number, Object|null>} local procedure offset -> the one object whose code calls it */
    this.localProcToProperties = new Map();
    this.usings = new Set();
    /** Names of the asm labels used so far in this script. */
    this.asmLabels = new Set();
    this._text = undefined;
  }

  // ---- names ------------------------------------------------------------------------------------------

  selectorName(index) { return this.gameLookups.selectorName(index); }
  /** The selector's name, '' when the selector table has no such selector. */
  realSelectorName(index) { return this.gameLookups.selectors.names[index] ?? ''; }
  isSelectorName(name) { return this.gameLookups.findSelector(name) >= 0; }
  kernelName(index) { return this.gameLookups.kernelName(index); }
  /** Class name by species (the game's classes, then those private to this script); '' when unknown. */
  className(species) {
    const scriptNumber = this.gameLookups.getSpeciesScriptNumber(species);
    if (scriptNumber !== this.scriptNumber) {
      const c = this.gameLookups.getClass(species);
      if (c) return this.scoClassName(scriptNumber, species) || c.object.name;
    }
    const own = findClassBySpecies(this.script, species);
    return own ? this.objectName(own) : '';
  }

  /**
   * The name the script's existing object file gives a class. A project may call a class differently in source
   * than its name string says (the SCI1.1 template game's Obj is "Object" in source); code that refers to the
   * class has to use the source name.
   */
  scoClassName(scriptNumber, species) {
    const sco = this.getSCO(scriptNumber);
    return (sco && getSCOClassBySpecies(sco, species)?.name) || '';
  }

  objectName(object) { return this.objectNames.get(object) ?? object.name; }

  getSpeciesProperties(species) { return this.scriptLookups.getSpeciesProperties(species); }
  getSpeciesScriptNumber(species) { return this.gameLookups.getSpeciesScriptNumber(species); }

  publicExportName(scriptNumber, index) {
    const sco = this.getSCO(scriptNumber);
    return (sco && getSCOExportName(sco, index)) || getPublicProcedureName(scriptNumber, index);
  }

  doesExportExist(scriptNumber, index) { return this.facts.exports.has(scriptNumber * 0x10000 + index); }

  /** A call to an export that doesn't exist is written __procN_M (the compiler then emits the raw call). */
  possiblyMissingPublicProcedureName(scriptNumber, index) {
    return (this.doesExportExist(scriptNumber, index) ? '' : '__') + getPublicProcedureName(scriptNumber, index);
  }

  localProcedureName(offset) { return getLocalProcedureName(offset); }

  /**
   * Name of a variable as the code refers to it before any renaming. (Unlike in SCICompanion a global is
   * globalN here even when script 0's object file has a name for it: names.js applies those names, taking care
   * of an object file that calls global 35 "global39".)
   */
  variableName(scope, index) {
    switch (scope) {
      case VarScope.Global: return `global${index}`;
      case VarScope.Local: return this.scriptNumber === 0 ? `global${index}` : `local${index}`;
      case VarScope.Temp: return `temp${index}`;
      default: return this.parameterName(index);
    }
  }

  parameterName(index) {
    if (index === 0) return 'paramTotal'; // parameter 0 is the number of parameters
    return this.func?.params[index - 1] ?? `param${index}`;
  }

  /** Name of the property at `propertyOffset` (index * 2) of the current object. */
  propertyName(propertyOffset) {
    if (!this.propertyContext) return 'PROPERTY-ACCESS-IN-NON-METHOD';
    this.requestedProperty = true;
    return this.scriptLookups.propertyName(this.propertyContext, propertyOffset);
  }

  hasPropertyContext() { return !!this.propertyContext; }

  /** What a lofsa / lofss operand or a pointer property refers to: {type, name} or null. */
  lookupScriptThing(offset) {
    const hit = lookupOffset(this.script, offset);
    if (!hit) return null;
    if (hit.type === 'string') return { type: 'string', name: hit.text };
    if (hit.type === 'said') return { type: 'said', name: this.gameLookups.saidToString(hit.tokens) };
    return { type: 'object', name: this.objectName(hit.object) };
  }

  /** The syntax node for such a reference: a string, a said spec or the name of an object. */
  scriptThingValue(offset) {
    const thing = this.lookupScriptThing(offset);
    if (!thing) {
      this.warnings.push(`Unable to find what offset $${(offset & 0xffff).toString(16).padStart(4, '0')} refers to.`);
      return { type: 'PropertyValue', kind: 'token', value: INVALID_LOOKUP };
    }
    const kind = thing.type === 'string' ? 'string' : thing.type === 'said' ? 'said' : 'token';
    return { type: 'PropertyValue', kind, value: thing.name };
  }

  /** Entry `index` of the text resource with this script's number, '' when there is none. */
  textResource(index) {
    if (this._text === undefined) {
      this._text = null;
      try {
        const bytes = this.gameLookups.game.getData(ResourceType.Text, this.scriptNumber);
        if (bytes) this._text = readText(bytes, this.gameLookups.game.version);
      } catch {
        this._text = null;
      }
    }
    return this._text?.strings[index] ?? '';
  }

  isPropertySelectorOnly(selector) {
    return this.facts.propertySelectors.has(selector) && !this.facts.methodSelectors.has(selector);
  }

  // ---- tracking ---------------------------------------------------------------------------------------

  endowWithProperties(object) {
    this.propertyContext = object;
    this.requestedProperty = false;
  }

  endowWithFunction(func) {
    this.func = func;
    this.hints.returnsValue = false;
  }

  trackVariableUsage(scope, index, isIndexed) {
    let usage = null;
    if (scope === VarScope.Local || (this.scriptNumber === 0 && scope === VarScope.Global)) usage = this.localVarUsage;
    else if (scope === VarScope.Temp) usage = this.func?.tempUsage ?? null;
    if (!usage) return;
    // A variable used both ways is treated as indexed.
    usage.set(index, isIndexed || usage.get(index) === true);
  }

  trackRestStatement(rest, parameterIndex) { this.func?.rests.push({ rest, parameterIndex }); }

  /** A local procedure belongs to an object when only that object's code calls it. */
  trackProcedureCall(offset) {
    if (!this.localProcToProperties.has(offset)) this.localProcToProperties.set(offset, this.propertyContext);
    else if (this.localProcToProperties.get(offset) !== this.propertyContext) this.localProcToProperties.set(offset, null);
  }

  getPossiblePropertiesForProc(offset) { return this.localProcToProperties.get(offset) ?? null; }

  trackUsingScript(scriptNumber) { if (scriptNumber !== this.scriptNumber) this.usings.add(scriptNumber); }

  /** The scripts this one uses, those that actually exist only, ascending. */
  getValidUsings() {
    return [...this.usings].filter((n) => this.facts.scripts.has(n)).sort((a, b) => a - b);
  }

  /** The species whose property list describes `object`. */
  objectSpecies(object) { return getObjectSpecies(object); }
}
