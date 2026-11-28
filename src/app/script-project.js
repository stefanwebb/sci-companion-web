// Mapping between script resources (numbers) and their source files in src/.

import { ResourceType } from '../lib/core/resource-types.js';
import { GameLookups } from '../lib/script/lookups.js';
import { findScriptSource } from '../lib/script/project-tasks.js';

export { findScriptSource, scriptNumberOfSource } from '../lib/script/project-tasks.js';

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
