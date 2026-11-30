// Scripts and objects in the heap: loading, relocation, class table, selector lookup, clones.
//
// Two layouts exist.
//
// SCI0 - SCI1 ("old"): a script resource is a sequence of blocks (objects, classes, code, strings, said specs,
// variables, exports, relocation table). In SCI0 and SCI01 it is copied whole into the heap, code included, and
// its relocation table is applied. From SCI1 on only the blocks that are data go into the heap, packed together,
// and the code runs from a copy outside it (see _loadSplit for why). An object pointer points at its first
// property; before it sit four header words:
//     -8 magic 0x1234   -6 address of the script's local variables   -4 offset to the method selector list
//     -2 number of properties
// Properties 0..3 are species, superClass, -info-, name. A class is followed by the selector number of each
// property; every object is followed by: method count, method selectors, a zero word, method code addresses.
//
// SCI1.1: a script has a heap resource (variables, objects, strings: copied into the heap) and a script
// resource (dispatch table, property and method dictionaries, code: kept outside the heap, the "hunk").
// An object pointer points at the magic word; the properties start there:
//     0 -objID-  2 -size-  4 -propDict-  6 -methDict-  8 -classScript-  10 -script-  12 -super-  14 -info-  16 name
// -script- and -classScript- point at "script nodes", small heap blocks that identify a loaded script.
//
// In both, an object's species/super values are class numbers in the file and become object addresses when
// the script is loaded, loading the class's script if needed.

import { ResourceType } from '../core/resource-types.js';
import { SciVersion } from './sci-version.js';

export const OBJECT_MAGIC = 0x1234;
export const INFO_CLONE = 0x0001;
export const INFO_NODISPOSE = 0x0002;
export const INFO_CLASS = 0x8000;

export const SelectorType = Object.freeze({ None: 0, Variable: 1, Method: 2 });

const SCRIPT_NODE_SIZE = 16;

// Block types of an old-layout script.
const BLOCK_OBJECT = 1;
const BLOCK_CODE = 2;
const BLOCK_SYNONYMS = 3;
const BLOCK_SAID = 4;
const BLOCK_STRINGS = 5;
const BLOCK_CLASS = 6;
const BLOCK_EXPORTS = 7;
const BLOCK_POINTERS = 8;
const BLOCK_LOCALS = 10;

/**
 * @typedef {Object} LoadedScript
 * @property {number} number
 * @property {number} node         heap address of the script node (SCI1.1; 0 otherwise)
 * @property {number} base         heap address of the script's heap block
 * @property {number} size         size of that block
 * @property {Uint8Array} code     the buffer the program counter indexes: the heap (old) or the hunk copy (1.1)
 * @property {number} codeBase     what to add to a script-relative code offset to index `code`
 * @property {number} codeSize     length of the script resource
 * @property {number} locals       heap address of the local variables
 * @property {number} localsCount
 * @property {number} exportCount
 * @property {number[]} objects    addresses of the script's objects and classes
 * @property {number} clones       live clones made from this script's objects (1.1)
 * @property {{addr: number, count: number}|null} synonyms
 * @property {Set<number>|null} relocated  heap addresses of the words the relocation table adjusted (old layout)
 * @property {Uint8Array|null} breakpoints one flag per byte of `code` (1.1; the old layout shares the VM's heap map)
 */

export class ScriptManager {
  /** @param {{heap: import('./heap.js').Heap, resMan: object, sciVersion: number, version: object, warn: Function}} s */
  constructor(s) {
    this.s = s;
    this.heap = s.heap;
    this.sci11 = s.sciVersion >= SciVersion.V1_1;
    this.early = s.sciVersion === SciVersion.V0_EARLY;
    /** Old-layout scripts keep their code outside the heap (SCI1 EGA to SCI1 late). */
    this.split = !this.sci11 && s.sciVersion >= SciVersion.V1_EGA_ONLY;
    /** Method list address -> script, for finding a method's code when it is not in the heap. */
    this._areaScripts = new Map();
    this.wideExports = false; // set by the engine from features (SCI1 middle)
    /** @type {Map<number, LoadedScript>} */
    this.scripts = new Map();
    /** @type {Map<number, LoadedScript>} script node address -> script */
    this.nodes = new Map();
    /** Scripts disposed while their code was still running; freed when no frame is inside them. */
    this.zombies = [];
    this.classTable = [];
    const table = s.resMan.find(ResourceType.Vocab, 996);
    if (table) for (let p = 0; p + 4 <= table.length; p += 4) this.classTable.push({ obj: 0, script: table[p + 2] | (table[p + 3] << 8) });
    // Result registers of lookupSelector(): no allocation on the hot path.
    this.lkAddr = 0; // property: its heap address
    this.lkCode = null; // method: code buffer
    this.lkPc = 0; // method: index of its first instruction in lkCode
    this.lkLocals = 0; // method: local variables of the script that defines it
    this.lkOwner = 0; // method: the object or class that defines it
    /** Called with (script) after a script is loaded and before one is freed (the debugger's breakpoints). */
    this.onLoad = null;
    this.onDispose = null;
    // Property layout.
    this.ofsInfo = this.sci11 ? 14 : 4;
    this.ofsName = this.sci11 ? 16 : 6;
    this.ofsSuper = this.sci11 ? 12 : 2;
  }

  /** The loaded script `n`, loading it first if needed. */
  load(n) {
    return this.scripts.get(n) ?? (this.sci11 ? this._loadSci11(n) : this.split ? this._loadSplit(n) : this._loadOld(n));
  }

  isLoaded(n) { return this.scripts.has(n); }

  // ---- old layout -----------------------------------------------------------------------------

  _loadOld(n) {
    const res = this.s.resMan.find(ResourceType.Script, n);
    if (!res) throw new Error(`Script ${n} is not in the game`);
    const heap = this.heap;
    const h = heap.bytes;
    const resSize = res.length;
    const padded = (resSize + 1) & ~1;
    let localsCount = this.early ? (res[0] | (res[1] << 8)) : 0;
    // KQ4-era scripts keep their variables outside the resource: zeroed words after the copy.
    const base = heap.alloc(padded + (this.early ? localsCount * 2 : 0));
    h.set(res, base);
    const node = 0;
    /** @type {LoadedScript} */
    const script = {
      number: n, node, base, size: heap.sizeOf(base), code: h, codeBase: base, codeSize: resSize,
      locals: this.early ? base + padded : 0, localsCount, exportCount: 0, exportsAddr: 0,
      objects: [], classes: [], clones: 0, synonyms: null, relocated: new Set(), breakpoints: null,
      codeBlocks: [], strings: [], saids: [],
    };
    this.scripts.set(n, script);

    let relocTable = 0;
    let pos = this.early ? 2 : 0;
    while (pos + 4 <= resSize) {
      const type = h[base + pos] | (h[base + pos + 1] << 8);
      if (type === 0) break;
      const len = h[base + pos + 2] | (h[base + pos + 3] << 8);
      if (len < 4 || pos + len > resSize + 1) {
        this.s.warn(`Script ${n} has a block of invalid size at offset ${pos}; the rest of it is ignored`);
        break;
      }
      const data = base + pos + 4;
      switch (type) {
        case BLOCK_OBJECT:
        case BLOCK_CLASS:
          script.objects.push(data + 8);
          if (type === BLOCK_CLASS) script.classes.push(data + 8);
          break;
        case BLOCK_CODE: script.codeBlocks.push([data, len - 4]); break;
        case BLOCK_SYNONYMS: script.synonyms = { addr: data, count: (len - 4) >> 2 }; break;
        case BLOCK_SAID: script.saids.push([data, len - 4]); break;
        case BLOCK_STRINGS: script.strings.push([data, len - 4]); break;
        // Some scripts have two export tables, the first of them broken (KQ4 306, Camelot 912): the last wins.
        case BLOCK_EXPORTS: script.exportsAddr = data + 2; script.exportCount = heap.r16(data); break;
        case BLOCK_POINTERS: if (!relocTable) relocTable = data; break;
        case BLOCK_LOCALS:
          if (!this.early) { script.locals = data; localsCount = script.localsCount = (len - 4) >> 1; }
          break;
        default: break;
      }
      pos += len;
    }

    // Classes are entered in the class table before anything is resolved, so scripts whose classes refer to
    // each other load without recursing for ever.
    for (const obj of script.classes) this._setClass(heap.r16(obj), obj, n);

    // Relocation: every listed word is an offset into the script and becomes a heap address.
    if (relocTable) {
      let count = heap.r16(relocTable);
      let p = relocTable + 2;
      // SCI1 scripts often start the table with a null entry that the count does not include.
      if (count && heap.r16(p) === 0) p += 2;
      for (; count > 0; count--, p += 2) {
        const at = base + heap.r16(p);
        if (at + 1 >= base + padded) continue;
        heap.w16(at, heap.r16(at) + base);
        script.relocated.add(at);
      }
    }

    for (const obj of script.objects) {
      if (heap.r16(obj - 8) !== OBJECT_MAGIC) continue;
      heap.w16(obj - 6, script.locals);
      // Method code offsets become addresses (unless the relocation table already did it).
      const area = (obj + heap.r16(obj - 4)) & 0xffff;
      const count = heap.r16(area - 2);
      for (let i = 0; i < count; i++) {
        const at = area + (count + 1 + i) * 2;
        if (!script.relocated.has(at)) heap.w16(at, heap.r16(at) + base);
      }
    }
    for (const obj of script.objects) {
      if (heap.r16(obj - 8) !== OBJECT_MAGIC) continue;
      const species = heap.r16(obj);
      heap.w16(obj, species === 0xffff ? 0 : this.getClass(species));
      const superClass = heap.r16(obj + 2);
      heap.w16(obj + 2, superClass === 0xffff ? 0 : this.getClass(superClass));
    }
    this.onLoad?.(script);
    return script;
  }

  // ---- old layout, code outside the heap ----------------------------------------------------------

  /**
   * Loads an old-layout script for an SCI1-generation interpreter: the data blocks go into the heap one after
   * the other, the code blocks stay in a copy of the resource, and every script-relative offset that refers to
   * data (relocated pointers, exported objects, `lofsa` operands) is translated to where that data now is.
   *
   * That these interpreters did not keep code in the heap is certain: Quest for Glory II holds 60K of scripts
   * at once, more than a 64K heap with a stack in it can take, and its scripts expect a few K to be free.
   * How exactly they arranged it is not known; packing the data blocks is the arrangement that leaves the heap
   * unfragmented, which is what the games' own fragmentation checks expect.
   */
  _loadSplit(n) {
    const res = this.s.resMan.find(ResourceType.Script, n);
    if (!res) throw new Error(`Script ${n} is not in the game`);
    const heap = this.heap;
    const r16 = (at) => res[at] | (res[at + 1] << 8);
    const blocks = [];
    let dataSize = 0;
    for (let pos = 0; pos + 4 <= res.length;) {
      const type = r16(pos);
      if (type === 0) break;
      const len = r16(pos + 2);
      if (len < 4 || pos + len > res.length + 1) {
        this.s.warn(`Script ${n} has a block of invalid size at offset ${pos}; the rest of it is ignored`);
        break;
      }
      const block = { type, pos, len, heap: -1 };
      if (type !== BLOCK_CODE && type !== BLOCK_POINTERS) {
        block.heap = dataSize;
        dataSize += (len + 1) & ~1;
      }
      blocks.push(block);
      pos += len;
    }
    const base = heap.alloc(Math.max(dataSize, 2));
    const code = res.slice();
    /** @type {LoadedScript} */
    const script = {
      number: n, node: 0, base, size: heap.sizeOf(base), code, codeBase: 0, codeSize: res.length,
      locals: 0, localsCount: 0, exportCount: 0, exportsAddr: 0,
      objects: [], classes: [], clones: 0, synonyms: null, relocated: new Set(), breakpoints: null,
      codeBlocks: [], strings: [], saids: [],
      // Where each data block of the resource is in the heap: [resource start, resource end, heap address].
      map: [],
    };
    for (const b of blocks) {
      if (b.heap < 0) continue;
      b.heap += base;
      heap.bytes.set(res.subarray(b.pos, Math.min(res.length, b.pos + b.len)), b.heap);
      script.map.push([b.pos, b.pos + b.len, b.heap]);
    }
    this.scripts.set(n, script);

    let relocTable = -1;
    for (const b of blocks) {
      const data = b.heap + 4;
      switch (b.type) {
        case BLOCK_OBJECT:
        case BLOCK_CLASS:
          script.objects.push(data + 8);
          if (b.type === BLOCK_CLASS) script.classes.push(data + 8);
          break;
        case BLOCK_CODE: script.codeBlocks.push([b.pos + 4, b.len - 4]); break;
        case BLOCK_SYNONYMS: script.synonyms = { addr: data, count: (b.len - 4) >> 2 }; break;
        case BLOCK_SAID: script.saids.push([data, b.len - 4]); break;
        case BLOCK_STRINGS: script.strings.push([data, b.len - 4]); break;
        case BLOCK_EXPORTS: script.exportsAddr = data + 2; script.exportCount = heap.r16(data); break;
        case BLOCK_POINTERS: if (relocTable < 0) relocTable = b.pos + 4; break;
        case BLOCK_LOCALS: script.locals = data; script.localsCount = (b.len - 4) >> 1; break;
        default: break;
      }
    }

    for (const obj of script.classes) this._setClass(heap.r16(obj), obj, n);

    // Relocation: each listed word holds an offset into the script and becomes the heap address of that data.
    // A listed word inside a code block is the operand of an instruction (absolute lofsa): the code copy is fixed.
    if (relocTable >= 0) {
      let count = r16(relocTable);
      let p = relocTable + 2;
      if (count && r16(p) === 0) p += 2;
      for (; count > 0 && p + 1 < res.length; count--, p += 2) {
        const at = r16(p);
        const value = this.translate(script, r16(at));
        const where = this.translate(script, at);
        if (where) {
          heap.w16(where, value);
        } else if (at + 1 < code.length) {
          code[at] = value & 0xff;
          code[at + 1] = value >> 8;
          script.relocated.add(at);
        }
      }
    }

    for (const obj of script.objects) {
      if (heap.r16(obj - 8) !== OBJECT_MAGIC) continue;
      heap.w16(obj - 6, script.locals);
      this._areaScripts.set((obj + heap.r16(obj - 4)) & 0xffff, script);
    }
    for (const obj of script.objects) {
      if (heap.r16(obj - 8) !== OBJECT_MAGIC) continue;
      const species = heap.r16(obj);
      heap.w16(obj, species === 0xffff ? 0 : this.getClass(species));
      const superClass = heap.r16(obj + 2);
      heap.w16(obj + 2, superClass === 0xffff ? 0 : this.getClass(superClass));
    }
    this.onLoad?.(script);
    return script;
  }

  /**
   * For a script whose code is outside the heap: the heap address of the data at offset `offset` of the script
   * resource, or 0 when that offset is not in a data block.
   */
  translate(script, offset) {
    const map = script.map;
    let lo = 0;
    let hi = map.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const m = map[mid];
      if (offset < m[0]) hi = mid - 1;
      else if (offset >= m[1]) lo = mid + 1;
      else return (m[2] + offset - m[0]) & 0xffff;
    }
    return 0;
  }

  // ---- SCI1.1 ---------------------------------------------------------------------------------

  _loadSci11(n) {
    const heapRes = this.s.resMan.find(ResourceType.Heap, n);
    const scriptRes = this.s.resMan.find(ResourceType.Script, n);
    if (!scriptRes) throw new Error(`Script ${n} is not in the game`);
    if (!heapRes) throw new Error(`Script ${n} has no heap resource (${n}.hep)`);
    const heap = this.heap;
    const node = heap.alloc(SCRIPT_NODE_SIZE);
    const heapLen = heapRes[0] | (heapRes[1] << 8);
    const base = heap.alloc(heapLen);
    heap.bytes.set(heapRes.subarray(0, heapLen), base);
    const code = scriptRes.slice();
    /** @type {LoadedScript} */
    const script = {
      number: n, node, base, size: heap.sizeOf(base), code, codeBase: 0, codeSize: code.length,
      locals: base + 4, localsCount: heap.r16(base + 2), exportCount: code[6] | (code[7] << 8), exportsAddr: 8,
      objects: [], classes: [], clones: 0, synonyms: null, relocated: null, breakpoints: null,
    };
    heap.w16(node + 4, n);
    this.scripts.set(n, script);
    this.nodes.set(node, script);

    // Fixups of the heap part: offsets within it become heap addresses.
    const r16 = (bytes, at) => bytes[at] | (bytes[at + 1] << 8);
    for (let count = r16(heapRes, heapLen), p = heapLen + 2; count > 0 && p + 1 < heapRes.length; count--, p += 2) {
      const at = base + r16(heapRes, p);
      heap.w16(at, heap.r16(at) + base);
    }

    // Objects follow the variables.
    let op = script.locals + script.localsCount * 2;
    for (; heap.r16(op) === OBJECT_MAGIC; op += heap.r16(op + 2) * 2) {
      script.objects.push(op);
      const superClass = this.getClass(heap.r16(op + 12));
      heap.w16(op + 12, superClass);
      const classNumber = heap.r16(op + 10);
      if (classNumber === 0xffff) {
        // An instance uses its class's property dictionary.
        heap.w16(op + 4, heap.r16(superClass + 4));
        heap.w16(op + 8, heap.r16(superClass + 10));
      } else {
        script.classes.push(op);
        this._setClass(classNumber, op, n);
        heap.w16(op + 8, node);
      }
      heap.w16(op + 10, node);
      if (heap.r16(op + 2) === 0) break;
    }
    // What follows the objects is the script's strings.
    script.strings = [[op, base + heapLen - op]];

    // Fixups of the hunk part: heap offsets in the code and tables become heap addresses.
    code[2] = node & 0xff;
    code[3] = node >> 8;
    const fix = r16(code, 0);
    for (let count = r16(code, fix), p = fix + 2; count > 0 && p + 1 < code.length; count--, p += 2) {
      const at = r16(code, p);
      const value = (r16(code, at) + base) & 0xffff;
      code[at] = value & 0xff;
      code[at + 1] = value >> 8;
    }
    this.onLoad?.(script);
    return script;
  }

  _setClass(species, obj, scriptNumber) {
    if (species >= this.classTable.length) {
      // Some class tables are too short for the classes the scripts define (SQ3 93 and 99, LSL3 500).
      if (species > 255) throw new Error(`Script ${scriptNumber} defines class ${species}, which is not in the class table`);
      while (this.classTable.length <= species) this.classTable.push({ obj: 0, script: scriptNumber });
    }
    this.classTable[species].obj = obj;
  }

  /** Address of class `species`, loading its script if needed; 0 for "no class" (0xffff). */
  getClass(species) {
    if (species === 0xffff) return 0;
    const entry = this.classTable[species];
    if (!entry) throw new Error(`Class ${species} is not in the class table`);
    if (!entry.obj) {
      this.load(entry.script);
      if (!entry.obj) throw new Error(`Class ${species} should be in script ${entry.script}, but is not`);
    }
    return entry.obj;
  }

  // ---- disposal -------------------------------------------------------------------------------

  /**
   * Unloads script `n`. Its classes leave the class table and its objects stop being objects. The memory is
   * given back at once unless `isRunning(script)` says code in it is still executing; then it is kept until
   * collectZombies() finds it idle.
   */
  dispose(n, isRunning) {
    const script = this.scripts.get(n);
    if (!script) return;
    const heap = this.heap;
    this.onDispose?.(script);
    for (const entry of this.classTable) if (entry.script === n) entry.obj = 0;
    for (const obj of script.objects) heap.w16(this.sci11 ? obj : obj - 8, 0);
    this.scripts.delete(n);
    if (script.node) this.nodes.delete(script.node);
    if (this.split) for (const [area, owner] of this._areaScripts) if (owner === script) this._areaScripts.delete(area);
    if (isRunning?.(script)) this.zombies.push(script);
    else this._free(script);
  }

  _free(script) {
    this.heap.free(script.base);
    if (script.node) this.heap.free(script.node);
  }

  collectZombies(isRunning) {
    this.zombies = this.zombies.filter((script) => {
      if (isRunning(script)) return true;
      this._free(script);
      return false;
    });
  }

  disposeAll() {
    for (const n of [...this.scripts.keys()]) this.dispose(n);
    for (const script of this.zombies) this._free(script);
    this.zombies = [];
  }

  // ---- exports --------------------------------------------------------------------------------

  /**
   * The raw value of export `index` of a loaded script.
   * @returns {number} -1 when the script has no such export
   */
  _exportValue(script, index) {
    if (index >= script.exportCount) return -1;
    if (this.sci11) {
      const at = script.exportsAddr + index * 2;
      return script.code[at] | (script.code[at + 1] << 8);
    }
    return this.heap.r16(script.exportsAddr + index * (this.wideExports ? 4 : 2));
  }

  /** Heap address of an exported object (what ScriptID returns), or 0. */
  exportAddress(script, index) {
    const value = this._exportValue(script, index);
    if (value < 0) return 0;
    if (this.sci11) return value;
    if (this.split) return this.translate(script, value);
    const at = script.exportsAddr + index * (this.wideExports ? 4 : 2);
    return script.relocated.has(at) ? value : (value + script.base) & 0xffff;
  }

  /** Index into `script.code` of an exported procedure, or -1. */
  exportCode(script, index) {
    const value = this._exportValue(script, index);
    if (value < 0) return -1;
    if (this.sci11 || this.split) return value;
    const at = script.exportsAddr + index * (this.wideExports ? 4 : 2);
    return script.relocated.has(at) ? value : (value + script.base) & 0xffff;
  }

  // ---- objects --------------------------------------------------------------------------------

  isObject(addr) {
    if (addr < 0x408 || (addr & 1)) return false;
    return this.heap.r16(this.sci11 ? addr : addr - 8) === OBJECT_MAGIC;
  }

  getInfo(obj) { return this.heap.r16(obj + this.ofsInfo); }
  isClass(obj) { return (this.heap.r16(obj + this.ofsInfo) & INFO_CLASS) !== 0; }
  getSuper(obj) { return this.heap.r16(obj + this.ofsSuper); }
  propertyCount(obj) { return this.heap.r16(this.sci11 ? obj + 2 : obj - 2); }

  getObjectName(obj) {
    if (!this.isObject(obj)) return '';
    const name = this.heap.r16(obj + this.ofsName);
    return name ? this.heap.getString(name, 80) : '';
  }

  /**
   * Finds `selector` in an object. Sets lkAddr (a property) or lkCode/lkPc/lkLocals/lkOwner (a method).
   * @returns {number} a SelectorType
   */
  lookupSelector(obj, selector) {
    const h = this.heap.bytes;
    if (this.sci11) {
      // Properties: the dictionary of the object's class, in that class's script.
      const classScript = this.nodes.get(h[obj + 8] | (h[obj + 9] << 8));
      if (classScript) {
        const dict = classScript.code;
        let p = h[obj + 4] | (h[obj + 5] << 8);
        const count = h[obj + 2] | (h[obj + 3] << 8);
        for (let i = 0; i < count; i++, p += 2) {
          if ((dict[p] | (dict[p + 1] << 8)) === selector) {
            this.lkAddr = obj + i * 2;
            return SelectorType.Variable;
          }
        }
      }
      // Methods: the object's own dictionary, then each superclass's.
      for (let o = obj; o; o = h[o + 12] | (h[o + 13] << 8)) {
        if ((h[o] | (h[o + 1] << 8)) !== OBJECT_MAGIC) break;
        const script = this.nodes.get(h[o + 10] | (h[o + 11] << 8));
        if (!script) break;
        const dict = script.code;
        let p = h[o + 6] | (h[o + 7] << 8);
        let count = dict[p] | (dict[p + 1] << 8);
        for (p += 2; count > 0; count--, p += 4) {
          if ((dict[p] | (dict[p + 1] << 8)) === selector) {
            this.lkCode = dict;
            this.lkPc = dict[p + 2] | (dict[p + 3] << 8);
            this.lkLocals = script.locals;
            this.lkOwner = o;
            return SelectorType.Method;
          }
        }
      }
      return SelectorType.None;
    }

    // KQ4-era scripts use the low bit of a selector as a read/write flag.
    if (this.early) selector &= ~1;
    // Properties: the selector list that follows the properties of the object's species.
    const species = h[obj] | (h[obj + 1] << 8);
    if (species) {
      let p = species + (h[species - 2] | (h[species - 1] << 8)) * 2;
      const count = h[obj - 2] | (h[obj - 1] << 8);
      for (let i = 0; i < count; i++, p += 2) {
        if ((h[p & 0xffff] | (h[(p + 1) & 0xffff] << 8)) === selector) {
          this.lkAddr = obj + i * 2;
          return SelectorType.Variable;
        }
      }
    }
    // Methods: the object's own list, then each superclass's.
    for (let o = obj, guard = 0; o && guard < 64; o = h[o + 2] | (h[o + 3] << 8), guard++) {
      if ((h[o - 8] | (h[o - 7] << 8)) !== OBJECT_MAGIC) break;
      const area = (o + (h[o - 4] | (h[o - 3] << 8))) & 0xffff;
      const count = h[area - 2] | (h[area - 1] << 8);
      for (let i = 0, p = area; i < count; i++, p += 2) {
        if ((h[p] | (h[p + 1] << 8)) === selector) {
          const at = area + (count + 1 + i) * 2;
          if (this.split) {
            // The method table holds offsets into the code of the script that defines it.
            const script = this._areaScripts.get(area);
            if (script === undefined) return SelectorType.None;
            this.lkCode = script.code;
          } else {
            this.lkCode = h;
          }
          this.lkPc = h[at] | (h[at + 1] << 8);
          this.lkLocals = h[o - 6] | (h[o - 5] << 8);
          this.lkOwner = o;
          return SelectorType.Method;
        }
      }
    }
    return SelectorType.None;
  }

  /** Heap address of a property, or 0 when the object has no such property. */
  propertyAddress(obj, selector) {
    return this.lookupSelector(obj, selector) === SelectorType.Variable ? this.lkAddr : 0;
  }

  /** Selector numbers of an object's properties, in storage order (for the debugger). */
  propertySelectors(obj) {
    const h = this.heap;
    const out = [];
    const count = this.propertyCount(obj);
    if (this.sci11) {
      const script = this.nodes.get(h.r16(obj + 8));
      if (!script) return out;
      for (let i = 0, p = h.r16(obj + 4); i < count; i++, p += 2) out.push(script.code[p] | (script.code[p + 1] << 8));
    } else {
      const species = h.r16(obj);
      if (!species) return out;
      for (let i = 0, p = species + h.r16(species - 2) * 2; i < count; i++, p += 2) out.push(h.r16(p));
    }
    return out;
  }

  /** The methods an object defines itself: [{selector, code, pc}] (for the debugger). */
  methodsOf(obj) {
    const h = this.heap;
    const out = [];
    if (this.sci11) {
      const script = this.nodes.get(h.r16(obj + 10));
      if (!script) return out;
      const dict = script.code;
      let p = h.r16(obj + 6);
      let count = dict[p] | (dict[p + 1] << 8);
      for (p += 2; count > 0; count--, p += 4) out.push({ selector: dict[p] | (dict[p + 1] << 8), code: dict, pc: dict[p + 2] | (dict[p + 3] << 8) });
    } else {
      const area = (obj + h.r16(obj - 4)) & 0xffff;
      const count = h.r16(area - 2);
      const code = this.split ? (this._areaScripts.get(area)?.code ?? h.bytes) : h.bytes;
      for (let i = 0; i < count; i++) out.push({ selector: h.r16(area + i * 2), code, pc: h.r16(area + (count + 1 + i) * 2) });
    }
    return out;
  }

  /** The loaded script whose memory holds heap address `addr`, if any. */
  scriptAt(addr) {
    for (const script of this.scripts.values()) if (addr >= script.base && addr < script.base + script.size) return script;
    for (const script of this.zombies) if (addr >= script.base && addr < script.base + script.size) return script;
    return undefined;
  }

  /** The loaded script that owns a code buffer position. */
  scriptOfCode(code, pc) {
    if (code === this.heap.bytes) return this.scriptAt(pc);
    for (const script of this.scripts.values()) if (script.code === code) return script;
    for (const script of this.zombies) if (script.code === code) return script;
    return undefined;
  }

  /** The script an object was defined in (for a clone: its class's). */
  scriptOfObject(obj) {
    if (this.sci11) return this.nodes.get(this.heap.r16(obj + 10));
    return this.scriptAt(obj) ?? this.scriptAt((obj + this.heap.r16(obj - 4)) & 0xffff)
      ?? this._areaScripts.get((obj + this.heap.r16(obj - 4)) & 0xffff);
  }

  // ---- clones ---------------------------------------------------------------------------------

  /** A copy of an object or class. */
  clone(obj) {
    const heap = this.heap;
    const h = heap.bytes;
    if (this.sci11) {
      const size = heap.r16(obj + 2) * 2;
      const copy = heap.alloc(size);
      h.copyWithin(copy, obj, obj + size);
      let info = heap.r16(obj + 14);
      if (info & INFO_CLASS) {
        heap.w16(copy + 12, obj);
        info &= ~INFO_CLASS;
      }
      heap.w16(copy + 14, info | INFO_CLONE);
      const script = this.nodes.get(heap.r16(copy + 10));
      if (script) script.clones++;
      return copy;
    }
    const size = 8 + heap.r16(obj - 2) * 2;
    const copy = heap.alloc(size) + 8;
    h.copyWithin(copy - 8, obj - 8, obj - 8 + size);
    let info = heap.r16(obj + 4);
    if (info & INFO_CLASS) {
      heap.w16(copy + 2, obj);
      info &= ~INFO_CLASS;
    }
    heap.w16(copy + 4, info | INFO_CLONE);
    // The method list stays where it is, in the original's script.
    heap.w16(copy - 4, obj + heap.r16(obj - 4) - copy);
    return copy;
  }

  /** Frees a clone (only objects that are clones and not marked "no dispose"). */
  disposeClone(obj) {
    const heap = this.heap;
    if ((heap.r16(obj + this.ofsInfo) & (INFO_CLONE | INFO_NODISPOSE)) !== INFO_CLONE) return;
    if (this.sci11) {
      const script = this.nodes.get(heap.r16(obj + 10));
      if (script) script.clones--;
      heap.w16(obj, 0);
      heap.free(obj);
    } else {
      heap.w16(obj - 8, 0);
      heap.free(obj - 8);
    }
  }

  // ---- save states ----------------------------------------------------------------------------

  saveState() {
    const scripts = [];
    for (const list of [this.scripts.values(), this.zombies]) {
      for (const sc of list) {
        scripts.push({
          number: sc.number, node: sc.node, base: sc.base, size: sc.size, codeBase: sc.codeBase, codeSize: sc.codeSize,
          locals: sc.locals, localsCount: sc.localsCount, exportCount: sc.exportCount, exportsAddr: sc.exportsAddr,
          objects: sc.objects.slice(), classes: sc.classes.slice(), clones: sc.clones,
          synonyms: sc.synonyms ? { ...sc.synonyms } : null,
          relocated: sc.relocated ? [...sc.relocated] : null,
          code: sc.code !== this.heap.bytes ? sc.code.slice() : null,
          map: sc.map ? sc.map.map((m) => m.slice()) : undefined,
          codeBlocks: sc.codeBlocks?.map((b) => b.slice()), strings: sc.strings?.map((b) => b.slice()), saids: sc.saids?.map((b) => b.slice()),
          zombie: !this.scripts.has(sc.number) || this.scripts.get(sc.number) !== sc,
        });
      }
    }
    return { scripts, classTable: this.classTable.map((e) => ({ ...e })) };
  }

  loadState(state) {
    for (const sc of this.scripts.values()) this.onDispose?.(sc);
    this.scripts.clear();
    this.nodes.clear();
    this._areaScripts.clear();
    this.zombies = [];
    this.classTable = state.classTable.map((e) => ({ ...e }));
    for (const saved of state.scripts) {
      const sc = {
        ...saved, objects: saved.objects.slice(), classes: saved.classes.slice(),
        synonyms: saved.synonyms ? { ...saved.synonyms } : null,
        relocated: saved.relocated ? new Set(saved.relocated) : null,
        code: saved.code ? saved.code.slice() : this.heap.bytes, breakpoints: null,
      };
      if (this.split) {
        for (const obj of sc.objects) {
          if (this.heap.r16(obj - 8) === OBJECT_MAGIC) this._areaScripts.set((obj + this.heap.r16(obj - 4)) & 0xffff, sc);
        }
      }
      delete sc.zombie;
      if (saved.zombie) { this.zombies.push(sc); continue; }
      this.scripts.set(sc.number, sc);
      if (sc.node) this.nodes.set(sc.node, sc);
      this.onLoad?.(sc);
    }
  }
}
