// Reading a game folder into a Game, and writing its changes back safely.

import { readdir, readFile, writeFile, rename, mkdir, rm, copyFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, sep, dirname, resolve } from 'node:path';
import { Game } from '../src/lib/core/game.js';
import { CliError } from './errors.js';

// Never part of a game: version control, editor clutter, our own backups.
const SKIP_DIRS = new Set(['.git', '.svn', '.hg', 'node_modules', '.sci-backup', '.DS_Store']);
const SKIP_FILES = /^(\.DS_Store|Thumbs\.db|desktop\.ini)$/i;
const MAX_FILE_SIZE = 256 * 1024 * 1024;

/** Reads every file under `dir` into a Map keyed by forward-slash relative path. */
export async function readFolder(dir) {
  const files = new Map();
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(join(current, entry.name));
      } else if (entry.isFile() && !SKIP_FILES.test(entry.name)) {
        const full = join(current, entry.name);
        if ((await stat(full)).size > MAX_FILE_SIZE) continue;
        files.set(relative(dir, full).split(sep).join('/'), new Uint8Array(await readFile(full)));
      }
    }
  };
  await walk(dir);
  return files;
}

/** Finds the game folder for a command: explicit option, $SCI_GAME, or the current folder. */
export function resolveGameDir(option) {
  return resolve(option ?? process.env.SCI_GAME ?? '.');
}

/**
 * Opens a game folder.
 * @returns {Promise<Game>}
 */
export async function openGame(dir) {
  if (!existsSync(dir)) throw new CliError(`Game folder not found: ${dir}`, { code: 'not-found' });
  if (!(await stat(dir)).isDirectory()) throw new CliError(`Not a folder: ${dir}`, { code: 'not-found' });
  const files = await readFolder(dir);
  if (![...files.keys()].some((p) => p.toLowerCase() === 'resource.map')) {
    throw new CliError(`No resource.map in ${dir}: this isn't an SCI game folder. Pass the folder that holds resource.map with --game.`, { code: 'not-a-game' });
  }
  try {
    return new Game(files);
  } catch (e) {
    throw new CliError(`Can't open the game in ${dir}: ${e.message}`, { code: 'bad-game' });
  }
}

/** Writes a file atomically (temp file in the same folder, then rename). */
export async function writeFileAtomic(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.sci-tmp-${process.pid}`;
  await writeFile(temp, bytes);
  await rename(temp, path);
}

/**
 * Writes the game's pending changes (resource.map, packages, patch files, sources…) to its folder.
 * @param {Game} game
 * @param {string} dir
 * @param {{dryRun?: boolean, backup?: boolean}} [options]
 * @returns {Promise<{written: string[], deleted: string[], backupDir?: string}>}
 */
export async function saveGame(game, dir, { dryRun = false, backup = false } = {}) {
  const { changed, deleted } = game.takePendingChanges();
  const result = { written: changed.sort(), deleted: deleted.sort() };
  if (dryRun || (!changed.length && !deleted.length)) return result;
  if (backup) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = join(dir, '.sci-backup', stamp);
    for (const path of [...changed, ...deleted]) {
      const source = join(dir, path);
      if (!existsSync(source)) continue;
      await mkdir(dirname(join(backupDir, path)), { recursive: true });
      await copyFile(source, join(backupDir, path));
    }
    result.backupDir = backupDir;
  }
  for (const path of changed) await writeFileAtomic(join(dir, path), game.files.get(path));
  for (const path of deleted) await rm(join(dir, path), { force: true });
  return result;
}

/** Writes an output file (outside the game folder) and returns its path. */
export async function writeOutput(outDir, name, bytes) {
  const path = join(outDir, name);
  await writeFileAtomic(path, typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes);
  return path;
}

/** Reads an input file given on the command line. */
export async function readInput(path) {
  try {
    return new Uint8Array(await readFile(path));
  } catch (e) {
    throw new CliError(`Can't read ${path}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`, { code: 'not-found' });
  }
}
