// Blank resources: what "New <type>" in the game explorer (and the CLI's `new` command) starts from.
// Scripts are not here: a new script is created from source (see script/compiler/templates.js).

import { ResourceType, resourceInfo } from '../core/resource-types.js';
import { writeView, createView } from '../resources/view.js';
import { writePalette, createPalette, clonePalette, loadGlobalPalette } from '../resources/palette.js';
import { writeFont, createFont } from '../resources/font.js';
import { writeCursor, createCursor } from '../resources/cursor.js';
import { writePic, createDefaultPic } from '../resources/pic.js';
import { createSound, writeSound } from '../resources/sound.js';
import { createText, writeText } from '../resources/text.js';
import { createMessage, writeMessage, readMessage, DEFAULT_MESSAGE_VERSION } from '../resources/message.js';

/** type -> (game) => Uint8Array */
const factories = new Map([
  [ResourceType.View, (game) => writeView(createView(game.version), game.version)],
  [ResourceType.Pic, (game) => writePic(createDefaultPic(game.version), game.version)],
  [ResourceType.Font, (game) => writeFont(createFont(game.version), game.version)],
  [ResourceType.Cursor, (game) => writeCursor(createCursor(), game.version)],
  [ResourceType.Sound, (game) => writeSound(createSound(game.version), game.version)],
  [ResourceType.Palette, (game) => {
    // Start from the game's global palette when it has one: a fresh all-black palette is rarely wanted.
    const global = loadGlobalPalette(game);
    return writePalette(global ? clonePalette(global) : createPalette(), game.version);
  }],
  [ResourceType.Text, (game) => writeText(createText(), game.version)],
  [ResourceType.Message, (game) => {
    // Match the message format the game already uses.
    let msgVersion = DEFAULT_MESSAGE_VERSION;
    const existing = game.list(ResourceType.Message)[0];
    if (existing) {
      try {
        msgVersion = readMessage(existing.data, game.version).version;
      } catch {
        // Fall back to the default format.
      }
    }
    return writeMessage(createMessage(msgVersion), game.version);
  }],
]);

/** Resource types that can be created blank. */
export const BLANK_RESOURCE_TYPES = Object.freeze([...factories.keys()]);

export function canCreateBlank(type) {
  return factories.has(type);
}

/**
 * The bytes of a blank resource of `type` for this game.
 * @param {import('../core/game.js').Game} game
 * @param {number} type ResourceType
 * @returns {Uint8Array}
 */
export function createBlankResource(game, type) {
  const factory = factories.get(type);
  if (!factory) throw new Error(`New ${resourceInfo[type].title.toLowerCase()} resources can't be created from scratch: import one instead.`);
  return factory(game);
}

/** The number "New <type>" suggests: the first free one (scripts start at 1; 0 is Main). */
export function suggestNewNumber(game, type) {
  return game.nextFreeNumber(type, type === ResourceType.Script ? 1 : 0);
}
