// The source formatter and the SCI Studio -> SCI Script converter. The corpus tests tie everything
// together: Studio parser -> converter -> formatter -> SCI Script parser must come back to the same
// tree, and formatting must be stable.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseScript, parseStudioScript, formatScript, formatNode, convertStudioToSci, convertToSciSyntax, sugarScript,
  astDiff, astEqual, stripPositions, detectLanguage, escapeSciString, cleanToken, numberText, findAll, walk,
  LANGUAGE_MARKER_COMMENT, Scanner, indexScript, numberValue, tokenValue, stringValue, tokenize,
} from '../src/lib/script/syntax/index.js';
import { corpusFiles, relName, readSource, convertedFile, naiveTopLevelForms, countItems } from './syntax-corpus.js';

/** format(parse(src)) without the language marker; also asserts the round-trip property. */
function fmt(src, options = {}) {
  const first = parseScript(src, options);
  assert.deepEqual(first.errors, [], src);
  const out = formatScript(first.script, { languageMarker: false });
  const second = parseScript(out, options);
  assert.deepEqual(second.errors, [], out);
  assert.equal(astDiff(first.script, second.script), null, `round trip of:\n${out}`);
  assert.equal(formatScript(second.script, { languageMarker: false }), out, 'formatting is idempotent');
  return out;
}
const lines = (...l) => `${l.join('\n')}\n`;

test('short constructs stay on one line, long ones are broken up', () => {
  assert.equal(fmt('(procedure (P a b &tmp c) (if (and (== a 1) (!= b 2)) (Print {short}) else (Print {other})) (gEgo view: 1 posn: 10 20) (return (if a 1 else 2)))'), lines(
    '(procedure (P a b &tmp c)',
    '\t(if (and (== a 1) (!= b 2))',
    '\t\t(Print {short})',
    '\telse',
    '\t\t(Print {other})',
    '\t)',
    '\t(gEgo view: 1 posn: 10 20)',
    '\t(return (if a 1 else 2))',
    ')',
  ));
  assert.equal(fmt('(procedure (P) (if (and (== aLongVariableName 1) (!= anotherLongVariableName 2) (SomeProcedure withArgs)) (Print {short})) (= c (SomeProcedure withALongListOfArguments thatWillNotFit onOneLineBecauseItIsTooLong 12345)))'), lines(
    '(procedure (P)',
    '\t(if',
    '\t\t(and',
    '\t\t\t(== aLongVariableName 1)',
    '\t\t\t(!= anotherLongVariableName 2)',
    '\t\t\t(SomeProcedure withArgs)',
    '\t\t)',
    '\t\t(Print {short})',
    '\t)',
    '\t(= c',
    '\t\t(SomeProcedure',
    '\t\t\twithALongListOfArguments',
    '\t\t\tthatWillNotFit',
    '\t\t\tonOneLineBecauseItIsTooLong',
    '\t\t\t12345',
    '\t\t)',
    '\t)',
    ')',
  ));
  assert.equal(fmt('(procedure (P) (gEgo setMotion: MoveTo 100 120 self, setLoop: 2, setCycle: Walk, init:, yourself:))'), lines(
    '(procedure (P)',
    '\t(gEgo',
    '\t\tsetMotion: MoveTo 100 120 self',
    '\t\tsetLoop: 2',
    '\t\tsetCycle: Walk',
    '\t\tinit:',
    '\t\tyourself:',
    '\t)',
    ')',
  ));
});

test('loops, switch and cond are always multi-line', () => {
  assert.equal(fmt('(procedure (P a &tmp c) (switch a (1 (Print {one})) (2 (Print {two}) (Print {and more for the second case})) (else (return))) (switchto a ((A)) ((B) (C))) (for ((= c 0)) (< c 10) ((++ c)) (Print c)) (while a (-- a)) (repeat (breakif a) (contif (== a 2) 2) (break 2) (continue)) (cond ((== a 1) (A)) (a) (else (B) (C))))'), lines(
    '(procedure (P a &tmp c)',
    '\t(switch a',
    '\t\t(1 (Print {one}))',
    '\t\t(2',
    '\t\t\t(Print {two})',
    '\t\t\t(Print {and more for the second case})',
    '\t\t)',
    '\t\t(else (return))',
    '\t)',
    '\t(switchto a',
    '\t\t((A))',
    '\t\t((B) (C))',
    '\t)',
    '\t(for ((= c 0)) (< c 10) ((++ c))',
    '\t\t(Print c)',
    '\t)',
    '\t(while a',
    '\t\t(-- a)',
    '\t)',
    '\t(repeat',
    '\t\t(breakif a)',
    '\t\t(contif (== a 2) 2)',
    '\t\t(break 2)',
    '\t\t(continue)',
    '\t)',
    '\t(cond',
    '\t\t((== a 1) (A))',
    '\t\t(a)',
    '\t\t(else (B) (C))',
    '\t)',
    ')',
  ));
});

test('top-level forms and classes', () => {
  const src = `(script# 7) (include sci.sh) (use Main) (use "odd name") (text# 100)
    (public Foo 0 rm7 1)
    (define MAX $7fff) (define NEG -2) (define BITS %101) (define KEY \`^c)
    (enum 10 RED GREEN) (synonyms (look examine see))
    (local a [b 4] c = 3 [d 2] = [1 2] e = [5 6 7] [f SIZE] [g 3] = 9)
    (class Thing kindof Obj (properties x 0 name {thing}) (methods init) (method (init a &tmp [buf 10] i) (super init: &rest)) (procedure (Helper) (return)))
    (instance rm7 of Thing)`;
  assert.equal(fmt(src), lines(
    '(script# 7)',
    '(include sci.sh)',
    '(use Main)',
    '(use "odd name")',
    '(text# 100)',
    '',
    '(public',
    '\tFoo 0',
    '\trm7 1',
    ')',
    '',
    '(define MAX $7fff)',
    '(define NEG -2)',
    '(define BITS %101)',
    '(define KEY `^c)',
    '',
    '(enum 10',
    '\tRED',
    '\tGREEN',
    ')',
    '',
    '(synonyms',
    '\t(look examine see)',
    ')',
    '',
    '(local',
    '\ta',
    '\t[b 4]',
    '\tc = 3',
    '\t[d 2] = [1 2]',
    '\te = [5 6 7]',
    '\t[f SIZE]',
    '\t[g 3] = [9]',
    ')',
    '',
    '(class Thing of Obj',
    '\t(properties',
    '\t\tx 0',
    '\t\tname {thing}',
    '\t)',
    '',
    '\t(methods init)',
    '',
    '\t(method (init a &tmp [buf 10] i)',
    '\t\t(super init: &rest)',
    '\t)',
    '',
    '\t(procedure (Helper)',
    '\t\t(return)',
    '\t)',
    ')',
    '',
    '(instance rm7 of Thing',
    '\t(properties)',
    ')',
  ));
  assert.equal(fmt('(define A 1)\n#ifdef SCI_0\n(define B 2)\n#endif\n(include x.sh)', { filename: 'x.sh' }), lines(
    '(define A 1)', '', '#ifdef SCI_0', '(define B 2)', '#endif', '', '(include x.sh)',
  ));
});

test('values, operators and asm', () => {
  assert.equal(fmt('(procedure (P) (Foo 5 -5 $1f %11 `a `@x argc "res str" {brace str} \'said/x\' #sel @buf [arr 2] @[arr i] &sizeof arr &rest) (Foo &rest p))'), lines(
    '(procedure (P)',
    '\t(Foo',
    '\t\t5',
    '\t\t-5',
    '\t\t$001f',
    '\t\t%11',
    '\t\t`a',
    '\t\t`@x',
    '\t\targc',
    '\t\t"res str"',
    '\t\t{brace str}',
    "\t\t'said/x'",
    '\t\t#sel',
    '\t\t@buf',
    '\t\t[arr 2]',
    '\t\t@[arr i]',
    '\t\t&sizeof arr',
    '\t\t&rest',
    '\t)',
    '\t(Foo &rest p)',
    ')',
  ));
  assert.equal(fmt('(procedure (P) (+ a b c) (+ (+ a b) c) (^ a (^ b c)) (- a) (- a b) (< a b c) (u>= a b) (mod= [x 2] 3) (not (~ a)) (++ [x i]))'), lines(
    '(procedure (P)',
    '\t(+ a b c)',
    '\t(+ (+ a b) c)',
    '\t(^ a b c)',
    '\t(- a)',
    '\t(- a b)',
    '\t(< a b c)',
    '\t(u>= a b)',
    '\t(mod= [x 2] 3)',
    '\t(not (~ a))',
    '\t(++ [x i])',
    ')',
  ));
  assert.equal(fmt('(procedure (P) ((gCast at: 0) dispose:) ([clients 4] cue:) (gEgo x?) (self -info-:) (obj sel &rest))'), lines(
    '(procedure (P)',
    '\t((gCast at: 0) dispose:)',
    '\t([clients 4] cue:)',
    '\t(gEgo x?)',
    '\t(self -info-:)',
    '\t(obj sel &rest)',
    ')',
  ));
  assert.equal(fmt('(procedure (P) (asm pushi 4 lab: push0 lap x bnt lab le? pushi #doit, 2))'), lines(
    '(procedure (P)',
    '\t(asm',
    '\t\tpushi    4',
    'lab:',
    '\t\tpush0',
    '\t\tlap      x',
    '\t\tbnt      lab',
    '\t\tle?',
    '\t\tpushi    #doit, 2',
    '\t)',
    ')',
  ));
});

test('comments keep their place and kind; blank lines are kept (at most one)', () => {
  const src = lines(
    '; leading',
    '',
    '(define A 1)   ; one',
    '(define B 2)   ; two',
    '',
    '',
    ';;; left',
    '(procedure (P) ; sig',
    '\t; before',
    '\t(Foo) ; after foo',
    '\t(Bar',
    '\t\t1 ; first arg',
    '\t\t2',
    '\t)',
    '',
    '\t(if a ; cond',
    '\t\t(B)',
    '\telse ; else comment',
    '\t\t(C)',
    '\t\t; end of else',
    '\t)',
    '\t; last',
    ')',
    '; eof',
  );
  assert.equal(fmt(src), src.replace('\n\n\n', '\n\n'));
  // A comment inside a construct keeps the construct from being joined onto one line.
  assert.equal(fmt('(procedure (P)\n(Foo a ; why\n b)\n(Foo a b) ; fine\n)'), lines(
    '(procedure (P)', '\t(Foo', '\t\ta ; why', '\t\tb', '\t)', '\t(Foo a b) ; fine', ')',
  ));
  // Badly indented input is normalized; comment text is untouched.
  assert.equal(fmt('(instance x of Y\n(properties\n   a 1    ;   spaced   out\n)\n      ;; doc\n(method (m)\n;;; flush left\n(return)))'), lines(
    '(instance x of Y',
    '\t(properties',
    '\t\ta 1 ;   spaced   out',
    '\t)',
    '',
    '\t;; doc',
    '\t(method (m)',
    ';;; flush left',
    '\t\t(return)',
    '\t)',
    ')',
  ));
  // Comments are never lost, whatever the layout.
  const messy = '(procedure ; a\n (P ; b\n x ; c\n &tmp ; d\n y) ; e\n (= ; f\n x ; g\n 1) ; h\n (gEgo ; i\n x: ; j\n 1 ; k\n y?) ; l\n) ; m';
  const parsed = parseScript(messy.replace(' y?)', ')'));
  assert.deepEqual(parsed.errors, []);
  const out = formatScript(parsed.script, { languageMarker: false });
  const again = parseScript(out);
  assert.deepEqual(again.errors, []);
  assert.deepEqual(again.script.comments.map((c) => c.text), parsed.script.comments.map((c) => c.text));
  assert.equal(astEqual(again.script.items, parsed.script.items), true);
  assert.equal(formatScript(parsed.script, { languageMarker: false, comments: false }).includes(';'), false);
});

test('language marker', () => {
  const { script } = parseScript('(script# 1)\n');
  assert.equal(formatScript(script), `${LANGUAGE_MARKER_COMMENT}\n(script# 1)\n`);
  assert.equal(detectLanguage(formatScript(script)), 'sci');
  assert.equal(formatScript(script, { languageMarker: false }), '(script# 1)\n');
  // Already there: not added again, so marked sources round-trip exactly.
  const marked = `${LANGUAGE_MARKER_COMMENT}\n(script# 1)\n`;
  assert.equal(formatScript(parseScript(marked).script), marked);
  assert.equal(formatScript(parseScript('(script# 1)').script, { indent: '  ', newline: '\r\n' }), `${LANGUAGE_MARKER_COMMENT}\r\n(script# 1)\r\n`);
  assert.equal(fmt('(procedure (P) (if a (B) else (C) (D) (E) (F) (G) (H) (I) (J) (K) (L) (M) (N) (O) (P) (Q)))').split('\n')[1], '\t(if a');
});

test('strings are escaped so that they read back unchanged', () => {
  assert.equal(escapeSciString('two  spaces', '}'), 'two__spaces');
  assert.equal(escapeSciString('a_b', '"'), 'a\\_b');
  assert.equal(escapeSciString('say "hi" {x}', '"'), 'say \\"hi\\" {x}');
  assert.equal(escapeSciString('say "hi" {x}', '}'), 'say "hi" {x\\}');
  assert.equal(escapeSciString('line1\nline2\ttab', '}'), 'line1\\nline2\\ttab');
  assert.equal(escapeSciString('C:\\dir', '}'), 'C:\\5cdir');
  // Property: any byte string survives format + parse, in both string forms.
  let seed = 12345;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const alphabet = ' _\\"{}\'\n\t\r;()[]abcXYZ019%$#@`,:?~\u00e9\u00ff\u0001\u007f';
  for (let i = 0; i < 400; i++) {
    let value = '';
    const length = rand(12);
    for (let j = 0; j < length; j++) value += rand(4) === 0 ? ' ' : alphabet[rand(alphabet.length)];
    for (const kind of ['string', 'resourceString']) {
      const node = { type: 'ProcedureCall', name: 'P', args: [stringValue(value, kind), tokenValue('after')] };
      const text = formatNode(node);
      const { script, errors } = parseScript(`(procedure (T) ${text})`);
      assert.deepEqual(errors, [], `${JSON.stringify(value)} -> ${text}`);
      assert.deepEqual(stripPositions(script.items[0].body[0]), node, `${JSON.stringify(value)} -> ${text}`);
      assert.equal(text.includes('\n'), false);
    }
  }
  // Said strings.
  const said = { type: 'PropertyValue', kind: 'said', value: "look/it's\\x" };
  assert.deepEqual(stripPositions(parseScript(`(procedure (T) ${formatNode(said)})`).script.items[0].body[0]), said);
});

test('numbers and names', () => {
  assert.equal(numberText(numberValue(5)), '5');
  assert.equal(numberText(numberValue(-1)), '-1');
  assert.equal(numberText(numberValue(0xffff)), '65535');
  assert.equal(numberText(numberValue(255, { hex: true })), '$00ff');
  assert.equal(numberText({ value: 0x8000, negative: true }), '-32768');
  assert.equal(numberText({ value: 65, raw: '`a' }), '`a');
  assert.equal(numberText({ value: 66, raw: '`a' }), '66', 'a stale raw spelling is ignored');
  assert.equal(cleanToken('paramTotal'), 'argc');
  assert.equal(cleanToken('Test Object'), 'Test_Object');
  assert.equal(cleanToken('9lives'), '_9lives');
  assert.equal(cleanToken('b-moveCnt'), 'b-moveCnt');
  assert.equal(cleanToken('123'), 'n_123');
  assert.equal(cleanToken(''), 'n');
  for (const value of [0, 1, 255, 32767, 32768, 65535]) {
    for (const flags of [{}, { hex: true }]) {
      const text = numberText(numberValue(value, flags));
      const r = new Scanner(text).integer(true);
      assert.equal(r.value, value, text);
    }
  }
});

test('formatNode formats any subtree', () => {
  const { script } = parseScript('(class A of B (properties x 1) (method (m a) (if a (return 1)) (gEgo x: 2)))');
  const cls = script.items[0];
  assert.equal(formatNode(cls.methods[0]), '(method (m a)\n\t(if a (return 1))\n\t(gEgo x: 2)\n)');
  assert.equal(formatNode(cls.methods[0].body[1]), '(gEgo x: 2)');
  assert.equal(formatNode(cls.properties[0]), 'x 1');
  assert.equal(formatNode(cls).split('\n')[0], '(class A of B');
  assert.throws(() => formatNode({ type: 'Bogus' }), /cannot format a node of type 'Bogus'/);
  // Comment nodes may sit in statement lists (generated code).
  const generated = {
    type: 'MethodDefinition', name: 'doit', params: [], temps: [],
    body: [{ type: 'Comment', text: '// generated', kind: 'indented' }, { type: 'Return', value: null }],
  };
  assert.equal(formatNode(generated), '(method (doit)\n\t; generated\n\t(return)\n)');
});

// --- corpus ---------------------------------------------------------------------------------------------

test('corpus: Studio -> SCI Script conversion parses back to the same tree, and formatting is stable', () => {
  let nodes = 0;
  let comments = 0;
  const seen = new Set();
  for (const file of corpusFiles()) {
    const name = relName(file);
    const conv = convertedFile(file);
    assert.deepEqual(conv.errors, [], name);
    assert.equal(detectLanguage(conv.text), 'sci', name);
    // The converted text is valid SCI Script ...
    const parsed = parseScript(conv.text, { filename: file, language: 'auto' });
    assert.deepEqual(parsed.errors, [], name);
    assert.equal(parsed.script.language, 'sci');
    // ... with nothing skipped ...
    const naive = naiveTopLevelForms(conv.text, 'sci');
    assert.equal(naive.depth, 0, name);
    assert.equal(countItems(parsed.script), naive.count, `${name}: top-level form count`);
    // ... that means exactly what the converter produced (code and comments) ...
    const diff = astDiff(conv.script, parsed.script);
    assert.equal(diff, null, `${name}: converted tree and re-parsed text differ at ${diff && diff.path}`);
    // ... and format(parse(text)) reproduces the text, so parse(format(parse(src))) == parse(src).
    const again = formatScript(parsed.script);
    assert.equal(again, conv.text, `${name}: formatting is not idempotent`);
    const reparsed = parseScript(again, { filename: file });
    assert.deepEqual(reparsed.errors, [], name);
    assert.equal(astDiff(parsed.script, reparsed.script), null, name);
    walk(parsed.script, (node) => { nodes++; seen.add(node.type); });
    comments += parsed.script.comments.length;
    assert.equal(/[ \t]$/m.test(conv.text), false, `${name}: no trailing whitespace`);
  }
  assert.ok(nodes > 60000 && comments > 3000, `${nodes} nodes, ${comments} comments`);
  for (const type of ['Cond', 'Repeat', 'BreakIf', 'Switch', 'For', 'While', 'AsmBlock', 'Exports', 'Locals', 'IfDef', 'Rest', 'SendCall', 'ClassDefinition']) {
    assert.ok(seen.has(type), `converted corpus exercises ${type}`);
  }
  assert.ok(!seen.has('CodeBlock') && !seen.has('DoLoop') && !seen.has('Version'), 'no Studio-only nodes remain');
});

test('corpus: round trip also holds with other formatting options and without comments', () => {
  const files = corpusFiles().filter((f) => /Main\.sc$|Game\.sc$|sci\.sh$|rm001\.sc$|Print\.sc$/i.test(f));
  assert.ok(files.length >= 5);
  for (const file of files) {
    const parsed = parseScript(convertedFile(file).text, { filename: file });
    for (const options of [{ indent: '    ' }, { indent: '  ', newline: '\r\n' }, { comments: false }]) {
      const text = formatScript(parsed.script, options);
      const back = parseScript(text, { filename: file });
      assert.deepEqual(back.errors, [], relName(file));
      const [a, b] = options.comments === false ? [parsed.script.items, back.script.items] : [parsed.script, back.script];
      assert.equal(astDiff(a, b), null, relName(file));
    }
  }
});

test('corpus: conversion keeps the meaning (spot checks against the Studio trees)', () => {
  for (const file of corpusFiles()) {
    const name = relName(file);
    const studio = parseStudioScript(readSource(file), { filename: file }).script;
    const sci = convertedFile(file).script;
    const a = indexScript(studio, { defines: ['SCI_0', 'SCI_1_1'] });
    const b = indexScript(sci, { defines: ['SCI_0', 'SCI_1_1'] });
    assert.deepEqual(b.includes, a.includes, name);
    assert.deepEqual(b.uses, a.uses, name);
    assert.deepEqual(b.defines.map((d) => [d.name, d.value]), a.defines.map((d) => [d.name, d.value]), name);
    assert.deepEqual(stripPositions(b.scriptNumber), stripPositions(a.scriptNumber), name);
    assert.deepEqual(b.classes.map((c) => [cleanToken(c.name), c.isInstance, c.superClass, c.methods.map((m) => m.name)]),
      a.classes.map((c) => [cleanToken(c.name), c.isInstance, c.superClass, c.methods.map((m) => m.name)]), name);
    assert.deepEqual(b.procedures.map((p) => p.name).sort(), a.procedures.map((p) => p.name).sort(), name);
    assert.deepEqual(b.locals.map((v) => [v.name, v.size, v.initializers.length]), a.locals.map((v) => [v.name, v.size, v.initializers.length]), name);
    // public declarations became the export list (and join an existing one, in the slots the compiler gives them)
    const publics = [...a.classes, ...a.procedures].filter((x) => x.public).map((x) => cleanToken(x.name));
    const listed = a.exports.map((e) => cleanToken(e.name));
    const expected = listed.length ? [...listed, ...new Set(publics.filter((p) => !listed.includes(p)))] : publics;
    assert.deepEqual(b.exports.map((e) => e.name).sort(), expected.sort(), name);
    assert.equal(new Set(b.exports.map((e) => e.slot)).size, b.exports.length, name);
    // (compared as sets: the Objects/ snippet files declare several instances with the same placeholder name)
    assert.deepEqual([...new Set([...b.classes, ...b.procedures].filter((x) => x.public).map((x) => x.name))].sort(),
      [...new Set(b.exports.map((e) => e.name))].sort(), name);
    // the same number of calls, sends, assignments and returns
    for (const type of ['ProcedureCall', 'SendCall', 'SendParam', 'Return', 'Switch', 'For', 'AsmBlock', 'Asm']) {
      assert.equal(findAll(sci, type).length, findAll(studio, type).length, `${name}: ${type}`);
    }
    // every comment line of text survives (decoration aside)
    const words = (comments) => comments
      .map((c) => c.text.replace(/^\/\//, '').replace(/^\/\*/, '').replace(/\*\/$/, '').replace(/^;+/, ''))
      .join('\n').replace(/[\s*]+/g, '');
    assert.equal(words(sci.comments.slice(1)), words(studio.comments), `${name}: comment text`);
  }
});

// --- converter ------------------------------------------------------------------------------------------

function convert(studioSource, options) {
  const result = convertStudioToSci(studioSource, options);
  assert.deepEqual(result.errors, []);
  return result.text.replace(`${LANGUAGE_MARKER_COMMENT}\n`, '');
}

test('convert: statements', () => {
  assert.equal(convert(`(version 2)
(procedure (P a b)
  (var i, j = 5, buf[10])
  = i (+ a 1)
  (if ((== a 1) and (b or not i)) Foo(a "text") )(else Bar())
  (send gEgo:posn(1 2) loop(3))
  (if (send gEgo:x) (self:init()) )
  = i buf[2]
  Format(@buf "%d" i #x)
  (do ++i ) while (< i 10)
  (while (TRUE) (if (i) break) )
  (for (= i 0) (< i 5) (++i) (if (== i 2) break) )
  return (| a (| b $8000))
)`), lines(
    '(procedure (P a b &tmp i j [buf 10])',
    '\t(= j 5)',
    '\t(= i (+ a 1))',
    '\t(if (and (== a 1) (or b (not i)))',
    '\t\t(Foo a {text})',
    '\telse',
    '\t\t(Bar)',
    '\t)',
    '\t(gEgo posn: 1 2 loop: 3)',
    '\t(if (gEgo x?) (self init:))',
    '\t(= i [buf 2])',
    '\t(Format @buf {%d} i #x)',
    '\t(repeat',
    '\t\t(++ i)',
    '\t\t(breakif (not (< i 10)))',
    '\t)',
    '\t(repeat',
    '\t\t(breakif i)',
    '\t)',
    '\t(for ((= i 0)) (< i 5) ((++ i))',
    '\t\t(breakif (== i 2))',
    '\t)',
    '\t(return (| a b $8000))',
    ')',
  ));
});

test('convert: if / else-if chains become cond, switch loses "case"', () => {
  assert.equal(convert(`(procedure (P a)
  (if (== a 1) A() )(else (if (== a 2) B() )(else (if (a) C() )(else D() E() )))
  (switch (a) (case 1 A()) (case 2 B() C()) (default D()))
)`), lines(
    '(procedure (P a)',
    '\t(cond',
    '\t\t((== a 1) (A))',
    '\t\t((== a 2) (B))',
    '\t\t(a (C))',
    '\t\t(else (D) (E))',
    '\t)',
    '\t(switch a',
    '\t\t(1 (A))',
    '\t\t(2 (B) (C))',
    '\t\t(else (D))',
    '\t)',
    ')',
  ));
});

test('convert: publics, class procedures, rest, names and comments', () => {
  const text = convert(`/*
 * Sample
 */
(include "sci.sh")
(script 5)
(use "Main")
// a room
(instance public rm5 of Rm
  (properties picture 5 {b-moveCnt} 0)
  (method (init params)        // set up
    (super:init(rest params))
    (send gEgo:init() rest params)
  )
  (method (keep first other) (Foo(first rest other) other))
)
(instance {Test Object} of Obj (properties))
(procedure public (Helper x) return (+ x 1))
(procedure (Owned repeat) of rm5 = repeat picture)
(local cond continue)
`);
  assert.equal(text, lines(
    '; * Sample',
    '(include sci.sh)',
    '(script# 5)',
    '(use Main)',
    '',
    '(public',
    '\trm5 0',
    '\tHelper 1',
    ')',
    '',
    '; a room',
    '(instance rm5 of Rm',
    '\t(properties',
    '\t\tpicture 5',
    '\t\tb-moveCnt 0',
    '\t)',
    '',
    `\t(method (init)${' '.repeat(13)}; set up`, // the comment keeps its column
    '\t\t(super init: &rest)',
    '\t\t(gEgo init: &rest)',
    '\t)',
    '',
    '\t(method (keep first other)',
    '\t\t(Foo first &rest other)',
    '\t\tother',
    '\t)',
    '',
    '\t(procedure (Owned repeat_)',
    '\t\t(= repeat_ picture)',
    '\t)',
    ')',
    '',
    '(instance Test_Object of Obj',
    '\t(properties',
    '\t\tname "Test Object"',
    '\t)',
    ')',
    '',
    '(procedure (Helper x)',
    '\t(return (+ x 1))',
    ')',
    '',
    '(local',
    '\tcase',
    '\tcontinue_',
    ')',
  ));
  // The source is left alone, the result is a plain SCI tree.
  const studio = parseStudioScript('(procedure public (P) (if (x) Foo()))').script;
  const snapshot = JSON.stringify(studio);
  const { script, warnings } = convertToSciSyntax(studio);
  assert.equal(JSON.stringify(studio), snapshot);
  assert.deepEqual(warnings, []);
  assert.equal(script.language, 'sci');
  assert.deepEqual(script.items.map((i) => i.type), ['Exports', 'ProcedureDefinition']);
  assert.equal(script.items[1].public, true);
  assert.deepEqual(convertStudioToSci('(string s = "x")\n(script 1)').warnings.length, 1);
  // Renamed reserved words cannot start a form: that is reported.
  const renamed = convertStudioToSci('(procedure (P repeat) (send repeat:doit()) Print(repeat))');
  assert.match(renamed.text, /\(Print repeat_\)/);
  assert.match(renamed.warnings[0], /'repeat_' is used as the object of a send/);
  assert.equal(convertStudioToSci('(procedure (P) = )').text, null);
  assert.equal(convertStudioToSci('(procedure (P) = )').errors.length, 1);
});

test('convert: isMethodSelector decides between sel? and sel:', () => {
  const src = '(procedure (P) (send gEgo:x) (send gEgo:init) (send gEgo:cue()) (send gEgo:x(5)))';
  const isMethodSelector = (name) => ({ x: false, init: true, cue: false }[name]);
  assert.equal(convert(src), lines('(procedure (P)', '\t(gEgo x?)', '\t(gEgo init?)', '\t(gEgo cue:)', '\t(gEgo x: 5)', ')'));
  assert.equal(convert(src, { isMethodSelector }), lines('(procedure (P)', '\t(gEgo x?)', '\t(gEgo init:)', '\t(gEgo cue?)', '\t(gEgo x: 5)', ')'));
});

test('sugarScript turns core trees into SCI Script idioms', () => {
  const tok = tokenValue;
  const call = (name) => ({ type: 'ProcedureCall', name, args: [] });
  const tree = {
    type: 'MethodDefinition', name: 'doit', params: [], temps: [],
    body: [
      { type: 'While', condition: numberValue(1), body: [{ type: 'If', condition: tok('done'), thenBody: [{ type: 'Break', levels: 1 }], elseBody: null }] },
      { type: 'DoLoop', body: [call('Step')], condition: { type: 'UnaryOp', operator: 'not', operand: tok('ready') } },
      {
        type: 'If', condition: tok('a'), thenBody: [call('A')],
        elseBody: [{ type: 'If', condition: tok('b'), thenBody: [call('B')], elseBody: [call('C')] }],
      },
      {
        type: 'BinaryOp', operator: 'and',
        left: { type: 'BinaryOp', operator: 'and', left: tok('x'), right: tok('y') },
        right: tok('z'),
      },
      { type: 'If', condition: tok('skip'), thenBody: [{ type: 'Continue', levels: 1 }], elseBody: [] },
    ],
  };
  const text = formatNode(sugarScript(structuredClone(tree)));
  assert.equal(text, [
    '(method (doit)',
    '\t(repeat',
    '\t\t(breakif done)',
    '\t)',
    '\t(repeat',
    '\t\t(Step)',
    '\t\t(breakif ready)',
    '\t)',
    '\t(cond',
    '\t\t(a (A))',
    '\t\t(b (B))',
    '\t\t(else (C))',
    '\t)',
    '\t(and x y z)',
    '\t(contif skip)',
    ')',
  ].join('\n'));
  // Without it the formatter prints the tree as it is (do-loops have no syntax, so they still become repeat).
  assert.match(formatNode(tree), /\(while 1\n\t\t\(if done \(break\)\)/);
  assert.match(formatNode(tree), /\(and \(and x y\) z\)/);
});

// --- layout independence ---------------------------------------------------------------------------------

/** Re-lays out SCI Script text: same tokens, different whitespace. Comments still end their line. */
function relayout(text, mode) {
  const toks = tokenize(text, { language: 'sci' });
  let out = '';
  let k = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const prev = toks[i - 1];
    if (prev) {
      if (prev.type === 'comment') out += '\n';
      else if (prev.end !== t.start) { // keep tokens that touch together: "(" + name, "@" + name ...
        if (mode === 'oneline') out += ' ';
        else if (mode === 'lines') out += '\n';
        else out += (k++ * 7919) % 5 === 0 ? '\n\t  ' : '  ';
      }
    }
    out += text.slice(t.start, t.end);
  }
  return `${out}\n`;
}

test('corpus: parsing and the round-trip property do not depend on layout', () => {
  for (const file of corpusFiles()) {
    const name = relName(file);
    const text = convertedFile(file).text;
    const base = parseScript(text, { filename: file });
    for (const mode of ['oneline', 'lines', 'mixed']) {
      const ugly = relayout(text, mode);
      const parsed = parseScript(ugly, { filename: file });
      assert.deepEqual(parsed.errors, [], `${name} (${mode})`);
      assert.equal(astDiff(base.script.items, parsed.script.items), null, `${name} (${mode}): same code`);
      assert.deepEqual(parsed.script.comments.map((c) => c.text), base.script.comments.map((c) => c.text), `${name} (${mode})`);
      const formatted = formatScript(parsed.script);
      const back = parseScript(formatted, { filename: file });
      assert.deepEqual(back.errors, [], `${name} (${mode})`);
      const diff = astDiff(parsed.script, back.script);
      assert.equal(diff, null, `${name} (${mode}): parse(format(parse(src))) differs at ${diff && diff.path}`);
      // Without comments the layout of the input has no influence on the output at all.
      if (base.script.comments.length <= 1) assert.equal(formatted, text, `${name} (${mode}): canonical output`);
    }
    // Windows line endings make no difference either.
    const crlf = parseScript(text.replace(/\n/g, '\r\n'), { filename: file });
    assert.deepEqual(crlf.errors, [], name);
    assert.equal(astDiff(base.script, crlf.script), null, `${name}: CRLF`);
  }
});
