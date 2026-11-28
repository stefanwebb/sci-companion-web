// Disassembler for compiled scripts. Port of SCICompanion's Compile/Disassembler.cpp (+ DisassembleHelper),
// reproducing its text format, plus a structured form (decodeFunction) for the decompiler and the UI.

import {
  Opcode, OperandType, opcodeToName, decodeInstruction, isBranchOpcode,
} from './opcodes.js';
import {
  getCodePointers, findFunctionExtent, findFunctionCodeEnd, findInternalCalls, isExportAProcedure,
  getObjectSpecies, getNumberOfDefaultSelectors, getStringOrSaidFromOffset, getSynonymMap,
} from './compiled-script.js';

const INVALID_LOOKUP = 'LOOKUP_ERROR';
const INDENT = '    ';

const hex = (n) => (n & 0xffff).toString(16);
const hex4 = (n) => (n & 0xffff).toString(16).padStart(4, '0');
const hex2 = (n) => (n & 0xff).toString(16).padStart(2, '0');

export function getTempVariableName(index) { return `temp${index}`; }
export function getLocalVariableName(index, scriptNumber = 0xffff) {
  return scriptNumber === 0 ? getGlobalVariableName(index) : `local${index}`;
}
export function getGlobalVariableName(index) { return `global${index}`; }
export function getParamVariableName(index) { return `param${index}`; }

/** Escapes a string for display inside double quotes (\n, \t, \\, \"). */
export function escapeQuotedString(s) {
  let out = '';
  for (const ch of s) {
    if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else out += ch;
  }
  return out;
}

function asScriptLookups(script, lookups) {
  if (!lookups) return null;
  if (lookups.script === script) return lookups;
  return typeof lookups.forScript === 'function' ? lookups.forScript(script) : lookups;
}

/**
 * @typedef {Object} DecodedFunction
 * @property {number} begin        offset of the first instruction (in script.bytes)
 * @property {number} end          exclusive end of the extent that was decoded
 * @property {number} codeEnd      end of the function proper: just past the final `ret`. Instructions at or
 *                                 beyond it are alignment padding / unreachable bytes.
 * @property {import('./opcodes.js').Instruction[]} instructions every instruction in [begin, end), each also
 *                                 carrying `index` (position in this array)
 * @property {number[]} labels     sorted offsets that bt/bnt/jmp instructions in this function jump to
 * @property {number[]} badBranches offsets of branch instructions whose target is not the start of an
 *                                 instruction of this function
 * @property {string|null} error   set when decoding stopped early (truncated instruction or invalid opcode
 *                                 are not fatal; an instruction running past `end` is)
 * @property {boolean} complete    true when the instructions cover [begin, end) exactly
 */

/**
 * Decodes the function that starts at `offset`.
 * @param {import('./compiled-script.js').CompiledScript} script
 * @param {number} offset a code offset from getCodeEntryPoints() / an object's methodOffsets / exports
 * @param {{end?: number, codePointers?: number[]}} [options] `end` overrides the extent end; `codePointers`
 *   (from getCodePointers) avoids recomputing the function list for every call
 * @returns {DecodedFunction}
 */
export function decodeFunction(script, offset, options = {}) {
  const { bytes, version } = script;
  let end = options.end;
  if (end === undefined) {
    const extent = findFunctionExtent(script, offset, options.codePointers);
    end = extent ? extent.end : offset;
  }
  end = Math.min(end, bytes.length);
  const result = {
    begin: offset, end, codeEnd: offset, instructions: [], labels: [], badBranches: [], error: null, complete: false,
  };
  if (end <= offset) {
    result.error = 'Offset is not inside a code section';
    return result;
  }
  const view = end === bytes.length ? bytes : bytes.subarray(0, end);
  const labels = new Set();
  const starts = new Set();
  let pos = offset;
  while (pos < end) {
    let inst;
    try {
      inst = decodeInstruction(view, pos, version);
    } catch (e) {
      result.error = e.message;
      break;
    }
    inst.index = result.instructions.length;
    result.instructions.push(inst);
    starts.add(pos);
    if (inst.branchTarget !== undefined) labels.add(inst.branchTarget);
    pos += inst.length;
  }
  result.complete = pos === end && !result.error;
  result.labels = [...labels].sort((a, b) => a - b);
  for (const inst of result.instructions) {
    if (inst.branchTarget !== undefined && !starts.has(inst.branchTarget)) result.badBranches.push(inst.offset);
  }
  result.codeEnd = findFunctionCodeEnd(script, offset, end);
  return result;
}

/**
 * Resolves an instruction's operands to display text.
 * @param {import('./compiled-script.js').CompiledScript} script
 * @param {import('./opcodes.js').Instruction} inst
 * @param {import('./lookups.js').ScriptLookups|import('./lookups.js').GameLookups|null} lookups
 * @param {import('./compiled-script.js').CompiledObject|null} [object] the object whose method this is
 *   (needed to name property operands); null inside procedures
 * @returns {{operands: string[], comment: string}} one string per operand, and the trailing comment
 *   ('' when there is none), both exactly as they appear in the listing
 */
export function describeInstruction(script, inst, lookups, object = null) {
  const lk = asScriptLookups(script, lookups);
  const T = OperandType;
  const operands = [];
  inst.operandTypes.forEach((type, i) => {
    const raw = inst.rawOperands[i];
    switch (type) {
      case T.KERNEL:
        operands.push(lk ? lk.kernelName(raw) : `kernel_${raw}`);
        break;
      case T.PUBPROC:
        operands.push(`procedure_${hex4(raw)}`);
        break;
      case T.SAID:
        operands.push(`said_${hex4(raw)}`);
        break;
      case T.OFFS:
        operands.push(`$${hex4(inst.target)}`);
        break;
      case T.PROP:
        if (object) operands.push(lk ? lk.propertyName(object, raw) : `prop_${hex(raw)}`);
        else operands.push(' // (property opcode in procedure)');
        break;
      case T.CLASS:
        operands.push(lk ? lk.className(raw) : `class_${raw}`);
        break;
      case T.VAR:
        operands.push(variableOperandName(inst.opcode, raw, lk));
        break;
      case T.LABEL:
        operands.push(`${inst.opcode === Opcode.CALL ? 'proc' : 'code'}_${hex4(inst.target)}`);
        break;
      case T.DEBUGSTRING:
        operands.push(`"${inst.text ?? ''}"`);
        break;
      default: // immediates and counts: shown raw, in hex
        operands.push(hex(raw));
        break;
    }
  });

  let comment = '';
  switch (inst.opcode) {
    case Opcode.LINK:
      comment = `// (var $${hex(inst.rawOperands[0])})`;
      break;
    case Opcode.LOFSA:
    case Opcode.LOFSS:
      comment = `// ${lk?.objectNameAt(inst.target)?.name ?? INVALID_LOOKUP}`;
      break;
    case Opcode.PUSHI:
      comment = `// $${hex(inst.rawOperands[0])} ${lk ? lk.selectorName(inst.rawOperands[0]) : ''}`;
      break;
    case Opcode.CALLB:
      if (lk) comment = `// ${lk.publicExportName(0, inst.rawOperands[0])} `;
      break;
    case Opcode.CALLE:
      if (lk) comment = `// ${lk.publicExportName(inst.rawOperands[0], inst.rawOperands[1])} `;
      break;
    default:
      break;
  }
  return { operands, comment };
}

function variableOperandName(opcode, index, lk) {
  switch (opcode & 0x03) {
    case 0: return (lk && lk.globalVariableName(index)) || getGlobalVariableName(index);
    case 1: return getLocalVariableName(index);
    case 2: return getTempVariableName(index);
    default: return index === 0 ? 'paramTotal' : getParamVariableName(index);
  }
}

/** One listing line (no newline): "  0012:39 04          pushi 4 // $4 x". */
export function formatInstruction(script, inst, lookups, object = null) {
  const bytes = script.bytes;
  let line = `  ${hex4(inst.offset)}:${hex2(inst.rawOpcode)} `;
  let indent = 22 - 3;
  let p = inst.offset + 1;
  inst.operandTypes.forEach((type, i) => {
    const size = operandByteSize(inst, i);
    if (size === 2) {
      line += `${hex4(bytes[p] | (bytes[p + 1] << 8))} `;
      indent -= 5;
    } else {
      // (A debug string is shown by its first byte only, as in the original.)
      line += size === 1 ? `${hex2(bytes[p])} ` : `${hex4(bytes[p])} `;
      indent -= size === 1 ? 3 : 5;
    }
    p += size;
  });
  line += `${opcodeToName(inst.opcode, 0).padStart(Math.max(indent, 0))} `;
  const { operands, comment } = describeInstruction(script, inst, lookups, object);
  for (const text of operands) line += `${text} `;
  return line + comment;
}

function operandByteSize(inst, i) {
  switch (inst.operandTypes[i]) {
    case OperandType.INT16: case OperandType.UINT16: return 2;
    case OperandType.INT8: case OperandType.UINT8: return 1;
    case OperandType.DEBUGSTRING: return (inst.text?.length ?? 0) + 1;
    default: return inst.byteForm ? 1 : 2;
  }
}

function needsBlankLineAfter(opcode) {
  return opcode === Opcode.SEND || opcode === Opcode.CALL || opcode === Opcode.CALLB || opcode === Opcode.CALLE
    || opcode === Opcode.CALLK || opcode === Opcode.SELF || opcode === Opcode.SUPER;
}

/**
 * The listing of one function's code (labels, offsets, raw bytes, mnemonics, resolved operands).
 * @param {{object?: Object|null, end?: number, codePointers?: number[], onInstruction?: (inst) => void}} [options]
 * @returns {string} lines each ending in "\n"; "CORRUPT SCRIPT\n" when the offset is not in a code section
 */
export function disassembleFunction(script, lookups, offset, options = {}) {
  const lk = asScriptLookups(script, lookups);
  const fn = decodeFunction(script, offset, options);
  if (fn.end <= fn.begin) return 'CORRUPT SCRIPT\n';
  const labels = new Set(fn.labels);
  let out = '';
  for (const inst of fn.instructions) {
    if (labels.has(inst.offset)) out += `\n        code_${hex4(inst.offset)}\n`;
    out += `${formatInstruction(script, inst, lk, options.object ?? null)}\n`;
    if (needsBlankLineAfter(inst.opcode)) out += '\n';
    options.onInstruction?.(inst);
  }
  return out;
}

/**
 * Disassembles one object: header, property values and each method.
 * @returns {string}
 */
export function disassembleObject(script, lookups, object, options = {}) {
  const lk = asScriptLookups(script, lookups);
  const codePointers = options.codePointers ?? getCodePointers(script);
  let out = `// ${hex4(object.posInResource)}\n`;
  out += object.isInstance ? '(instance ' : '(class ';
  if (object.isPublic) out += 'public ';
  out += `${object.name} of ${lk ? lk.className(object.superClass) : ''}\n`;

  out += `${INDENT}(properties\n`;
  const selectors = lk?.getSpeciesPropertySelectors(getObjectSpecies(object));
  if (selectors) {
    const values = object.propertyValues;
    if (values.length !== selectors.length) {
      out += `// Problem with properties. Species has ${hex(selectors.length)} but instance has ${hex(values.length)}.\n`;
    }
    for (let i = getNumberOfDefaultSelectors(script.version); i < Math.min(selectors.length, values.length); i++) {
      out += `${INDENT}${INDENT}${lk.selectorName(selectors[i])}`;
      if (values[i].isObjectOrString) {
        const hit = getStringOrSaidFromOffset(script, values[i].value);
        if (hit?.type === 'said') out += `'${lk.saidToString(hit.tokens)}'`;
        else out += `"${hit?.text ?? ''}"`;
      } else {
        out += ` $${hex(values[i].value)}`;
      }
      out += '\n';
    }
    out += `${INDENT})\n`;
  } else {
    out += "// Can't get properties for class\n";
  }

  object.methodSelectors.forEach((selector, i) => {
    const offset = object.methodOffsets[i];
    out += `${INDENT}(method (${lk ? lk.selectorName(selector) : `sel_${selector}`}) // method_${hex4(offset)}\n`;
    out += disassembleFunction(script, lk, offset, { object, codePointers, onInstruction: options.onInstruction });
    out += `${INDENT})\n\n`;
  });
  return `${out})\n`;
}

/**
 * Disassembles a whole script in SCICompanion's format: strings, saids, synonyms, local variables,
 * every object (with its methods), exported procedures, then local procedures.
 * @param {import('./compiled-script.js').CompiledScript} script
 * @param {import('./lookups.js').GameLookups|import('./lookups.js').ScriptLookups|null} lookups game lookups
 *   (GameLookups, or the result of lookups.forScript(script)); null gives a listing with numeric operands only
 * @param {{message?: string, onInstruction?: (inst) => void}} [options] `message` is emitted as a first line;
 *   `onInstruction` is called for every instruction of every object method, in listing order
 * @returns {string}
 */
export function disassembleScript(script, lookups, options = {}) {
  const lk = asScriptLookups(script, lookups);
  let out = '';
  if (options.message) out += `${options.message}\n`;
  out += `(script ${script.scriptNumber})\n\n`;

  out += '(string\n';
  for (const s of script.strings) out += `${INDENT}string_${hex4(s.offset)} "${escapeQuotedString(s.text)}"\n`;
  out += ')\n\n';

  out += '(said\n';
  for (const s of script.saids) out += `${INDENT}said_${hex4(s.offset)} ${lk ? lk.saidToString(s.tokens) : s.tokens.map(hex).join(' ')}\n`;
  out += ')\n\n';

  if (script.synonyms.length) {
    out += '(synonym\n';
    for (const [mainWord, synonyms] of getSynonymMap(script)) {
      for (const syn of synonyms) {
        out += `${INDENT}${lk ? lk.wordGroupName(mainWord) : hex(mainWord)} = ${lk ? lk.wordGroupName(syn) : hex(syn)}\n`;
      }
    }
    out += ')\n\n';
  }

  out += '(local\n';
  script.localVars.forEach((v, i) => { out += `${INDENT}${getLocalVariableName(i)} = $${hex4(v.value)}\n`; });
  out += ')\n\n';

  const codePointers = getCodePointers(script);
  for (const object of script.objects) {
    out += disassembleObject(script, lk, object, { codePointers, onInstruction: options.onInstruction });
    out += '\n';
  }
  out += '\n';

  script.exports.forEach((offset, i) => {
    if (!isExportAProcedure(script, offset)) return;
    out += `// EXPORTED procedure #${i} (${lk ? lk.exportName(i) : ''})\n`;
    out += procedureText(script, lk, offset, codePointers);
  });
  out += '\n';

  const exported = new Set(script.exports);
  for (const offset of findInternalCalls(script)) {
    if (!exported.has(offset)) out += procedureText(script, lk, offset, codePointers);
  }
  return out;
}

function procedureText(script, lk, offset, codePointers) {
  return `(procedure proc_${hex4(offset)}\n${disassembleFunction(script, lk, offset, { codePointers })})\n\n`;
}

/**
 * Structural check used by tests and tools: decodes every function of a script and reports anything
 * that does not hold together.
 * `problems` are signs that the decoding is wrong (a function that doesn't decode to exactly its extent, an
 * invalid opcode, a branch into the middle of an instruction). `anomalies` are defects of the script itself
 * that are known to occur in Sierra's games: a branch that leaves its function (a compiler bug around empty
 * switch cases, e.g. SmoothLooper in script 968 of several games) and method pointers outside the code.
 * @returns {{functions:number, instructions:number, problems:string[], anomalies:string[]}}
 */
export function verifyScriptCode(script) {
  const problems = [];
  const anomalies = [];
  const codePointers = getCodePointers(script);
  let instructions = 0;
  for (const offset of codePointers) {
    const fn = decodeFunction(script, offset, { codePointers });
    const where = `script ${script.scriptNumber} function $${hex4(offset)}`;
    if (fn.end <= fn.begin) { anomalies.push(`${where}: not inside a code section`); continue; }
    if (!fn.complete) problems.push(`${where}: ${fn.error ?? 'does not decode to its extent'}`);
    instructions += fn.instructions.length;
    for (const inst of fn.instructions) {
      if (inst.offset >= fn.codeEnd) break;
      if (opcodeToName(inst.opcode) === 'INVALID') problems.push(`${where}: invalid opcode $${hex2(inst.rawOpcode)} at $${hex4(inst.offset)}`);
      if (isBranchOpcode(inst.opcode) && fn.badBranches.includes(inst.offset)) {
        const text = `${where}: branch at $${hex4(inst.offset)} to $${hex4(inst.branchTarget)}`;
        if (inst.branchTarget < fn.begin || inst.branchTarget >= fn.end) anomalies.push(`${text} leaves the function`);
        else problems.push(`${text} is not an instruction boundary`);
      }
    }
  }
  return { functions: codePointers.length, instructions, problems, anomalies };
}
