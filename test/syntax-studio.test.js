// The SCI Studio syntax parser, checked against the template games' sources (which are all
// written in that syntax), plus unit tests for its grammar quirks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  parseScript, parseStudioScript, detectLanguage, stripPositions, indexScript, walk, findAll, CHILD_KEYS,
} from '../src/lib/script/syntax/index.js';
import { vendorDir } from './helpers.js';
import { corpusFiles, relName, readSource, naiveTopLevelForms, countItems } from './syntax-corpus.js';

const tok = (value) => ({ type: 'PropertyValue', kind: 'token', value });
const num = (value, extra = {}) => ({ type: 'PropertyValue', kind: 'number', value, ...extra });

function body(code, version = 2) {
  const { script, errors } = parseStudioScript(`${version === 2 ? '(version 2)\n' : ''}(procedure (Test)\n${code}\n)`);
  assert.deepEqual(errors, [], code);
  return stripPositions(script.items[script.items.length - 1].body);
}
const one = (code, version) => body(code, version)[0];
/** Removes the code-block wrappers SCI Studio's parentheses create. */
const unwrap = (node) => (node.type === 'CodeBlock' && node.statements.length === 1 ? unwrap(node.statements[0]) : node);

test('corpus: every source file parses without errors and nothing is skipped', () => {
  const files = corpusFiles();
  assert.ok(files.length >= 130, `found ${files.length} source files`);
  const seen = new Set();
  let nodes = 0;
  for (const file of files) {
    const text = readSource(file);
    assert.equal(detectLanguage(text), 'studio', relName(file));
    const { script, errors } = parseScript(text, { filename: file, language: 'auto' });
    assert.deepEqual(errors, [], relName(file));
    assert.equal(script.language, 'studio');
    assert.equal(script.isHeader, /\.(sh|shm)$/.test(file), relName(file));
    // Strict check: the number of top-level forms equals what a naive parenthesis scan finds.
    const naive = naiveTopLevelForms(text, 'studio');
    assert.equal(naive.depth, 0, relName(file));
    assert.equal(countItems(script), naive.count, `${relName(file)}: top-level form count`);
    walk(script, (node) => {
      nodes++;
      seen.add(node.type);
      assert.ok(CHILD_KEYS[node.type], `unknown node type ${node.type}`);
      assert.ok(node.pos && node.end && node.end.offset >= node.pos.offset, `${relName(file)}: ${node.type} position`);
    });
  }
  assert.ok(nodes > 60000, `${nodes} nodes`);
  for (const type of ['ClassDefinition', 'MethodDefinition', 'ProcedureDefinition', 'SendCall', 'Switch', 'DoLoop', 'For', 'While',
    'AsmBlock', 'Exports', 'Locals', 'IfDef', 'Rest', 'Return', 'Break', 'UnaryOp', 'BinaryOp', 'Assignment', 'CodeBlock']) {
    assert.ok(seen.has(type), `corpus exercises ${type}`);
  }
});

for (const game of ['SCI0', 'SCI1.1']) {
  test(`${game} Main.sc: structure matches the source`, () => {
    const file = join(vendorDir, 'TemplateGame', game, 'src', 'Main.sc');
    const text = readSource(file);
    const { script, errors } = parseScript(text, { filename: file, language: 'auto' });
    assert.deepEqual(errors, []);
    const index = indexScript(script);
    // Expectations extracted from the text with regular expressions, independently of the parser.
    const lines = text.split(/\r?\n/);
    const grab = (re) => lines.map((l) => re.exec(l)).filter(Boolean);
    const classLines = grab(/^\((instance|class)\s+(public\s+)?(\{[^}]*\}|\w+)\s*(?:of\s+(\w+))?/);
    assert.deepEqual(
      index.classes.map((c) => [c.isInstance ? 'instance' : 'class', c.public, c.name, c.superClass]),
      classLines.map((m) => [m[1], !!m[2], m[3].replace(/^\{|\}$/g, ''), m[4] || '']),
    );
    const procLines = grab(/^\(procedure\s+(public\s+)?\((\w+)([^)]*)\)/);
    assert.deepEqual(
      index.procedures.map((p) => [p.public, p.name, p.params.map((x) => x.name)]),
      procLines.map((m) => [!!m[1], m[2], m[3].trim().split(/\s+/).filter(Boolean)]),
    );
    assert.equal(findAll(script, 'MethodDefinition').length, grab(/^\s+\(method\s+\(/).length);
    assert.deepEqual(index.includes, grab(/^\(include\s+"([^"]+)"\)/).map((m) => m[1]));
    assert.deepEqual(index.uses, grab(/^\(use\s+"([^"]+)"\)/).map((m) => m[1]));
    assert.ok(index.classes.length >= 11 && index.procedures.length >= 15);

    if (game === 'SCI0') {
      assert.equal(index.syntaxVersion, 1);
      assert.deepEqual(stripPositions(index.scriptNumber), tok('MAIN_SCRIPT'));
      assert.deepEqual(index.exports, [], 'version 1 scripts mark exports with "public"');
      assert.equal(index.procedures.filter((p) => p.public).length, 16);
      assert.deepEqual(index.classes.filter((c) => c.public).map((c) => c.name), ['Template']);
      assert.equal(index.classes.at(-1).name, 'Test Object', 'names in {braces} may contain anything');
      const locals = Object.fromEntries(index.locals.map((v) => [v.name, stripPositions(v)]));
      assert.deepEqual(index.locals.slice(0, 5).map((v) => v.name), ['gEgo', 'gGame', 'gRoom', 'gSpeed', 'gQuitGame']);
      assert.deepEqual(locals.gEgo, { type: 'VariableDecl', name: 'gEgo', size: 1, unspecifiedSize: true, initializers: [] });
      assert.deepEqual(locals.gQuitGame.initializers, [tok('FALSE')]);
      assert.deepEqual(locals.gNormalCursor.initializers, [num(999)]);
      assert.deepEqual(locals.gLoadingCursor.initializers, [num(997)]);
    } else {
      assert.equal(index.syntaxVersion, 2);
      assert.deepEqual(stripPositions(index.scriptNumber), num(0));
      const exportLines = grab(/^\s+(\d+)\s+(\w+)\s*$/).slice(0, index.exports.length);
      assert.deepEqual(index.exports.map((e) => [e.slot, e.name]), exportLines.map((m) => [Number(m[1]), m[2]]));
      assert.deepEqual([index.exports[0].slot, index.exports[0].name], [0, 'SQ5']);
      assert.ok(index.exports.length >= 14);
      const sq5 = index.classes.find((c) => c.name === 'SQ5');
      assert.deepEqual([sq5.isInstance, sq5.superClass, sq5.public], [false, 'Game', true]);
      assert.ok(sq5.methods.some((m) => m.name === 'init') && sq5.methods.some((m) => m.name === 'handleEvent'));
      assert.deepEqual(index.locals.slice(0, 3).map((v) => v.name), ['gEgo', 'gGame', 'gRoom']);
      // Arrays and initialized globals.
      const arrays = index.locals.filter((v) => !v.unspecifiedSize);
      assert.ok(arrays.length > 0 && arrays.every((v) => typeof v.size === 'number' && v.size > 1));
      assert.ok(index.locals.filter((v) => v.initializers.length === 1).length > 10);
    }
    // Comments are collected too.
    assert.ok(script.comments.length > 50);
    assert.equal(script.comments.filter((c) => !/^(\/\/|\/\*)/.test(c.text)).length, 0);
  });
}

test('headers: sci.sh uses #ifdef, .shm are headers, .shp may declare locals', () => {
  const sci = readSource(join(vendorDir, 'CompileInclude', 'sci.sh'));
  const { script, errors } = parseScript(sci, { filename: 'sci.sh', language: 'auto' });
  assert.deepEqual(errors, []);
  assert.equal(script.isHeader, true);
  const ifdefs = script.items.filter((i) => i.type === 'IfDef');
  assert.deepEqual([...new Set(ifdefs.map((i) => i.name))].sort(), ['SCI_0', 'SCI_1_1']);
  assert.equal(ifdefs.length, (sci.match(/^\s*#ifdef/gm) || []).length);
  const names = (defines) => new Set(indexScript(script, { defines }).defines.map((d) => d.name));
  const sci0 = names(['SCI_0']);
  const sci11 = names(['SCI_1_1']);
  assert.ok(sci0.has('TRUE') && sci11.has('TRUE'));
  assert.ok(sci0.has('ENABLED') && !sci11.has('ENABLED'));
  assert.ok(sci11.has('rsMESSAGE') && !sci0.has('rsMESSAGE'));
  const allDefines = (sci.match(/^\s*\(define\s/gm) || []).length;
  assert.equal(findAll(script, 'Define').length, allDefines);
  assert.equal(indexScript(script).defines.length, allDefines - ifdefs.reduce((n, i) => n + i.items.length, 0));
  assert.deepEqual(indexScript(script).includes, ['keys.sh']);

  const shp = parseScript(readSource(join(vendorDir, 'TemplateGame', 'SCI1.1', 'poly', '110.shp')), { filename: '110.shp', language: 'auto' });
  assert.deepEqual(shp.errors, []);
  const poly = indexScript(shp.script).locals[0];
  assert.deepEqual([poly.name, poly.size, poly.unspecifiedSize, poly.initializers.length], ['P_Default110', 11, false, 11]);
  assert.deepEqual(stripPositions(poly.initializers.slice(0, 3)), [num(1), tok('PContainedAccess'), num(4)]);

  const shm = parseScript(readSource(join(vendorDir, 'TemplateGame', 'SCI1.1', 'msg', '0.shm')), { filename: '0.shm', language: 'auto' });
  assert.deepEqual(shm.errors, []);
  assert.ok(indexScript(shm.script).defines.some((d) => d.name === 'N_GAMEINFO' && d.value === 1));
  // Code is not allowed in a header.
  assert.equal(parseStudioScript('(instance a of B)', { filename: 'x.sh' }).errors.length, 1);
});

test('statements need no parentheses; parentheses make code blocks', () => {
  assert.deepEqual(body('= x 5 Foo(1 2) return x'), [
    { type: 'Assignment', operator: '=', target: { type: 'LValue', name: 'x', indexer: null }, value: num(5) },
    { type: 'ProcedureCall', name: 'Foo', args: [num(1), num(2)] },
    { type: 'Return', value: tok('x') },
  ]);
  assert.deepEqual(one('(= x (+ y 1))'), {
    type: 'CodeBlock',
    statements: [{
      type: 'Assignment', operator: '=', target: { type: 'LValue', name: 'x', indexer: null },
      value: { type: 'CodeBlock', statements: [{ type: 'BinaryOp', operator: '+', left: tok('y'), right: num(1) }] },
    }],
  });
  assert.deepEqual(body('++i --i not x bnot x neg x').map((n) => n.operator), ['++', '--', 'not', '~', '-']);
  assert.deepEqual(body('<> a b  >=u a b  % a b  <u a b').map((n) => n.operator), ['!=', 'u>=', 'mod', 'u<']);
  assert.equal(one('%= x 2').operator, 'mod=');
  assert.deepEqual(one('= arr[i] buf[2]'), {
    type: 'Assignment', operator: '=', target: { type: 'LValue', name: 'arr', indexer: tok('i') },
    value: { type: 'PropertyValue', kind: 'token', value: 'buf', indexer: num(2) },
  });
  assert.deepEqual(body('@buf #sel "str" \'said\' -3 $10 {a-b} paramTotal'), [
    { type: 'PropertyValue', kind: 'pointer', value: 'buf' },
    { type: 'PropertyValue', kind: 'selector', value: 'sel' },
    { type: 'PropertyValue', kind: 'string', value: 'str' },
    { type: 'PropertyValue', kind: 'said', value: 'said' },
    num(0xfffd, { negative: true }), num(16, { hex: true }), tok('a-b'), tok('paramTotal'),
  ]);
});

test('sends', () => {
  const send = (code) => unwrap(one(code));
  assert.deepEqual(send('(send gEgo:x)'), {
    type: 'SendCall', name: 'gEgo', target: null, rest: null, sendKeyword: true,
    params: [{ type: 'SendParam', selector: 'x', isMethod: false, args: [] }],
  });
  assert.equal(send('(self:init())').sendKeyword, undefined);
  assert.deepEqual(send('(self:init())').params, [{ type: 'SendParam', selector: 'init', isMethod: true, args: [] }]);
  const multi = send('(send gEgo:posn(1 2) setMotion(MoveTo 5 6) view)');
  assert.deepEqual(multi.params.map((p) => [p.selector, p.isMethod, p.args.length]), [['posn', true, 2], ['setMotion', true, 3], ['view', false, 0]]);
  assert.deepEqual(send('(super:init(rest params))').params[0].args, [{ type: 'Rest', name: 'params' }]);
  assert.deepEqual(send('(send obj:foo(4) rest params)').rest, { type: 'Rest', name: 'params' });
  assert.deepEqual(send('(send flakes[i]:x)').target, { type: 'PropertyValue', kind: 'token', value: 'flakes', indexer: tok('i') });
  assert.equal(unwrap(send('(send (send gCast:at(0)):dispose())').target).type, 'SendCall');
  assert.equal(send('(send theItem:(checkState(1)))').params[0].selector, 'checkState');
  assert.equal(send('({b-thing}:doit())').name, 'b-thing');
  // The colon must directly follow the object.
  assert.equal(parseStudioScript('(procedure (T) (send gEgo :x))').errors.length, 1);
});

test('conditions: infix and / or, grouping only in version 2', () => {
  const cond = (code, version) => one(`(if (${code}) A())`, version).condition;
  const and = (left, right) => ({ type: 'BinaryOp', operator: 'and', left, right });
  const or = (left, right) => ({ type: 'BinaryOp', operator: 'or', left, right });
  assert.deepEqual(cond('a'), tok('a'));
  assert.deepEqual(cond('a and b or c and d'), or(and(tok('a'), tok('b')), and(tok('c'), tok('d'))), 'and binds tighter');
  assert.deepEqual(cond('a and (b or c)', 2), and(tok('a'), or(tok('b'), tok('c'))));
  assert.deepEqual(cond('a and (b or c)', 1), or(and(tok('a'), tok('b')), tok('c')), 'version 1 ignores the parentheses');
  assert.deepEqual(cond('== a 1'), { type: 'BinaryOp', operator: '==', left: tok('a'), right: num(1) });
  assert.equal(cond('not Foo(1)').operand.type, 'ProcedureCall');
});

test('control flow', () => {
  assert.deepEqual(one('(if (x) A() B())(else C())'), {
    type: 'If', condition: tok('x'),
    thenBody: [{ type: 'ProcedureCall', name: 'A', args: [] }, { type: 'ProcedureCall', name: 'B', args: [] }],
    elseBody: [{ type: 'ProcedureCall', name: 'C', args: [] }],
  });
  assert.equal(one('(if (x) A())').elseBody, null);
  assert.deepEqual(one('(while (x) A())'), { type: 'While', condition: tok('x'), body: [{ type: 'ProcedureCall', name: 'A', args: [] }] });
  assert.deepEqual(one('(do A() ) while (x)'), { type: 'DoLoop', body: [{ type: 'ProcedureCall', name: 'A', args: [] }], condition: tok('x') });
  const loop = one('(for (= i 0) (< i 5) (++i) A() break)');
  assert.deepEqual([loop.type, loop.init.length, loop.condition.operator, loop.step.length, loop.body.map((n) => n.type)],
    ['For', 1, '<', 1, ['ProcedureCall', 'Break']]);
  const sw = one('(switch (x) (case 1 A()) (case B C()) (default D()))');
  assert.deepEqual([sw.type, sw.switchTo, unwrap(sw.value)], ['Switch', false, tok('x')]);
  assert.deepEqual(sw.cases.map((c) => [c.isDefault, c.value && c.value.value, c.body.length]), [[false, 1, 1], [false, 'B', 1], [true, null, 1]]);
  assert.deepEqual(body('return return(5) (return)').map((r) => r.type), ['Return', 'CodeBlock']);
});

test('functions, classes and top-level forms', () => {
  const src = `(version 2)
(include "sci.sh")
(use "Main")
(script 42)
(exports 0 rm42 1 Helper)
(define FOO $20)
(synonyms 'examine' = 'look')
(local a b[3] c = 5 d[2] = (1 2) e = (7 8 9) s = "text")
(string msg = "hello")
(instance public rm42 of Rm
  (properties picture 42 name "room" {b-moveCnt} 0)
  (method (init a b)
    (var i, buf[20], j = 5, k = SOME_DEFINE)
    (super:init(rest b))
  )
)
(class Thing
  (method (doit) return)
)
(procedure public (Helper x) of Thing (var t) = t x)
(procedure (Plain))
`;
  const { script, errors } = parseStudioScript(src, { filename: 'rm42.sc' });
  assert.deepEqual(errors, []);
  assert.equal(script.syntaxVersion, 2);
  const index = indexScript(script);
  assert.deepEqual(stripPositions(index.scriptNumber), num(42));
  assert.deepEqual(index.exports.map((e) => [e.slot, e.name]), [[0, 'rm42'], [1, 'Helper']]);
  assert.deepEqual(index.defines.map((d) => [d.name, d.value, d.hex]), [['FOO', 32, true]]);
  assert.deepEqual(stripPositions(index.synonyms), [{ type: 'Synonym', mainWord: 'look', synonyms: ['examine'] }]);
  assert.deepEqual(index.locals.map((v) => [v.name, v.size, v.unspecifiedSize, v.initializers.length]), [
    ['a', 1, true, 0], ['b', 3, false, 0], ['c', 1, true, 1], ['d', 2, false, 2], ['e', 3, true, 3], ['s', 1, true, 1],
  ]);
  assert.deepEqual(index.strings.map((v) => v.name), ['msg']);
  const [room, thing] = index.classes;
  assert.deepEqual([room.name, room.superClass, room.isInstance, room.public], ['rm42', 'Rm', true, true]);
  assert.deepEqual(stripPositions(room.properties), [
    { type: 'ClassProperty', name: 'picture', value: num(42) },
    { type: 'ClassProperty', name: 'name', value: { type: 'PropertyValue', kind: 'string', value: 'room' } },
    { type: 'ClassProperty', name: 'b-moveCnt', value: num(0) },
  ]);
  const init = room.methods[0];
  assert.deepEqual(init.params.map((p) => p.name), ['a', 'b']);
  assert.deepEqual(init.temps.map((t) => [t.name, t.size, t.initializers.length]), [['i', 1, 0], ['buf', 20, 0], ['j', 1, 1], ['k', 1, 1]]);
  assert.deepEqual([thing.superClass, thing.isInstance, thing.public], ['', false, false]);
  assert.deepEqual(index.procedures.map((p) => [p.name, p.public, p.class]), [['Helper', true, 'Thing'], ['Plain', false, '']]);
});

test('asm blocks', () => {
  const asm = one(`(asm
      pushi 4 // comment
    code_1: push0
      lap param1
      eq?
      bnt code_1
      calle Foo, 6
    )`);
  assert.equal(asm.type, 'AsmBlock');
  assert.deepEqual(asm.statements.map((s) => [s.label, s.name, s.args.length]), [
    ['', 'pushi', 1], ['code_1', 'push0', 0], ['', 'lap', 1], ['', 'eq?', 0], ['', 'bnt', 1], ['', 'calle', 2],
  ]);
});

test('errors: the furthest failure is reported, and parsing continues with the next form', () => {
  const cases = [
    ['(procedure (Foo)\n  = x\n)\n(define A 1)', /Expected argument, found '\)'/, 3, 1],
    ['(procedure (Foo)\n  Bar(1 2\n', /reached the end of the file/, 3, 1],
    ['(instance foo\n  (properties x 1)\n)', /Expected "of", found '\('/, 2, 3],
    ['(define FOO bar)', /Expected integer value, found 'bar'/, 1, 13],
    ['(frobnicate 1)', /Expected keyword, found 'frobnicate'/, 1, 2],
    ['(procedure (Foo)\n  (var a b)\n)', /Expected "\)", found 'b'/, 2, 10],
    ['(procedure (Foo)\n  (switch (x) (1 2))\n)', /Expected 'case' or 'default' keyword, found '1'/, 2, 16],
    ['(version 3)', /The only acceptable version values are 1 and 2/, 1, 10],
    ['hello', /Expected "\(", found 'hello'/, 1, 1],
  ];
  for (const [source, pattern, line, col] of cases) {
    const { script, errors } = parseStudioScript(source);
    assert.equal(errors.length, 1, source);
    assert.match(errors[0].message, pattern);
    assert.deepEqual([errors[0].line, errors[0].col], [line, col], errors[0].message);
    assert.equal(script.type, 'Script');
  }
  const multi = parseStudioScript('(define A)\n(define B 2)\n(procedure (P) = )\n(define C 3)\n');
  assert.deepEqual(multi.errors.map((e) => e.line), [1, 3]);
  assert.deepEqual(multi.script.items.map((i) => i.name), ['B', 'C']);
  // Truncated input never throws.
  const src = readSource(join(vendorDir, 'TemplateGame', 'SCI0', 'src', 'Main.sc'));
  for (let i = 0; i < src.length; i += 211) assert.equal(parseStudioScript(src.slice(0, i)).script.type, 'Script');
});
