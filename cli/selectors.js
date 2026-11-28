// Resource selectors on the command line:
//   view:0          one resource                       view:0-10   a range
//   view:*  view    every resource of a type           view:Ego    by its game.ini name (case-insensitive)
//   view.000        SCI0 patch-file name               0.v56       SCI1+ patch-file name
//   all  *          every resource of every type
// Type names: view pic script text sound memory vocab font cursor patch bitmap palette cda audio sync
// message (msg) map heap. Several selectors may be given; duplicates are removed.

import { resourceInfo, resourceTypeFromId, parsePatchFileName, NUM_RESOURCE_TYPES } from '../src/lib/core/resource-types.js';
import { UsageError } from './errors.js';

const TYPE_ALIASES = { msg: 'message', syn: 'sync', snd: 'sound', scr: 'script', voc: 'vocab', pal: 'palette', cur: 'cursor', fon: 'font', tex: 'text', hep: 'heap', views: 'view', pics: 'pic', scripts: 'script', sounds: 'sound', fonts: 'font', cursors: 'cursor', palettes: 'palette', messages: 'message', texts: 'text', vocabs: 'vocab' };

export function typeNames() {
  return resourceInfo.map((r) => r.id);
}

/** Resolves a type name (or alias, or number) to a ResourceType, or throws a usage error. */
export function parseType(name) {
  const lower = String(name).toLowerCase();
  if (/^\d+$/.test(lower) && Number(lower) < NUM_RESOURCE_TYPES) return Number(lower);
  const type = resourceTypeFromId(TYPE_ALIASES[lower] ?? lower);
  if (type === undefined) throw new UsageError(`Unknown resource type "${name}". Types: ${typeNames().join(', ')}`);
  return type;
}

export function isTypeName(name) {
  try {
    parseType(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {import('../src/lib/core/game.js').Game} game
 * @param {string[]} selectors
 * @param {{allowMissing?: boolean}} [options] allowMissing: return single `type:number` selectors even if the resource doesn't exist
 * @returns {Array<{type:number, number:number}>} sorted by type then number
 */
export function selectResources(game, selectors, { allowMissing = false } = {}) {
  const out = new Map();
  const add = (type, number) => out.set(`${type}:${number}`, { type, number });
  for (const raw of selectors) {
    const sel = raw.trim();
    if (sel === 'all' || sel === '*') {
      for (const t of game.presentTypes()) for (const b of game.list(t)) add(t, b.number);
      continue;
    }
    const patch = parsePatchFileName(sel);
    if (patch && !sel.includes(':')) {
      if (!allowMissing && !game.has(patch.type, patch.number)) throw new UsageError(`${resourceInfo[patch.type].id} ${patch.number} doesn't exist`);
      add(patch.type, patch.number);
      continue;
    }
    const m = /^([a-z0-9]+)(?::(.+))?$/i.exec(sel);
    if (!m) throw new UsageError(`Can't understand the resource selector "${sel}". Use e.g. view:0, view:0-10, view:* or view.000`);
    const type = parseType(m[1]);
    const what = m[2];
    const all = game.list(type);
    if (what === undefined || what === '*') {
      for (const b of all) add(type, b.number);
      continue;
    }
    const range = /^(\d+)-(\d+)$/.exec(what);
    if (range) {
      const [lo, hi] = [Number(range[1]), Number(range[2])].sort((a, b) => a - b);
      for (const b of all) if (b.number >= lo && b.number <= hi) add(type, b.number);
      continue;
    }
    if (/^\d+$/.test(what)) {
      const number = Number(what);
      if (!allowMissing && !game.has(type, number)) throw new UsageError(`${resourceInfo[type].id} ${number} doesn't exist`);
      add(type, number);
      continue;
    }
    // By name.
    const lower = what.toLowerCase();
    const named = all.filter((b) => (game.getResourceName(type, b.number) ?? '').toLowerCase() === lower);
    if (!named.length) throw new UsageError(`No ${resourceInfo[type].id} named "${what}"`);
    for (const b of named) add(type, b.number);
  }
  return [...out.values()].sort((a, b) => (a.type - b.type) || (a.number - b.number));
}

/** Parses exactly one `type:number` (the resource may not exist yet). */
export function parseSingle(game, selector) {
  const list = selectResources(game, [selector], { allowMissing: true });
  if (list.length !== 1) throw new UsageError(`"${selector}" must name exactly one resource (e.g. view:12)`);
  return list[0];
}
