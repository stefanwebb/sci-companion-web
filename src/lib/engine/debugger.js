// What a debugger shows about a running (paused) game: the call stack with names, the listing of the code
// being executed, variables, objects and the cast. Everything is returned as plain data for a UI or the CLI.
//
// Names come from the game itself (object and selector names), and for variables and procedures from the
// script sources in the game folder when it has them (its own, or the readable ones from sluicebox).

import { GameLookups } from '../script/lookups.js';
import { getCodePointers, findFunctionExtent, isExportAProcedure } from '../script/compiled-script.js';
import { decodeFunction, formatInstruction } from '../script/disassembler.js';
import { Opcode } from '../script/opcodes.js';
import { extractNames, variableNameAt, locateInSource } from '../script/readable-sources.js';
import { toSigned } from './sci-version.js';
import { INFO_CLASS, INFO_CLONE, OBJECT_MAGIC } from './scripts.js';

const GLOBAL_CAST = 5;

function hex(v, digits = 4) { return v.toString(16).padStart(digits, '0'); }

export class Debugger {
  /** @param {import('./engine.js').Engine} engine */
  constructor(engine) {
    this.engine = engine;
    this.lookups = new GameLookups(engine.game);
    this._functions = new Map();
    this._names = new Map();
    this._sources = new Map();
    this._unsubscribe = engine.state.resMan.onChange(({ type, number }) => {
      // A script was edited: forget what was worked out about it.
      if (type === 2 || type === 17 || type === -1) {
        this.lookups.invalidate?.(type === -1 ? undefined : number);
        this._functions.clear();
      }
      this._names.clear();
      this._sources.clear();
    });
  }

  dispose() { this._unsubscribe?.(); }

  get s() { return this.engine.state; }

  // ---- scripts and functions --------------------------------------------------------------------

  /** The parsed script resource `number`, or null. */
  compiled(number) {
    try {
      return this.lookups.getScript(number) ?? null;
    } catch {
      return null;
    }
  }

  /** The source text of a script if the game folder has one, with its path. */
  source(number) {
    if (this._sources.has(number)) return this._sources.get(number);
    let result = null;
    const game = this.engine.game;
    const name = game.getResourceName?.(2, number);
    for (const path of name ? [`src/${name}.sc`] : []) {
      const text = game.readTextFile?.(path);
      if (text) { result = { path, text }; break; }
    }
    this._sources.set(number, result);
    return result;
  }

  /** Variable, procedure and object names from a script's source: see extractNames(). Null without a source. */
  names(number) {
    if (this._names.has(number)) return this._names.get(number);
    let names = null;
    const source = this.source(number);
    if (source) {
      try {
        names = extractNames(source.text, { scriptNumber: number });
      } catch {
        names = null;
      }
    }
    this._names.set(number, names);
    return names;
  }

  /**
   * The functions of a script, sorted by offset:
   * {begin, end, kind: 'method'|'procedure', object, objectName, selector, selectorName, exportIndex, name}.
   */
  functions(number) {
    if (this._functions.has(number)) return this._functions.get(number);
    const script = this.compiled(number);
    const list = [];
    if (script) {
      const pointers = getCodePointers(script);
      const seen = new Set();
      const add = (begin, info) => {
        if (seen.has(begin)) return;
        const extent = findFunctionExtent(script, begin, pointers);
        if (!extent) return;
        seen.add(begin);
        list.push({ begin, end: extent.end, ...info });
      };
      for (const object of script.objects) {
        object.methodOffsets.forEach((offset, i) => {
          const selector = object.methodSelectors[i];
          const selectorName = this.s.selectorName(selector);
          add(offset, { kind: 'method', object, objectName: object.name, selector, selectorName, name: `${object.name}::${selectorName}` });
        });
      }
      const names = this.names(number);
      script.exports.forEach((offset, index) => {
        if (!offset || !isExportAProcedure(script, offset)) return;
        const named = names?.procedures?.find((p) => p.exportIndex === index)?.name ?? this.lookups.publicExportName?.(number, index);
        add(offset, { kind: 'procedure', exportIndex: index, name: named || `proc${number}_${index}` });
      });
      let local = 0;
      for (const begin of pointers) {
        if (seen.has(begin)) continue;
        add(begin, { kind: 'procedure', name: `localproc_${hex(begin)}`, local: local++ });
      }
      list.sort((a, b) => a.begin - b.begin);
    }
    this._functions.set(number, list);
    return list;
  }

  /** The function of script `number` that contains code offset `offset`, or null. */
  functionAt(number, offset) {
    let found = null;
    for (const f of this.functions(number)) {
      if (f.begin > offset) break;
      if (offset < f.end) found = f;
    }
    return found;
  }

  /**
   * The disassembly of the function containing `offset`.
   * @returns {{function: object|null, lines: {offset: number, text: string, label: boolean}[]}}
   */
  listing(number, offset) {
    const script = this.compiled(number);
    const fn = script ? this.functionAt(number, offset) : null;
    if (!fn) return { function: null, lines: [] };
    const decoded = decodeFunction(script, fn.begin, { end: fn.end });
    const labels = new Set(decoded.labels);
    const lines = [];
    for (const inst of decoded.instructions) {
      let text;
      try {
        text = formatInstruction(script, inst, this.lookups, fn.object ?? null).replace(/^\s+[0-9a-f]{4}:/i, '').trimEnd();
      } catch {
        text = inst.name;
      }
      lines.push({ offset: inst.offset, length: inst.length, text, label: labels.has(inst.offset) });
      if (inst.offset >= decoded.codeEnd) break;
    }
    return { function: fn, lines };
  }

  /** Where a function is in the script's source: {path, line, endLine} or null. */
  sourceLocation(number, offset) {
    const source = this.source(number);
    const fn = source ? this.functionAt(number, offset) : null;
    if (!fn) return null;
    let where = null;
    try {
      if (fn.kind === 'method') where = locateInSource(source.text, { object: fn.objectName, method: fn.selectorName });
      else if (fn.exportIndex !== undefined) where = locateInSource(source.text, { exportIndex: fn.exportIndex });
      else where = locateInSource(source.text, { procedure: fn.name });
    } catch {
      where = null;
    }
    return where ? { path: source.path, line: where.line, endLine: where.endLine } : null;
  }

  /** Script number and offset of a method, for setting a breakpoint by name ("Rm", "init"). */
  findMethod(objectName, selectorName) {
    for (const number of this.s.resMan.list(2)) {
      for (const f of this.functions(number)) {
        if (f.kind === 'method' && f.objectName === objectName && f.selectorName === selectorName) return { script: number, offset: f.begin };
      }
    }
    return null;
  }

  // ---- values -----------------------------------------------------------------------------------

  /** What a 16-bit value might mean: {value, signed, object?: name, string?: text}. */
  describeValue(value) {
    const s = this.s;
    const out = { value, signed: toSigned(value) };
    if (value >= 0x400) {
      if (s.scripts.isObject(value)) {
        out.object = s.getObjectName(value) || '(unnamed object)';
      } else {
        const script = s.scripts.scriptAt(value);
        // Only what lies among a script's strings is shown as text: other memory often looks like text too.
        if (script?.strings?.some(([addr, len]) => value >= addr && value < addr + len)) {
          const text = s.heap.getString(value, 60);
          if (/^[\x20-\x7e\n\r\t\x80-\xff]*$/.test(text)) out.string = text;
        }
      }
    }
    return out;
  }

  // ---- the call stack ---------------------------------------------------------------------------

  /**
   * The call stack, innermost first. Script entries carry: script, offset, name ("Rm::init"), object and
   * its name, the function record, and the frame's variable bases.
   */
  stack() {
    const s = this.s;
    const out = [];
    for (const f of s.vm.callStack()) {
      if (f.kind === 'kernel') {
        out.push({ kind: 'kernel', name: f.name, title: `kernel ${f.name}` });
        continue;
      }
      const number = f.script?.number;
      const fn = number !== undefined ? this.functionAt(number, f.offset) : null;
      let title;
      if (fn && fn.kind === 'method') {
        // "ego::doit (Act)" when the method running is the one a superclass defines.
        const objectName = s.getObjectName(f.object) || fn.objectName;
        title = `${objectName}::${fn.selectorName}${objectName !== fn.objectName ? ` (${fn.objectName})` : ''}`;
      } else if (fn) title = fn.name;
      else title = f.selector >= 0 ? `${s.getObjectName(f.object)}::${s.selectorName(f.selector)}` : 'procedure';
      out.push({
        kind: f.kind, script: number, offset: f.offset, title, function: fn,
        object: f.object, objectName: s.getObjectName(f.object),
        parmVar: f.parmVar, tempVar: f.tempVar, localVar: f.localVar, frame: f.frame,
      });
    }
    return out.reverse();
  }

  /**
   * The variables visible in a stack entry: {params, temps, locals, globals}, each a list of
   * {index, name, address, ...describeValue()}.
   */
  variables(entry) {
    const s = this.s;
    const h = s.heap;
    const read = (base, index, name) => ({ index, name, address: (base + index * 2) & 0xffff, ...this.describeValue(h.r16(base + index * 2)) });
    const result = { params: [], temps: [], locals: [], globals: [] };
    if (!entry || entry.kind === 'kernel') return result;
    const fnNames = this._functionNames(entry);

    // Parameters: word 0 is the count.
    const argc = Math.min(h.r16(entry.parmVar), 64);
    for (let i = 1; i <= argc; i++) result.params.push(read(entry.parmVar, i, fnNames?.params?.[i - 1] || `param${i}`));

    // Temporaries: as many as the function's link instruction reserves.
    const temps = this._tempCount(entry);
    for (let i = 0; i < temps; i++) result.temps.push(read(entry.tempVar, i, variableNameAt(fnNames?.temps, i) || `temp${i}`));

    const script = entry.script !== undefined ? s.scripts.scripts.get(entry.script) : null;
    if (script && entry.script !== 0) {
      const names = this.names(entry.script);
      for (let i = 0; i < script.localsCount; i++) result.locals.push(read(script.locals, i, variableNameAt(names?.locals, i) || `local${i}`));
    }
    const script0 = s.scripts.scripts.get(0);
    if (script0) {
      const names = this.names(0);
      for (let i = 0; i < script0.localsCount; i++) {
        result.globals.push(read(script0.locals, i, variableNameAt(names?.globals ?? names?.locals, i) || this.lookups.globalVariableName?.(i) || `global${i}`));
      }
    }
    return result;
  }

  _functionNames(entry) {
    const fn = entry.function;
    const names = entry.script !== undefined ? this.names(entry.script) : null;
    if (!fn || !names) return null;
    if (fn.kind === 'method') {
      const object = names.objects?.find((o) => o.name === fn.objectName);
      return object?.methods?.find((m) => m.name === fn.selectorName) ?? null;
    }
    return names.procedures?.find((p) => (fn.exportIndex !== undefined ? p.exportIndex === fn.exportIndex : p.name === fn.name)) ?? null;
  }

  _tempCount(entry) {
    const script = entry.script !== undefined ? this.compiled(entry.script) : null;
    if (!script || !entry.function) return 0;
    try {
      const decoded = decodeFunction(script, entry.function.begin, { end: entry.function.end });
      const link = decoded.instructions.slice(0, 4).find((inst) => inst.opcode === Opcode.LINK);
      return link ? Math.min(link.operands[0], 256) : 0;
    } catch {
      return 0;
    }
  }

  /** Writes a 16-bit value into the heap (a variable or property address from variables() / object()). */
  poke(address, value) { this.s.heap.w16(address, value & 0xffff); }

  // ---- objects ----------------------------------------------------------------------------------

  /**
   * An object's contents: name, class chain, script, flags, properties with names and methods.
   * @returns {object|null} null when `addr` is not an object
   */
  object(addr) {
    const s = this.s;
    const scripts = s.scripts;
    if (!scripts.isObject(addr)) return null;
    const info = scripts.getInfo(addr);
    const selectors = scripts.propertySelectors(addr);
    const count = scripts.propertyCount(addr);
    const properties = [];
    for (let i = 0; i < count; i++) {
      const selector = selectors[i];
      properties.push({
        index: i, selector, name: selector !== undefined ? s.selectorName(selector) : `property ${i}`,
        address: addr + i * 2, ...this.describeValue(s.heap.r16(addr + i * 2)),
      });
    }
    const chain = [];
    for (let o = scripts.getSuper(addr), guard = 0; o && scripts.isObject(o) && guard < 32; o = scripts.getSuper(o), guard++) chain.push({ address: o, name: s.getObjectName(o) });
    return {
      address: addr, name: s.getObjectName(addr), isClass: (info & INFO_CLASS) !== 0, isClone: (info & INFO_CLONE) !== 0,
      script: scripts.scriptOfObject(addr)?.number, superChain: chain, properties,
      methods: scripts.methodsOf(addr).map((m) => s.selectorName(m.selector)),
    };
  }

  /** Every object in memory: those of the loaded scripts and the clones. [{address, name, script, isClass, isClone}] */
  objects() {
    const s = this.s;
    const out = [];
    const seen = new Set();
    const add = (addr, script) => {
      if (seen.has(addr) || !s.scripts.isObject(addr)) return;
      seen.add(addr);
      const info = s.scripts.getInfo(addr);
      out.push({ address: addr, name: s.getObjectName(addr), script, isClass: (info & INFO_CLASS) !== 0, isClone: (info & INFO_CLONE) !== 0 });
    };
    for (const script of s.scripts.scripts.values()) for (const obj of script.objects) add(obj, script.number);
    // Clones are heap blocks that start with an object header.
    for (const addr of s.heap._used.keys()) {
      if (s.scripts.sci11) {
        if (s.heap.r16(addr) === OBJECT_MAGIC) add(addr, s.scripts.scriptOfObject(addr)?.number);
      } else if (s.heap.r16(addr) === OBJECT_MAGIC && !s.scripts.scriptAt(addr)) {
        add(addr + 8, s.scripts.scriptOfObject(addr + 8)?.number);
      }
    }
    return out;
  }

  /** Finds objects by name (exact match first, then names containing the text). */
  findObjects(name) {
    const all = this.objects();
    const exact = all.filter((o) => o.name === name);
    if (exact.length) return exact;
    const lower = name.toLowerCase();
    return all.filter((o) => o.name.toLowerCase().includes(lower));
  }

  /** The members of the game's cast list with where and how they are drawn. */
  cast() {
    const s = this.s;
    const sel = s.sel;
    const cast = s.global(GLOBAL_CAST);
    if (!s.scripts.isObject(cast)) return [];
    return s.lists.values(s.readSelector(cast, sel.elements)).filter((o) => s.scripts.isObject(o)).map((o) => ({
      address: o, name: s.getObjectName(o),
      x: s.readSelectorSigned(o, sel.x), y: s.readSelectorSigned(o, sel.y), z: s.readSelectorSigned(o, sel.z),
      view: s.readSelector(o, sel.view), loop: s.readSelector(o, sel.loop), cel: s.readSelector(o, sel.cel),
      priority: s.readSelectorSigned(o, sel.priority), signal: s.readSelector(o, sel.signal),
    }));
  }

  /** Loaded scripts and heap use, for a memory view. */
  memory() {
    const s = this.s;
    return {
      free: s.heap.totalFree(), largest: s.heap.largestFree(),
      scripts: [...s.scripts.scripts.values()].map((sc) => ({ number: sc.number, name: this.engine.game.getResourceName?.(2, sc.number) ?? '', size: sc.size, objects: sc.objects.length })),
    };
  }

  /** A one-line description of where the game is, e.g. for an error report. */
  where() {
    return this.stack().map((f) => (f.kind === 'kernel' ? f.title : `${f.title} (script ${f.script} @${hex(f.offset ?? 0)})`)).join(' < ');
  }
}
