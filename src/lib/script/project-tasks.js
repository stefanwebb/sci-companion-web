// Script project chores shared by the app and the CLI: finding a script's source file, the message
// resource of a new room, searching the game's source files and collecting the said strings of the sources.
// Pure logic (no DOM).

import { ResourceType } from '../core/resource-types.js';
import { bytesToString } from '../core/stream.js';
import { readText } from '../resources/text.js';
import { parseScript } from './syntax/index.js';
import { walk } from './syntax/visitor.js';
import {
  createMessage, createMessageEntry, writeMessage, readMessage, DEFAULT_MESSAGE_VERSION,
} from '../resources/message.js';
import {
  parseVerbs, getDefaultMessageSource, nameToValue, VERBS_FILE_PATH,
} from '../resources/message-source.js';

/** The source file of a script resource (via its name in game.ini), or undefined if it has none. */
export function findScriptSource(game, number) {
  const name = game.getResourceName(ResourceType.Script, number);
  const candidates = [];
  if (name) candidates.push(`src/${name}.sc`);
  candidates.push(`src/script.${String(number).padStart(3, '0')}.sc`, `src/n${String(number).padStart(3, '0')}.sc`, `src/${number}.sc`);
  for (const c of candidates) {
    const found = game.findFile(c);
    if (found) return found;
  }
  return undefined;
}

/** The script number a source file compiles to, or null (headers, or files not registered in game.ini). */
export function scriptNumberOfSource(game, path) {
  if (!/\.sc$/i.test(path)) return null;
  const text = game.readTextFile(path) ?? '';
  const direct = /\(\s*script#?\s+(\d+)\s*\)/i.exec(text) ?? /\(\s*script#?\s+\$([0-9a-f]+)\s*\)/i.exec(text);
  if (direct) return parseInt(direct[1], direct[0].includes('$') ? 16 : 10);
  const base = path.split('/').pop().replace(/\.sc$/i, '').toLowerCase();
  for (const [key, value] of game.ini.entries('Script')) {
    if (value.toLowerCase() === base && /^n\d+$/i.test(key)) return parseInt(key.slice(1), 10);
  }
  return null;
}

/**
 * The message resource of a new SCI1.1 room: one entry, the room's description for noun 1 (N_ROOM) and
 * the Look verb, in the format version of the game's other messages. Stored with the room's name.
 * @returns {number} the message resource number
 */
export function createRoomMessage(game, number, name) {
  const existing = game.list(ResourceType.Message)[0];
  const model = createMessage(existing ? readMessage(existing.data, game.version).version : DEFAULT_MESSAGE_VERSION);
  const look = nameToValue(getDefaultMessageSource(parseVerbs(game.readTextFile(VERBS_FILE_PATH))), 'V_LOOK') || 1;
  model.entries.push(createMessageEntry({ noun: 1, verb: look, text: 'This is the room description.' }));
  game.put(ResourceType.Message, number, writeMessage(model, game.version), { name });
  return number;
}

/** The files "find in files" searches: sources, headers, message / polygon headers, text and ini files. */
export const SEARCHABLE_FILES = /\.(sc|sh|shm|shp|txt|ini|cfg)$/i;

/**
 * Searches the game's source files line by line ("Find in files").
 * @param {import('../core/game.js').Game} game
 * @param {string} query
 * @param {{regex?: boolean, caseSensitive?: boolean, wholeWord?: boolean, maxResults?: number,
 *   files?: RegExp}} [options] wholeWord: the match may not touch letters, digits, _ or -
 * @returns {{matches: {path: string, line: number, col: number, length: number, text: string}[], truncated: boolean}}
 *   line / col are 1-based; every match on a line is listed
 * @throws {Error} for an invalid regular expression
 */
export function findInFiles(game, query, options = {}) {
  if (!query) throw new Error('Nothing to search for');
  const max = options.maxResults ?? 2000;
  let source = options.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (options.wholeWord) source = `(?<![\\w-])(?:${source})(?![\\w-])`;
  let re;
  try {
    re = new RegExp(source, options.caseSensitive ? 'g' : 'gi');
  } catch (e) {
    throw new Error(`Invalid regular expression: ${e.message}`);
  }
  const filter = options.files ?? SEARCHABLE_FILES;
  const paths = [...game.files.keys()].filter((p) => filter.test(p)).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  const matches = [];
  for (const path of paths) {
    const lines = bytesToString(game.files.get(path)).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(lines[i]))) {
        if (matches.length >= max) return { matches, truncated: true };
        matches.push({ path, line: i + 1, col: m.index + 1, length: m[0].length, text: lines[i] });
        if (m[0].length === 0) re.lastIndex++;
      }
    }
  }
  return { matches, truncated: false };
}

/**
 * Searches the strings of text and message resources (what the player reads) with the same matching rules as
 * findInFiles. Unreadable resources are skipped.
 * @returns {{ matches: Array<{resource: string, type: 'text'|'message', number: number, index: number, col: number,
 *   length: number, text: string, noun?: number, verb?: number, condition?: number, sequence?: number}>, truncated: boolean }}
 */
export function findInResources(game, query, options = {}) {
  if (!query) throw new Error('Nothing to search for');
  const max = options.maxResults ?? 2000;
  let source = options.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (options.wholeWord) source = `(?<![\\w-])(?:${source})(?![\\w-])`;
  let re;
  try {
    re = new RegExp(source, options.caseSensitive ? '' : 'i');
  } catch (e) {
    throw new Error(`Invalid regular expression: ${e.message}`);
  }
  const matches = [];
  const consider = (base, index, text, extra = {}) => {
    const m = re.exec(text);
    if (!m) return false;
    if (matches.length >= max) return true;
    matches.push({ ...base, index, col: m.index + 1, length: m[0].length, text, ...extra });
    return false;
  };
  for (const blob of game.list(ResourceType.Text)) {
    let model;
    try { model = readText(blob.data, game.version); } catch { continue; }
    const base = { resource: `text:${blob.number}`, type: 'text', number: blob.number };
    for (let i = 0; i < model.strings.length; i++) if (consider(base, i, model.strings[i])) return { matches, truncated: true };
  }
  for (const blob of game.list(ResourceType.Message)) {
    let model;
    try { model = readMessage(blob.data, game.version); } catch { continue; }
    const base = { resource: `message:${blob.number}`, type: 'message', number: blob.number };
    for (let i = 0; i < model.entries.length; i++) {
      const e = model.entries[i];
      if (consider(base, i, e.text, { noun: e.noun, verb: e.verb, condition: e.condition, sequence: e.sequence })) return { matches, truncated: true };
    }
  }
  return { matches, truncated: false };
}

/**
 * The said strings and synonym clauses of script sources, in the shape said.js validateSaids() wants.
 * @param {import('../core/game.js').Game} game
 * @param {{number: number|null, title: string, path: string}[]} sources e.g. listScriptSources(game)
 * @returns {{scripts: import('../resources/said.js').SaidScript[], parseErrors: {file: string, line: number, col: number, message: string}[]}}
 */
export function collectSourceSaids(game, sources) {
  const scripts = [];
  const parseErrors = [];
  for (const source of sources) {
    const text = game.readTextFile(source.path);
    if (text === undefined) continue;
    const { script, errors } = parseScript(text, { filename: source.path, language: 'auto', isHeader: false });
    for (const e of errors) parseErrors.push({ file: source.path, line: e.line, col: e.col, message: e.message });
    const saids = [];
    const synonyms = [];
    walk(script, (node) => {
      if (node.type === 'PropertyValue' && node.kind === 'said') saids.push({ spec: String(node.value), line: node.pos?.line, column: node.pos?.col });
      else if (node.type === 'Synonym') synonyms.push({ mainWord: node.mainWord, synonyms: node.synonyms, line: node.pos?.line, column: node.pos?.col });
    });
    let number = source.number;
    if (number === null || number === undefined) number = scriptNumberOfSource(game, source.path);
    scripts.push({ number: number ?? -1, name: source.path.split('/').pop(), path: source.path, saids, synonyms });
  }
  return { scripts, parseErrors };
}
