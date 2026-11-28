// Guesses names for variables from how they are used. Port of SCICompanion's
// Compile/AutoDetectVariableNames.cpp.
//
// Compiled scripts don't carry the names of parameters, temporary variables or script variables, so the
// decompiler starts with temp0, param1, local3, global12 ... Names then come from:
//   * the .sco object files (global names from script 0's, script variable names from this script's own);
//   * Decompiler.ini (parameter names of well-known methods, e.g. handleEvent's pEvent);
//   * assignments: (= temp0 gEgo) makes temp0 "theGEgo", (= temp1 (gEgo x?)) makes temp1 "gEgoX",
//     (= temp2 (Event new:)) makes it "newEvent" - repeated until nothing changes, so names propagate.
// A global named while decompiling a script other than script 0 is recorded in script 0's object file (and
// reported), because the scripts that were decompiled earlier still call it globalN.

import { walkStatements } from './ast-builder.js';

const isDigit = (c) => c >= '0' && c <= '9';

function isUndeterminedHelper(name, prefix) {
  return name.length > prefix.length && name.startsWith(prefix) && isDigit(name[prefix.length]);
}

export function isUndeterminedFunctionScope(name) {
  return isUndeterminedHelper(name, 'temp') || isUndeterminedHelper(name, 'param');
}

export function isUndeterminedGlobalScope(name) { return isUndeterminedHelper(name, 'global'); }

export function isUndetermined(name) {
  return typeof name === 'string'
    && (isUndeterminedGlobalScope(name) || isUndeterminedHelper(name, 'local') || isUndeterminedFunctionScope(name));
}

class TwoWayMap {
  constructor() {
    this.originalToRename = new Map();
    this.renameToOriginal = new Map();
  }

  set(original, final) {
    this.originalToRename.set(original, final);
    this.renameToOriginal.set(final, original);
  }

  get(original) { return this.originalToRename.get(original) ?? original; }
}

class RenameContext {
  /**
   * @param {Object} model the script being decompiled: { classes, procedures, locals }
   * @param {import('./config.js').DecompilerConfig|null} config
   * @param {import('../sco.js').SCOFile|null} mainSCO script 0's object file (null when decompiling script 0)
   * @param {import('../sco.js').SCOFile|null} scriptSCO this script's existing object file
   */
  constructor(model, config, mainSCO, scriptSCO) {
    this.dirty = false;
    this.mainSCO = mainSCO;
    this.mainRenames = [];
    this.localMap = new TwoWayMap();
    /** @type {Map<Object, TwoWayMap>} */
    this.functionMaps = new Map();
    /** Every name given to a temp or parameter of any function -> in how many functions. */
    this.functionRenames = new Map();

    const globalVarSCO = mainSCO ?? (scriptSCO && scriptSCO.scriptNumber === 0 ? scriptSCO : null);
    if (globalVarSCO) {
      globalVarSCO.variables.forEach((name, index) => {
        const standard = `global${index}`;
        // Anything else is a name it was given.
        if (name && name !== standard) this.setRenamed(null, standard, name, false);
      });
    }
    if (scriptSCO && scriptSCO !== globalVarSCO) {
      // The freshly decompiled script still has local1, local26 ... The object file has a name per variable
      // index (empty for the further elements of an array). SCICompanion matches the two lists up in order,
      // which goes wrong when the decompiler sees other arrays than the source had; here it goes by index.
      for (const local of model.locals) {
        const name = scriptSCO.variables[local.index ?? -1];
        if (name && name !== local.name) this.setRenamed(null, local.name, name, false);
      }
    }
    if (config) {
      for (const classDef of model.classes) {
        for (const method of classDef.methods) {
          config.getParameterNamesFor(classDef.name, method.name).forEach((name, i) => {
            this.setRenamed(method, `param${i + 1}`, name, false);
          });
        }
      }
    }
    this.mainRenames = [];
    /**
     * Names that object files gave to script variables. They are never renamed, even when they look like a
     * default name (the template game calls global 35 "global39").
     */
    this.frozen = new Set(this.localMap.renameToOriginal.keys());
    this.initialPhase = true;
  }

  /**
   * Called when the names from the object files have been applied to the tree. From here on a name in the tree
   * that looks like a default name is either frozen or really is that variable.
   */
  finishInitialNames() {
    this.localMap.originalToRename.clear();
    this.initialPhase = false;
  }

  functionMap(functionContext) {
    let map = this.functionMaps.get(functionContext);
    if (!map) this.functionMaps.set(functionContext, map = new TwoWayMap());
    return map;
  }

  setRenamed(functionContext, original, suggestion, pushToMain = true, force = false) {
    const functionScope = isUndeterminedFunctionScope(original);
    if (functionScope && !functionContext) return;
    if (!functionScope && !force && this.frozen?.has(original)) return;
    const map = functionScope ? this.functionMap(functionContext) : this.localMap;
    // A temp or parameter is checked against its function's names and the script's; a script variable or global
    // against the names of every function too.
    const alreadyRenamed = map.originalToRename.has(original) || (functionScope && this.localMap.originalToRename.has(original));
    if (alreadyRenamed) return;
    const ownerOf = (name) => {
      if (this.localMap.renameToOriginal.has(name)) return this.localMap.renameToOriginal.get(name);
      if (functionScope) return map.renameToOriginal.get(name);
      return this.functionRenames.has(name) ? null : undefined;
    };
    let suffix = 2;
    let final = suggestion;
    for (;;) {
      const owner = ownerOf(final);
      if (owner === undefined) break;
      // Already suggested for something. Fine if that is the same variable.
      if (owner === original) return;
      final = `${suggestion}_${suffix++}`;
    }
    this.dirty = true;
    map.set(original, final);
    if (functionScope) this.functionRenames.set(final, (this.functionRenames.get(final) ?? 0) + 1);
    if (pushToMain && isUndeterminedGlobalScope(original)) this.pushToMain(original, final);
  }

  getRenamed(functionContext, original) {
    if (isUndeterminedFunctionScope(original)) {
      return functionContext ? (this.functionMaps.get(functionContext)?.get(original) ?? original) : original;
    }
    const renamed = this.localMap.originalToRename.get(original);
    if (renamed !== undefined) return renamed;
    // A variable that keeps its default name must not end up with the name an object file gives to another
    // one (the template game calls global 35 "global39").
    if (this.initialPhase && this.localMap.renameToOriginal.has(original) && isUndetermined(original)) {
      this.setRenamed(null, original, original, false, true);
      return this.localMap.get(original);
    }
    return original;
  }

  pushToMain(original, suggestion) {
    if (!this.mainSCO) return;
    const index = parseInt(original.slice('global'.length), 10);
    if (index < this.mainSCO.variables.length) this.mainSCO.variables[index] = suggestion;
    this.mainRenames.push([original, suggestion]);
  }
}

function appendUpper(value, append) {
  if (!value) return value + append;
  if (!append) return `${value}ERROR_VAR_SUGGESTION`;
  return value + append[0].toUpperCase() + append.slice(1);
}

/**
 * The name a suggestion gives to `original`: globals get a "g" prefix, a plain source name a "the" prefix
 * (theClient), a property read both parts (clientX).
 * @param {{partOne: string, partTwo: string}} suggestion
 * @param {string} original the undetermined name
 * @param {Object|null} classDef the class whose method this is in (resolves "self")
 */
export function resolveSuggestion(suggestion, original, classDef) {
  let base = '';
  const isGlobal = isUndeterminedGlobalScope(original);
  if (isGlobal) base = appendUpper(base, 'g');
  let partOne = suggestion.partOne;
  if (partOne === 'self' && classDef) partOne = classDef.isInstance ? classDef.superClass : classDef.name;
  if (!suggestion.partTwo) {
    if (!isGlobal) base = appendUpper(base, 'the');
    base = appendUpper(base, partOne);
  } else {
    base = appendUpper(base, partOne);
    base = appendUpper(base, suggestion.partTwo);
  }
  // Variables start with a lower case letter and can't have a '-' in them.
  base = base[0].toLowerCase() + base.slice(1);
  return base.replace(/-/g, '_');
}

// What an assignment's value or target suggests as a name for the other side.
function suggestionFrom(node, undetermined) {
  if (!node) return null;
  if (node.type === 'PropertyValue') {
    if (node.kind === 'token' && !undetermined(node.value)) return { partOne: node.value, partTwo: '' };
    return null;
  }
  if (node.type === 'LValue') {
    return undetermined(node.name) ? null : { partOne: node.name, partTwo: '' };
  }
  if (node.type === 'SendCall') {
    // One selector with no parameters: probably a property read.
    if (node.params.length === 1 && node.name && !undetermined(node.name) && node.params[0].args.length === 0) {
      const selector = node.params[0].selector;
      // We'd rather have "newEvent" than "EventNew".
      return selector !== 'new' ? { partOne: node.name, partTwo: selector } : { partOne: selector, partTwo: node.name };
    }
  }
  return null;
}

function forEachFunction(model, fn) {
  for (const proc of model.procedures) fn(proc, null);
  for (const classDef of model.classes) for (const method of classDef.methods) fn(method, classDef);
}

function detectVariableNames(model, context) {
  const undetermined = (name) => isUndetermined(name) && !context.frozen.has(name);
  forEachFunction(model, (func, classDef) => {
    walkStatements(func.body, (node) => {
      if (node.type !== 'Assignment') return;
      // The target is looked at last, so a named target wins over the value.
      const suggestion = suggestionFrom(node.target, undetermined) ?? suggestionFrom(node.value, undetermined);
      if (!suggestion || !suggestion.partOne) return;
      const track = (name) => {
        if (undetermined(name)) context.setRenamed(func, name, resolveSuggestion(suggestion, name, classDef));
      };
      const value = node.value;
      if (value.type === 'PropertyValue' && (value.kind === 'token' || value.kind === 'pointer')) track(value.value);
      track(node.target.name);
    });
  });
}

function applyVariableNames(model, context, isSelectorName) {
  forEachFunction(model, (func) => {
    for (const param of func.params) param.name = context.getRenamed(func, param.name);
    for (const temp of func.temps) temp.name = context.getRenamed(func, temp.name);
    walkStatements(func.body, (node) => {
      switch (node.type) {
        case 'Rest':
          if (node.name) node.name = context.getRenamed(func, node.name);
          break;
        case 'PropertyValue':
          if (node.kind === 'token' || node.kind === 'pointer') node.value = context.getRenamed(func, node.value);
          break;
        case 'LValue':
          node.name = context.getRenamed(func, node.name);
          break;
        case 'SendCall':
          if (node.name) node.name = context.getRenamed(func, node.name);
          break;
        case 'SendParam':
          // Selectors can be variables too.
          if (!isSelectorName(node.selector)) node.selector = context.getRenamed(func, node.selector);
          break;
        default:
          break;
      }
    });
  });
  for (const local of model.locals) local.name = context.getRenamed(null, local.name);
}

/**
 * Names the variables of a freshly decompiled script, in place.
 * @param {Object} model { classes: ClassDefinition[], procedures: ProcedureDefinition[], locals: VariableDecl[] }
 * @param {import('./config.js').DecompilerConfig|null} config
 * @param {import('../sco.js').SCOFile|null} mainSCO script 0's object file; global names found here are written
 *   into it (pass null when decompiling script 0 itself)
 * @param {import('../sco.js').SCOFile|null} scriptSCO the script's existing object file
 * @param {(name: string) => boolean} isSelectorName
 * @param {{detect?: boolean}} [options] `detect: false` only applies the names of the object files and the ini
 * @returns {[string, string][]} the globals named in this pass: [globalN, new name]
 */
export function autoDetectVariableNames(model, config, mainSCO, scriptSCO, isSelectorName, { detect = true } = {}) {
  const context = new RenameContext(model, config, mainSCO, scriptSCO);
  // Each cycle propagates names one more step:
  //      (= temp0 client) (= temp1 (temp0 x?))  ->  (= theClient client) (= temp1 (theClient x?))
  //                                             ->  (= theClient client) (= theClientX (theClient x?))
  // The names from the object files and the ini first, all at once. (SCICompanion applies them in the loop
  // below, where a name that looks like another variable's default name gets renamed a second time.)
  applyVariableNames(model, context, isSelectorName);
  context.finishInitialNames();
  let guard = 0;
  do {
    context.dirty = false;
    if (detect) detectVariableNames(model, context);
    applyVariableNames(model, context, isSelectorName);
  } while (context.dirty && ++guard < 1000);
  return context.mainRenames;
}
