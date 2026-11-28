// Shared by the test/syntax-*.test.js suites: the script source corpus that ships in vendor/
// (the SCI0 and SCI1.1 template games, the compiler include files, object snippets ...).
// Every one of those files is written in SCI Studio syntax; the SCI Script corpus used by the
// tests is produced from it with the converter, exactly as SCICompanion does for a new game.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vendorDir } from './helpers.js';
import { convertStudioToSci } from '../src/lib/script/syntax/index.js';

const SOURCE_DIRS = [
  'TemplateGame/SCI0/src', 'TemplateGame/SCI1.1/src', 'TemplateGame/SCI1.1/msg', 'TemplateGame/SCI1.1/poly',
  'CompileInclude', 'Objects/SCI0', 'Objects/SCI1.1', 'Decompiler',
];

let files = null;

/** Absolute paths of every .sc / .sh / .shm / .shp file in the corpus, sorted. */
export function corpusFiles() {
  if (!files) {
    files = [];
    for (const dir of SOURCE_DIRS) {
      const full = join(vendorDir, dir);
      for (const name of readdirSync(full)) {
        if (/\.(sc|sh|shm|shp)$/i.test(name)) files.push(join(full, name));
      }
    }
    files.sort();
  }
  return files;
}

export function relName(file) {
  return file.slice(vendorDir.length + 1);
}

export function readSource(file) {
  return readFileSync(file, 'latin1');
}

const converted = new Map();

/** convertStudioToSci() of a corpus file, cached. */
export function convertedFile(file) {
  if (!converted.has(file)) converted.set(file, convertStudioToSci(readSource(file), { filename: file }));
  return converted.get(file);
}

/**
 * Counts top-level parenthesized forms without parsing: a paren-depth scan that only knows about
 * comments, strings and character literals. Used to confirm the parsers do not skip anything.
 * @param {string} text
 * @param {'sci'|'studio'} language
 * @returns {{ count: number, depth: number }}
 */
export function naiveTopLevelForms(text, language) {
  let depth = 0;
  let count = 0;
  let i = 0;
  const n = text.length;
  const skipQuoted = (close) => {
    i++;
    while (i < n && !(text[i] === close && text[i - 1] !== '\\')) i++;
    i++;
  };
  while (i < n) {
    const c = text[i];
    if (language === 'sci' && c === ';') { while (i < n && text[i] !== '\n') i++; continue; }
    if (language === 'studio' && c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i++; continue; }
    if (language === 'studio' && c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === '"' || c === "'") { skipQuoted(c); continue; }
    if (c === '{') { skipQuoted('}'); continue; }
    if (language === 'sci' && c === '`') { i += 2; continue; }
    if (c === '(') { if (depth === 0) count++; depth++; } else if (c === ')') depth--;
    i++;
  }
  return { count, depth };
}

/** Number of top-level forms in a parsed script (forms inside #ifdef count individually). */
export function countItems(script) {
  let count = 0;
  for (const item of script.items) count += item.type === 'IfDef' ? item.items.length : 1;
  return count;
}
