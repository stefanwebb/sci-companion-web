// Game-explorer level operations on resources: create, import, export, rename, renumber, duplicate, delete.

import { ResourceType, resourceInfo, getPatchFileName, parsePatchFileName } from '../lib/core/resource-types.js';
import { makePatchFile, parsePatchFile } from '../lib/core/game.js';
import { zip } from '../lib/core/zip.js';
import { workspace } from './workspace.js';
import { formDialog, confirmDialog, toast } from './dialogs.js';
import { downloadFile, pickFiles } from './dom.js';

/** type -> (game) => Uint8Array | Promise<Uint8Array>: produces a blank resource of that type. */
const defaults = new Map();

/** type -> (game, number, name) => void|Promise: runs after a resource was created (e.g. to write a source file). */
const afterCreate = new Map();

export function registerDefaultResource(type, factory, onCreated) {
  defaults.set(type, factory);
  if (onCreated) afterCreate.set(type, onCreated);
}

/** type -> (workspace) => Promise<number|null>: a custom "new" flow replacing the default number/name dialog. */
const createActions = new Map();

export function registerCreateAction(type, action) {
  createActions.set(type, action);
}

export function canCreate(type) {
  return defaults.has(type) || createActions.has(type);
}

function numberField(game, type, value) {
  return { name: 'number', label: 'Number', type: 'number', value, min: 0, max: game.maxResourceNumber, step: 1 };
}

function validateNumber(game, type, { allowExisting = null } = {}) {
  return (v) => {
    if (!Number.isInteger(v.number)) return 'The number must be a whole number';
    if (v.number !== allowExisting && game.has(type, v.number)) return `${resourceInfo[type].title} ${v.number} already exists`;
    return null;
  };
}

export async function newResource(type) {
  const game = workspace.game;
  const info = resourceInfo[type];
  if (createActions.has(type)) return createActions.get(type)(workspace);
  const factory = defaults.get(type);
  if (!factory) {
    toast(`New ${info.title.toLowerCase()} resources can't be created from scratch yet: import one instead.`, 'error');
    return null;
  }
  const values = await formDialog(`New ${info.title.toLowerCase()}`, [
    numberField(game, type, game.nextFreeNumber(type, type === ResourceType.Script ? 1 : 0)),
    { name: 'name', label: 'Name (optional)', value: '', placeholder: 'Shown in the explorer' },
  ], { okLabel: 'Create', validate: validateNumber(game, type) });
  if (!values) return null;
  const bytes = await factory(game, values.number, values.name.trim());
  game.put(type, values.number, bytes, { name: values.name.trim() || undefined });
  await afterCreate.get(type)?.(game, values.number, values.name.trim());
  workspace.log(`Created ${info.id} ${values.number}.`, 'success');
  workspace.openResource(type, values.number);
  return values.number;
}

/**
 * Imports patch files ("view.000", "12.v56", …) picked by the user.
 * @param {number|null} expectedType restrict to one type (null: any)
 */
export async function importResources(expectedType = null, fileList = null) {
  const game = workspace.game;
  const files = fileList ?? await pickFiles({ multiple: true });
  let imported = 0;
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const parsedName = parsePatchFileName(file.name);
    let type = parsedName?.type ?? expectedType;
    let number = parsedName?.number;
    if (type === null || type === undefined) {
      toast(`${file.name}: can't tell what kind of resource this is. Name it like "view.012" or "12.v56".`, 'error');
      continue;
    }
    if (expectedType !== null && type !== expectedType) {
      toast(`${file.name} is a ${resourceInfo[type].title.toLowerCase()}, not a ${resourceInfo[expectedType].title.toLowerCase()}.`, 'error');
      continue;
    }
    const patch = parsePatchFile(bytes, type);
    if (!patch) {
      toast(`${file.name}: not a valid ${resourceInfo[type].title.toLowerCase()} patch file.`, 'error');
      continue;
    }
    if (number === undefined || game.has(type, number)) {
      const values = await formDialog(`Import ${file.name}`, [numberField(game, type, number ?? game.nextFreeNumber(type))], {
        okLabel: 'Import',
        intro: number !== undefined ? `${resourceInfo[type].title} ${number} already exists. Importing with the same number replaces it.` : undefined,
      });
      if (!values) continue;
      number = values.number;
    }
    try {
      game.put(type, number, patch.payload);
      imported++;
    } catch (e) {
      toast(`${file.name}: ${e.message}`, 'error');
    }
  }
  if (imported) workspace.log(`Imported ${imported} resource${imported === 1 ? '' : 's'}.`, 'success');
  return imported;
}

/** Downloads one resource as a patch file, or several as a zip of patch files. */
export async function exportResources(blobs) {
  const game = workspace.game;
  if (!blobs.length) return;
  const toFile = (blob) => [getPatchFileName(blob.type, blob.number, game.version), makePatchFile(blob.type, blob.data, game.version)];
  try {
    if (blobs.length === 1) {
      const [name, bytes] = toFile(blobs[0]);
      downloadFile(name, bytes);
    } else {
      downloadFile(`${resourceInfo[blobs[0].type].id}-resources.zip`, await zip(blobs.map(toFile)), 'application/zip');
    }
  } catch (e) {
    toast(`Export failed: ${e.message}`, 'error');
  }
}

export async function renameResource(blob) {
  const game = workspace.game;
  const values = await formDialog(`Name ${resourceInfo[blob.type].title.toLowerCase()} ${blob.number}`, [
    { name: 'name', label: 'Name', value: game.getResourceName(blob.type, blob.number) ?? '', hint: 'Names are stored in game.ini; the game itself only uses numbers.' },
  ]);
  if (!values) return;
  game.setResourceName(blob.type, blob.number, values.name.trim());
  const tab = workspace.tabs.find((t) => t.kind === 'resource' && t.type === blob.type && t.number === blob.number);
  if (tab) workspace.setTabState(tab.id, { title: workspace.resourceTitle(blob.type, blob.number) });
}

async function copyTo(blob, title, okLabel) {
  const game = workspace.game;
  return formDialog(title, [numberField(game, blob.type, game.nextFreeNumber(blob.type, blob.number + 1))], {
    okLabel,
    validate: validateNumber(game, blob.type),
  });
}

export async function duplicateResource(blob) {
  const game = workspace.game;
  const values = await copyTo(blob, `Duplicate ${resourceInfo[blob.type].title.toLowerCase()} ${blob.number}`, 'Duplicate');
  if (!values) return;
  const name = game.getResourceName(blob.type, blob.number);
  game.put(blob.type, values.number, blob.data, { name: name ? `${name} copy` : undefined });
  if (blob.type === ResourceType.Script && game.version.SeparateHeapResources && game.has(ResourceType.Heap, blob.number)) {
    game.put(ResourceType.Heap, values.number, game.getData(ResourceType.Heap, blob.number));
  }
}

export async function renumberResource(blob) {
  const game = workspace.game;
  const values = await copyTo(blob, `Renumber ${resourceInfo[blob.type].title.toLowerCase()} ${blob.number}`, 'Renumber');
  if (!values) return;
  const name = game.getResourceName(blob.type, blob.number);
  const data = blob.data;
  workspace.closeResourceTabs(blob.type, blob.number);
  game.put(blob.type, values.number, data, { name: name ?? undefined });
  game.remove(blob.type, blob.number);
}

export async function deleteResources(blobs) {
  const game = workspace.game;
  if (!blobs.length) return false;
  const what = blobs.length === 1
    ? `${resourceInfo[blobs[0].type].title.toLowerCase()} ${blobs[0].number}${game.getResourceName(blobs[0].type, blobs[0].number) ? ` (${game.getResourceName(blobs[0].type, blobs[0].number)})` : ''}`
    : `${blobs.length} resources`;
  if (!(await confirmDialog('Delete resource?', `Delete ${what} from the game? This can't be undone.`, { okLabel: 'Delete', danger: true }))) return false;
  for (const blob of blobs) {
    workspace.closeResourceTabs(blob.type, blob.number);
    game.remove(blob.type, blob.number);
    // An SCI1.1 script's heap resource is meaningless on its own.
    if (blob.type === ResourceType.Script && game.version.SeparateHeapResources) game.remove(ResourceType.Heap, blob.number);
  }
  workspace.log(`Deleted ${what}.`);
  return true;
}
