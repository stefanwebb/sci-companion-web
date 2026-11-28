// Converters for compiled scripts. Registered with ./registry.js (see its header for the exporter / importer
// shapes). Pure logic: no DOM, no node:fs.
//
// script   asm (default)  disassembly in SCI Companion's format
//          sc             decompiled SCI Script source (Sierra syntax)
//          summary        JSON summary: exports, objects with properties and methods, strings, saids, locals
// (Heap resources only have the generic patch / raw formats; the script formats read the heap themselves.)

import { ResourceType } from '../core/resource-types.js';
import { registerExporter } from './registry.js';
import { GameLookups } from '../script/lookups.js';
import { disassembleScript } from '../script/disassembler.js';
import { decompileScript } from '../script/decompiler/index.js';
import {
  getObjectSpecies, isExportAProcedure, getObjectForExport, findInternalCalls, lookupOffset, getSynonymMap,
} from '../script/compiled-script.js';
import { setClassNameProvider } from './text.js';

const lookupsCache = new WeakMap();

/**
 * One GameLookups per game (they cache every script read). Dropped whenever the game's scripts, heaps,
 * vocabs or .sco files change.
 * @param {import('../core/game.js').Game} game
 * @returns {GameLookups}
 */
export function scriptLookups(game) {
  let lookups = lookupsCache.get(game);
  if (!lookups) {
    lookups = new GameLookups(game);
    lookupsCache.set(game, lookups);
    if (typeof game.addEventListener === 'function') {
      const drop = (e) => {
        const d = e.detail ?? {};
        const scriptChange = d.kind === 'resources' && [ResourceType.Script, ResourceType.Heap, ResourceType.Vocab].includes(d.type);
        const scoChange = d.kind === 'files' && /\.sco$/i.test(d.path ?? '');
        if ((scriptChange || scoChange || d.kind === undefined) && lookupsCache.get(game) === lookups) lookupsCache.delete(game);
      };
      game.addEventListener('change', drop);
    }
  }
  return lookups;
}

/** Forgets the cached lookups of a game (call after changing it behind the game's back). */
export function resetScriptLookups(game) {
  lookupsCache.delete(game);
}

setClassNameProvider((game) => scriptLookups(game).getClasses());

/** The parsed script, or an Error explaining why it can't be read. */
function loadScript(game, number) {
  const lookups = scriptLookups(game);
  const script = lookups.getScript(number);
  if (!script) {
    const error = lookups.scriptErrors.get(number);
    if (error) throw new Error(`Script ${number} can't be read: ${error.message}`);
    if (lookups.version.SeparateHeapResources && !game.has(ResourceType.Heap, number)) throw new Error(`Script ${number} has no heap resource (heap ${number})`);
    throw new Error(`Script ${number} does not exist`);
  }
  return { script, lookups };
}

/**
 * Disassembly of a compiled script (SCI Companion's format).
 * @returns {string}
 */
export function disassembleGameScript(game, number) {
  const { script, lookups } = loadScript(game, number);
  return disassembleScript(script, lookups);
}

const hex4 = (n) => `$${(n & 0xffff).toString(16).padStart(4, '0')}`;

function describeValue(script, lk, value) {
  const out = { value: value.value };
  if (value.isObjectOrString) {
    const hit = lookupOffset(script, value.value);
    if (hit?.type === 'string') out.string = hit.text;
    else if (hit?.type === 'said') out.said = lk.saidToString(hit.tokens);
    else if (hit?.type === 'object') out.object = hit.object.name;
  }
  return out;
}

/**
 * A JSON-friendly summary of a compiled script: exports, objects (class / instance, super class, every
 * property with its value, methods), local procedures, strings, saids, synonyms and local variables.
 * Names come from the game's selector / class tables and .sco files.
 * @param {import('../core/game.js').Game} game
 * @param {number} number
 */
export function summarizeGameScript(game, number) {
  const { script, lookups } = loadScript(game, number);
  const lk = lookups.forScript(script);
  const exports = script.exports.map((offset, index) => {
    if (isExportAProcedure(script, offset)) return { index, kind: 'procedure', offset, name: lk.exportName(index) || `proc_${hex4(offset).slice(1)}` };
    const object = getObjectForExport(script, offset);
    if (object) return { index, kind: 'object', offset, name: object.name };
    return { index, kind: 'empty', offset };
  });
  const objects = script.objects.map((object) => {
    const species = getObjectSpecies(object);
    const selectors = (object.isInstance ? lk.getSpeciesPropertySelectors(species) : object.propertySelectors) ?? object.propertySelectors;
    const properties = object.propertyValues.map((value, i) => ({
      name: i < selectors.length ? lk.selectorName(selectors[i]) : `prop${i}`,
      ...(i < selectors.length ? { selector: selectors[i] } : {}),
      ...describeValue(script, lk, value),
    }));
    const out = {
      name: object.name,
      kind: object.isInstance ? 'instance' : 'class',
      public: object.isPublic,
      superClass: object.superClass === 0xffff ? null : (lk.className(object.superClass) || `species ${object.superClass}`),
      superClassSpecies: object.superClass === 0xffff ? null : object.superClass,
      offset: object.offset,
      properties,
      methods: object.methodSelectors.map((selector, i) => ({ name: lk.selectorName(selector), selector, offset: object.methodOffsets[i] })),
    };
    if (!object.isInstance) out.species = object.species;
    return out;
  });
  const exported = new Set(script.exports);
  const synonyms = [];
  for (const [mainWord, list] of getSynonymMap(script)) {
    synonyms.push({ word: lk.wordGroupName(mainWord), group: mainWord, synonyms: list.map((g) => ({ word: lk.wordGroupName(g), group: g })) });
  }
  return {
    script: number,
    name: game.getResourceName(ResourceType.Script, number),
    separateHeap: script.hasSeparateHeap,
    size: script.bytes.length,
    heapSize: script.heapBytes?.length ?? null,
    exports,
    objects,
    localProcedures: findInternalCalls(script).filter((o) => !exported.has(o)).map((offset) => ({ name: `proc_${hex4(offset).slice(1)}`, offset })),
    strings: script.strings.map((s) => ({ offset: s.offset, text: s.text })),
    saids: script.saids.map((s) => ({ offset: s.offset, said: lk.saidToString(s.tokens) })),
    synonyms,
    locals: script.localVars.map((v, index) => {
      const name = number === 0 ? lookups.globalVariableName(index) : lookups.localVariableName(number, index);
      return { index, ...(name ? { name } : {}), ...describeValue(script, lk, v) };
    }),
    warnings: script.warnings,
  };
}

registerExporter({
  types: [ResourceType.Script],
  format: 'asm',
  extension: 'asm',
  description: 'Disassembly (SCI Companion\'s listing format: strings, saids, locals, objects and their methods, procedures)',
  isDefault: true,
  async run(game, blob) {
    return [{ bytes: disassembleGameScript(game, blob.number) }];
  },
});

registerExporter({
  types: [ResourceType.Script],
  format: 'sc',
  extension: 'sc',
  description: 'Decompiled SCI Script source (Sierra syntax). Nothing is written to the game; see the decompile command for that',
  options: {
    'keep-operator-nesting': { type: 'boolean', description: 'Keep (+ (+ a b) c) as it is, so that recompiling gives the original instruction order' },
  },
  async run(game, blob, options = {}) {
    const result = decompileScript(game, blob.number, { lookups: scriptLookups(game), keepOperatorNesting: !!options.keepOperatorNesting });
    if (!result.script) throw new Error(result.warnings[result.warnings.length - 1] ?? `Script ${blob.number} could not be decompiled`);
    return [{ bytes: result.text }];
  },
});

registerExporter({
  types: [ResourceType.Script],
  format: 'summary',
  extension: 'summary.json',
  description: 'JSON summary: exports, objects / classes with properties and methods, local procedures, strings, saids, locals',
  async run(game, blob) {
    return [{ bytes: `${JSON.stringify(summarizeGameScript(game, blob.number), null, 2)}\n` }];
  },
});
