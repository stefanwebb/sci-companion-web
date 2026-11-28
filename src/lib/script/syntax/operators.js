// Operator and keyword tables for the two script syntaxes SCICompanion understands:
// "SCI Script" (Sierra-style, the default) and the legacy "SCI Studio" syntax.
// Port of Compile/OperatorTables.cpp, Compile/Operators.h and the keyword lists of
// Compile/SCISyntaxParser.cpp / StudioSyntaxParser.cpp.
//
// The AST stores operators as their SCI Script spelling (e.g. 'u>=', 'mod', '~'); the tables below
// map those canonical spellings to SCICompanion's enum names and to the SCI Studio spellings.

/** Canonical (SCI Script) binary operator spelling -> SCICompanion `BinaryOperator` enum name. */
export const BinaryOperatorNames = Object.freeze({
  '==': 'Equal',
  '!=': 'NotEqual',
  'u>=': 'UnsignedGreaterEqual',
  '>=': 'GreaterEqual',
  'u>': 'UnsignedGreaterThan',
  '>>': 'ShiftRight',
  '>': 'GreaterThan',
  'u<=': 'UnsignedLessEqual',
  '<=': 'LessEqual',
  'u<': 'UnsignedLessThan',
  '<<': 'ShiftLeft',
  '<': 'LessThan',
  '+': 'Add',
  '-': 'Subtract',
  '*': 'Multiply',
  '/': 'Divide',
  mod: 'Mod',
  '&': 'BinaryAnd',
  '|': 'BinaryOr',
  '^': 'ExclusiveOr',
  and: 'LogicalAnd',
  or: 'LogicalOr',
});

/** Canonical assignment operator spelling -> SCICompanion `AssignmentOperator` enum name. */
export const AssignmentOperatorNames = Object.freeze({
  '=': 'Assign',
  '+=': 'Add',
  '-=': 'Subtract',
  '*=': 'Multiply',
  '/=': 'Divide',
  'mod=': 'Mod',
  '&=': 'BinaryAnd',
  '|=': 'BinaryOr',
  '^=': 'ExclusiveOr',
  '>>=': 'ShiftRight',
  '<<=': 'ShiftLeft',
});

/** Canonical unary operator spelling -> SCICompanion `UnaryOperator` enum name. */
export const UnaryOperatorNames = Object.freeze({
  '~': 'BinaryNot',
  not: 'LogicalNot',
  '-': 'Negate',
  '++': 'Increment',
  '--': 'Decrement',
});

/** For a compound assignment operator, the binary operator it applies ('+=' -> '+'). */
export const AssignmentToBinaryOperator = Object.freeze({
  '+=': '+', '-=': '-', '*=': '*', '/=': '/', 'mod=': 'mod', '&=': '&', '|=': '|', '^=': '^', '>>=': '>>', '<<=': '<<',
});

// --- SCI Script operator classes (SCISyntaxParser.cpp) -------------------------------------------

/** Operators that take exactly two operands. ('-' with one operand is unary negation.) */
export const sciBinaryOnlyOperators = Object.freeze(['>>', '<<', '-', '/', 'mod']);
/** Associative operators that take two or more operands: `(+ a b c)` is `(+ a (+ b c))`. */
export const sciNaryAssociativeOperators = Object.freeze(['*', '+', '&', '|', '^', 'and', 'or']);
/** Comparison operators that take two or more operands: `(< a b c)` means a < b and b < c. */
export const sciNaryCompareOperators = Object.freeze(['u>=', '>=', 'u>', '>', 'u<=', '<=', 'u<', '!=', '<', '==']);
export const sciUnaryOperators = Object.freeze(['~', 'not', '-', '++', '--']);
export const sciAssignmentOperators = Object.freeze(['+=', '-=', '*=', '/=', 'mod=', '&=', '|=', '^=', '>>=', '<<=', '=']);

/** Every SCI Script operator spelling (deduplicated), for autocomplete and highlighting. */
export const sciOperators = Object.freeze([...new Set([
  ...sciAssignmentOperators, ...sciBinaryOnlyOperators, ...sciUnaryOperators,
  ...sciNaryAssociativeOperators, ...sciNaryCompareOperators,
])]);

export function isRelationalOperator(op) {
  return sciNaryCompareOperators.includes(op);
}

/** True for operators whose n-ary form is a tree of binary operations (OperatorTables.cpp `allowMultiple`). */
export function isAssociativeOperator(op) {
  return sciNaryAssociativeOperators.includes(op);
}

// --- SCI Studio operator spellings -> canonical ---------------------------------------------------

/** In match order (longest alternatives first, as in StudioSyntaxParser.cpp). */
export const studioBinaryOperators = Object.freeze([
  ['>=u', 'u>='], ['>=', '>='], ['>u', 'u>'], ['>>', '>>'], ['>', '>'],
  ['<=u', 'u<='], ['<=', '<='], ['<u', 'u<'], ['<>', '!='], ['<<', '<<'], ['<', '<'],
  ['==', '=='], ['+', '+'], ['-', '-'], ['*', '*'], ['/', '/'], ['%', 'mod'],
  ['&', '&'], ['|', '|'], ['^', '^'],
]);
export const studioAssignmentOperators = Object.freeze([
  ['+=', '+='], ['-=', '-='], ['*=', '*='], ['/=', '/='], ['%=', 'mod='], ['&=', '&='],
  ['|=', '|='], ['^=', '^='], ['>>=', '>>='], ['<<=', '<<='], ['=', '='],
]);
/** [spelling, canonical, isKeyword] */
export const studioUnaryOperators = Object.freeze([
  ['bnot', '~', true], ['not', 'not', true], ['neg', '-', true], ['++', '++', false], ['--', '--', false],
]);

// --- Keywords -----------------------------------------------------------------------------------

/**
 * Words that cannot be used as identifiers in SCI Script (the effective contents of `SCIKeywords`
 * in SCISyntaxParser.cpp; only entries that can lex as an identifier matter).
 */
export const sciReservedWords = Object.freeze([
  'if', 'asm', 'break', 'breakif', 'continue', 'contif', 'repeat', 'switch', 'switchto',
  'properties', 'procedure', 'method', 'for', 'return', 'cond', 'while', 'else', 'super',
  'mod', 'or', 'and', 'not', 'of', 'public', 'define',
]);

/** Keywords that begin a statement inside code: `(if ...)`, `(return ...)` etc. */
export const sciStatementKeywords = Object.freeze([
  'if', 'cond', 'switch', 'switchto', 'while', 'repeat', 'for', 'break', 'breakif', 'continue',
  'contif', 'return', 'asm',
]);

/** Keywords that begin a top-level form in a script file. */
export const sciTopLevelKeywords = Object.freeze([
  'script#', 'include', 'use', 'public', 'define', 'enum', 'local', 'synonyms', 'procedure',
  'class', 'instance', 'text#',
  // Parsed, but ignored by the compiler ("reserved for future use" in SCICompanion):
  'extern', 'global', 'selectors', 'classdef',
]);

/** Keywords valid directly inside a (class ...) / (instance ...) form. */
export const sciClassLevelKeywords = Object.freeze(['properties', 'method', 'procedure', 'methods']);

/** Other reserved words / special tokens that appear inside code. */
export const sciOtherKeywords = Object.freeze([
  'else', 'of', 'kindof', '&tmp', '&rest', '&sizeof', 'argc', 'self', 'super',
]);

/** Everything a syntax highlighter would colour as a keyword in SCI Script. */
export const sciKeywords = Object.freeze([...new Set([
  ...sciTopLevelKeywords, ...sciClassLevelKeywords, ...sciStatementKeywords, ...sciOtherKeywords,
  '#ifdef', '#endif',
])]);

export const studioTopLevelKeywords = Object.freeze([
  'version', 'include', 'use', 'exports', 'define', 'instance', 'class', 'procedure', 'script',
  'synonyms', 'local', 'string',
]);
export const studioStatementKeywords = Object.freeze([
  'if', 'else', 'switch', 'case', 'default', 'while', 'do', 'for', 'break', 'return', 'send',
  'rest', 'asm', 'var',
]);
export const studioKeywords = Object.freeze([...new Set([
  ...studioTopLevelKeywords, ...studioStatementKeywords, 'properties', 'method', 'public', 'of',
  'self', 'super', 'and', 'or', 'not', 'bnot', 'neg', 'paramTotal', '#ifdef', '#endif',
])]);
export const studioOperators = Object.freeze([...new Set([
  ...studioAssignmentOperators.map((e) => e[0]), ...studioBinaryOperators.map((e) => e[0]),
  ...studioUnaryOperators.map((e) => e[0]), 'and', 'or',
])]);

/** PMachine opcode mnemonics accepted inside (asm ...) blocks (PMachine.cpp `OpcodeNames` + leai). */
export const asmOpcodeNames = Object.freeze([
  'bnot', 'add', 'sub', 'mul', 'div', 'mod', 'shr', 'shl', 'xor', 'and', 'or', 'neg', 'not',
  'eq?', 'ne?', 'gt?', 'ge?', 'lt?', 'le?', 'ugt?', 'uge?', 'ult?', 'ule?', 'bt', 'bnt', 'jmp',
  'ldi', 'push', 'pushi', 'toss', 'dup', 'link', 'call', 'callk', 'callb', 'calle', 'ret', 'send',
  'class', 'self', 'super', '&rest', 'lea', 'selfID', 'pprev', 'pToa', 'aTop', 'pTos', 'sTop',
  'ipToa', 'dpToa', 'ipTos', 'dpTos', 'lofsa', 'lofss', 'push0', 'push1', 'push2', 'pushSelf',
  'lag', 'lal', 'lat', 'lap', 'lsg', 'lsl', 'lst', 'lsp', 'lagi', 'lali', 'lati', 'lapi',
  'lsgi', 'lsli', 'lsti', 'lspi', 'sag', 'sal', 'sat', 'sap', 'ssg', 'ssl', 'sst', 'ssp',
  'sagi', 'sali', 'sati', 'sapi', 'ssgi', 'ssli', 'ssti', 'sspi',
  '+ag', '+al', '+at', '+ap', '+sg', '+sl', '+st', '+sp', '+agi', '+ali', '+ati', '+api',
  '+sgi', '+sli', '+sti', '+spi', '-ag', '-al', '-at', '-ap', '-sg', '-sl', '-st', '-sp',
  '-agi', '-ali', '-ati', '-api', '-sgi', '-sli', '-sti', '-spi', '_file_', 'leai',
  // The reference's table also contains this placeholder for unused opcode numbers.
  'INVALID',
]);
