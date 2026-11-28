// Creating a new game from one of the template games, as the app's "New game" does and the CLI's
// `new-game` command. Pure logic: the caller supplies the template's files and stores the result.

import { Game } from '../core/game.js';

/**
 * Converts a freshly created template game from SCI Studio syntax to Sierra syntax, as SCICompanion
 * does for new games (the language reference documents Sierra syntax). The compiler is loaded lazily.
 * @param {Game} game
 * @returns {Promise<{ converted: string[], backups: string[], warnings: object[], errors: object[] }>}
 */
export async function convertNewGameSyntax(game) {
  const { convertGameToSciSyntax } = await import('../script/compiler/index.js');
  const result = convertGameToSciSyntax(game, { backup: false });
  // The SCI1.1 template's SaveRestoreDialog uses a define from game.sh without including it.
  const path = game.findFile('src/SaveRestoreDialog.sc');
  if (path) {
    const text = game.readTextFile(path);
    if (!/\(include\s+"?game\.sh"?\)/i.test(text)) {
      game.writeTextFile(path, text.replace(/(\(include\s+"?sci\.sh"?\)[^\n]*\n)/i, '$1(include game.sh)\n'), { silent: true });
    }
  }
  return result;
}

/**
 * Makes a new game out of a template's files: sets its name and (by default) converts its scripts to
 * Sierra syntax. Pending changes are taken, so `game.files` is the complete new game folder.
 * A failed syntax conversion doesn't fail the creation (the game keeps SCI Studio syntax).
 *
 * @param {Map<string, Uint8Array>} files the template folder (consumed: the Game works on this map)
 * @param {{ name: string, sierraSyntax?: boolean }} options
 * @returns {Promise<{ game: Game, conversion: object|null, conversionError: Error|null }>}
 *   conversion: what convertNewGameSyntax() returned (null when not converted)
 */
export async function createGameFromTemplate(files, { name, sierraSyntax = true } = {}) {
  const game = new Game(files);
  game.name = name;
  let conversion = null;
  let conversionError = null;
  if (sierraSyntax) {
    try {
      conversion = await convertNewGameSyntax(game);
    } catch (e) {
      conversionError = e;
    }
  }
  game.takePendingChanges();
  return { game, conversion, conversionError };
}
