// Game-explorer level operations on resources (delete, duplicate, renumber, rename), with the rules the
// app applies, shared by the app (src/app/resource-actions.js) and the CLI.
//
// SCI1.1 scripts come in two resources: the script and its heap (same number). A heap is meaningless on
// its own, so deleting a script deletes its heap, and duplicating / renumbering a script takes its heap along.

import { ResourceType, resourceInfo } from '../core/resource-types.js';

const hasSeparateHeap = (game, type) => type === ResourceType.Script && game.version.SeparateHeapResources;

/**
 * Why `number` can't be used for a new resource of `type`, or null if it can.
 * @param {{ allowExisting?: number|null }} [options] a number that may exist (the resource's own)
 */
export function checkNewNumber(game, type, number, { allowExisting = null } = {}) {
  if (!Number.isInteger(number)) return 'The number must be a whole number';
  if (number < 0 || number > game.maxResourceNumber) return `The number must be between 0 and ${game.maxResourceNumber}`;
  if (number !== allowExisting && game.has(type, number)) return `${resourceInfo[type].title} ${number} already exists`;
  return null;
}

function requireNewNumber(game, type, number) {
  const problem = checkNewNumber(game, type, number);
  if (problem) throw new Error(problem);
}

function requireExisting(game, type, number) {
  if (!game.has(type, number)) throw new Error(`${resourceInfo[type].title} ${number} doesn't exist`);
}

/**
 * Removes a resource (every copy) and, for an SCI1.1 script, its heap.
 * @returns {Array<{ type: number, number: number }>} what was removed
 */
export function deleteResource(game, type, number) {
  const removed = [];
  if (game.remove(type, number)) removed.push({ type, number });
  // An SCI1.1 script's heap resource is meaningless on its own.
  if (hasSeparateHeap(game, type) && game.remove(ResourceType.Heap, number)) removed.push({ type: ResourceType.Heap, number });
  return removed;
}

/**
 * Copies a resource to a free number. The copy's name is "<name> copy" when the original has a name.
 * An SCI1.1 script's heap is copied too.
 * @returns {Array<{ type: number, number: number }>} what was created
 */
export function duplicateResource(game, type, number, to) {
  requireExisting(game, type, number);
  requireNewNumber(game, type, to);
  const name = game.getResourceName(type, number);
  const created = [];
  game.put(type, to, game.getData(type, number), { name: name ? `${name} copy` : undefined });
  created.push({ type, number: to });
  if (hasSeparateHeap(game, type) && game.has(ResourceType.Heap, number)) {
    game.put(ResourceType.Heap, to, game.getData(ResourceType.Heap, number));
    created.push({ type: ResourceType.Heap, number: to });
  }
  return created;
}

/**
 * Moves a resource to a free number, keeping its name. An SCI1.1 script's heap moves with it.
 * (A script's source still declares the old number in `(script# N)`: it has to be edited separately.)
 * @returns {Array<{ type: number, from: number, to: number }>} what moved
 */
export function renumberResource(game, type, number, to) {
  requireExisting(game, type, number);
  requireNewNumber(game, type, to);
  const moved = [];
  const move = (t) => {
    const name = game.getResourceName(t, number);
    const data = game.getData(t, number);
    game.put(t, to, data, { name: name ?? undefined });
    game.remove(t, number);
    moved.push({ type: t, from: number, to });
  };
  move(type);
  if (hasSeparateHeap(game, type) && game.has(ResourceType.Heap, number) && !game.has(ResourceType.Heap, to)) move(ResourceType.Heap);
  return moved;
}

/** Sets (or, with an empty name, clears) the game.ini name of a resource. */
export function renameResource(game, type, number, name) {
  requireExisting(game, type, number);
  game.setResourceName(type, number, (name ?? '').trim());
}
