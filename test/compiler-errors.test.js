// What the compiler says about broken programs: the right message at the right place, in the right
// file, and nothing written to the game.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { systemIncludes, sameBytes, errorList } from './compiler-helpers.js';
import { compileScript, compileAll } from '../src/lib/script/compiler/index.js';
import { ResourceType } from '../src/lib/core/resource-types.js';

// Lines 1 - 6 of every SCI Script test program.
const HEAD = `;;; Sierra Script 1.0 - (do not remove this comment)
(script# 50)
(include sci.sh)
(include game.sh)
(use Main)
(use Obj)
`;
const STUDIO_HEAD = `(include "sci.sh")
(include "game.sh")
(use "main")
(use "obj")
(script 50)
`;

const compile = (game, text, options = {}) => compileScript(game, 'src/Test.sc', { includes: systemIncludes, write: false, text, ...options });

test('semantic errors: message, line and column (SCI Script)', () => {
  const game = loadTemplateGame('sci0');
  const cases = [
    ['(procedure (Foo)\n\t(= nothere 5)\n)\n', ["8:2 Unknown variable 'nothere'."]],
    ['(procedure (Foo)\n\t(return nothere)\n)\n', ["8:10 Undeclared identifier 'nothere'."]],
    ['(procedure (Foo)\n\t(Bar 1 2)\n)\n', ["8:2 Unknown procedure 'Bar'."]],
    ['(instance thing of NoSuchClass\n\t(properties)\n)\n', ["7:1 Unknown class 'NoSuchClass'."]],
    ['(instance thing of Obj\n\t(properties\n\t\tnoSuchProp 5\n\t)\n)\n', ["9:3 Unknown property 'noSuchProp'.  Instances can not define new properties."]],
    ['(procedure (Foo)\n\t(return 1)\n)\n(procedure (Foo)\n\t(return 2)\n)\n', ["10:1 'Foo' is already defined."]],
    ['(instance thing of Obj\n\t(properties)\n)\n(instance thing of Obj\n\t(properties)\n)\n', ["10:1 There is already a class called 'thing' in this script."]],
    ['(local\n\ta\n\ta\n)\n', ["9:2 There is already a local variable called 'a' in this script."]],
    ['(local\n\t[a 2] = [1 2 3]\n)\n', ['8:2 Initializer too large (3) for array size (2).']],
    ["(procedure (Foo)\n\t(return (Said 'look/xyzzyplugh'))\n)\n", ["8:16 'xyzzyplugh' is not in the vocabulary."]],
    ['(procedure (Foo)\n\t(gEgo noSuchSelector: 1)\n)\n', ["8:8 Unknown property or method: 'noSuchSelector'."]],
    ['(procedure (Foo)\n\t(return x)\n)\n', ["8:10 Undeclared identifier 'x'."]],
    ['(procedure (Foo)\n\t(break)\n)\n', ['8:2 A break statement can only be used within a loop.']],
    ['(procedure (Foo)\n\t(super doit:)\n)\n', ["8:2 'super' can only be used within an object method."]],
    ['(procedure (Foo)\n\t(return @SCRIPT_MAIN)\n)\n', ['8:10 Expected something to which we could get a pointer: SCRIPT_MAIN']],
    ['(instance thing of Obj\n\t(properties)\n\t(method (doit)\n\t\t(= [name 2] 1)\n\t)\n)\n', ["10:3 Property 'name' cannot be indexed like an array."]],
    ['(procedure (Foo &tmp a)\n\t(= 5 a)\n)\n', ["8:5 Expected a variable to assign to, found '5'"]],
    ['(define if 5)\n', ['7:9 Expected define label.']],
  ];
  for (const [body, expected] of cases) {
    const result = compile(game, HEAD + body);
    assert.equal(result.ok, false, body);
    assert.deepEqual(errorList(result), expected, body);
    for (const e of result.errors) {
      assert.equal(e.file, 'src/Test.sc');
      assert.ok(e.length >= 1 && e.line >= 1 && e.col >= 1);
    }
    assert.deepEqual(result.outputs, {});
  }
});

test('semantic errors in SCI Studio syntax', () => {
  const game = loadTemplateGame('sci0');
  const cases = [
    ['(procedure (Foo)\n\t= nothere 5\n)\n', ["7:2 Unknown variable 'nothere'."]],
    ['(procedure (Foo)\n\tBar(1 2)\n)\n', ["7:2 Unknown procedure 'Bar'."]],
    ['(instance thing of NoSuchClass\n\t(properties)\n)\n', ["6:1 Unknown class 'NoSuchClass'."]],
    ['(procedure (Foo)\n\t(send gEgo:noSuchSelector(1))\n)\n', ["7:13 Unknown property or method: 'noSuchSelector'."]],
    ["(procedure (Foo)\n\treturn Said('look/xyzzyplugh')\n)\n", ["7:14 'xyzzyplugh' is not in the vocabulary."]],
  ];
  for (const [body, expected] of cases) {
    const result = compile(game, STUDIO_HEAD + body);
    assert.equal(result.ok, false, body);
    assert.deepEqual(errorList(result), expected, body);
  }
});

test('the script number: missing, undefined, declared differently from game.ini', () => {
  const game = loadTemplateGame('sci0');
  assert.deepEqual(errorList(compile(game, ';;; Sierra Script 1.0 - (do not remove this comment)\n(include sci.sh)\n')),
    ['1:1 This script has no (script# N) statement, so its number is unknown.']);
  assert.deepEqual(errorList(compile(game, ';;; Sierra Script 1.0 - (do not remove this comment)\n(script# NOPE)\n')),
    ["2:10 Couldn't determine script number: 'NOPE' is undefined."]);
  // A define from a header is fine.
  const viaDefine = compile(game, ';;; Sierra Script 1.0 - (do not remove this comment)\n(include game.sh)\n(script# TITLESCREEN_SCRIPT)\n');
  assert.ok(viaDefine.ok);
  assert.equal(viaDefine.scriptNumber, 800);
  // Main is script 0 according to game.ini.
  const main = game.readTextFile('src/Main.sc').replace('(script MAIN_SCRIPT)', '(script 77)');
  const renumbered = compileScript(game, 'src/Main.sc', { includes: systemIncludes, write: false, text: main });
  assert.ok(renumbered.ok);
  assert.deepEqual(renumbered.errors.map((e) => `${e.severity}: ${e.message}`), ['warning: Script 0 (Main) declared itself as resource 77']);
});

test('syntax errors come back as errors with positions, and nothing ever throws', () => {
  const game = loadTemplateGame('sci0');
  const unclosed = compile(game, `${HEAD}(procedure (Foo)\n\t(return (+ 1 2)\n)\n`);
  assert.deepEqual(errorList(unclosed), ["7:1 Missing ')': (procedure Foo) opened here on line 7 is never closed"]);
  for (const junk of ['', '(', ')))', '\u0000\u0001', '(script# 1', '(script# 1) (procedure', '(define)', '(instance public of)',
    ';;; Sierra Script\n(script# 70000)\n', `${HEAD}(procedure`, `${HEAD}(class of of of)`, `${HEAD}(instance x of Obj (method))`, 'ÿþ(', '"', "'"]) {
    for (const language of ['auto', 'sci', 'studio']) {
      const result = compile(game, junk, { language });
      assert.equal(result.ok, false, JSON.stringify(junk));
      assert.ok(result.errors.length > 0, JSON.stringify(junk));
      for (const e of result.errors) {
        assert.equal(typeof e.message, 'string');
        assert.ok(Number.isInteger(e.line) && e.line >= 1 && Number.isInteger(e.col) && e.col >= 1 && e.length >= 1, JSON.stringify(junk));
      }
    }
  }
  assert.deepEqual(errorList(compileScript(game, 'src/Nope.sc', { includes: systemIncludes })), ['1:1 Unable to open src/Nope.sc.']);
  assert.deepEqual(errorList(compileScript(game, 'src/game.sh', { includes: systemIncludes })), ['1:1 Header files can not be compiled.']);
});

test('includes: missing files, errors inside headers, and files merged into the script', () => {
  const game = loadTemplateGame('sci0');
  const missing = compile(game, `${HEAD}(include nothere.sh)\n`);
  assert.deepEqual(errorList(missing), ['7:1 Unable to load src/nothere.sh: the include file does not exist.']);

  // A header with a syntax error: the error is in the header; the script gets a note at its include.
  game.writeTextFile('src/bad.sh', ';;; Sierra Script 1.0 - (do not remove this comment)\n(define A 1)\n(define B\n');
  const bad = compile(game, `${HEAD}(include bad.sh)\n`);
  assert.deepEqual(bad.errors.map((e) => `${e.file}:${e.line}:${e.col} ${e.message}`), [
    "src/bad.sh:4:1 Expected integer value for define 'B'.",
    'src/Test.sc:7:1 Parsing errors while loading src/bad.sh.',
  ]);

  // A header that redefines something: a warning in the header that loses.
  game.writeTextFile('src/dup.sh', ';;; Sierra Script 1.0 - (do not remove this comment)\n(define A 1)\n(define TRUE 5)\n');
  const dup = compile(game, `${HEAD}(include dup.sh)\n(procedure (F)\n\t(return A)\n)\n`);
  assert.ok(dup.ok);
  assert.deepEqual(dup.errors.map((e) => `${e.severity} ${e.file} ${e.message}`), ["warning sci.sh Duplicate defines: 'TRUE'"]);

  // Headers included by headers count; the system include folder wins over a file of the same name in src.
  game.writeTextFile('src/outer.sh', ';;; Sierra Script 1.0 - (do not remove this comment)\n(include inner.sh)\n(define OUTER 1)\n');
  game.writeTextFile('src/inner.sh', '(define INNER 2)\n'); // (Studio syntax: each file is sniffed on its own)
  game.writeTextFile('src/keys.sh', '(define KEY_RETURN 999)\n');
  const nested = compile(game, `${HEAD}(include outer.sh)\n(local\n\ta = INNER\n\tb = OUTER\n\tc = KEY_RETURN\n)\n`);
  assert.ok(nested.ok);
  const locals = nested.outputs.script;
  const at = locals.findIndex((v, i) => v === 2 && locals[i + 1] === 0 && locals[i + 2] === 1 && locals[i + 3] === 0);
  assert.ok(at > 0);
  assert.equal(locals[at + 4] | (locals[at + 5] << 8), 13, 'KEY_RETURN from the system keys.sh');

  // A non-header include is merged into the script; its errors point into it.
  game.writeTextFile('poly/7.shp', ';;; Sierra Script 1.0 - (do not remove this comment)\n(local\n\t[P_Default7 3] = [1 2 nope]\n)\n(procedure (Helper)\n\t(return zzz)\n)\n');
  const merged = compile(game, `${HEAD}(include 7.shp)\n(procedure (F)\n\t(return (Helper))\n)\n`);
  assert.deepEqual(merged.errors.map((e) => `${e.file}:${e.line}:${e.col} ${e.message}`), [
    "poly/7.shp:6:10 Undeclared identifier 'zzz'.",
    'poly/7.shp:3:24 nope is not a valid token for an array initializer.',
  ]);
  game.writeTextFile('poly/7.shp', ';;; Sierra Script 1.0 - (do not remove this comment)\n(local\n\t[P_Default7 3] = [1 2 3]\n)\n(procedure (Helper)\n\t(return [P_Default7 2])\n)\n');
  assert.ok(compile(game, `${HEAD}(include 7.shp)\n(procedure (F)\n\t(return (Helper))\n)\n`).ok);

  // #ifdef in headers follows the game's version.
  for (const [which, expected] of [['sci0', 1], ['sci11', 2]]) {
    const g = loadTemplateGame(which);
    g.writeTextFile('src/ver.sh', ';;; Sierra Script 1.0 - (do not remove this comment)\n#ifdef SCI_0\n(define WHICH 1)\n#endif\n#ifdef SCI_1_1\n(define WHICH 2)\n#endif\n');
    const r = compileScript(g, 'src/Test.sc', {
      includes: systemIncludes, write: false,
      text: ';;; Sierra Script 1.0 - (do not remove this comment)\n(script# 50)\n(include ver.sh)\n(procedure (F)\n\t(return WHICH)\n)\n',
    });
    assert.ok(r.ok, which);
    // ldi WHICH; ret
    const code = Array.from(r.outputs.script);
    const ldi = code.findIndex((v, i) => v === 0x35 && code[i + 1] === expected && code[i + 2] === 0x48);
    assert.ok(ldi > 0, which);
  }
});

test('use: a missing or uncompiled script, and the hint about a forgotten use', () => {
  const game = loadTemplateGame('sci0');
  assert.deepEqual(errorList(compile(game, `${HEAD}(use NoSuchScript)\n`)),
    ["7:1 Unable to open 'src/NoSuchScript.sco': compile NoSuchScript.sc first."]);
  const text = ';;; Sierra Script 1.0 - (do not remove this comment)\n(script# 50)\n(include sci.sh)\n'
    + '(procedure (F)\n\t(gEgo x: 1)\n\t(Print 5)\n\t(return Rm)\n)\n';
  assert.deepEqual(errorList(compile(game, text)), [
    '5:2 Unknown identifier: \'gEgo\'. Did you forget to use "main"?',
    '6:2 Unknown procedure \'Print\'. Did you forget to use "controls"?',
    '7:10 Undeclared identifier \'Rm\'. Did you forget to use "game"?',
  ]);
});

test('a failed compile writes nothing and leaves the tables alone', () => {
  for (const which of ['sci0', 'sci11']) {
    const game = loadTemplateGame(which);
    const shipped = loadTemplateGame(which);
    const base = which === 'sci0' ? 'Obj' : 'Object';
    // New selectors and a new class, then an error.
    const text = `;;; Sierra Script 1.0 - (do not remove this comment)\n(script# 50)\n(include sci.sh)\n(use Main)\n(use ${which === 'sci0' ? 'Obj' : 'System'})\n`
      + `(class Fresh of ${base}\n\t(properties\n\t\tbrandNewProperty 1\n\t)\n\t(method (brandNewMethod)\n\t\t(return oops)\n\t)\n)\n`;
    game.writeTextFile('src/Fresh.sc', text);
    game.takePendingChanges();
    const result = compileScript(game, 'src/Fresh.sc', { includes: systemIncludes });
    assert.deepEqual(errorList(result), ["11:11 Undeclared identifier 'oops'."]);
    assert.equal(game.hasPendingChanges, false, 'nothing was written');
    assert.equal(game.get(ResourceType.Script, 50), undefined);
    assert.equal(game.readFile('src/Fresh.sco'), undefined);
    assert.equal(game.ini.get('Script', 'n050'), undefined);

    // The same through compileAll: the other scripts compile, the tables stay as shipped.
    const all = compileAll(game, { includes: systemIncludes, paths: ['src/Fresh.sc', 'src/Main.sc'] });
    assert.equal(all.ok, false);
    assert.deepEqual(all.results.map((r) => [r.path, r.ok]).sort(), [['src/Fresh.sc', false], ['src/Main.sc', true]]);
    assert.deepEqual(all.outputs, {});
    for (const number of [996, 997]) assert.ok(sameBytes(game.getData(ResourceType.Vocab, number), shipped.getData(ResourceType.Vocab, number)), `${which} vocab ${number}`);
  }
});
