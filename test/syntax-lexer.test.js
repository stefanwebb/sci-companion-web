// Scanner primitives, language detection and the highlighting tokenizer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  Scanner, tokenize, detectLanguage, isHeaderFilename, convertStudioToSci,
  sciKeywords, sciOperators, sciTopLevelKeywords, sciStatementKeywords, sciClassLevelKeywords,
  studioKeywords, asmOpcodeNames, BinaryOperatorNames, AssignmentOperatorNames, UnaryOperatorNames,
} from '../src/lib/script/syntax/index.js';
import { corpusFiles, relName } from './syntax-corpus.js';

function readInt(text, extended = true) {
  const s = new Scanner(text);
  const r = s.integer(extended);
  return r ? { ...r, consumed: s.pos } : null;
}

test('detectLanguage follows the "Sierra Script" marker in the first line', () => {
  assert.equal(detectLanguage(';;; Sierra Script 1.0 - (do not remove this comment)\n(script# 1)'), 'sci');
  assert.equal(detectLanguage('; Sierra Script'), 'sci');
  assert.equal(detectLanguage('(script# 1)\n; Sierra Script'), 'studio');
  assert.equal(detectLanguage('// Sierra Script\n'), 'studio'); // not a ; comment
  assert.equal(detectLanguage('(version 2)\n(script 5)'), 'studio');
  assert.equal(detectLanguage(''), 'studio');
  assert.equal(isHeaderFilename('sci.sh'), true);
  assert.equal(isHeaderFilename('src/0.SHM'), true);
  assert.equal(isHeaderFilename('110.shp'), false); // polygon headers may contain (local ...)
  assert.equal(isHeaderFilename('Main.sc'), false);
});

test('integer literals', () => {
  assert.deepEqual(readInt('123 '), { value: 123, negative: false, hex: false, consumed: 3 });
  assert.deepEqual(readInt('-1)'), { value: 0xffff, negative: true, hex: false, consumed: 2 });
  assert.deepEqual(readInt('-32768'), { value: 0x8000, negative: true, hex: false, consumed: 6 });
  assert.deepEqual(readInt('-0'), { value: 0, negative: false, hex: false, consumed: 2 });
  assert.deepEqual(readInt('$ff'), { value: 255, negative: false, hex: true, consumed: 3 });
  assert.deepEqual(readInt('$FFFF'), { value: 65535, negative: false, hex: true, consumed: 5 });
  assert.deepEqual(readInt('%1010'), { value: 10, negative: false, hex: true, raw: '%1010', consumed: 5 });
  assert.equal(readInt('`a').value, 65, 'character literals are upper-cased');
  assert.equal(readInt('`A').value, 65);
  assert.equal(readInt('`(').value, 40);
  assert.equal(readInt('`^c').value, 3, 'control key');
  assert.equal(readInt('`@a').value, 30 << 8, 'alt key scan code');
  assert.equal(readInt('`@z').value, 44 << 8);
  assert.equal(readInt('`#1').value, 0x3b00, 'F1');
  assert.equal(readInt('`#0').value, 0x4400, 'F10');
  assert.equal(readInt('`a').raw, '`a');
  assert.deepEqual(readInt('` '), { value: 32, negative: false, hex: false, consumed: 2 }, 'no raw spelling for whitespace');
  // Not numbers:
  assert.equal(readInt('12ab'), null);
  assert.equal(readInt('-5x'), null);
  assert.equal(readInt('-'), null);
  assert.equal(readInt('-info-'), null);
  assert.equal(readInt('$'), null);
  assert.equal(readInt('%2'), null);
  assert.equal(readInt('%101', false), null, 'SCI Studio has no binary literals');
  assert.equal(readInt('`a', false), null);
  assert.match(readInt('65536').error, /too large/);
  assert.match(readInt('$10000').error, /too large/);
  assert.match(readInt('-32769').error, /too small/);
  assert.equal(readInt('65535').value, 65535);
});

test('identifier-like primitives', () => {
  const sel = (t) => new Scanner(t).selector();
  assert.equal(sel('-info- x'), '-info-');
  assert.equal(sel('b-moveCnt:'), 'b-moveCnt');
  assert.equal(sel('_foo9)'), '_foo9');
  assert.equal(sel('--'), null, 'needs at least one letter');
  assert.equal(sel('9a'), null);
  assert.equal(new Scanner('foo-bar').alphanum(), 'foo');
  assert.equal(new Scanner('sci.sh)').filename(), 'sci.sh');
  assert.equal(new Scanner('eq? x').asmWord(), 'eq?');
  assert.equal(new Scanner('+ag 5').asmWord(), '+ag');
  const s = new Scanner('breakif x');
  assert.equal(s.keyword('break'), false, 'keywords must not be followed by a letter or digit');
  assert.equal(s.keyword('breakif'), true);
  assert.equal(new Scanner('>= a').peekSciOperator(), '>=');
  assert.equal(new Scanner('u>= a').peekSciOperator(), 'u>=');
  assert.equal(new Scanner('mod= a').peekSciOperator(), 'mod=');
  assert.equal(new Scanner('+(a)').peekSciOperator(), null, 'operators need trailing whitespace');
  assert.equal(new Scanner('modulo a').peekSciOperator(), null);
});

test('SCI Script strings: whitespace folding, underscores and escapes', () => {
  const str = (t) => new Scanner(t).stringSCI(t[0], t[0] === '{' ? '}' : '"');
  assert.equal(str('"Hello   there"').value, 'Hello there');
  assert.equal(str('"a\n\t\tb"').value, 'a b');
  assert.equal(str('"five:_____."').value, 'five:     .');
  assert.equal(str('"under\\_score"').value, 'under_score');
  assert.equal(str('"line\\nbreak\\ttab"').value, 'line\nbreak\ttab');
  assert.equal(str('"quote \\" inside"').value, 'quote " inside');
  assert.equal(str('{brace \\} inside " ok}').value, 'brace } inside " ok');
  assert.equal(str('"hex \\7A \\0d"').value, 'hex z \r');
  assert.equal(str('"back\\slash"').value, 'back\\slash');
  assert.equal(str('{}').value, '');
  assert.deepEqual(str('"never ends'), { unterminated: true });
  assert.equal(new Scanner('x').stringSCI('"', '"'), null);
});

test('SCI Studio strings: escapes and + concatenation', () => {
  // The + must directly follow the closing quote.
  const s = new Scanner('"one\\n"+ /* c */ "two\\"" rest', { cppComments: true });
  assert.equal(s.stringStudio('"', '"').value, 'one\ntwo"');
  assert.equal(s.text.slice(s.pos), ' rest');
  assert.equal(new Scanner("'look/tree'").stringStudio("'", "'").value, 'look/tree');
  assert.equal(new Scanner('"keeps   spaces_"').stringStudio('"', '"').value, 'keeps   spaces_');
});

test('comments are collected with their kind', () => {
  const s = new Scanner(';;; top\n(foo) ; trailing\n\t; own line\n\t;;; left\n');
  while (!s.eof) { s.skipWs(); if (!s.eof) s.pos++; }
  assert.deepEqual(s.comments.map((c) => [c.text, c.kind, c.pos.line, c.pos.col]), [
    [';;; top', 'leftJustified', 1, 1],
    ['; trailing', 'positioned', 2, 7],
    ['; own line', 'indented', 3, 2],
    [';;; left', 'leftJustified', 4, 2],
  ]);
  const c = new Scanner('x(); // a\n/* b\n   c */ /* d */\n', { cppComments: true });
  while (!c.eof) { c.skipWs(); if (!c.eof) c.pos++; }
  assert.deepEqual(c.comments.map((x) => [x.text, x.kind]), [
    ['// a', 'positioned'], ['/* b\n   c */', 'leftJustified'], ['/* d */', 'leftJustified'],
  ]);
});

test('tokenize: SCI Script token types', () => {
  const src = '(method (doit &tmp i) ; note\n\t(= i (+ i 1))\n\t(gEgo x: 5 y?) (Print {hi} "there" \'said\' #sel @buf $ff `a)\n\t(if (not x) (return) else (self -info-:)))';
  const toks = tokenize(src).map((t) => [src.slice(t.start, t.end), t.type]);
  const typeOf = (text) => toks.find((t) => t[0] === text)?.[1];
  assert.equal(typeOf('method'), 'keyword');
  assert.equal(typeOf('&tmp'), 'keyword');
  assert.equal(typeOf('; note'), 'comment');
  assert.equal(typeOf('='), 'operator');
  assert.equal(typeOf('+'), 'operator');
  assert.equal(typeOf('not'), 'operator');
  assert.equal(typeOf('x:'), 'selector');
  assert.equal(typeOf('y?'), 'selector');
  assert.equal(typeOf('-info-:'), 'selector');
  assert.equal(typeOf('#sel'), 'selector');
  assert.equal(typeOf('{hi}'), 'string');
  assert.equal(typeOf('"there"'), 'string');
  assert.equal(typeOf("'said'"), 'said');
  assert.equal(typeOf('$ff'), 'number');
  assert.equal(typeOf('`a'), 'number');
  assert.equal(typeOf('1'), 'number');
  assert.equal(typeOf('gEgo'), 'identifier');
  assert.equal(typeOf('if'), 'keyword');
  assert.equal(typeOf('return'), 'keyword');
  assert.equal(typeOf('else'), 'keyword');
  assert.equal(typeOf('self'), 'keyword');
  assert.equal(typeOf('('), 'punct');
  assert.equal(typeOf('@'), 'operator');
  // Keywords are only keywords at the head of a form.
  const t2 = tokenize('(Print local if)').map((t) => t.type);
  assert.deepEqual(t2, ['punct', 'identifier', 'identifier', 'identifier', 'punct']);
  const t3 = tokenize('(script# 5)(include sci.sh)(use "Main")').map((t) => t.type);
  assert.deepEqual(t3, ['punct', 'keyword', 'number', 'punct', 'punct', 'keyword', 'identifier', 'punct', 'punct', 'keyword', 'string', 'punct']);
  const t4 = tokenize('(Print TRUE foo)', { defines: new Set(['TRUE']) }).map((t) => t.type);
  assert.deepEqual(t4, ['punct', 'identifier', 'define', 'identifier', 'punct']);
  assert.deepEqual(tokenize('#ifdef SCI_0\n#endif').map((t) => t.type), ['preprocessor', 'identifier', 'preprocessor']);
});

test('tokenize tolerates incomplete and invalid input', () => {
  for (const src of ['(Print "unterminated', '(Print {unterminated', "(Said 'look", '(foo', ')))', '(= x 99999)', 'é ~ ^^', '(a ?: b)', '`', '#', '&', '$']) {
    const toks = tokenize(src);
    let prev = 0;
    for (const t of toks) {
      assert.ok(t.start >= prev && t.end > t.start, src);
      assert.equal(src.slice(prev, t.start).trim(), '', `gap in ${JSON.stringify(src)}`);
      prev = t.end;
    }
    assert.equal(src.slice(prev).trim(), '', `tail of ${JSON.stringify(src)}`);
    tokenize(src, { language: 'studio' });
  }
  assert.equal(tokenize('(Print "unterminated')[2].type, 'string');
  assert.equal(tokenize('(= x 99999)').find((t) => t.type === 'error') !== undefined, true);
});

test('tokenize covers every character of the corpus without error tokens (both syntaxes)', () => {
  const check = (text, language, name) => {
    let prev = 0;
    for (const t of tokenize(text, { language })) {
      assert.equal(text.slice(prev, t.start).trim(), '', `${name}: untokenized text before offset ${t.start}`);
      assert.notEqual(t.type, 'error', `${name}: error token ${JSON.stringify(text.slice(t.start, t.end))} at ${t.start}`);
      prev = t.end;
    }
    assert.equal(text.slice(prev).trim(), '', `${name}: untokenized tail`);
  };
  for (const file of corpusFiles()) {
    const text = readFileSync(file, 'latin1');
    assert.equal(detectLanguage(text), 'studio', relName(file));
    check(text, 'studio', relName(file));
    const sci = convertStudioToSci(text, { filename: file }).text;
    assert.equal(detectLanguage(sci), 'sci', relName(file));
    check(sci, 'auto', `${relName(file)} (converted)`);
  }
});

test('keyword and operator lists for autocomplete', () => {
  for (const k of ['script#', 'include', 'use', 'public', 'define', 'enum', 'local', 'synonyms', 'procedure', 'class', 'instance']) {
    assert.ok(sciTopLevelKeywords.includes(k), k);
  }
  for (const k of ['if', 'cond', 'switch', 'switchto', 'while', 'repeat', 'for', 'break', 'breakif', 'continue', 'contif', 'return', 'asm']) {
    assert.ok(sciStatementKeywords.includes(k), k);
  }
  assert.deepEqual([...sciClassLevelKeywords], ['properties', 'method', 'procedure', 'methods']);
  for (const k of ['&tmp', '&rest', '&sizeof', 'else', 'of', 'argc', 'self', 'super']) assert.ok(sciKeywords.includes(k), k);
  for (const op of sciOperators) {
    assert.ok(BinaryOperatorNames[op] || AssignmentOperatorNames[op] || UnaryOperatorNames[op], op);
  }
  assert.equal(new Set(sciOperators).size, sciOperators.length);
  assert.equal(BinaryOperatorNames['u>='], 'UnsignedGreaterEqual');
  assert.equal(AssignmentOperatorNames['mod='], 'Mod');
  assert.equal(UnaryOperatorNames['~'], 'BinaryNot');
  assert.ok(studioKeywords.includes('send') && studioKeywords.includes('var'));
  assert.equal(asmOpcodeNames.length, 126);
  assert.ok(asmOpcodeNames.includes('pushi') && asmOpcodeNames.includes('&rest') && asmOpcodeNames.includes('leai'));
});
