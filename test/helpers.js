// Shared test helpers: load the vendored template games (or any folder on disk) into a Game.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Game } from '../src/lib/core/game.js';

export const projectRoot = fileURLToPath(new URL('..', import.meta.url));
export const vendorDir = join(projectRoot, 'vendor', 'scicompanion');

/** Reads a directory tree into the Map<path, Uint8Array> shape that Game expects. */
export function readFolder(dir, base = dir, files = new Map()) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) readFolder(full, base, files);
    else files.set(relative(base, full).split(sep).join('/'), new Uint8Array(readFileSync(full)));
  }
  return files;
}

export function loadTemplateFiles(which) {
  return readFolder(join(vendorDir, 'TemplateGame', which === 'sci0' ? 'SCI0' : 'SCI1.1'));
}

/** @param {'sci0'|'sci11'} which */
export function loadTemplateGame(which) {
  return new Game(loadTemplateFiles(which));
}

/**
 * Optional real-game test data (not part of the repo). Point SCI_TEST_GAMES at a folder whose
 * sub-folders are SCI game directories; returns [] when unset so tests can skip cleanly.
 */
export function listExtraGameFolders() {
  const dir = process.env.SCI_TEST_GAMES;
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(dir, e.name))
    .filter((d) => readdirSync(d).some((f) => f.toLowerCase() === 'resource.map'));
}
