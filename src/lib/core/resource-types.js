// Resource type ids are the on-disk ids used by resource.map (0..17 for SCI0 - SCI1.1).
import { ResourceMapFormat } from './version.js';

export const ResourceType = Object.freeze({
  View: 0,
  Pic: 1,
  Script: 2,
  Text: 3,
  Sound: 4,
  Memory: 5,
  Vocab: 6,
  Font: 7,
  Cursor: 8,
  Patch: 9,
  Bitmap: 10,
  Palette: 11,
  CDAudio: 12,
  Audio: 13,
  Sync: 14,
  Message: 15,
  AudioMap: 16,
  Heap: 17,
});

/** Indexed by ResourceType. `sci0` / `sci1` are the patch-file naming patterns ("view.000" vs "0.v56"). */
export const resourceInfo = Object.freeze([
  { id: 'view', title: 'View', plural: 'Views', sci0Prefix: 'view', sci1Ext: 'v56' },
  { id: 'pic', title: 'Pic', plural: 'Pics', sci0Prefix: 'pic', sci1Ext: 'p56' },
  { id: 'script', title: 'Script', plural: 'Scripts', sci0Prefix: 'script', sci1Ext: 'scr' },
  { id: 'text', title: 'Text', plural: 'Texts', sci0Prefix: 'text', sci1Ext: 'tex' },
  { id: 'sound', title: 'Sound', plural: 'Sounds', sci0Prefix: 'sound', sci1Ext: 'snd' },
  { id: 'memory', title: 'Memory', plural: 'Memory', sci0Prefix: 'memory', sci1Ext: 'mem' },
  { id: 'vocab', title: 'Vocab', plural: 'Vocabs', sci0Prefix: 'vocab', sci1Ext: 'voc' },
  { id: 'font', title: 'Font', plural: 'Fonts', sci0Prefix: 'font', sci1Ext: 'fon' },
  { id: 'cursor', title: 'Cursor', plural: 'Cursors', sci0Prefix: 'cursor', sci1Ext: 'cur' },
  { id: 'patch', title: 'Patch', plural: 'Patches', sci0Prefix: 'patch', sci1Ext: 'pat' },
  { id: 'bitmap', title: 'Bitmap', plural: 'Bitmaps', sci0Prefix: 'bitmap', sci1Ext: 'bit' },
  { id: 'palette', title: 'Palette', plural: 'Palettes', sci0Prefix: 'palette', sci1Ext: 'pal' },
  { id: 'cda', title: 'CD Audio', plural: 'CD Audio', sci0Prefix: 'cda', sci1Ext: 'cda' },
  { id: 'audio', title: 'Audio', plural: 'Audio', sci0Prefix: 'audio', sci1Ext: 'aud' },
  { id: 'sync', title: 'Sync', plural: 'Sync', sci0Prefix: 'syn', sci1Ext: 'syn' },
  { id: 'message', title: 'Message', plural: 'Messages', sci0Prefix: 'message', sci1Ext: 'msg' },
  { id: 'map', title: 'Map', plural: 'Maps', sci0Prefix: 'map', sci1Ext: 'map' },
  { id: 'heap', title: 'Heap', plural: 'Heaps', sci0Prefix: 'heap', sci1Ext: 'hep' },
]);

export const NUM_RESOURCE_TYPES = resourceInfo.length;

export function isValidResourceType(type) {
  return Number.isInteger(type) && type >= 0 && type < NUM_RESOURCE_TYPES;
}

export function resourceTypeFromId(id) {
  const i = resourceInfo.findIndex((r) => r.id === id);
  return i < 0 ? undefined : i;
}

/** The on-disk patch file name for a resource, e.g. "view.000" (SCI0) or "0.v56" (SCI1+). */
export function getPatchFileName(type, number, version) {
  const info = resourceInfo[type];
  if (version.MapFormat > ResourceMapFormat.SCI0) return `${number}.${info.sci1Ext}`;
  return `${info.sci0Prefix}.${String(number).padStart(3, '0')}`;
}

/**
 * Parses a patch file name in either naming convention.
 * @returns {{type:number, number:number}|null}
 */
export function parsePatchFileName(filename) {
  const name = filename.toLowerCase().split('/').pop();
  let m = /^([a-z]+)\.(\d{1,5})$/.exec(name);
  if (m) {
    const type = resourceInfo.findIndex((r) => r.sci0Prefix === m[1]);
    if (type >= 0) return { type, number: parseInt(m[2], 10) };
  }
  m = /^(\d{1,5})\.([a-z0-9]{3})$/.exec(name);
  if (m) {
    const type = resourceInfo.findIndex((r) => r.sci1Ext === m[2]);
    if (type >= 0) return { type, number: parseInt(m[1], 10) };
  }
  return null;
}
