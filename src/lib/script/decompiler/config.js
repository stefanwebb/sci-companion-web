// Decompiler configuration: the hints of Decompiler.ini (parameter names for well-known methods, which
// numeric arguments are really defines or selectors, which properties are bit fields ...).
// Port of SCICompanion's Compile/DecompilerConfig.cpp. SCICompanion reads Decompiler.ini from the game's src
// folder and the defines from sci.sh / keys.sh in its include folder; the defaults of both are built in
// (config-data.js) so that nothing needs to be on disk.

import {
  DEFAULT_DECOMPILER_INI, DEFINES_COMMON, DEFINES_SCI0, DEFINES_SCI11,
} from './config-data.js';

/**
 * Parses the subset of TOML that Decompiler.ini uses: [tables] (dotted names are kept as one name), bare or
 * quoted keys, and values that are a string or an array of strings (arrays may span lines). `#` starts a
 * comment.
 * @param {string} text
 * @returns {Map<string, Map<string, string|string[]>>} table name -> key -> value
 * @throws {Error} with a line number, on anything else
 */
export function parseDecompilerIni(text) {
  const tables = new Map();
  let current = new Map();
  tables.set('', current);
  let pos = 0;
  let line = 1;
  const n = text.length;
  const fail = (message) => { throw new Error(`Decompiler.ini line ${line}: ${message}`); };
  const skipSpace = (newlines) => {
    while (pos < n) {
      const c = text[pos];
      if (c === '#') { while (pos < n && text[pos] !== '\n') pos++; continue; }
      if (c === '\n') { if (!newlines) return; line++; pos++; continue; }
      if (c === ' ' || c === '\t' || c === '\r') { pos++; continue; }
      return;
    }
  };
  const readString = () => {
    const quote = text[pos++];
    let out = '';
    while (pos < n && text[pos] !== quote) {
      if (text[pos] === '\n') fail('unterminated string');
      if (text[pos] === '\\' && quote === '"' && pos + 1 < n) {
        pos++;
        const e = text[pos++];
        out += e === 'n' ? '\n' : e === 't' ? '\t' : e;
      } else {
        out += text[pos++];
      }
    }
    if (pos >= n) fail('unterminated string');
    pos++;
    return out;
  };
  const readValue = () => {
    const c = text[pos];
    if (c === '"' || c === "'") return readString();
    if (c === '[') {
      pos++;
      const list = [];
      for (;;) {
        skipSpace(true);
        if (pos >= n) fail('unterminated array');
        if (text[pos] === ']') { pos++; break; }
        if (text[pos] === ',') { pos++; continue; }
        if (text[pos] !== '"' && text[pos] !== "'") fail('expected a string in the array');
        list.push(readString());
      }
      return list;
    }
    fail('expected a string or an array of strings');
    return null;
  };
  for (;;) {
    skipSpace(true);
    if (pos >= n) break;
    if (text[pos] === '[') {
      const end = text.indexOf(']', pos);
      const eol = text.indexOf('\n', pos);
      if (end < 0 || (eol >= 0 && end > eol)) fail('unterminated table name');
      const name = text.slice(pos + 1, end).trim();
      pos = end + 1;
      current = tables.get(name) ?? new Map();
      tables.set(name, current);
      continue;
    }
    let key;
    if (text[pos] === '"' || text[pos] === "'") {
      key = readString();
    } else {
      const start = pos;
      while (pos < n && /[A-Za-z0-9_.-]/.test(text[pos])) pos++;
      key = text.slice(start, pos);
      if (!key) fail(`unexpected '${text[pos]}'`);
    }
    skipSpace(false);
    if (text[pos] !== '=') fail(`expected '=' after ${key}`);
    pos++;
    skipSpace(false);
    current.set(key, readValue());
    skipSpace(false);
    if (pos < n && text[pos] !== '\n') fail('unexpected text after a value');
  }
  return tables;
}

const isNumber = (node) => !!node && node.type === 'PropertyValue' && node.kind === 'number' && !node.indexer;

function setToken(node, name, kind = 'token') {
  node.kind = kind;
  node.value = name;
  delete node.hex;
  delete node.negative;
  delete node.raw;
}

export class DecompilerConfig {
  /**
   * @param {Object} [options]
   * @param {string} [options.iniText] contents of a Decompiler.ini (default: the built-in one)
   * @param {Object|Map<string, number>} [options.defines] name -> value of the defines enum names come from
   *   (default: those of sci.sh and keys.sh for `version`)
   * @param {Object} [options.version] SCI version traits (selects the SCI0 or SCI1.1 defines)
   * @param {(index: number) => string} [options.selectorName] name of a selector, '' when there is none
   */
  constructor(options = {}) {
    /** Set when the ini text could not be parsed (the configuration is then empty). */
    this.error = '';
    this.selectorName = options.selectorName ?? (() => '');
    this.methodParameterNames = new Map();
    this.enumLists = new Map();
    this.methodCallParamTypes = new Map();
    this.kernelCallParamTypes = new Map();
    this.switchValueTypes = new Map();
    this.bitfieldProperties = new Set();
    this.textResourceTupleProcedures = new Set();
    let tables;
    try {
      tables = parseDecompilerIni(options.iniText ?? DEFAULT_DECOMPILER_INI);
    } catch (e) {
      this.error = e.message;
      return;
    }
    const asList = (value) => (Array.isArray(value) ? value : [value]);
    for (const [key, value] of tables.get('methodParameterNames') ?? []) this.methodParameterNames.set(key, asList(value));
    for (const name of asList(tables.get('bitfieldProperties')?.get('bitfieldProperties') ?? [])) this.bitfieldProperties.add(name);
    for (const name of asList(tables.get('textResourceTuples')?.get('textResourceTuples') ?? [])) this.textResourceTupleProcedures.add(name);

    let defines = options.defines;
    if (!defines) {
      defines = { ...DEFINES_COMMON, ...(options.version?.SeparateHeapResources ? DEFINES_SCI11 : DEFINES_SCI0) };
    }
    const defineEntries = (defines instanceof Map ? [...defines] : Object.entries(defines))
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const defineMap = new Map(defineEntries);
    for (const [category, descriptors] of tables.get('enums') ?? []) {
      const enumList = new Map();
      for (const descriptor of asList(descriptors)) {
        if (!descriptor.includes('*')) {
          if (defineMap.has(descriptor)) enumList.set(defineMap.get(descriptor) & 0xffff, descriptor);
        } else {
          let pattern;
          try { pattern = new RegExp(`^(?:${descriptor})$`, 'i'); } catch { continue; }
          for (const [name, value] of defineEntries) if (pattern.test(name)) enumList.set(value & 0xffff, name);
        }
      }
      this.enumLists.set(category, enumList);
    }
    for (const [key, value] of tables.get('methodParameterTypes') ?? []) this.methodCallParamTypes.set(key, asList(value));
    for (const [key, value] of tables.get('kernelParameterTypes') ?? []) this.kernelCallParamTypes.set(key, asList(value));
    for (const [key, value] of tables.get('commonSwitchValueTypes') ?? []) {
      if (typeof value === 'string' && this.enumLists.has(value)) this.switchValueTypes.set(key, value);
    }
  }

  /** Parameter names for a method (by selector name), from [methodParameterNames]. */
  getParameterNamesFor(className, methodName) {
    return this.methodParameterNames.get(methodName) ?? [];
  }

  /** @param {Object} sendParam a SendParam node; number arguments may become defines or selectors */
  resolveMethodCallParameterTypes(sendParam) {
    const types = this.methodCallParamTypes.get(sendParam.selector);
    if (types) this.resolveParams(sendParam.args, types);
  }

  /** @param {Object} procCall a ProcedureCall node */
  resolveProcedureCallParameterTypes(procCall) {
    const types = this.kernelCallParamTypes.get(procCall.name);
    if (types) this.resolveParams(procCall.args, types);
  }

  resolveParams(args, types) {
    args.forEach((value, index) => {
      if (!isNumber(value) || index >= types.length) return;
      const type = types[index];
      if (type === 'selector') {
        const name = this.selectorName(value.value);
        if (name) setToken(value, name, 'selector');
      } else {
        const name = this.enumLists.get(type)?.get(value.value);
        if (name !== undefined) setToken(value, name);
      }
    });
  }

  isBitfieldProperty(propertyName) { return this.bitfieldProperties.has(propertyName); }
  isTextResourceTupleProcedure(procName) { return this.textResourceTupleProcedures.has(procName); }

  /** Case values of a switch on a well-known value (theVerb, pEvent type ...) become defines. */
  resolveSwitchStatementValues(switchNode) {
    const destinations = [];
    for (const c of switchNode.cases) if (!c.isDefault && c.value) destinations.push(c.value);
    this.resolveValues(switchNode.value, destinations);
  }

  /** Likewise for the other operand of a comparison etc. */
  resolveBinaryOpValues(binaryOp) {
    this.resolveValues(binaryOp.left, [binaryOp.right]);
    this.resolveValues(binaryOp.right, [binaryOp.left]);
  }

  resolveValues(source, destinations) {
    if (!source) return;
    let type;
    if (source.type === 'PropertyValue' && source.kind === 'token') {
      type = this.switchValueTypes.get(source.value);
    } else if (source.type === 'SendCall' && source.params.length === 1 && source.name && source.params[0].args.length === 0) {
      // (It may be a property access.)
      type = this.switchValueTypes.get(`${source.name}.${source.params[0].selector}`);
    }
    if (!type) return;
    const enumList = this.enumLists.get(type);
    for (const destination of destinations) {
      if (isNumber(destination)) {
        const name = enumList.get(destination.value);
        if (name !== undefined) setToken(destination, name);
      }
    }
  }
}

/**
 * The configuration for a game: its own src/Decompiler.ini when it has one, else the built-in defaults.
 * @param {import('../../core/game.js').Game|null} game
 * @param {{version?: Object, selectorName?: (index: number) => string, iniText?: string, defines?: Object}} [options]
 * @returns {DecompilerConfig}
 */
export function createDecompilerConfig(game, options = {}) {
  let iniText = options.iniText;
  if (iniText === undefined && game) {
    iniText = game.readTextFile('src/Decompiler.ini');
  }
  return new DecompilerConfig({ ...options, iniText, version: options.version ?? game?.version });
}
