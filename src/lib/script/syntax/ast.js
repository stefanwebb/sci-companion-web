// The script AST ("script object model"): the node catalogue shared by the SCI Script parser, the
// SCI Studio parser, the source formatter and (later) the compiler and decompiler.
//
// It mirrors SCICompanion's ScriptOM (Compile/ScriptOM.h, ScriptOMAll.h) with these deliberate
// differences:
//   * Nodes are plain JSON-compatible objects: `{ type, ...fields, pos, end }`. No classes, no
//     parent pointers, no cycles - they can be structured-cloned, compared and serialized.
//   * A Script keeps its top-level forms in source order in `items` (ScriptOM keeps one vector per
//     kind). `indexScript()` below produces the ScriptOM-style view (defines, classes, exports ...).
//   * It is a *surface* tree: constructs that SCICompanion's parser rewrites immediately are kept
//     as written so that source can be round-tripped - Cond (ScriptOM: nested ifs), Repeat (while
//     TRUE), BreakIf / ContinueIf (if + break), Enum (defines), switchto (switch with numbered
//     cases). `desugarStatement()` documents / performs the equivalent rewrites.
//   * PropertyValue and ComplexPropertyValue are one node type (PropertyValue with an optional
//     `indexer`), and ConditionalExpression / CodeBlock wrappers are replaced by plain nodes /
//     arrays wherever the grammar has exactly one expression or a statement list.
//   * Operators are stored as their SCI Script spelling ('+', 'u>=', 'mod', '~' ...); see
//     operators.js for the mapping to SCICompanion's enum names.
//
// Positions: every node produced by a parser has `pos` and `end`, both `{ line, col, offset }` with
// 1-based line and column and a 0-based character offset; `end` is just past the node's last
// character. Nodes built by other code (the decompiler, converters) may omit them. Positions are
// never significant for equality (see visitor.js `astEqual`).

/**
 * @typedef {{ line: number, col: number, offset: number }} Position
 *
 * @typedef {object} SyntaxErrorInfo
 * @property {string} message
 * @property {number} line    1-based
 * @property {number} col     1-based
 * @property {number} offset  0-based character offset of the offending token
 * @property {number} length  length of the offending token (0 at end of file)
 *
 * @typedef {object} NodeBase
 * @property {string} type
 * @property {Position} [pos]
 * @property {Position} [end]
 * @property {boolean} [incomplete]  set on Script-level definitions that contain a syntax error
 */

// --- Script and top-level forms ---------------------------------------------------------------------

/**
 * @typedef {object} Script  A whole source file.
 * @property {'Script'} type
 * @property {'sci'|'studio'} language   syntax the file was parsed from (the formatter always writes 'sci')
 * @property {boolean} isHeader          parsed with the header grammar (.sh / .shm)
 * @property {number} [syntaxVersion]    SCI Studio only: 1 or 2 (from `(version 2)`)
 * @property {TopLevelNode[]} items      top-level forms in source order
 * @property {Comment[]} comments        every comment in the file, in source order (placed by position when formatting)
 *
 * @typedef {Include|Use|ScriptNumber|GenText|Version|Define|Enum|Exports|Synonyms|Locals|ScriptStrings|
 *   ProcedureDefinition|ClassDefinition|Externs|Globals|Selectors|ClassDefDeclaration|ProcedureForwards|IfDef} TopLevelNode
 *
 * @typedef {object} Include          `(include sci.sh)`
 * @property {'Include'} type
 * @property {string} file
 *
 * @typedef {object} Use              `(use Main)`
 * @property {'Use'} type
 * @property {string} name            script name (no extension)
 *
 * @typedef {object} ScriptNumber     `(script# 0)` / `(script# MAIN_SCRIPT)`; Studio `(script 0)`
 * @property {'ScriptNumber'} type
 * @property {PropertyValue} value    kind 'number' or 'token' (a define)
 *
 * @typedef {object} GenText          `(text# 100)`: generate text resource entries for "double-quoted" strings
 * @property {'GenText'} type
 * @property {PropertyValue} value    kind 'number' or 'token' (e.g. scriptNumber)
 *
 * @typedef {object} Version          SCI Studio `(version 2)`
 * @property {'Version'} type
 * @property {number} version
 *
 * @typedef {object} Define           `(define NAME 123)`. Only integer literals are accepted.
 * @property {'Define'} type
 * @property {string} name
 * @property {number} value           unsigned 16-bit value
 * @property {boolean} [hex]          written in hex (`$7fff`) - also set for binary literals
 * @property {boolean} [negative]     written with a minus sign (value is the two's complement)
 * @property {string} [raw]           original spelling of binary / character literals
 *
 * @typedef {object} Enum             `(enum 10 A B C)`: A=10, B=11, C=12; the start value defaults to 0
 * @property {'Enum'} type
 * @property {PropertyValue|null} start   kind 'number'
 * @property {EnumEntry[]} entries
 *
 * @typedef {object} EnumEntry
 * @property {'EnumEntry'} type
 * @property {string} name
 *
 * @typedef {object} Exports          `(public Foo 0 Bar 1)`; Studio `(exports 0 Foo 1 Bar)`
 * @property {'Exports'} type
 * @property {ExportEntry[]} entries
 *
 * @typedef {object} ExportEntry
 * @property {'ExportEntry'} type
 * @property {string} name            a procedure, instance or class of this script
 * @property {number} slot            export (dispatch) number
 *
 * @typedef {object} Synonyms         `(synonyms (main syn1 syn2) ...)`
 * @property {'Synonyms'} type
 * @property {Synonym[]} entries
 *
 * @typedef {object} Synonym
 * @property {'Synonym'} type
 * @property {string} mainWord
 * @property {string[]} synonyms
 *
 * @typedef {object} Locals           `(local a [b 10] c = 5 [d 3] = [1 2 3])`: script (or, in script 0, global) variables
 * @property {'Locals'} type
 * @property {VariableDecl[]} variables
 *
 * @typedef {object} ScriptStrings    SCI Studio `(string ...)` section. Not expressible in SCI Script.
 * @property {'ScriptStrings'} type
 * @property {VariableDecl[]} variables
 *
 * @typedef {object} VariableDecl     A script variable or a temp variable, possibly an array.
 * @property {'VariableDecl'} type
 * @property {string} name
 * @property {number|string} size     element count, or the name of a define. 1 unless declared as an array;
 *                                    the number of initializers when `unspecifiedSize` and initialized with a list
 * @property {boolean} unspecifiedSize  true when no explicit size was written (`foo`, not `[foo 4]`)
 * @property {Node[]} initializers    initial values (script variables only; SCI Studio also allows one for temps)
 *
 * @typedef {object} ProcedureDefinition   `(procedure (Name param ... &tmp temp ...) body ...)`
 * @property {'ProcedureDefinition'} type
 * @property {string} name
 * @property {FunctionParameter[]} params
 * @property {VariableDecl[]} temps
 * @property {Node[]} body
 * @property {boolean} public         appears in the script's export list (SCI Studio: declared `public`)
 * @property {string} class           SCI Studio only: `(procedure (Foo) of SomeClass ...)`, else ''.
 *                                    In SCI Script class procedures live in ClassDefinition.procedures.
 *
 *   Procedures and methods also carry `signatureEnd` (a Position, positional like pos / end): just past
 *   the `)` that closes the parameter list.
 *
 * @typedef {object} MethodDefinition      `(method (name param ... &tmp temp ...) body ...)`
 * @property {'MethodDefinition'} type
 * @property {string} name            selector name
 * @property {FunctionParameter[]} params
 * @property {VariableDecl[]} temps
 * @property {Node[]} body
 *
 * @typedef {object} FunctionParameter
 * @property {'FunctionParameter'} type
 * @property {string} name
 *
 * @typedef {object} ClassDefinition  `(class Name of Super ...)` / `(instance name of Super ...)`
 * @property {'ClassDefinition'} type
 * @property {string} name
 * @property {string} superClass      '' when there is no `of` clause
 * @property {boolean} isInstance
 * @property {boolean} public         appears in the export list
 * @property {ClassProperty[]} properties
 * @property {ProcedureDefinition[]} procedures   procedures declared inside the class body (they can
 *                                    access the class's properties; compiled as ordinary script procedures)
 * @property {MethodDefinition[]} methods
 * @property {string[]} methodForwards   names in a `(methods ...)` forward declaration (ignored by the compiler)
 * @property {Position} [propertiesPos]   extent of the `(properties ...)` block, when there is one
 * @property {Position} [propertiesEnd]   (positional, like pos / end)
 *
 * @typedef {object} ClassProperty    one `name value` pair of a `(properties ...)` block
 * @property {'ClassProperty'} type
 * @property {string} name
 * @property {Node} value             normally a PropertyValue; SCI Script allows any expression syntactically
 *
 * @typedef {object} Externs          `(extern Name script# index ...)` - parsed, ignored by the compiler
 * @property {'Externs'} type
 * @property {ExternDeclaration[]} entries
 *
 * @typedef {object} ExternDeclaration
 * @property {'ExternDeclaration'} type
 * @property {string} name
 * @property {PropertyValue} scriptNumber   kind 'number' or 'token'
 * @property {number} index
 *
 * @typedef {object} Globals          `(global name index [= value] ...)` - parsed, ignored by the compiler
 * @property {'Globals'} type
 * @property {GlobalDeclaration[]} entries
 *
 * @typedef {object} GlobalDeclaration
 * @property {'GlobalDeclaration'} type
 * @property {string} name
 * @property {number} index
 * @property {PropertyValue|null} initialValue
 *
 * @typedef {object} Selectors        `(selectors name number ...)` - parsed, ignored by the compiler
 * @property {'Selectors'} type
 * @property {SelectorDeclaration[]} entries
 *
 * @typedef {object} SelectorDeclaration
 * @property {'SelectorDeclaration'} type
 * @property {string} name
 * @property {number} index
 *
 * @typedef {object} ClassDefDeclaration   `(classdef Name script# n class# n super# n file# "f" (properties ...) (methods ...))`
 * @property {'ClassDefDeclaration'} type
 * @property {string} name
 * @property {number} scriptNumber    0xffff when not given
 * @property {number} classNumber
 * @property {number} superNumber
 * @property {string} file
 * @property {{ name: string, value: number }[]} properties
 * @property {string[]} methods
 *
 * @typedef {object} ProcedureForwards     `(procedure Name1 Name2)` forward declarations - ignored by the compiler
 * @property {'ProcedureForwards'} type
 * @property {string[]} names
 *
 * @typedef {object} IfDef            header files only: `#ifdef NAME` ... `#endif`. Cannot be nested.
 * @property {'IfDef'} type
 * @property {string} name            preprocessor symbol: SCI_0 or SCI_1_1 in SCICompanion
 * @property {TopLevelNode[]} items   forms between #ifdef and #endif (only defines / enums are conditional)
 */

// --- Statements and expressions ----------------------------------------------------------------------

/**
 * @typedef {PropertyValue|LValue|Assignment|BinaryOp|NaryOp|UnaryOp|SendCall|ProcedureCall|Return|If|Cond|
 *   Switch|While|Repeat|DoLoop|For|Break|Continue|BreakIf|ContinueIf|CodeBlock|Rest|AsmBlock|Comment} Node
 *   Anything that can appear where code is expected. SCI Script does not distinguish statements
 *   from expressions: every one of these yields a value (the accumulator).
 *
 * @typedef {object} PropertyValue    A literal or a name (ScriptOM PropertyValue / ComplexPropertyValue).
 * @property {'PropertyValue'} type
 * @property {'number'|'string'|'resourceString'|'said'|'token'|'selector'|'pointer'|'arraySize'} kind
 *   number:         integer literal; `value` is the unsigned 16-bit value
 *   string:         `{text}` (SCI Studio: "text") - a string stored in the script
 *   resourceString: `"text"` in SCI Script - same as string, unless the script has a (text# n) clause,
 *                   in which case it becomes a text resource tuple
 *   said:           `'look/tree'` - a said spec (SCI0 parser games)
 *   token:          an identifier: variable, define, class, instance, procedure or property name.
 *                   `argc` is represented as the token 'paramTotal'
 *   selector:       `#name` - a selector number literal
 *   pointer:        `@name` / `@[name index]` - address of a variable or string
 *   arraySize:      `&sizeof name` - number of elements in an array variable
 * @property {number|string} value
 * @property {boolean} [hex]          number only: written in hex (or binary)
 * @property {boolean} [negative]     number only: written with a minus sign (value holds the two's complement)
 * @property {string} [raw]           number only: original spelling of a binary or character literal (%0101, `a, `^c)
 * @property {Node|null} [indexer]    token / pointer only: `[name index]`
 *
 * @typedef {object} LValue           The target of an assignment: `name` or `[name index]`
 * @property {'LValue'} type
 * @property {string} name            `argc` is represented as 'paramTotal'
 * @property {Node|null} indexer
 *
 * @typedef {object} Assignment       `(= x 5)`, `(+= [arr i] 2)`
 * @property {'Assignment'} type
 * @property {'='|'+='|'-='|'*='|'/='|'mod='|'&='|'|='|'^='|'>>='|'<<='} operator
 * @property {LValue} target
 * @property {Node} value
 *
 * @typedef {object} BinaryOp         `(- a b)`, `(== a b)`, `(and a b)`
 * @property {'BinaryOp'} type
 * @property {string} operator        any key of operators.js BinaryOperatorNames
 * @property {Node} left
 * @property {Node} right
 *   The parsers turn n-ary uses of the associative operators (+ * & | ^ and or) into right-nested
 *   BinaryOps: `(+ a b c)` is `(+ a (+ b c))`. `and` / `or` short-circuit.
 *
 * @typedef {object} NaryOp           A comparison chain with three or more operands: `(< a b c)` = a < b and b < c
 * @property {'NaryOp'} type
 * @property {string} operator        one of == != < <= > >= u< u<= u> u>=
 * @property {Node[]} operands        length >= 3 from the parsers (two-operand comparisons are BinaryOps)
 *
 * @typedef {object} UnaryOp          `(not x)`, `(~ x)`, `(- x)`, `(++ x)`, `(-- x)`
 * @property {'UnaryOp'} type
 * @property {'~'|'not'|'-'|'++'|'--'} operator
 * @property {Node} operand           for ++ / -- this must be a variable (PropertyValue token, possibly indexed)
 *
 * @typedef {object} SendCall         `(gEgo x?)`, `(self setMotion: MoveTo 10 20, init:)`, `((foo bar?) baz: 1)`
 * @property {'SendCall'} type
 * @property {string} name            the object when it is a plain name (variable, instance, class, `self`, `super`), else ''
 * @property {Node|null} target       the object when it is an expression (name is ''), else null
 * @property {SendParam[]} params     one or more selector sends, in order
 * @property {Rest|null} [rest]       SCI Studio only: `(send x:foo(1) rest params)`
 * @property {boolean} [sendKeyword]  SCI Studio only: written with the `send` keyword (`(send x:y)` rather than
 *                                    `(x:y)`); without it the object must be an instance or class
 *
 * @typedef {object} SendParam        one `selector: args` (or `selector?`) of a SendCall
 * @property {'SendParam'} type
 * @property {string} selector
 * @property {boolean} isMethod       written `selector:` (true) or `selector?` (false). Purely notational:
 *                                    whether it is a property read, property write or method call depends
 *                                    on the object at run time (and on args.length).
 * @property {Node[]} args            may end with a Rest
 *
 * @typedef {object} ProcedureCall    `(Proc a b)`: a call to a script procedure, public procedure or kernel function.
 * @property {'ProcedureCall'} type   Also what `(obj sel)` with a variable selector parses as.
 * @property {string} name
 * @property {Node[]} args
 *
 * @typedef {object} Return           `(return)`, `(return x)`
 * @property {'Return'} type
 * @property {Node|null} value
 *
 * @typedef {object} If               `(if cond a b else c d)`
 * @property {'If'} type
 * @property {Node} condition
 * @property {Node[]} thenBody
 * @property {Node[]|null} elseBody   null when there is no `else`
 *
 * @typedef {object} Cond             `(cond (c1 a b) (c2 c) (else d))`; equivalent to an if / else-if chain
 * @property {'Cond'} type
 * @property {Case[]} clauses         value = the condition; `else` clause has isDefault
 *
 * @typedef {object} Switch           `(switch x (1 a) (2 b) (else c))` / `(switchto x (a) (b))`
 * @property {'Switch'} type
 * @property {Node} value
 * @property {Case[]} cases
 * @property {boolean} switchTo       written as switchto: cases have no values and are numbered 0, 1, 2 ...
 *
 * @typedef {object} Case             a switch case or cond clause
 * @property {'Case'} type
 * @property {Node|null} value        null for `else` and for switchto cases
 * @property {boolean} isDefault      the `else` (SCI Studio: `default`) case
 * @property {Node[]} body
 *
 * @typedef {object} While            `(while cond body ...)`
 * @property {'While'} type
 * @property {Node} condition
 * @property {Node[]} body
 *
 * @typedef {object} Repeat           `(repeat body ...)`: loop forever (until a break)
 * @property {'Repeat'} type
 * @property {Node[]} body
 *
 * @typedef {object} DoLoop           SCI Studio only: `(do body ...) while (cond)`
 * @property {'DoLoop'} type
 * @property {Node[]} body
 * @property {Node} condition
 *
 * @typedef {object} For              `(for (init ...) cond (step ...) body ...)`
 * @property {'For'} type
 * @property {Node[]} init
 * @property {Node} condition
 * @property {Node[]} step
 * @property {Node[]} body
 *
 * @typedef {object} Break            `(break)`, `(break 2)`
 * @property {'Break'} type
 * @property {number} levels          number of enclosing loops to leave (1 = innermost)
 *
 * @typedef {object} Continue         `(continue)`, `(continue 2)`
 * @property {'Continue'} type
 * @property {number} levels
 *
 * @typedef {object} BreakIf          `(breakif cond)`, `(breakif cond 2)`; same as (if cond (break n))
 * @property {'BreakIf'} type
 * @property {Node} condition
 * @property {number} levels
 *
 * @typedef {object} ContinueIf       `(contif cond)`; same as (if cond (continue n))
 * @property {'ContinueIf'} type
 * @property {Node} condition
 * @property {number} levels
 *
 * @typedef {object} CodeBlock        A parenthesized statement sequence used as one expression (its value
 * @property {'CodeBlock'} type       is that of the last statement). Produced by the SCI Studio parser and by
 * @property {Node[]} statements      generated code; SCI Script source cannot express it.
 *
 * @typedef {object} Rest             `&rest` / `&rest param`: pass on the remaining arguments of the current
 * @property {'Rest'} type            function, starting at `param` (or after the last declared parameter)
 * @property {string} name            '' when no parameter is named
 *
 * @typedef {object} AsmBlock         `(asm ...)`: inline PMachine assembly
 * @property {'AsmBlock'} type
 * @property {Asm[]} statements
 *
 * @typedef {object} Asm              one instruction: `label: pushi 4, 5`
 * @property {'Asm'} type
 * @property {string} label           '' if none
 * @property {string} name            opcode mnemonic (operators.js asmOpcodeNames)
 * @property {PropertyValue[]} args
 *
 * @typedef {object} Comment          A source comment. Parsers collect them in Script.comments; generated
 * @property {'Comment'} type         code may also place Comment nodes directly in statement lists.
 * @property {string} text            the comment as written, including its `;` (or `//`, `/* *\/`) delimiters
 * @property {'positioned'|'indented'|'leftJustified'} kind
 *   positioned:    follows code on the same line
 *   indented:      on a line of its own, indented with the code
 *   leftJustified: on a line of its own starting in column 1 (`;;;` comments)
 * @property {number} [visualColumn]  0-based screen column in the source (tabs = 4); positional, like pos
 */

/**
 * For every node type, the names of the fields that hold child nodes (a node, null, or an array of
 * nodes), in source order. Drives the generic traversal helpers in visitor.js.
 */
export const CHILD_KEYS = Object.freeze({
  Script: ['items'],
  Include: [],
  Use: [],
  ScriptNumber: ['value'],
  GenText: ['value'],
  Version: [],
  Define: [],
  Enum: ['start', 'entries'],
  EnumEntry: [],
  Exports: ['entries'],
  ExportEntry: [],
  Synonyms: ['entries'],
  Synonym: [],
  Locals: ['variables'],
  ScriptStrings: ['variables'],
  VariableDecl: ['initializers'],
  ProcedureDefinition: ['params', 'temps', 'body'],
  MethodDefinition: ['params', 'temps', 'body'],
  FunctionParameter: [],
  ClassDefinition: ['properties', 'procedures', 'methods'],
  ClassProperty: ['value'],
  Externs: ['entries'],
  ExternDeclaration: ['scriptNumber'],
  Globals: ['entries'],
  GlobalDeclaration: ['initialValue'],
  Selectors: ['entries'],
  SelectorDeclaration: [],
  ClassDefDeclaration: [],
  ProcedureForwards: [],
  IfDef: ['items'],
  PropertyValue: ['indexer'],
  LValue: ['indexer'],
  Assignment: ['target', 'value'],
  BinaryOp: ['left', 'right'],
  NaryOp: ['operands'],
  UnaryOp: ['operand'],
  SendCall: ['target', 'params', 'rest'],
  SendParam: ['args'],
  ProcedureCall: ['args'],
  Return: ['value'],
  If: ['condition', 'thenBody', 'elseBody'],
  Cond: ['clauses'],
  Switch: ['value', 'cases'],
  Case: ['value', 'body'],
  While: ['condition', 'body'],
  Repeat: ['body'],
  DoLoop: ['body', 'condition'],
  For: ['init', 'condition', 'step', 'body'],
  Break: [],
  Continue: [],
  BreakIf: ['condition'],
  ContinueIf: ['condition'],
  CodeBlock: ['statements'],
  Rest: [],
  AsmBlock: ['statements'],
  Asm: ['args'],
  Comment: [],
});

/** All node type names. */
export const NODE_TYPES = Object.freeze(Object.keys(CHILD_KEYS));

/** Fields that only describe where a node came from; ignored when comparing trees. */
export const POSITION_KEYS = Object.freeze(['pos', 'end', 'visualColumn', 'propertiesPos', 'propertiesEnd', 'signatureEnd']);

// --- Small constructors (for code that builds trees: converters, the decompiler) ---------------------

/** @returns {PropertyValue} */
export function numberValue(value, { hex = false, negative = false } = {}) {
  const node = { type: 'PropertyValue', kind: 'number', value: value & 0xffff };
  if (hex) node.hex = true;
  if (negative || value < 0) node.negative = true;
  return node;
}

/** @returns {PropertyValue} */
export function tokenValue(name) {
  return { type: 'PropertyValue', kind: 'token', value: name };
}

/** @returns {PropertyValue} */
export function stringValue(text, kind = 'string') {
  return { type: 'PropertyValue', kind, value: text };
}

/** The signed interpretation of a number PropertyValue / Define (-32768..32767 when `negative`). */
export function signedValue(node) {
  return node.negative && node.value > 0x7fff ? node.value - 0x10000 : node.value;
}

// --- ScriptOM-style view ---------------------------------------------------------------------------------

/**
 * @typedef {object} ScriptIndex
 * @property {PropertyValue|null} scriptNumber   from (script# ...)
 * @property {PropertyValue|null} genText        from (text# ...)
 * @property {number} syntaxVersion
 * @property {string[]} includes
 * @property {string[]} uses
 * @property {{ name: string, value: number, hex?: boolean, negative?: boolean, node: Define|EnumEntry }[]} defines
 *   defines and enum members, in order. Those inside an #ifdef whose symbol is not in
 *   `options.defines` are left out (exactly what SCICompanion's header parser does).
 * @property {ExportEntry[]} exports
 * @property {Synonym[]} synonyms
 * @property {VariableDecl[]} locals             script variables, in declaration order
 * @property {VariableDecl[]} strings            SCI Studio (string ...) declarations
 * @property {ProcedureDefinition[]} procedures  top-level procedures followed by class procedures
 * @property {ClassDefinition[]} classes         classes and instances, in order
 * @property {ExternDeclaration[]} externs
 * @property {GlobalDeclaration[]} globals
 * @property {SelectorDeclaration[]} selectors
 * @property {ClassDefDeclaration[]} classDefs
 * @property {string[]} procedureForwards
 */

/**
 * Collects a script's top-level forms into the per-kind lists SCICompanion's `Script` object has.
 * The returned arrays reference the nodes of `script` (nothing is copied).
 *
 * @param {Script} script
 * @param {{ defines?: Iterable<string> }} [options] preprocessor symbols for #ifdef (e.g. ['SCI_1_1'])
 * @returns {ScriptIndex}
 */
export function indexScript(script, options = {}) {
  const symbols = new Set(options.defines || []);
  const index = {
    scriptNumber: null, genText: null, syntaxVersion: script.syntaxVersion || 1,
    includes: [], uses: [], defines: [], exports: [], synonyms: [], locals: [], strings: [],
    procedures: [], classes: [], externs: [], globals: [], selectors: [], classDefs: [],
    procedureForwards: [],
  };
  const classProcedures = [];
  const add = (item, active) => {
    switch (item.type) {
      case 'ScriptNumber': index.scriptNumber = item.value; break;
      case 'GenText': index.genText = item.value; break;
      case 'Version': index.syntaxVersion = item.version; break;
      case 'Include': index.includes.push(item.file); break;
      case 'Use': index.uses.push(item.name); break;
      case 'Define':
        if (active) {
          const d = { name: item.name, value: item.value, node: item };
          if (item.hex) d.hex = true;
          if (item.negative) d.negative = true;
          index.defines.push(d);
        }
        break;
      case 'Enum': {
        let value = item.start ? item.start.value : 0;
        for (const entry of item.entries) {
          if (active) index.defines.push({ name: entry.name, value: value & 0xffff, node: entry });
          value++;
        }
        break;
      }
      case 'Exports': index.exports.push(...item.entries); break;
      case 'Synonyms': index.synonyms.push(...item.entries); break;
      case 'Locals': index.locals.push(...item.variables); break;
      case 'ScriptStrings': index.strings.push(...item.variables); break;
      case 'ProcedureDefinition': index.procedures.push(item); break;
      case 'ClassDefinition':
        index.classes.push(item);
        classProcedures.push(...item.procedures);
        break;
      case 'Externs': index.externs.push(...item.entries); break;
      case 'Globals': index.globals.push(...item.entries); break;
      case 'Selectors': index.selectors.push(...item.entries); break;
      case 'ClassDefDeclaration': index.classDefs.push(item); break;
      case 'ProcedureForwards': index.procedureForwards.push(...item.names); break;
      case 'IfDef':
        for (const inner of item.items) add(inner, active && symbols.has(item.name));
        break;
      default: break;
    }
  };
  for (const item of script.items) add(item, true);
  index.procedures.push(...classProcedures);
  return index;
}

/**
 * Rewrites one surface-only statement into the core form SCICompanion compiles (one level only -
 * children are not visited). Returns the node itself when it is already a core form.
 *
 *   Repeat                 -> While with the constant condition 1
 *   BreakIf / ContinueIf   -> If whose body is a single Break / Continue
 *   Cond                   -> If / else-if chain (an empty cond becomes an empty CodeBlock)
 *   Switch with switchTo   -> Switch whose cases are numbered 0, 1, 2 ...
 *
 * @param {Node} node
 * @returns {Node}
 */
export function desugarStatement(node) {
  const at = (n) => (node.pos ? { ...n, pos: node.pos, end: node.end } : n);
  switch (node.type) {
    case 'Repeat':
      return at({ type: 'While', condition: numberValue(1), body: node.body });
    case 'BreakIf':
    case 'ContinueIf':
      return at({
        type: 'If',
        condition: node.condition,
        thenBody: [at({ type: node.type === 'BreakIf' ? 'Break' : 'Continue', levels: node.levels })],
        elseBody: null,
      });
    case 'Cond': {
      let chain = null; // built back to front
      let elseBody = null;
      for (let i = node.clauses.length - 1; i >= 0; i--) {
        const clause = node.clauses[i];
        if (clause.isDefault) {
          if (chain === null && elseBody === null) elseBody = clause.body;
          continue; // an else that is not last is an error the compiler reports
        }
        const next = { type: 'If', condition: clause.value, thenBody: clause.body, elseBody: chain ? [chain] : elseBody };
        if (clause.pos) { next.pos = clause.pos; next.end = node.end; }
        chain = next;
      }
      if (chain) return at(chain);
      return at({ type: 'CodeBlock', statements: elseBody || [] });
    }
    case 'Switch':
      if (!node.switchTo) return node;
      return {
        ...node,
        switchTo: false,
        cases: node.cases.map((c, i) => ({ ...c, value: numberValue(i) })),
      };
    default:
      return node;
  }
}
