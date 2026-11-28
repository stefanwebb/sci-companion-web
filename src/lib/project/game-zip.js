// Game folders as zip files: what "Export as zip" writes and "Open zip" reads (cf. src/app/fs-access.js).

import { zip, unzip, stripCommonRoot } from '../core/zip.js';

/** Files that are never part of a game (OS clutter, version control). */
export const IGNORED_GAME_FILES = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|\.git\/.*)$/i;

/**
 * Unpacks a zipped game: drops OS clutter and macOS resource forks, and strips a single wrapping folder
 * (people commonly zip the game's folder rather than its contents).
 * @param {Uint8Array} bytes
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function unzipGame(bytes) {
  const all = await unzip(bytes);
  for (const path of [...all.keys()]) if (IGNORED_GAME_FILES.test(path) || path.startsWith('__MACOSX/')) all.delete(path);
  return stripCommonRoot(all);
}

/**
 * Zips a game's files (paths relative to the game folder).
 * @param {Map<string, Uint8Array>} files
 * @returns {Promise<Uint8Array>}
 */
export async function zipGame(files) {
  return zip(files);
}

/** File name for a game's zip: the game's name with unsafe characters replaced. */
export function gameZipFileName(name) {
  return `${(name ?? '').replace(/[^\w.\- ]+/g, '_') || 'game'}.zip`;
}
