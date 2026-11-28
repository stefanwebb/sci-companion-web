// Front end for SCICompanion's script languages: tokenizer, parsers, AST, formatter and the
// SCI Studio -> SCI Script converter.
//
//   parseScript(text, { filename, language })  -> { script, errors }
//   formatScript(script, options)              -> SCI Script source text
//   tokenize(text, { language })               -> highlighting tokens
//   convertStudioToSci(text, options)          -> { text, script, errors, warnings }
//
// See ast.js for the node catalogue.

import { detectLanguage } from './lexer.js';
import { parseSciScript } from './parser.js';
import { parseStudioScript } from './studio-parser.js';

/**
 * Parses script source text into an AST. Never throws on bad input: syntax errors are returned,
 * and `script` contains everything that could be parsed around them.
 *
 * @param {string} text  source text (one JS code unit per source byte)
 * @param {object} [options]
 * @param {string} [options.filename]  used to tell headers (.sh, .shm) from scripts
 * @param {boolean} [options.isHeader] overrides the file name check
 * @param {'sci'|'studio'|'auto'} [options.language='sci']
 *   'sci':    SCI Script (Sierra syntax)
 *   'studio': legacy SCI Studio syntax
 *   'auto':   what SCICompanion does when it opens a file - SCI Script if the first line is a
 *             comment containing "Sierra Script", otherwise SCI Studio (see detectLanguage)
 * @returns {{ script: import('./ast.js').Script, errors: import('./ast.js').SyntaxErrorInfo[] }}
 */
export function parseScript(text, options = {}) {
  let language = options.language || 'sci';
  if (language === 'auto') language = detectLanguage(text);
  return language === 'studio' ? parseStudioScript(text, options) : parseSciScript(text, options);
}

export { parseSciScript } from './parser.js';
export { parseStudioScript } from './studio-parser.js';
export {
  formatScript, formatNode, cleanToken, escapeSciString, numberText, LANGUAGE_MARKER_COMMENT,
} from './formatter.js';
export { convertStudioToSci, convertToSciSyntax, sugarScript } from './convert.js';
export {
  tokenize, detectLanguage, isHeaderFilename, Scanner, SCI_LANGUAGE_MARKER,
} from './lexer.js';
export {
  CHILD_KEYS, NODE_TYPES, POSITION_KEYS, indexScript, desugarStatement, numberValue, tokenValue,
  stringValue, signedValue,
} from './ast.js';
export {
  walk, forEachChild, childrenOf, findAll, transform, stripPositions, astDiff, astEqual, nodeAtOffset,
} from './visitor.js';
export * from './operators.js';
