// Touch-ups that make calls of well-known procedures read better. Port of SCICompanion's
// Compile/DecompilerSpecialCases.cpp.
//
//   * (Print 100 44 ...) in script 100 refers to entry 44 of text resource 100. The text is added as a comment
//     after the statement, or - with substituteTextTuples - put in place of the two numbers: (Print "Hello").
//   * The remaining parameters of Print are selector / value groups: (Print ... 67 -1 20) -> (Print ... #at -1 20).

const isNumber = (node) => !!node && node.type === 'PropertyValue' && node.kind === 'number' && !node.indexer;

// Print's parameters have been pretty consistent through the SCI0 and SCI1 games.
const printParams = new Map([
  ['mode', 1], ['width', 1], ['title', 1], ['font', 1], ['button', 2], ['time', 1], ['at', 2], ['draw', 0],
  ['edit', 2], ['window', 1],
]);

const isValueAnObject = (value) => value > 1000;

/**
 * If the call starts with the number of the current script followed by another number, and the script's text
 * resource has such an entry, returns its text ('' otherwise). With `replace`, puts the text in their place.
 */
function procedureStartsWithTextTuple(call, lookups, replace) {
  if (call.args.length < 2) return '';
  const [one, two] = call.args;
  if (!isNumber(one) || !isNumber(two) || one.value !== lookups.scriptNumber) return '';
  const text = lookups.textResource(two.value);
  if (text && replace) call.args.splice(0, 2, { type: 'PropertyValue', kind: 'resourceString', value: text });
  return text;
}

function massagePrint(call, lookups) {
  // The first parameter is the text: a string, or the two numbers of a text tuple.
  let index = procedureStartsWithTextTuple(call, lookups, false) ? 2 : 1;
  // Turn the immediate values that are selectors into selectors.
  while (index < call.args.length) {
    const param = call.args[index];
    if (!isNumber(param)) break;
    const selector = lookups.realSelectorName(param.value);
    if (!selector) break;
    if (printParams.has(selector)) {
      index += printParams.get(selector) + 1;
    } else if (selector === 'icon' || selector === 'dispose') {
      index++;
      const next = call.args[index];
      const nextIsObject = isNumber(next) && isValueAnObject(next.value);
      if (selector === 'icon') index += nextIsObject ? 1 : 3;
      else index += nextIsObject ? 1 : 0;
    } else {
      break; // we don't know what this is
    }
    param.kind = 'selector';
    param.value = selector;
    delete param.negative;
    delete param.hex;
  }
}

const BODY_FIELDS = {
  If: ['thenBody', 'elseBody'], While: ['body'], DoLoop: ['body'], Case: ['body'], CodeBlock: ['statements'],
};
const EXPRESSION_FIELDS = {
  PropertyValue: ['indexer'],
  LValue: ['indexer'],
  Assignment: ['target', 'value'],
  BinaryOp: ['left', 'right'],
  NaryOp: ['operands'],
  UnaryOp: ['operand'],
  SendCall: ['target', 'params'],
  SendParam: ['args'],
  ProcedureCall: ['args'],
  Return: ['value'],
  If: ['condition'],
  Switch: ['value', 'cases'],
  Case: ['value'],
  While: ['condition'],
  DoLoop: ['condition'],
};

function commentFor(text) {
  return { type: 'Comment', kind: 'indented', text: text.split(/\r?\n/).map((line) => `; ${line}`).join('\n') };
}

/**
 * @param {Object[]} body a function's statements (modified in place)
 * @param {import('./lookups.js').DecompileLookups} lookups
 * @param {boolean} substituteTextTuples
 */
export function massageProcedureCalls(body, lookups, substituteTextTuples) {
  const config = lookups.config;
  // The texts found in a statement are added as comments after it. (The original appends one comment - the
  // last text it met - at the end of the enclosing block.)
  const visitList = (list) => {
    for (let i = 0; i < list.length; i++) {
      const pending = [];
      visitNode(list[i], pending);
      for (const text of pending) list.splice(++i, 0, commentFor(text));
    }
  };
  const visitNode = (node, pending) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ProcedureCall') {
      if (config?.isTextResourceTupleProcedure(node.name)) {
        const text = procedureStartsWithTextTuple(node, lookups, substituteTextTuples);
        if (text && !substituteTextTuples) pending.push(text);
      }
      if (node.name === 'Print') massagePrint(node, lookups);
    }
    for (const field of EXPRESSION_FIELDS[node.type] ?? []) {
      const value = node[field];
      if (Array.isArray(value)) for (const child of value) visitNode(child, pending);
      else visitNode(value, pending);
    }
    for (const field of BODY_FIELDS[node.type] ?? []) if (node[field]) visitList(node[field]);
  };
  visitList(body);
}
