// The SCI Script parser: grammar coverage, AST shape, positions, error reporting and recovery.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseScript, parseSciScript, stripPositions, indexScript, desugarStatement, walk, findAll,
  transform, astEqual, astDiff, nodeAtOffset, childrenOf, CHILD_KEYS, NODE_TYPES, signedValue,
} from '../src/lib/script/syntax/index.js';

/** Parses statements inside a procedure body and returns them without positions. */
function body(code) {
  const { script, errors } = parseScript(`(procedure (Test)\n${code}\n)`);
  assert.deepEqual(errors, [], code);
  return stripPositions(script.items[0].body);
}
const one = (code) => body(code)[0];
const tok = (value) => ({ type: 'PropertyValue', kind: 'token', value });
const num = (value, extra = {}) => ({ type: 'PropertyValue', kind: 'number', value, ...extra });
const ok = (text, options) => {
  const r = parseScript(text, options);
  assert.deepEqual(r.errors, [], text);
  return r.script;
};

test('parseScript returns { script, errors } and never throws', () => {
  const { script, errors } = parseScript('(script# 5)\n(use Main)\n', { filename: 'rm005.sc' });
  assert.deepEqual(errors, []);
  assert.equal(script.type, 'Script');
  assert.equal(script.language, 'sci');
  assert.equal(script.isHeader, false);
  assert.deepEqual(script.items.map((i) => i.type), ['ScriptNumber', 'Use']);
  assert.deepEqual(script.pos, { line: 1, col: 1, offset: 0 });
  assert.equal(script.end.offset, 23);
  assert.equal(parseSciScript('').script.items.length, 0);
  for (const junk of ['(', ')', '((((', '"', '(a "', '(class', '(procedure (', '#ifdef', '[', '`', '(local [', '(= ', '(define X', '\u0000\u0001']) {
    const r = parseScript(junk);
    assert.ok(r.errors.length > 0, JSON.stringify(junk));
    assert.equal(r.script.type, 'Script');
  }
});

test('top-level forms', () => {
  const script = ok(`
    (script# 7) (text# 100)
    (include sci.sh) (include "game.sh")
    (use Main) (use "Obj")
    (public Foo 0 rm7 1)
    (define MAX $7fff) (define NEG -2) (define BITS %101) (define KEY \`^c)
    (enum 10 RED GREEN) (enum A B)
    (synonyms (look examine see) (take get))
    (local a [b 4] c = 3 [d 2] = [1 2] e = [5 6 7] [f SIZE] g = -1 h = {str} [i 3] = 9)
    (procedure (Foo))
    (procedure Fwd1 Fwd2)
    (extern Proc 5 0 Other SCRIPTNUM 1)
    (global gEgo 0 gGame 1 = 5)
    (selectors x 4 y 3)
    (classdef Obj script# 999 class# 0 super# -1 file# "system.sc" (properties species 0 name 4) (methods new init))
  `);
  const items = stripPositions(script.items);
  assert.deepEqual(items.map((i) => i.type), [
    'ScriptNumber', 'GenText', 'Include', 'Include', 'Use', 'Use', 'Exports', 'Define', 'Define', 'Define', 'Define',
    'Enum', 'Enum', 'Synonyms', 'Locals', 'ProcedureDefinition', 'ProcedureForwards', 'Externs', 'Globals',
    'Selectors', 'ClassDefDeclaration',
  ]);
  assert.deepEqual(items[0], { type: 'ScriptNumber', value: num(7) });
  assert.deepEqual(items[2], { type: 'Include', file: 'sci.sh' });
  assert.deepEqual(items[3], { type: 'Include', file: 'game.sh' });
  assert.deepEqual(items[5], { type: 'Use', name: 'Obj' });
  assert.deepEqual(items[6].entries, [{ type: 'ExportEntry', name: 'Foo', slot: 0 }, { type: 'ExportEntry', name: 'rm7', slot: 1 }]);
  assert.deepEqual(items[7], { type: 'Define', name: 'MAX', value: 0x7fff, hex: true });
  assert.deepEqual(items[8], { type: 'Define', name: 'NEG', value: 0xfffe, negative: true });
  assert.deepEqual(items[9], { type: 'Define', name: 'BITS', value: 5, hex: true, raw: '%101' });
  assert.deepEqual(items[10], { type: 'Define', name: 'KEY', value: 3, raw: '`^c' });
  assert.equal(signedValue(items[8]), -2);
  assert.deepEqual(items[11], { type: 'Enum', start: num(10), entries: [{ type: 'EnumEntry', name: 'RED' }, { type: 'EnumEntry', name: 'GREEN' }] });
  assert.equal(items[12].start, null);
  assert.deepEqual(items[13].entries[0], { type: 'Synonym', mainWord: 'look', synonyms: ['examine', 'see'] });
  const vars = Object.fromEntries(items[14].variables.map((v) => [v.name, v]));
  assert.deepEqual(vars.a, { type: 'VariableDecl', name: 'a', size: 1, unspecifiedSize: true, initializers: [] });
  assert.deepEqual([vars.b.size, vars.b.unspecifiedSize], [4, false]);
  assert.deepEqual(vars.c.initializers, [num(3)]);
  assert.deepEqual([vars.d.size, vars.d.initializers.length], [2, 2]);
  assert.deepEqual([vars.e.size, vars.e.unspecifiedSize, vars.e.initializers.length], [3, true, 3], 'size follows the initializer list');
  assert.equal(vars.f.size, 'SIZE');
  assert.deepEqual(vars.g.initializers, [num(0xffff, { negative: true })]);
  assert.deepEqual(vars.h.initializers, [{ type: 'PropertyValue', kind: 'string', value: 'str' }]);
  assert.deepEqual([vars.i.size, vars.i.initializers], [3, [num(9)]]);
  assert.equal(items[15].public, true, 'public follows the export list');
  assert.deepEqual(items[16].names, ['Fwd1', 'Fwd2']);
  assert.deepEqual(items[17].entries[1], { type: 'ExternDeclaration', name: 'Other', scriptNumber: tok('SCRIPTNUM'), index: 1 });
  assert.deepEqual(items[18].entries[1], { type: 'GlobalDeclaration', name: 'gGame', index: 1, initialValue: num(5) });
  assert.deepEqual(items[19].entries[0], { type: 'SelectorDeclaration', name: 'x', index: 4 });
  assert.deepEqual(items[20], {
    type: 'ClassDefDeclaration', name: 'Obj', scriptNumber: 999, classNumber: 0, superNumber: 0xffff, file: 'system.sc',
    properties: [{ name: 'species', value: 0 }, { name: 'name', value: 4 }], methods: ['new', 'init'],
  });

  const index = indexScript(script);
  assert.deepEqual(index.scriptNumber.value, 7);
  assert.deepEqual(index.genText.value, 100);
  assert.deepEqual(index.includes, ['sci.sh', 'game.sh']);
  assert.deepEqual(index.uses, ['Main', 'Obj']);
  assert.deepEqual(index.defines.map((d) => [d.name, d.value]), [
    ['MAX', 0x7fff], ['NEG', 0xfffe], ['BITS', 5], ['KEY', 3], ['RED', 10], ['GREEN', 11], ['A', 0], ['B', 1],
  ]);
  assert.deepEqual(index.exports.map((e) => e.name), ['Foo', 'rm7']);
  assert.equal(index.locals.length, 9);
  assert.equal(index.procedures.length, 1);
  assert.deepEqual(index.procedureForwards, ['Fwd1', 'Fwd2']);
});

test('classes, instances, methods and procedures', () => {
  const script = ok(`
    (class Actor kindof Prop
      (properties x 0 y (+ 1 2) name {actor} -info- $8000)
      (methods init doit)
      (method (init theX &tmp i [buf 40] j) (= x theX))
      (procedure (Helper a b) (return (+ a b)))
      (method (doit))
    )
    (instance ego of Actor (properties view 5))
    (instance bare of Obj)
    (class Root)
  `);
  const [actor, ego, bare, root] = stripPositions(script.items);
  assert.equal(actor.type, 'ClassDefinition');
  assert.deepEqual([actor.name, actor.superClass, actor.isInstance], ['Actor', 'Prop', false]);
  assert.deepEqual(actor.properties.map((p) => p.name), ['x', 'y', 'name', '-info-']);
  assert.equal(actor.properties[1].value.type, 'BinaryOp');
  assert.deepEqual(actor.properties[3].value, num(0x8000, { hex: true }));
  assert.deepEqual(actor.methodForwards, ['init', 'doit']);
  assert.deepEqual(actor.methods.map((m) => m.name), ['init', 'doit']);
  assert.deepEqual(actor.methods[0].params, [{ type: 'FunctionParameter', name: 'theX' }]);
  assert.deepEqual(actor.methods[0].temps.map((t) => [t.name, t.size, t.unspecifiedSize]), [['i', 1, true], ['buf', 40, false], ['j', 1, true]]);
  assert.deepEqual(actor.procedures.map((p) => p.name), ['Helper']);
  assert.equal(actor.procedures[0].type, 'ProcedureDefinition');
  assert.deepEqual([ego.name, ego.superClass, ego.isInstance, ego.properties.length], ['ego', 'Actor', true, 1]);
  assert.deepEqual([bare.properties, bare.methods], [[], []]);
  assert.equal(root.superClass, '');
  const index = indexScript(script);
  assert.deepEqual(index.classes.map((c) => c.name), ['Actor', 'ego', 'bare', 'Root']);
  assert.deepEqual(index.procedures.map((p) => p.name), ['Helper']);
});

test('values', () => {
  assert.deepEqual(body('5 -5 $1f %11 `a foo -info- argc "res" {str} \'said/x\' #sel #sel: @buf [arr 2] @[arr i] &sizeof arr'), [
    num(5), num(0xfffb, { negative: true }), num(31, { hex: true }), num(3, { hex: true, raw: '%11' }), num(65, { raw: '`a' }),
    tok('foo'), tok('-info-'), tok('paramTotal'),
    { type: 'PropertyValue', kind: 'resourceString', value: 'res' },
    { type: 'PropertyValue', kind: 'string', value: 'str' },
    { type: 'PropertyValue', kind: 'said', value: 'said/x' },
    { type: 'PropertyValue', kind: 'selector', value: 'sel' },
    { type: 'PropertyValue', kind: 'selector', value: 'sel' },
    { type: 'PropertyValue', kind: 'pointer', value: 'buf' },
    { type: 'PropertyValue', kind: 'token', value: 'arr', indexer: num(2) },
    { type: 'PropertyValue', kind: 'pointer', value: 'arr', indexer: tok('i') },
    { type: 'PropertyValue', kind: 'arraySize', value: 'arr' },
  ]);
  // "-5x" is an identifier, exactly as in SCICompanion.
  assert.deepEqual(one('-5x'), tok('-5x'));
});

test('operators', () => {
  assert.deepEqual(one('(= x 1)'), { type: 'Assignment', operator: '=', target: { type: 'LValue', name: 'x', indexer: null }, value: num(1) });
  assert.deepEqual(one('(mod= [a (+ i 1)] 3)').target, {
    type: 'LValue', name: 'a', indexer: { type: 'BinaryOp', operator: '+', left: tok('i'), right: num(1) },
  });
  for (const op of ['+=', '-=', '*=', '/=', 'mod=', '&=', '|=', '^=', '>>=', '<<=']) assert.equal(one(`(${op} x 2)`).operator, op);
  assert.equal(one('(= argc 2)').target.name, 'paramTotal');
  // '-' is unary or binary by operand count.
  assert.deepEqual(one('(- x)'), { type: 'UnaryOp', operator: '-', operand: tok('x') });
  assert.deepEqual(one('(- x 1)'), { type: 'BinaryOp', operator: '-', left: tok('x'), right: num(1) });
  for (const op of ['~', 'not', '++', '--']) assert.deepEqual(one(`(${op} x)`), { type: 'UnaryOp', operator: op, operand: tok('x') });
  for (const op of ['>>', '<<', '/', 'mod']) assert.deepEqual(one(`(${op} a b)`), { type: 'BinaryOp', operator: op, left: tok('a'), right: tok('b') });
  // Associative operators nest to the right.
  for (const op of ['+', '*', '&', '|', '^', 'and', 'or']) {
    assert.deepEqual(one(`(${op} a b c d)`), {
      type: 'BinaryOp', operator: op, left: tok('a'),
      right: { type: 'BinaryOp', operator: op, left: tok('b'), right: { type: 'BinaryOp', operator: op, left: tok('c'), right: tok('d') } },
    });
    assert.deepEqual(one(`(${op} a b c)`), one(`(${op} a (${op} b c))`));
  }
  // Comparisons: two operands are a BinaryOp, more are a chain.
  for (const op of ['==', '!=', '<', '<=', '>', '>=', 'u<', 'u<=', 'u>', 'u>=']) {
    assert.deepEqual(one(`(${op} a b)`), { type: 'BinaryOp', operator: op, left: tok('a'), right: tok('b') });
    assert.deepEqual(one(`(${op} a b c)`), { type: 'NaryOp', operator: op, operands: [tok('a'), tok('b'), tok('c')] });
  }
});

test('sends and calls', () => {
  assert.deepEqual(one('(gEgo x?)'), {
    type: 'SendCall', name: 'gEgo', target: null, params: [{ type: 'SendParam', selector: 'x', isMethod: false, args: [] }],
  });
  assert.deepEqual(one('(gEgo init:)').params, [{ type: 'SendParam', selector: 'init', isMethod: true, args: [] }]);
  const multi = one('(self posn: 1 (+ a b), setMotion: MoveTo 5 6 self loop: 2)');
  assert.equal(multi.name, 'self');
  assert.deepEqual(multi.params.map((p) => [p.selector, p.args.length]), [['posn', 2], ['setMotion', 4], ['loop', 1]]);
  assert.deepEqual(one('(super init: &rest)').params[0].args, [{ type: 'Rest', name: '' }]);
  assert.deepEqual(one('(super init: a &rest b)').params[0].args, [tok('a'), { type: 'Rest', name: 'b' }]);
  const nested = one('((gCast at: 0) dispose:)');
  assert.equal(nested.name, '');
  assert.equal(nested.target.type, 'SendCall');
  assert.equal(one('([clients 4] cue:)').target.indexer.value, 4);
  assert.equal(one('(self -info-: 3)').params[0].selector, '-info-');
  assert.equal(one('(obj if: 1)').params[0].selector, 'if', 'keywords are fine as selectors');
  assert.deepEqual(one('(Print 1 {two} three)'), {
    type: 'ProcedureCall', name: 'Print', args: [num(1), { type: 'PropertyValue', kind: 'string', value: 'two' }, tok('three')],
  });
  assert.deepEqual(one('(Proc)'), { type: 'ProcedureCall', name: 'Proc', args: [] });
  // A send through a variable selector parses as a call (resolved by the compiler).
  assert.deepEqual(one('(obj sel &rest)'), { type: 'ProcedureCall', name: 'obj', args: [tok('sel'), { type: 'Rest', name: '' }] });
  assert.deepEqual(one('(-info- x?)').name, '-info-');
});

test('control flow', () => {
  assert.deepEqual(one('(if x (A) (B) else (C))'), {
    type: 'If', condition: tok('x'),
    thenBody: [{ type: 'ProcedureCall', name: 'A', args: [] }, { type: 'ProcedureCall', name: 'B', args: [] }],
    elseBody: [{ type: 'ProcedureCall', name: 'C', args: [] }],
  });
  assert.equal(one('(if x 1)').elseBody, null);
  assert.deepEqual(one('(if x else)').elseBody, []);
  assert.deepEqual(one('(cond ((== a 1) 10 11) (b) (else 30))'), {
    type: 'Cond',
    clauses: [
      { type: 'Case', value: { type: 'BinaryOp', operator: '==', left: tok('a'), right: num(1) }, isDefault: false, body: [num(10), num(11)] },
      { type: 'Case', value: tok('b'), isDefault: false, body: [] },
      { type: 'Case', value: null, isDefault: true, body: [num(30)] },
    ],
  });
  assert.deepEqual(one('(switch x (1 (A)) ((+ 1 1) 5) (else 9))'), {
    type: 'Switch', value: tok('x'), switchTo: false,
    cases: [
      { type: 'Case', value: num(1), isDefault: false, body: [{ type: 'ProcedureCall', name: 'A', args: [] }] },
      { type: 'Case', value: { type: 'BinaryOp', operator: '+', left: num(1), right: num(1) }, isDefault: false, body: [num(5)] },
      { type: 'Case', value: null, isDefault: true, body: [num(9)] },
    ],
  });
  assert.deepEqual(one('(switchto state ((A)) () (1 2))'), {
    type: 'Switch', value: tok('state'), switchTo: true,
    cases: [
      { type: 'Case', value: null, isDefault: false, body: [{ type: 'ProcedureCall', name: 'A', args: [] }] },
      { type: 'Case', value: null, isDefault: false, body: [] },
      { type: 'Case', value: null, isDefault: false, body: [num(1), num(2)] },
    ],
  });
  assert.deepEqual(one('(while (< i 3) (++ i))'), {
    type: 'While', condition: { type: 'BinaryOp', operator: '<', left: tok('i'), right: num(3) },
    body: [{ type: 'UnaryOp', operator: '++', operand: tok('i') }],
  });
  assert.deepEqual(one('(repeat (A))'), { type: 'Repeat', body: [{ type: 'ProcedureCall', name: 'A', args: [] }] });
  const loop = one('(for ((= i 0) (= j 1)) (< i 9) ((++ i)) (A) (B))');
  assert.deepEqual([loop.type, loop.init.length, loop.condition.operator, loop.step.length, loop.body.length], ['For', 2, '<', 1, 2]);
  assert.deepEqual(body('(break) (break 2) (continue) (continue 3) (breakif x) (breakif (A) 2) (contif x) (contif x 4)'), [
    { type: 'Break', levels: 1 }, { type: 'Break', levels: 2 }, { type: 'Continue', levels: 1 }, { type: 'Continue', levels: 3 },
    { type: 'BreakIf', condition: tok('x'), levels: 1 },
    { type: 'BreakIf', condition: { type: 'ProcedureCall', name: 'A', args: [] }, levels: 2 },
    { type: 'ContinueIf', condition: tok('x'), levels: 1 }, { type: 'ContinueIf', condition: tok('x'), levels: 4 },
  ]);
  assert.deepEqual(body('(return) (return (+ 1 2)) (return x)').map((r) => r.value && r.value.type), [null, 'BinaryOp', 'PropertyValue']);
});

test('asm blocks', () => {
  const asm = one(`(asm
      pushi 4
    start: push0
      lap x
      bnt start
      le?
      pushi #doit, 2
      &rest 1
      +ag 5
    )`);
  assert.equal(asm.type, 'AsmBlock');
  assert.deepEqual(asm.statements.map((s) => [s.label, s.name, s.args.length]), [
    ['', 'pushi', 1], ['start', 'push0', 0], ['', 'lap', 1], ['', 'bnt', 1], ['', 'le?', 0], ['', 'pushi', 2], ['', '&rest', 1], ['', '+ag', 1],
  ]);
  assert.deepEqual(asm.statements[5].args[0], { type: 'PropertyValue', kind: 'selector', value: 'doit' });
});

test('reference quirks are preserved', () => {
  // A two-element initializer that starts with a name reads as an indexed value (statement | array_init).
  const v = ok('(local a = [B 5] c = [1 2])').items[0].variables;
  assert.deepEqual(stripPositions(v[0].initializers), [{ type: 'PropertyValue', kind: 'token', value: 'B', indexer: num(5) }]);
  assert.equal(v[1].initializers.length, 2);
  // Keywords only need to be followed by a non-alphanumeric character.
  assert.equal(one('(return-1)').value.value, 0xffff);
  // Reserved words cannot be names; other form names can.
  assert.equal(one('(local 1)').type, 'ProcedureCall');
  assert.ok(parseScript('(procedure (Test) (= if 1))').errors.length > 0);
  // send params may be separated by optional commas, but not followed by a trailing one.
  assert.ok(parseScript('(procedure (Test) (a b: 1,))').errors.length > 0);
});

test('positions', () => {
  const src = '(procedure (Foo a)\n\t(= a (+ a 1)) ; inc\n\t(gEgo x: a)\n)\n';
  const { script } = parseScript(src);
  const proc = script.items[0];
  assert.deepEqual(proc.pos, { line: 1, col: 1, offset: 0 });
  assert.deepEqual(proc.end, { line: 4, col: 2, offset: src.lastIndexOf(')') + 1 });
  const [assign, send] = proc.body;
  assert.equal(src.slice(assign.pos.offset, assign.end.offset), '(= a (+ a 1))');
  assert.deepEqual([assign.pos.line, assign.pos.col], [2, 2]);
  assert.equal(src.slice(assign.value.pos.offset, assign.value.end.offset), '(+ a 1)');
  assert.equal(src.slice(assign.target.pos.offset, assign.target.end.offset), 'a');
  assert.equal(src.slice(send.pos.offset, send.end.offset), '(gEgo x: a)');
  assert.equal(src.slice(send.params[0].pos.offset, send.params[0].end.offset), 'x: a');
  assert.equal(src.slice(proc.params[0].pos.offset, proc.params[0].end.offset), 'a');
  assert.deepEqual(script.comments.map((c) => [c.text, c.kind, c.pos.line, c.pos.col, c.visualColumn]), [['; inc', 'positioned', 2, 16, 18]]);
  // Every node has a position, and children lie within their parents.
  walk(script, (node, parent) => {
    assert.ok(node.pos && node.end, node.type);
    assert.ok(node.end.offset >= node.pos.offset, node.type);
    if (parent) assert.ok(node.pos.offset >= parent.pos.offset && node.end.offset <= parent.end.offset, `${node.type} in ${parent.type}`);
  });
  const hit = nodeAtOffset(script, src.indexOf('1))'));
  assert.equal(hit.node.kind, 'number');
  assert.deepEqual(hit.ancestors.map((n) => n.type), ['Script', 'ProcedureDefinition', 'Assignment', 'BinaryOp']);
});

test('headers: restricted grammar and #ifdef', () => {
  const src = '(define A 1)\n#ifdef SCI_0\n(define B 2)\n(enum 5 C)\n#endif\n#ifdef SCI_1_1\n(define B 3)\n#endif\n(include other.sh)\n';
  const { script, errors } = parseScript(src, { filename: 'game.sh' });
  assert.deepEqual(errors, []);
  assert.equal(script.isHeader, true);
  assert.deepEqual(script.items.map((i) => i.type), ['Define', 'IfDef', 'IfDef', 'Include']);
  assert.deepEqual([script.items[1].name, script.items[1].items.length], ['SCI_0', 2]);
  const values = (defines) => Object.fromEntries(indexScript(script, { defines }).defines.map((d) => [d.name, d.value]));
  assert.deepEqual(values([]), { A: 1 });
  assert.deepEqual(values(['SCI_0']), { A: 1, B: 2, C: 5 });
  assert.deepEqual(values(new Set(['SCI_1_1'])), { A: 1, B: 3 });
  // Headers reject code, scripts reject #ifdef.
  const messages = (text, options) => parseScript(text, options).errors.map((e) => e.message);
  assert.match(messages('(instance a of B)', { isHeader: true })[0], /not allowed in a header/);
  assert.match(messages('(local x)', { filename: 'x.sh' })[0], /not allowed in a header/);
  assert.match(messages('#ifdef X\n(define A 1)\n#endif', { filename: 'x.sc' })[0], /#ifdef is only allowed in header/);
  assert.match(messages('#ifdef A\n#ifdef B\n#endif', { isHeader: true })[0], /Already in an #ifdef/);
  assert.match(messages('#endif', { isHeader: true })[0], /Not in an #ifdef/);
  assert.deepEqual(messages('(local x)', { filename: '110.shp' }), [], '.shp files are scripts');
});

// [name, source, expected message pattern, line, col, optional options]
const NEGATIVE = [
  ['missing ) at end of file', '(script# 1)\n(procedure (Foo)\n\t(Bar 1 2)\n', /Missing '\)': \(procedure Foo\) opened here on line 2 is never closed/, 2, 1],
  ['missing ) in a method', '(instance foo of Obj\n\t(properties x 1)\n\t(method (init)\n\t\t(if x (Print 1)\n\t)\n\t(method (doit)\n\t)\n)\n', /Expected '\)' to close \(method init\) opened on line 3 before this \(method/, 6, 2],
  ['missing ) before the next instance', '(instance a of B\n\t(method (init)\n\t\t(foo\n\t)\n)\n(instance c of D\n\t(properties)\n)\n', /Expected '\)' to close \(instance a\) opened on line 1 before this \(instance/, 6, 1],
  ['extra )', '(procedure (Foo) (return 1)))\n', /Unexpected '\)'/, 1, 29],
  ['operator without parentheses', '(procedure (Foo x)\n\t(= x + x 1)\n)\n', /Expected the value to assign to 'x', found '\+' \(operator expressions must begin with a parenthesis: "\(\+"\)/, 2, 7],
  ['statement without parentheses', '(procedure (Foo x)\n\tif x (return)\n)\n', /found 'if' \(statements must begin with a parenthesis: "\(if"\)/, 2, 2],
  ['operator without a space', '(procedure (Foo x)\n\t(= x (+x 1))\n)\n', /Operator '\+' must be followed by a space/, 2, 8],
  ['unterminated string', '(procedure (Foo)\n\t(Print "hello)\n)\n', /Unterminated string: missing closing "/, 2, 9],
  ['define needs an integer', '(define FOO bar)\n', /Expected integer value for define 'FOO'/, 1, 13],
  ['missing property value', '(instance foo of Obj\n\t(properties\n\t\tx 1\n\t\ty\n\t)\n)\n', /Expected a value for property 'y'/, 5, 2],
  ['else outside if', '(procedure (Foo x)\n\t(if x 1)\n\t(else 2)\n)\n', /"else" cannot appear here/, 3, 3],
  ['number too large', '(procedure (F) (return 99999))', /Number too large/, 1, 24],
  ['code at top level', '(= x 1)\n', /Expected a top-level keyword .* found '=': code must be inside/, 1, 2],
  ['method outside a class', '(method (x))\n', /\(method \.\.\.\) can only appear inside a \(class/, 1, 2],
  ['send without an object', '(procedure (F)\n\t(init: 1)\n)\n', /Missing the object to send 'init:' to/, 2, 3],
  ['comma without a selector', '(procedure (F)\n\t(gEgo x: 1, 5)\n)\n', /Expected another selector .* after ',', found '5'/, 2, 14],
  ['send target without selector', '(procedure (F)\n\t((gEgo x?) 5)\n)\n', /Expected a selector such as 'init:' or 'x\?' after the object of a send, found '5'/, 2, 13],
  ['wrong operand count', '(procedure (F)\n\t(/ 1 2 3)\n)\n', /Operator '\/' takes exactly two operands, but 3 were given/, 2, 9],
  ['missing operand', '(procedure (F)\n\t(not )\n)\n', /Operator 'not' takes exactly one operand, but none were given/, 2, 7],
  ['operator without operands', '(procedure (F)\n\t(+)\n)\n', /Operator '\+' is missing its operands/, 2, 3],
  ['word operator without a space', '(procedure (F)\n\t(not(x))\n)\n', /Operator 'not' must be followed by a space/, 2, 3],
  ['missing if condition', '(procedure (F) (if))', /Expected a condition after "if", found '\)'/, 1, 19],
  ['assignment to a number', '(procedure (F) (= 5 x))', /Expected a variable to assign to, found '5'/, 1, 19],
  ['unclosed array size', '(procedure (F &tmp [a 3)\n)\n', /Expected '\]' after the size of array 'a', found '\)'/, 1, 24],
  ['unclosed index', '(procedure (F)\n\t(= x [a 1)\n)\n', /Expected '\]' to close \[a \.\.\.\] opened on line 2, found '\)'/, 2, 11],
  ['empty parentheses', '(procedure (F) () )', /Empty parentheses/, 1, 16],
  ['break 0', '(procedure (F) (repeat (break 0)))', /Expected non-zero integer/, 1, 31],
  ['bad variable initializer', '(local a = )', /Script variables cannot be initialized with this type of value/, 1, 12],
  ['reserved word as a name', '(procedure (F) (public 1))', /\(public \.\.\.\) can only appear at the top level/, 1, 17],
  ['text outside a form', 'hello\n(define A 1)\n', /Expected '\(' to begin a top-level form .* found 'hello'/, 1, 1],
  ['switch case without parentheses', '(procedure (F)\n\t(switch x\n\t\t1 (Foo)\n\t)\n)', /Expected a '\(' to begin another case or '\)' to close \(switch\) opened on line 2, found '1'/, 3, 3],
  ['missing export slot', '(public Foo Bar 1)', /Expected the export slot number after 'Foo'/, 1, 13],
  ['properties not first', '(class A of B\n\t(method (m))\n\t(properties x 1)\n)', /\(properties \.\.\.\) must be the first thing inside \(class A/, 3, 3],
  ['unterminated said string', "(procedure (F) (Said 'look))", /Unterminated said string/, 1, 22],
  ['bad selector literal', '(procedure (F) (Foo # 5))', /Expected a selector name after '#'/, 1, 21],
  ['class in a header', '(define A 1)\n(class Foo of Bar)\n', /\(class \.\.\.\) is not allowed in a header file/, 2, 2, { filename: 'x.sh' }],
];

for (const [name, source, pattern, line, col, options] of NEGATIVE) {
  test(`error: ${name}`, () => {
    const { script, errors } = parseScript(source, options);
    assert.equal(script.type, 'Script');
    assert.ok(errors.length >= 1, 'an error is reported');
    const e = errors[0];
    assert.match(e.message, pattern);
    assert.deepEqual([e.line, e.col], [line, col], e.message);
    // offset agrees with line/col, and the error has an extent.
    const before = source.slice(0, e.offset).split('\n');
    assert.deepEqual([before.length, before[before.length - 1].length + 1], [e.line, e.col]);
    assert.ok(e.length >= 1 && e.offset + e.length <= source.length, `length ${e.length}`);
  });
}

test('error recovery reports several errors and keeps what parsed', () => {
  const src = [
    '(script# 1)',
    '(define BAD)', // error 1
    '(class A of B',
    '\t(method (a) (if))', // error 2
    '\t(method (b) (= 5 x))', // error 3
    '\t(method (c) (return))',
    ')',
    '(procedure (P) (Foo',  // error 4: P is never closed ... up to the next top-level form
    '(instance i of A (properties))',
    '(local x = )', // error 5
    '(define GOOD 2)',
  ].join('\n');
  const { script, errors } = parseScript(src);
  assert.deepEqual(errors.map((e) => e.line), [2, 4, 5, 9, 10]);
  assert.match(errors[3].message, /Expected '\)' to close \(procedure P\) opened on line 8 before this \(instance/);
  const names = script.items.map((i) => `${i.type}:${i.name || ''}`);
  assert.deepEqual(names, ['ScriptNumber:', 'ClassDefinition:A', 'ProcedureDefinition:P', 'ClassDefinition:i', 'Define:GOOD']);
  const cls = script.items[1];
  assert.deepEqual(cls.methods.map((m) => [m.name, !!m.incomplete]), [['a', true], ['b', true], ['c', false]]);
  assert.equal(cls.incomplete, true);
});

test('truncated input never throws and always reports an error or parses', () => {
  const src = `;;; Sierra Script 1.0 - (do not remove this comment)
(script# 5) (use Main)
(local [buf 20] = [1 2 3] x = {a string})
(class Foo of Bar
  (properties x 1 name "foo")
  (method (init a &tmp [t 3] u)
    (super init: a &rest)
    (switch (gEgo x?) (1 (cond ((== a 'said') (Print {hi})) (else (break 2)))) (else (for ((= u 0)) (< u 5) ((++ u)) (asm pushi 3
    lab: bnt lab))))
  )
)`;
  assert.deepEqual(parseScript(src).errors, []);
  for (let i = 0; i < src.length; i++) {
    const r = parseScript(src.slice(0, i));
    assert.equal(r.script.type, 'Script');
    for (const e of r.errors) assert.ok(e.offset >= 0 && e.offset <= i && e.line >= 1 && e.col >= 1, `prefix ${i}`);
  }
});

test('desugarStatement gives the forms SCICompanion compiles', () => {
  const d = (code) => stripPositions(desugarStatement(parseScript(`(procedure (T) ${code})`).script.items[0].body[0]));
  assert.deepEqual(d('(repeat (A))'), { type: 'While', condition: num(1), body: [{ type: 'ProcedureCall', name: 'A', args: [] }] });
  assert.deepEqual(d('(breakif x 2)'), { type: 'If', condition: tok('x'), thenBody: [{ type: 'Break', levels: 2 }], elseBody: null });
  assert.deepEqual(d('(contif x)'), { type: 'If', condition: tok('x'), thenBody: [{ type: 'Continue', levels: 1 }], elseBody: null });
  assert.deepEqual(d('(cond (a 1) (b 2) (else 3))'), {
    type: 'If', condition: tok('a'), thenBody: [num(1)],
    elseBody: [{ type: 'If', condition: tok('b'), thenBody: [num(2)], elseBody: [num(3)] }],
  });
  assert.deepEqual(d('(cond (a 1))'), { type: 'If', condition: tok('a'), thenBody: [num(1)], elseBody: null });
  assert.deepEqual(d('(cond (else 3))'), { type: 'CodeBlock', statements: [num(3)] });
  assert.deepEqual(d('(switchto x (1) (2))').cases.map((c) => c.value.value), [0, 1]);
  assert.equal(d('(switchto x (1) (2))').switchTo, false);
  assert.equal(d('(if x 1)').type, 'If');
});

test('traversal helpers', () => {
  const { script } = parseScript('(procedure (P a) (if (> a 1) (Print a) else (P (- a 1))))');
  const seen = [];
  walk(script, { enter(node) { seen.push(node.type); }, ProcedureCall(node) { if (node.name === 'Print') return false; return undefined; } });
  assert.deepEqual(seen, ['Script', 'ProcedureDefinition', 'FunctionParameter', 'If', 'BinaryOp', 'PropertyValue', 'PropertyValue',
    'ProcedureCall', 'ProcedureCall', 'BinaryOp', 'PropertyValue', 'PropertyValue']);
  assert.deepEqual(findAll(script, 'ProcedureCall').map((n) => n.name), ['Print', 'P']);
  assert.deepEqual(childrenOf(script.items[0]).map((n) => n.type), ['FunctionParameter', 'If']);
  for (const type of NODE_TYPES) assert.ok(Array.isArray(CHILD_KEYS[type]), type);
  // Every node type the parser can produce is in the catalogue.
  walk(script, (node) => assert.ok(CHILD_KEYS[node.type], node.type));

  const a = parseScript('(procedure (P)\n  (Foo 1   2))').script;
  const b = parseScript('(procedure (P) (Foo 1 2)) ; comment').script;
  assert.equal(astEqual(a.items, b.items), true, 'positions and layout do not matter');
  assert.equal(astEqual(a, b), false, 'comments do');
  assert.equal(astDiff(a, b).path, '<Script>.comments[0]');
  const c = parseScript('(procedure (P) (Foo 1 3))').script;
  assert.equal(astDiff(a.items, c.items).path, '[0]<ProcedureDefinition>.body[0]<ProcedureCall>.args[1]<PropertyValue>.value');

  const copy = structuredClone(c);
  transform(copy, (node) => (node.type === 'PropertyValue' && node.value === 3 ? [node, { ...node, value: 4 }] : undefined));
  assert.deepEqual(copy.items[0].body[0].args.map((n) => n.value), [1, 3, 4]);
});
