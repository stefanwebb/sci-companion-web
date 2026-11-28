// Mapping between script resources (numbers) and their source files in src/.

import { ResourceType } from '../lib/core/resource-types.js';
import { GameLookups } from '../lib/script/lookups.js';

const lookupsCache = new WeakMap();

/** One GameLookups per game; invalidated for a script whenever its resources change. */
export function getLookups(game) {
  let lookups = lookupsCache.get(game);
  if (!lookups) {
    lookups = new GameLookups(game);
    lookupsCache.set(game, lookups);
    game.addEventListener('change', (e) => {
      const d = e.detail;
      if (d.kind !== 'resources') return;
      if (d.type === ResourceType.Script || d.type === ResourceType.Heap) lookups.invalidate(d.number);
      else if (d.type === ResourceType.Vocab) lookupsCache.delete(game);
    });
    game.addEventListener('change', (e) => {
      if (e.detail.kind === 'files' && /\.sco$/i.test(e.detail.path ?? '')) lookupsCache.delete(game);
    });
  }
  return lookups;
}

export function resetLookups(game) {
  lookupsCache.delete(game);
}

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

/** Opens the right tab for a script: its source when there is one, else the disassembly. */
export function openScript(workspace, number, options = {}) {
  const source = findScriptSource(workspace.game, number);
  if (source) return workspace.openFile(source, options);
  return workspace.openResource(ResourceType.Script, number, options);
}

/** Tokenizer for disassembly listings (for the code editor's syntax colours). */
export function tokenizeDisassembly(text) {
  const tokens = [];
  const re = /(\/\/[^\n]*)|("(?:[^"\\\n]|\\.)*")|(^ {2}[0-9a-f]{4}:(?:[0-9a-f]{2,4} ?)+)|(^ {8}code_[0-9a-f]{4})|(\$[0-9a-f]+\b)|(\((?:instance|class|method|procedure|properties|script|string|said|local|synonyms|public)\b)|(\b(?:of|public)\b)/gim;
  const types = ['comment', 'string', 'address', 'label', 'number', 'keyword', 'keyword'];
  let m;
  while ((m = re.exec(text))) {
    for (let i = 0; i < types.length; i++) {
      if (m[i + 1] === undefined) continue;
      const start = m.index + (types[i] === 'keyword' && m[i + 1].startsWith('(') ? 1 : 0);
      tokens.push({ type: types[i], start, end: m.index + m[0].length });
      if (types[i] === 'address') {
        // The mnemonic follows the address/bytes column.
        const rest = /^\s*([a-z_&!+\-*/%<>=?^|]+[a-z0-9]*)/i.exec(text.slice(re.lastIndex, re.lastIndex + 40));
        if (rest) {
          const s = re.lastIndex + rest[0].length - rest[1].length;
          tokens.push({ type: 'opcode', start: s, end: s + rest[1].length });
          re.lastIndex = s + rest[1].length;
        }
      }
      break;
    }
  }
  return tokens;
}
