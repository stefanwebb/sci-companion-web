// Which custom element edits which kind of tab. Editors are loaded on demand.

import { ResourceType } from '../lib/core/resource-types.js';

const hex = { tag: 'sc-hex-viewer', load: () => import('../components/editors/hex-viewer.js') };

/** @type {Record<number, Array<{tag: string, load: () => Promise<unknown>, when?: (game: object, number: number) => boolean}>>} */
const resourceEditors = {};

const fileEditors = [];

const toolEditors = {};

/** `when` (optional) restricts the editor to some resources of the type; first matching registration wins. */
export function registerResourceEditor(type, tag, load, when) {
  (resourceEditors[type] ??= []).push({ tag, load, when });
}

export function registerFileEditor(pattern, tag, load) {
  fileEditors.push({ pattern, tag, load });
}

export function registerTool(name, tag, load) {
  toolEditors[name] = { tag, load };
}

export function hasResourceEditor(type, game, number) {
  return (resourceEditors[type] ?? []).some((e) => !e.when || e.when(game, number));
}

/**
 * Creates (but does not open) the editor element for a tab.
 * @returns {Promise<HTMLElement>}
 */
export async function createEditorElement(tab, game) {
  let entry = hex;
  if (tab.kind === 'resource') {
    entry = (tab.options?.raw ? null : (resourceEditors[tab.type] ?? []).find((e) => !e.when || e.when(game, tab.number))) ?? hex;
  }
  else if (tab.kind === 'file') entry = fileEditors.find((e) => e.pattern.test(tab.path)) ?? hex;
  else if (tab.kind === 'tool') entry = toolEditors[tab.tool] ?? hex;
  await entry.load();
  return document.createElement(entry.tag);
}

export { ResourceType };
