// The script decompiler: compiled script resources -> SCI Script source text.
//
// Port of SCICompanion's decompiler (Compile/DecompileScript.cpp, DecompilerCore.cpp, DecompilerNew.cpp,
// ControlFlowGraph.cpp, DecompilerFallback.cpp, AutoDetectVariableNames.cpp, DecompilerConfig.cpp and the
// way Dialogs/DecompileDialog.cpp drives them). For every function:
//
//   1. instructions.js           decode the byte code;
//   2. control-flow.js           partition it into blocks and structure them into loops, switches, compound
//                                conditions and ifs;
//   3. instruction-consumption.js turn that into a tree in which every instruction has the instructions that
//                                produce the accumulator / stack values it consumes as children;
//   4. ast-builder.js            turn that tree into syntax nodes (syntax/ast.js);
//   5. fallback.js               when 2 - 4 fail: an (asm ...) block instead.
//
// The script as a whole then gets its variables named (names.js), its calls of public procedures resolved
// through the .sco object files, and is written out in Sierra syntax by syntax/convert.js + formatter.js.
//
//   decompileScript(game, scriptNumber, options) -> { text, script, warnings, stats, sco, ... }
//   decompileGame(game, options)                 -> { results, headers, errors, ... }
//
// Neither modifies the game unless decompileGame is given `write: true`.

import { ResourceType } from '../../core/resource-types.js';
import { Opcode, isVariableOpcode } from '../opcodes.js';
import {
  readCompiledScript, getCodePointers, findFunctionExtent, findInternalCalls, isExportAProcedure, isExportAnObject,
  getObjectForExport, getObjectSpecies, getNumberOfDefaultSelectorsFor, getSynonymMap, KQ5CD_BadExport,
} from '../compiled-script.js';
import { GameLookups } from '../lookups.js';
import {
  createSCO, writeSCO, SCOVersion, getSCOExportName,
} from '../sco.js';
import { convertToSciSyntax } from '../syntax/convert.js';
import { formatScript, cleanToken } from '../syntax/formatter.js';
import { sciReservedWords } from '../syntax/operators.js';
import { walk } from '../syntax/visitor.js';
import {
  convertToInstructions, withDummy, determineIfFunctionReturnsValue, figureOutParameterCount, getTempVariableRoom,
  getVariableReference, VarScope,
} from './instructions.js';
import { ControlFlowGraph } from './control-flow.js';
import { ConsumptionContext, ConsumptionError, buildConsumptionTree, dumpConsumptionTree } from './instruction-consumption.js';
import {
  SyntaxBuilder, cleanUpFunctionBody, walkStatements, numberNode, REST_PARAM_NAME,
} from './ast-builder.js';
import { disassembleFallback } from './fallback.js';
import {
  DecompileLookups, getPublicProcedureName, getLocalProcedureName, invalidateGameFacts,
} from './lookups.js';
import { autoDetectVariableNames, isUndeterminedGlobalScope } from './names.js';
import { massageProcedureCalls } from './special-cases.js';
import { createDecompilerConfig, DecompilerConfig, parseDecompilerIni } from './config.js';
import { DEFAULT_DECOMPILER_INI, DEFAULT_GAME_SH } from './config-data.js';
import { verifyFunctionBody } from './verify.js';

export {
  DecompilerConfig, createDecompilerConfig, parseDecompilerIni, DEFAULT_DECOMPILER_INI, DEFAULT_GAME_SH,
};
export {
  verifyFunctionBody, collectInstructionFacts, collectSyntaxFacts, compareFacts,
} from './verify.js';

const hex4 = (n) => (n & 0xffff).toString(16).padStart(4, '0');
const RESERVED_WORDS = new Set(sciReservedWords);
// The operators whose nested uses the Sierra syntax writer regroups (and / or too, but there it changes nothing).
const REGROUPED_OPERATORS = new Set(['+', '*', '&', '|', '^']);

/**
 * Works out which script variables are arrays from how they were used: a variable accessed with an index
 * absorbs the unused variables after it.
 * @param {Map<number, boolean>} usage variable index -> used with an index
 * @param {number} variableCount
 * @returns {{index: number, arraySize: number}[]}
 */
export function calculateVariableRanges(usage, variableCount) {
  const keys = [...usage.keys()].sort((a, b) => a - b);
  let k = 0;
  const ranges = [];
  let current = { index: 0, arraySize: 0 };
  let inProcess = false;
  let isIndexed = false;
  for (let i = 0; i < variableCount; i++) {
    while (k < keys.length && keys[k] < i) k++;
    if (k < keys.length && keys[k] === i) {
      // A new variable starts here.
      if (inProcess) {
        current.arraySize = i - current.index;
        ranges.push(current);
      }
      current = { index: i, arraySize: 0 };
      isIndexed = usage.get(i) === true;
      inProcess = true;
      k++;
    } else if (inProcess) {
      // Never used directly: part of the current variable if that is an array, otherwise the start of an
      // (unused) array - separate declarations for unused variables are just noise.
      if (!isIndexed) {
        current.arraySize = 1;
        ranges.push(current);
        current = { index: i, arraySize: 0 };
        isIndexed = true;
      }
    } else {
      current = { index: i, arraySize: 0 };
      isIndexed = true;
      inProcess = true;
    }
  }
  if (inProcess) {
    current.arraySize = variableCount - current.index;
    ranges.push(current);
  }
  return ranges;
}

function variableDecl(name, size, initializers = []) {
  return {
    type: 'VariableDecl', name, size, unspecifiedSize: size === 1, initializers,
  };
}

function trackExternalScriptUsage(code, lookups) {
  for (let cur = code.length - 1; cur > 0; cur--) {
    const inst = code[cur];
    switch (inst.opcode) {
      case Opcode.CALLB:
        lookups.trackUsingScript(0);
        break;
      case Opcode.CALLE:
        lookups.trackUsingScript(inst.operands[0]);
        break;
      case Opcode.CLASS: {
        const scriptNumber = lookups.getSpeciesScriptNumber(inst.operands[0]);
        if (scriptNumber >= 0) lookups.trackUsingScript(scriptNumber);
        break;
      }
      default:
        if ((inst.opcode === Opcode.LEA || isVariableOpcode(inst.opcode)) && getVariableReference(inst).scope === VarScope.Global) {
          lookups.trackUsingScript(0);
        }
        break;
    }
  }
}

/**
 * Decompiles the code of one function into `func` (a MethodDefinition or ProcedureDefinition node).
 * Port of DecompileRaw.
 */
function decompileRaw(state, func, ownerName, begin, estimatedEnd) {
  const {
    lookups, script, options, warnings, stats, config,
  } = state;
  const bytes = script.bytes;
  const fnState = { params: [], tempUsage: new Map(), rests: [] };
  lookups.endowWithFunction(fnState);
  const trackingName = ownerName ? `${ownerName}::${func.name}` : func.name;

  // First with the whole resource as the limit: the tighter bound may have been worked out from bogus exports
  // (e.g. SQ5 script 243).
  let converted = convertToInstructions(bytes, script.version, begin, bytes.length, true, null);
  if (!converted) converted = convertToInstructions(bytes, script.version, begin, estimatedEnd, false, warnings);

  let success = false;
  let code = null;
  if (converted) {
    code = withDummy(converted.code);
    lookups.hints.returnsValue = determineIfFunctionReturnsValue(code, (selector) => lookups.isPropertySelectorOnly(selector));
    const paramCount = figureOutParameterCount(script.version, code);
    for (let i = 1; i <= paramCount; i++) fnState.params.push(`param${i}`);
    func.params = fnState.params.map((name) => ({ type: 'FunctionParameter', name }));
    trackExternalScriptUsage(code, lookups);

    if (!options.asm) {
      try {
        const messages = [];
        const cfg = new ControlFlowGraph(code, { contextName: trackingName, allowContinues: true, messages });
        const structured = cfg.generate();
        for (const message of messages) warnings.push(message);
        if (options.debugControlFlow) state.debug.push(`${trackingName} control flow:\n${cfg.dump()}`);
        if (structured) {
          const ctx = new ConsumptionContext(code, lookups.hints, warnings);
          const tree = buildConsumptionTree(cfg.main, ctx);
          if (options.debugInstructionConsumption) state.debug.push(`${trackingName} consumption:\n${dumpConsumptionTree(ctx, tree).join('\n')}`);
          const builder = new SyntaxBuilder(ctx, lookups);
          const body = builder.buildBody(tree);
          const problem = options.verify === false ? null : verifyFunctionBody(code, builder.emitted, ctx.accounted);
          if (problem) {
            warnings.push(`${trackingName}: ${problem}`);
          } else {
            func.body = body;
            success = true;
          }
        } else {
          warnings.push(`${trackingName}: Analyzing control flow: ${cfg.describeError()}`);
        }
      } catch (e) {
        if (e instanceof ConsumptionError) {
          const at = e.node && e.node.hasPos ? ` at ${hex4(code[e.node.pos].offset)}` : '';
          warnings.push(`${trackingName}: Instruction consumption: ${e.message}${at}`);
        } else {
          warnings.push(`${trackingName}: ${e && e.message ? e.message : String(e)}`);
        }
      }
    }
  } else {
    warnings.push(`${trackingName}: Can't determine the bounds of the code at $${hex4(begin)}.`);
    func.params = [];
    func.body = [{ type: 'PropertyValue', kind: 'token', value: 'CorruptFunction_CantDetermineCodeBounds' }];
  }

  if (!success && converted) {
    // Disassemble the function instead.
    fnState.rests = [];
    if (!options.asm) warnings.push(`Falling back to disassembly for ${trackingName}`);
    func.body = [disassembleFallback(code, lookups)];
    func.isAsm = true;
  }
  if (converted) {
    stats.functions++;
    const byteCount = converted.end - begin;
    if (success) { stats.decompiled++; stats.decompiledBytes += byteCount; } else { stats.fallback++; stats.fallbackBytes += byteCount; }
  }

  // (For tests and tools: the function as decoded and as built, before anything is renamed or prettified.)
  options.onFunction?.({
    name: func.name, owner: ownerName, offset: begin, code, body: func.body, structured: success, lookups,
  });

  cleanUpFunctionBody(func.body, config);

  // Temp variables. (Initial values stay as assignments in the code.)
  func.temps = [];
  const room = code ? getTempVariableRoom(code) : 0;
  if (room) {
    for (const range of calculateVariableRanges(fnState.tempUsage, room)) {
      func.temps.push(variableDecl(`temp${range.index}`, range.arraySize));
    }
  }

  // &rest: takes the name of the parameter it starts at, or adds a parameter called "params".
  for (const { rest, parameterIndex } of fnState.rests) {
    const index = parameterIndex - 1;
    if (index >= 0 && index < func.params.length) {
      rest.name = func.params[index].name;
    } else {
      rest.name = REST_PARAM_NAME;
      if (index === func.params.length) func.params.push({ type: 'FunctionParameter', name: REST_PARAM_NAME });
    }
  }
  lookups.endowWithFunction(null);

  // A plain return at the end is implied.
  const last = func.body[func.body.length - 1];
  if (last && last.type === 'Return' && !last.value) func.body.pop();
}

function makeFunction(type, name) {
  const node = {
    type, name, params: [], temps: [], body: [],
  };
  if (type === 'ProcedureDefinition') { node.public = false; node.class = ''; }
  return node;
}

/** Port of DecompileObject: one class / instance with its properties and methods. */
function decompileObject(state, object, codePointers) {
  const { lookups, script, config } = state;
  lookups.endowWithProperties(object);
  const superScript = lookups.getSpeciesScriptNumber(object.superClass);
  if (superScript >= 0) lookups.trackUsingScript(superScript);

  const classDef = {
    type: 'ClassDefinition',
    name: lookups.objectName(object),
    superClass: lookups.className(object.superClass),
    isInstance: object.isInstance,
    public: object.isPublic,
    properties: [],
    procedures: [],
    methods: [],
    methodForwards: [],
  };
  if (classDef.name !== object.name && object.hasName) {
    // The name was made unique (or the source calls the class differently); the object keeps its real name
    // through an explicit name property.
    classDef.properties.push({ type: 'ClassProperty', name: 'name', value: { type: 'PropertyValue', kind: 'string', value: object.name } });
  }

  let species = lookups.getSpeciesProperties(getObjectSpecies(object));
  if (!species && !object.isInstance) species = { selectors: object.propertySelectors, values: object.propertyValues };
  if (species) {
    const count = Math.min(species.selectors.length, object.propertyValues.length);
    const first = getNumberOfDefaultSelectorsFor(script.version, species.selectors, lookups.gameLookups.nameSelector);
    for (let i = first; i < count; i++) {
      const propValue = object.propertyValues[i];
      // An instance only lists the values that differ from its class.
      if (object.isInstance && propValue.value === species.values[i]?.value) continue;
      const name = lookups.selectorName(species.selectors[i]);
      let value = null;
      if (propValue.isObjectOrString) {
        const thing = lookups.lookupScriptThing(propValue.value);
        if (thing) value = { type: 'PropertyValue', kind: thing.type === 'object' ? 'token' : thing.type, value: thing.name };
      }
      if (!value) {
        value = { type: 'PropertyValue', kind: 'number', value: propValue.value & 0xffff };
        if (config?.isBitfieldProperty(name)) value.hex = true;
        else if (value.value >= 32768) value.negative = true; // a good bet that it's negative
      }
      classDef.properties.push({ type: 'ClassProperty', name, value });
    }
  } else {
    state.warnings.push(`Can't get the properties of ${classDef.name}: its class (species ${getObjectSpecies(object)}) was not found.`);
  }

  object.methodSelectors.forEach((selector, i) => {
    const offset = object.methodOffsets[i];
    const extent = findFunctionExtent(script, offset, codePointers);
    if (!extent) {
      state.warnings.push(`${classDef.name}::${lookups.selectorName(selector)}: Invalid function offset: ${hex4(offset)}`);
      return;
    }
    const method = makeFunction('MethodDefinition', lookups.selectorName(selector));
    decompileRaw(state, method, classDef.name, extent.begin, extent.end);
    classDef.methods.push(method);
  });

  lookups.endowWithProperties(null);
  return classDef;
}

/** Port of DecompileFunction: a public or local procedure. */
function decompileProcedure(state, proc, offset, codePointers) {
  const { lookups, script } = state;
  const owner = lookups.getPossiblePropertiesForProc(offset);
  lookups.endowWithProperties(owner);
  const extent = offset < script.bytes.length ? findFunctionExtent(script, offset, codePointers) : null;
  if (extent) {
    decompileRaw(state, proc, '', extent.begin, extent.end);
    // A procedure that only one object calls, and that uses properties, is "of" that object.
    if (lookups.requestedProperty && owner) proc.class = lookups.objectName(owner);
  } else {
    state.warnings.push(`Invalid function offset: ${hex4(offset)}`);
  }
  lookups.endowWithProperties(null);
}

/** Port of AddLocalVariablesToScript. */
function buildLocalVariables(state) {
  const { lookups, script } = state;
  const values = script.localVars;
  let ranges;
  if (script.scriptNumber === 0) {
    // All scripts use the globals, so their usage here says nothing: no arrays.
    ranges = values.map((v, i) => ({ index: i, arraySize: 1 }));
  } else {
    ranges = calculateVariableRanges(lookups.localVarUsage, values.length);
  }
  const locals = [];
  for (const range of ranges) {
    const start = range.index;
    const end = range.index + range.arraySize;
    // Initializers are needed up to the last non-zero value (variables are zero by default).
    let firstAllZeroesFromHere = start;
    for (let i = end - 1; i >= start; i--) {
      if (values[i].value !== 0) { firstAllZeroesFromHere = i + 1; break; }
    }
    const initializers = [];
    for (let i = start; i < firstAllZeroesFromHere; i++) {
      let value = null;
      if (values[i].isObjectOrString) {
        const thing = lookups.lookupScriptThing(values[i].value);
        if (thing) value = { type: 'PropertyValue', kind: thing.type === 'object' ? 'token' : thing.type, value: thing.name };
      }
      initializers.push(value ?? numberNode(values[i].value));
    }
    const decl = variableDecl(script.scriptNumber === 0 ? `global${range.index}` : `local${range.index}`, range.arraySize, initializers);
    decl.index = range.index; // (for names.js; removed again before the tree is handed out)
    locals.push(decl);
  }
  return locals;
}

// "proc255_3", or "localproc_0b2a" where that is really an exported procedure: the script and export index.
function undeterminedPublicProc(script, name) {
  let m = /^proc(\d+)_(\d+)/.exec(name);
  if (m) return { scriptNumber: parseInt(m[1], 10) & 0xffff, index: parseInt(m[2], 10) & 0xffff };
  m = /^localproc_([0-9a-fA-F]+)$/.exec(name);
  if (m) {
    const offset = parseInt(m[1], 16);
    if (isExportAProcedure(script, offset)) {
      const index = script.exports.indexOf(offset);
      if (index >= 0) return { scriptNumber: script.scriptNumber, index };
    }
  }
  return null;
}

/** Port of ResolvePublicProcedureCalls: gives calls of public procedures the names in the .sco files. */
function resolvePublicProcedureCalls(state, model) {
  const { script, getSCO } = state;
  const resolve = (name) => {
    const target = undeterminedPublicProc(script, name);
    if (!target) return name;
    const sco = getSCO(target.scriptNumber);
    if (sco) return getSCOExportName(sco, target.index) || name;
    // No object file yet (first decompile): a local call of what we now know to be an exported procedure
    // gets the public name. (SCICompanion doesn't do this for asm statements, which then call a procedure
    // that isn't defined.)
    return getPublicProcedureName(target.scriptNumber, target.index);
  };
  forEachFunction(model, (func) => {
    walkStatements(func.body, (node) => {
      if (node.type === 'ProcedureCall') {
        node.name = resolve(node.name);
      } else if (node.type === 'Asm' && (node.name === 'call' || node.name === 'callb' || node.name === 'calle')) {
        const arg = node.args[0];
        if (arg && arg.kind === 'token') arg.value = resolve(arg.value);
      }
    });
  });
}

function forEachFunction(model, fn) {
  for (const proc of model.procedures) fn(proc, null);
  for (const classDef of model.classes) for (const method of classDef.methods) fn(method, classDef);
}

/** Port of SCOFromScriptAndCompiledScript: the object file other scripts link against. */
function buildSCO(state, model) {
  const { script, lookups } = state;
  const sco = createSCO(script.scriptNumber, script.version.SeparateHeapResources ? SCOVersion.SeparateHeap : SCOVersion.SCI0);
  for (const local of model.locals) {
    sco.variables.push(cleanToken(local.name));
    for (let i = 1; i < local.size; i++) sco.variables.push(''); // unnamed variables take the place of arrays
  }
  for (const object of script.objects) {
    if (object.isInstance) continue;
    sco.classes.push({
      name: cleanToken(lookups.objectName(object)),
      isPublic: object.isPublic,
      species: object.species,
      superClass: object.superClass,
      methods: [...object.methodSelectors],
      properties: object.propertySelectors.map((selector, i) => ({ selector, value: object.propertyValues[i]?.value ?? 0 })),
    });
  }
  // Public procedures and instances, in the order of the export table.
  const publicObjects = script.objects.filter((o) => o.isPublic).map((o) => cleanToken(lookups.objectName(o)));
  const publicProcs = model.procedures.filter((p) => p.public).map((p) => cleanToken(p.name));
  let objectIndex = 0;
  let procIndex = 0;
  script.exports.forEach((offset, exportIndex) => {
    if (isExportAnObject(script, offset)) {
      // (The same instance may appear several times in the export table; it is written once.)
      if (objectIndex < publicObjects.length) sco.exports.push({ name: publicObjects[objectIndex++], index: exportIndex });
    } else if (isExportAProcedure(script, offset)) {
      sco.exports.push({ name: publicProcs[procIndex++] ?? getPublicProcedureName(script.scriptNumber, exportIndex), index: exportIndex });
    }
  });
  return sco;
}

// "acquire | get | obtain" -> "get" (a well-known word if there is one, otherwise the first).
function findPreferredWord(words) {
  const preferred = new Set(['look', 'get', 'talk', 'climb', 'man']);
  const list = words.split(' | ');
  return list.find((w) => preferred.has(w)) ?? list[0];
}

const defaultConfigs = new WeakMap();
const assignedNames = new WeakMap();

function defaultConfigFor(game, gameLookups) {
  let config = defaultConfigs.get(gameLookups);
  const iniText = game.readTextFile('src/Decompiler.ini');
  if (!config || config.iniText !== iniText) {
    config = createDecompilerConfig(game, {
      version: gameLookups.version, iniText, selectorName: (index) => gameLookups.selectors.names[index] ?? '',
    });
    config.iniText = iniText;
    defaultConfigs.set(gameLookups, config);
  }
  return config;
}

/** The name scripts are referred to by: from game.ini's [Script] section, else "n000". */
function scriptNameFor(game, scriptNames, scriptNumber) {
  return scriptNames?.get(scriptNumber)
    ?? game.getResourceName(ResourceType.Script, scriptNumber)
    ?? `n${String(scriptNumber).padStart(3, '0')}`;
}

/**
 * @typedef {Object} DecompileOptions
 * @property {import('../lookups.js').GameLookups} [lookups] game lookups to reuse (they cache every script read)
 * @property {DecompilerConfig} [config] default: the game's src/Decompiler.ini, else the built-in one
 * @property {boolean} [asm] disassemble every function ("Disassembly only")
 * @property {boolean} [verify=true] check each structurally decompiled function against its instructions
 *   (see verify.js) and fall back to asm when they don't match
 * @property {boolean} [keepOperatorNesting] write (+ (+ a b) c) as it is instead of as (+ a b c), which is
 *   evaluated as (+ a (+ b c)): same result, but recompiling then gives the original order of instructions
 * @property {boolean} [substituteTextTuples] (Print 100 4) -> (Print "the text") instead of adding a comment
 * @property {boolean} [autoDetectVariableNames=true] guess variable names (names.js); the names in existing
 *   .sco files are applied either way
 * @property {boolean} [debugControlFlow] collect a dump of each function's control flow tree in `debug`
 * @property {boolean} [debugInstructionConsumption] likewise for the consumption trees
 * @property {Map<number, import('../sco.js').SCOFile|null>} [scos] object files that take precedence over the
 *   game's src/*.sco files. When given, the new object file of the script (and script 0's, when globals were
 *   named) is stored in it.
 * @property {Map<number, string>} [scriptNames] script number -> name, for (use ...) lines. Default: the names
 *   in game.ini, or - when it has none - the names assignScriptNames() works out
 * @property {import('../syntax/formatter.js').FormatOptions} [format] passed to formatScript
 * @property {(info: {name: string, owner: string, offset: number, code: Object[]|null, body: Object[],
 *   structured: boolean, lookups: Object}) => void} [onFunction] called for every function once its body is
 *   built, before variables are renamed and numbers are turned into defines: `code` are its instructions (see
 *   instructions.js), `body` its statements, `structured` is false for an asm fallback. For tests and tools.
 */

/**
 * @typedef {Object} DecompileResult
 * @property {string} text the source, in Sierra syntax ('' when the script can't be read)
 * @property {Object|null} script its syntax tree (syntax/ast.js Script)
 * @property {string[]} warnings
 * @property {{functions: number, decompiled: number, fallback: number, decompiledBytes: number,
 *   fallbackBytes: number}} stats `fallback`: functions that were disassembled instead
 * @property {import('../sco.js').SCOFile|null} sco the object file for the decompiled script
 * @property {import('../sco.js').SCOFile|null} mainSco script 0's object file with the newly named globals, when
 *   `globalRenames` is not empty
 * @property {[string, string][]} globalRenames globals that were given a name: [globalN, name]. Scripts
 *   decompiled before still use the old name.
 * @property {number[]} unnamedGlobals indices of the globals the script refers to as globalN
 * @property {string} name the script's name
 * @property {string[]} debug
 */

/**
 * Decompiles one script.
 * @param {import('../../core/game.js').Game} game
 * @param {number} scriptNumber
 * @param {DecompileOptions} [options]
 * @returns {DecompileResult} never throws for a script that can't be made sense of: see `warnings`
 */
export function decompileScript(game, scriptNumber, options = {}) {
  const gameLookups = options.lookups ?? new GameLookups(game);
  const warnings = [];
  const stats = {
    functions: 0, decompiled: 0, fallback: 0, decompiledBytes: 0, fallbackBytes: 0,
  };
  // Without names in game.ini, scripts are referred to by the names they would be given (assignScriptNames).
  let scriptNames = options.scriptNames ?? null;
  if (!scriptNames && !hasScriptNames(game)) {
    scriptNames = assignedNames.get(gameLookups);
    if (!scriptNames) assignedNames.set(gameLookups, scriptNames = assignScriptNames(game, gameLookups));
  }
  const name = scriptNameFor(game, scriptNames, scriptNumber);
  const empty = (message) => ({
    text: '', script: null, warnings: [message], stats, sco: null, mainSco: null, globalRenames: [], unnamedGlobals: [], name, debug: [],
  });

  let script = null;
  try {
    const bytes = game.getData(ResourceType.Script, scriptNumber);
    if (!bytes) return empty(`Script ${scriptNumber} does not exist.`);
    const heap = gameLookups.version.SeparateHeapResources ? game.getData(ResourceType.Heap, scriptNumber) : null;
    script = readCompiledScript(bytes, heap ?? null, gameLookups.version, scriptNumber, { removeBadExports: true });
  } catch (e) {
    return empty(`Script ${scriptNumber} can't be read: ${e.message}`);
  }
  for (const w of script.warnings) warnings.push(w);

  const config = options.config ?? defaultConfigFor(game, gameLookups);
  if (config.error) warnings.push(`Decompiler.ini: ${config.error}`);
  const overlay = options.scos ?? null;
  const getSCO = (n) => (overlay && overlay.has(n) ? overlay.get(n) : gameLookups.getSCO(n));
  const lookups = new DecompileLookups({
    gameLookups, script, config, getSCO, warnings,
  });
  const state = {
    game, script, lookups, config, options, warnings, stats, getSCO, debug: [],
  };

  const model = { classes: [], procedures: [], locals: [] };
  const codePointers = getCodePointers(script);
  try {
    for (const object of script.objects) model.classes.push(decompileObject(state, object, codePointers));

    // The exported procedures. (The export table also holds objects, and junk.)
    const exportSlotToName = new Map();
    script.exports.forEach((exportPointer, i) => {
      if (isExportAProcedure(script, exportPointer)) {
        const proc = makeFunction('ProcedureDefinition', lookups.publicExportName(scriptNumber, i));
        proc.public = true;
        exportSlotToName.set(i, proc.name);
        decompileProcedure(state, proc, exportPointer, codePointers);
        model.procedures.push(proc);
      } else if (exportPointer !== 0 && exportPointer !== KQ5CD_BadExport) {
        const object = getObjectForExport(script, exportPointer);
        if (object) exportSlotToName.set(i, lookups.objectName(object));
      }
    });

    // The local procedures: the targets of call instructions that aren't exports.
    const exported = new Set(script.exports);
    for (const offset of findInternalCalls(script)) {
      if (exported.has(offset)) continue;
      const proc = makeFunction('ProcedureDefinition', getLocalProcedureName(offset));
      decompileProcedure(state, proc, offset, codePointers);
      model.procedures.push(proc);
    }

    model.locals = buildLocalVariables(state);

    // Names: from this script's existing object file and script 0's, then from usage.
    const existingMain = scriptNumber !== 0 ? getSCO(0) : null;
    const mainSCO = existingMain ? structuredClone(existingMain) : null;
    const oldScriptSCO = getSCO(scriptNumber);
    const globalRenames = autoDetectVariableNames(model, config, mainSCO, oldScriptSCO, (n) => lookups.isSelectorName(n),
      { detect: options.autoDetectVariableNames !== false });

    resolvePublicProcedureCalls(state, model);
    forEachFunction(model, (func) => massageProcedureCalls(func.body, lookups, !!options.substituteTextTuples));
    if (config) {
      forEachFunction(model, (func) => walkStatements(func.body, (node) => {
        if (node.type === 'Switch') config.resolveSwitchStatementValues(node);
        else if (node.type === 'BinaryOp') config.resolveBinaryOpValues(node);
      }));
    }

    // The globals this script still knows as globalN (so a later naming of one can be noticed).
    const unnamed = new Set();
    const noteGlobal = (text) => { if (typeof text === 'string' && isUndeterminedGlobalScope(text) && /^global\d+$/.test(text)) unnamed.add(parseInt(text.slice(6), 10)); };
    forEachFunction(model, (func) => walkStatements(func.body, (node) => {
      if (node.type === 'PropertyValue' && (node.kind === 'token' || node.kind === 'pointer')) noteGlobal(node.value);
      else if (node.type === 'LValue' || node.type === 'SendCall') noteGlobal(node.name);
    }));
    if (scriptNumber === 0) for (const local of model.locals) noteGlobal(local.name);

    // Decompiling always produces an object file, so that other scripts can refer to this one by name.
    const sco = buildSCO(state, model);

    const items = [
      { type: 'ScriptNumber', value: { type: 'PropertyValue', kind: 'number', value: scriptNumber } },
      { type: 'Include', file: 'sci.sh' },
    ];
    for (const used of lookups.getValidUsings()) items.push({ type: 'Use', name: scriptNameFor(game, scriptNames, used) });
    if (exportSlotToName.size) {
      items.push({
        type: 'Exports',
        entries: [...exportSlotToName].sort((a, b) => a[0] - b[0]).map(([slot, exportName]) => ({ type: 'ExportEntry', name: exportName, slot })),
      });
    }
    if (script.synonyms.length) {
      const entries = [];
      for (const [mainWord, synonyms] of getSynonymMap(script)) {
        entries.push({
          type: 'Synonym',
          mainWord: findPreferredWord(gameLookups.wordGroupName(mainWord)),
          synonyms: synonyms.map((group) => findPreferredWord(gameLookups.wordGroupName(group))),
        });
      }
      items.push({ type: 'Synonyms', entries });
    }
    for (const local of model.locals) delete local.index;
    if (model.locals.length) items.push({ type: 'Locals', variables: model.locals });
    for (const proc of model.procedures) { delete proc.isAsm; items.push(proc); }
    for (const classDef of model.classes) {
      for (const method of classDef.methods) delete method.isAsm;
      items.push(classDef);
    }
    // (convertToSciSyntax renames names that are reserved words in SCI Script - a selector called "cond" is
    // written "case" - but leaves #selector literals alone.)
    forEachFunction(model, (func) => walkStatements(func.body, (node) => {
      if (node.type === 'PropertyValue' && node.kind === 'selector' && RESERVED_WORDS.has(node.value)) {
        node.value = node.value === 'cond' ? 'case' : `${node.value}_`;
      }
    }));
    // convertToSciSyntax writes (+ (+ a b) c) as (+ a b c), which is read back - and compiled - as (+ a (+ b c)).
    // The result is the same, the order of the instructions is not. With keepOperatorNesting such nodes are
    // marked so that they are left as they are.
    const KEEP = '\u0000keep';
    if (options.keepOperatorNesting) {
      forEachFunction(model, (func) => walkStatements(func.body, (node) => {
        if (node.type === 'BinaryOp' && REGROUPED_OPERATORS.has(node.operator) && node.left.type === 'BinaryOp'
          && (node.left.operator === node.operator || node.left.operator === node.operator + KEEP)) {
          node.operator += KEEP;
        }
      }));
    }
    const core = {
      type: 'Script', language: 'sci', isHeader: false, items, comments: [],
    };
    const converted = convertToSciSyntax(core);
    if (options.keepOperatorNesting) {
      walk(converted.script, (node) => {
        if (node.type === 'BinaryOp' && node.operator.endsWith(KEEP)) node.operator = node.operator.slice(0, -KEEP.length);
      });
    }
    for (const w of converted.warnings) warnings.push(w);
    // (formatScript writes the language marker; as a comment without a position it would end up last.)
    converted.script.comments = [];
    const text = formatScript(converted.script, options.format ?? {});

    if (overlay) {
      overlay.set(scriptNumber, sco);
      if (globalRenames.length && mainSCO) overlay.set(0, mainSCO);
    }
    return {
      text,
      script: converted.script,
      warnings,
      stats,
      sco,
      mainSco: globalRenames.length ? mainSCO : null,
      globalRenames,
      unnamedGlobals: [...unnamed].sort((a, b) => a - b),
      name,
      debug: state.debug,
    };
  } catch (e) {
    warnings.push(`Script ${scriptNumber} could not be decompiled: ${e && e.message ? e.message : String(e)}`);
    return {
      text: '', script: null, warnings, stats, sco: null, mainSco: null, globalRenames: [], unnamedGlobals: [], name, debug: state.debug,
    };
  }
}

/**
 * Names for a game's scripts, worked out from their contents the way SCICompanion's "Reset filenames" does:
 * "Main" for script 0, otherwise the first class in the script (a class called Game if there is one), else the
 * first public instance. Scripts with neither get no name. Nothing is written to the game.
 * @param {import('../../core/game.js').Game} game
 * @param {import('../lookups.js').GameLookups} [gameLookups]
 * @returns {Map<number, string>} script number -> name (unique, ignoring case)
 */
export function assignScriptNames(game, gameLookups = new GameLookups(game)) {
  const importantClasses = new Set(['Game']); // (needed for e.g. KQ6, script 994)
  const usedNames = new Set();
  const names = new Map();
  for (const script of gameLookups.getAllScripts()) {
    let suggested = '';
    if (script.scriptNumber === 0) {
      suggested = 'Main';
    } else {
      let firstPublicInstance = '';
      let firstClass = '';
      for (const object of script.objects) {
        if (!object.isInstance && (!firstClass || importantClasses.has(object.name))) firstClass = object.name;
        else if (object.isInstance && object.isPublic && !firstPublicInstance) firstPublicInstance = object.name;
      }
      suggested = firstClass || firstPublicInstance;
    }
    // (Names become file names and are referred to from (use ...) lines.)
    suggested = suggested.replace(/[^A-Za-z0-9_-]/g, '_');
    if (!suggested) continue;
    const upper = suggested.toUpperCase();
    // Windows file names are case insensitive. (Duplicates happen in LSL6.)
    if (usedNames.has(upper)) suggested += `_${script.scriptNumber}`;
    usedNames.add(upper);
    names.set(script.scriptNumber, suggested);
  }
  return names;
}

function hasScriptNames(game) {
  const section = game.ini.sections.find((s) => s.name !== null && s.name.toLowerCase() === 'script');
  return !!section && section.lines.some((l) => l.key !== undefined);
}

/**
 * @typedef {Object} DecompileGameOptions  everything in DecompileOptions (except `scos`), plus:
 * @property {Iterable<number>} [scripts] the scripts to decompile (default: all)
 * @property {(done: number, total: number, scriptNumber: number) => void} [onProgress] called before each
 *   script is decompiled. `total` grows when scripts have to be decompiled again (see below).
 * @property {() => boolean} [isAborted] polled between scripts; return true to stop
 * @property {number} [maxPasses=4] limit on re-decompiling passes
 * @property {boolean} [write] write the results into the game (see decompileGame)
 */

/**
 * Decompiles a whole game (or the given scripts), the way SCICompanion's decompile dialog does:
 *
 *   * when game.ini names no scripts yet, names are worked out first (assignScriptNames);
 *   * scripts are decompiled in ascending order, each producing an object file that the following ones use
 *     (names of public procedures, script 0's global variable names);
 *   * a script may give a name to a global variable that scripts decompiled earlier still call globalN. Those
 *     scripts (and script 0, which declares the globals) are decompiled again, until names are stable.
 *
 * Nothing is written to the game unless `options.write` is set. Then each source goes to src/<Name>.sc and each
 * object file to src/<Name>.sco, the headers that don't exist yet to src/, and game.ini gets the script names
 * ([Script] nNNN=Name) and Language=sci.
 *
 * @param {import('../../core/game.js').Game} game
 * @param {DecompileOptions & DecompileGameOptions} [options]
 * @returns {{results: Map<number, DecompileResult>, headers: Object<string, string>,
 *   errors: {scriptNumber: number, message: string}[], scriptNames: Map<number, string>,
 *   scos: Map<number, import('../sco.js').SCOFile>, stats: Object, written: string[], aborted: boolean}}
 *   `headers`: file name -> text of the files that belong next to the sources ('game.sh', 'Decompiler.ini');
 *   `scos`: every object file produced or updated (script 0's too when only its globals were named);
 *   `stats`: the totals of the results' stats; `written`: the paths written (with `write`).
 */
export function decompileGame(game, options = {}) {
  const gameLookups = options.lookups ?? new GameLookups(game);
  const config = options.config ?? defaultConfigFor(game, gameLookups);
  const available = new Set(gameLookups.getScriptNumbers());
  const numbers = [...new Set(options.scripts ?? available)].filter((n) => available.has(n)).sort((a, b) => a - b);
  const errors = [];
  for (const n of options.scripts ?? []) if (!available.has(n)) errors.push({ scriptNumber: n, message: `Script ${n} does not exist.` });

  // Names first: they are referred to by the (use ...) lines of other scripts.
  let assigned = null;
  let scriptNames = options.scriptNames ?? null;
  if (!scriptNames && !hasScriptNames(game)) {
    assigned = assignScriptNames(game, gameLookups);
    scriptNames = assigned;
  }

  const scos = new Map();
  const results = new Map();
  const scriptOptions = {
    ...options, lookups: gameLookups, config, scos, scriptNames,
  };
  let done = 0;
  let total = numbers.length;
  let aborted = false;
  let pending = numbers;
  const maxPasses = options.maxPasses ?? 4;
  for (let pass = 0; pending.length && pass < maxPasses && !aborted; pass++) {
    for (const n of pending) {
      if (options.isAborted?.()) { aborted = true; break; }
      options.onProgress?.(done, total, n);
      const result = decompileScript(game, n, scriptOptions);
      results.set(n, result);
      if (!result.script) errors.push({ scriptNumber: n, message: result.warnings[result.warnings.length - 1] ?? 'Decompilation failed.' });
      done++;
    }
    // Which globals have a name now? Scripts that still call one of them globalN are done again.
    const main = scos.get(0) ?? gameLookups.getSCO(0);
    const named = (index) => !!main && !!main.variables[index] && main.variables[index] !== `global${index}`;
    pending = numbers.filter((n) => results.get(n)?.unnamedGlobals.some(named));
    total += pending.length;
  }

  const stats = {
    scripts: results.size, functions: 0, decompiled: 0, fallback: 0, decompiledBytes: 0, fallbackBytes: 0,
  };
  for (const result of results.values()) {
    for (const key of ['functions', 'decompiled', 'fallback', 'decompiledBytes', 'fallbackBytes']) stats[key] += result.stats[key];
  }

  const headers = { 'game.sh': DEFAULT_GAME_SH, 'Decompiler.ini': DEFAULT_DECOMPILER_INI };
  const written = [];
  if (options.write && !aborted) {
    if (assigned) {
      for (const [n, scriptName] of assigned) game.ini.set('Script', `n${String(n).padStart(3, '0')}`, scriptName);
    }
    game.ini.set('Game', 'Language', 'sci');
    written.push(game.writeTextFile(game.findFile('game.ini') ?? 'game.ini', game.ini.toString()));
    for (const [fileName, text] of Object.entries(headers)) {
      if (!game.hasFile(`src/${fileName}`)) written.push(game.writeTextFile(`src/${fileName}`, text));
    }
    for (const [n, result] of results) {
      if (!result.script) continue;
      written.push(game.writeTextFile(`src/${scriptNameFor(game, scriptNames, n)}.sc`, result.text));
    }
    for (const [n, sco] of scos) {
      if (sco) written.push(game.writeFile(`src/${scriptNameFor(game, scriptNames, n)}.sco`, writeSCO(sco)));
    }
    gameLookups.invalidate();
    invalidateGameFacts(gameLookups);
  }
  return {
    results, headers, errors, scriptNames: scriptNames ?? new Map(), scos, stats, written, aborted,
  };
}
