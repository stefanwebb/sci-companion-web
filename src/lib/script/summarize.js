// Plain-text summary of a compiled script: counts, export table, raw object tables and a hex dump of
// each section. Port of SCICompanion's Compile/SummarizeScript.cpp (its "script summary" debug view).

const DIVIDER = '------------------------------';
const BYTES_PER_LINE = 16;

const hex = (n) => n.toString(16);
const hex4 = (n) => n.toString(16).padStart(4, '0');
const hex2 = (n) => n.toString(16).padStart(2, '0');

/**
 * Summary of one object: kind, position, raw property selector/value pairs, method selector/offset pairs.
 * Numbers are hexadecimal, as in the original.
 * @param {import('./compiled-script.js').CompiledObject} object
 * @param {{eol?: string}} [options]
 */
export function summarizeObject(object, options = {}) {
  const el = options.eol ?? '\n';
  let out = '';
  if (object.isPublic) out += 'public ';
  out += `${object.isInstance ? 'instance' : 'class'}@$${hex(object.posInResource)}${el}`;
  out += `properties:${el}`;
  const n = Math.min(object.propertySelectors.length, object.propertyValues.length);
  for (let i = 0; i < n; i++) out += `    ${hex(object.propertySelectors[i])} : ${hex(object.propertyValues[i].value)}${el}`;
  out += `${el}methods:${el}`;
  object.methodSelectors.forEach((selector, i) => {
    out += `    ${hex(selector)} @${hex(object.methodOffsets[i])}${el}`;
  });
  return out + el;
}

/**
 * @param {import('./compiled-script.js').CompiledScript} script
 * @param {{eol?: string}} [options] line ending ("\n" by default, "\r\n" for a Windows text box)
 * @returns {string}
 */
export function summarizeScript(script, options = {}) {
  const el = options.eol ?? '\n';
  let out = `Script: ${script.scriptNumber}${el}${el}`;
  out += `${script.localVars.length} script variables.${el}${DIVIDER}${el}`;
  out += `${script.exports.length} exports.${el}${DIVIDER}${el}`;
  for (const e of script.exports) out += `    $${hex(e)}${el}`;
  out += el;
  out += `${script.objects.length} objects.${el}${DIVIDER}${el}`;
  for (const object of script.objects) out += summarizeObject(object, options);

  // Raw sections (SCI0 - SCI1 scripts only; SCI1.1 scripts are not made of sections).
  out += `${el}${DIVIDER}${el}`;
  const bytes = script.bytes;
  for (const s of script.sections) {
    out += `${el}[${hex4(s.offset)}]: [${hex4(s.type)}] [${hex4(s.length)}]${el}`;
    const start = s.offset + 4;
    const end = Math.min(s.offset + s.length, bytes.length);
    for (let p = start; p < end; p += BYTES_PER_LINE) {
      let line = '';
      for (let i = p; i < Math.min(p + BYTES_PER_LINE, end); i++) line += `${hex2(bytes[i])} `;
      out += line + el;
    }
  }
  return out;
}
