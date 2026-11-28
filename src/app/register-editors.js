// Wires resource types / file kinds to their editor components, thumbnail renderers and
// "new resource" factories. Imported once by the shell.

import { ResourceType } from '../lib/core/resource-types.js';
import { registerResourceEditor, registerFileEditor, registerTool } from './editors.js';
import { registerDefaultResource } from './resource-actions.js';
import { installBuildHooks } from './build.js';
import { createText, writeText } from '../lib/resources/text.js';
import { createMessage, writeMessage, readMessage, DEFAULT_MESSAGE_VERSION } from '../lib/resources/message.js';
import { registerThumbnail, putRGBA32 } from './thumbnails.js';
import { blitIndexed } from './dom.js';
import { readView, writeView, createView } from '../lib/resources/view.js';
import { readPalette, writePalette, createPalette, clonePalette, getDisplayPalette, loadGlobalPalette, paletteToRGBA32 } from '../lib/resources/palette.js';
import { readFont, writeFont, createFont, renderText } from '../lib/resources/font.js';
import { readCursor, writeCursor, createCursor, cursorRGBA32 } from '../lib/resources/cursor.js';
import { readPic, writePic, createDefaultPic } from '../lib/resources/pic.js';
import { createSound, writeSound } from '../lib/resources/sound.js';
import { drawPic, picScreenToRGBA, PicScreen } from '../lib/resources/pic-render.js';

// ---- graphics: explorer thumbnails and blank resources -----------------------------------------
registerThumbnail(ResourceType.View, (game, blob, canvas) => {
  const view = readView(blob.data, game.version);
  const cel = view.loops[0].cels[0];
  blitIndexed(canvas, cel.pixels, cel.width, cel.height, paletteToRGBA32(getDisplayPalette(game, view.palette)), cel.transparentColor);
});

registerThumbnail(ResourceType.Pic, (game, blob, canvas) => {
  const pic = readPic(blob.data, game.version);
  const render = drawPic(pic);
  const rgba = picScreenToRGBA(render, PicScreen.Visual, pic, { palette: pic.isVGA ? getDisplayPalette(game, pic.palette) : undefined });
  putRGBA32(canvas, new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >> 2), render.width, render.height);
});

registerThumbnail(ResourceType.Font, (game, blob, canvas) => {
  const font = readFont(blob.data, game.version);
  const sample = renderText(font, 'Abc\n123');
  // Ink on "paper", with a little margin.
  const w = sample.width + 4;
  const h = sample.height + 4;
  const rgba = new Uint32Array(w * h).fill(0xfff3f1ea);
  for (let y = 0; y < sample.height; y++) {
    for (let x = 0; x < sample.width; x++) if (sample.pixels[y * sample.width + x]) rgba[(y + 2) * w + x + 2] = 0xff201c1b;
  }
  putRGBA32(canvas, rgba, w, h);
});

registerThumbnail(ResourceType.Cursor, (game, blob, canvas) => {
  const cursor = readCursor(blob.data, game.version);
  const colors = cursorRGBA32(game.version);
  putRGBA32(canvas, Uint32Array.from(cursor.pixels, (p) => colors[p]), 16, 16);
});

registerThumbnail(ResourceType.Palette, (game, blob, canvas) => {
  const palette = readPalette(blob.data);
  const rgba = paletteToRGBA32(palette);
  putRGBA32(canvas, Uint32Array.from({ length: 256 }, (_, i) => (palette.colors[i].used ? rgba[i] : 0)), 16, 16);
});

registerResourceEditor(ResourceType.Palette, 'sc-palette-editor', () => import('../components/editors/palette-editor.js'));
registerResourceEditor(ResourceType.Pic, 'sc-pic-editor', () => import('../components/editors/pic-editor.js'));
registerResourceEditor(ResourceType.View, 'sc-view-editor', () => import('../components/editors/view-editor.js'));
registerResourceEditor(ResourceType.Font, 'sc-font-editor', () => import('../components/editors/font-editor.js'));
registerResourceEditor(ResourceType.Cursor, 'sc-cursor-editor', () => import('../components/editors/cursor-editor.js'));

registerDefaultResource(ResourceType.View, (game) => writeView(createView(game.version), game.version));
registerDefaultResource(ResourceType.Pic, (game) => writePic(createDefaultPic(game.version), game.version));
registerDefaultResource(ResourceType.Font, (game) => writeFont(createFont(game.version), game.version));
registerDefaultResource(ResourceType.Cursor, (game) => writeCursor(createCursor(), game.version));
registerDefaultResource(ResourceType.Sound, (game) => writeSound(createSound(game.version), game.version));
registerDefaultResource(ResourceType.Palette, (game) => {
  // Start from the game's global palette when it has one: a fresh all-black palette is rarely wanted.
  const global = loadGlobalPalette(game);
  return writePalette(global ? clonePalette(global) : createPalette(), game.version);
});

// ---- text-like resources ----------------------------------------------------------------------
registerResourceEditor(ResourceType.Text, 'sc-text-editor', () => import('../components/editors/text-editor.js'));
registerResourceEditor(ResourceType.Message, 'sc-message-editor', () => import('../components/editors/message-editor.js'));
registerResourceEditor(ResourceType.Vocab, 'sc-vocab-editor', () => import('../components/editors/vocab-editor.js'),
  (game, number) => number === game.version.MainVocabResource && game.version.HasSaidVocab);

registerDefaultResource(ResourceType.Text, (game) => writeText(createText(), game.version));
registerDefaultResource(ResourceType.Message, (game) => {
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
});

// ---- scripts and other project text files ------------------------------------------------------
registerResourceEditor(ResourceType.Script, 'sc-disassembly-viewer', () => import('../components/editors/script-editor.js'));
registerFileEditor(/\.(sc|sh|shm|shp|txt|ini|cfg|conf|md)$/i, 'sc-script-editor', () => import('../components/editors/script-editor.js'));


// ---- system vocab tables and tools -----------------------------------------------------------
registerResourceEditor(ResourceType.Vocab, 'sc-vocab-table-viewer', () => import('../components/editors/vocab-tables.js'),
  (game, number) => number === 996 || number === 997 || number === 999);
registerTool('find', 'sc-find-in-files', () => import('../components/sc-find-in-files.js'));

// ---- sound and digital audio -------------------------------------------------------------------
registerResourceEditor(ResourceType.Sound, 'sc-sound-editor', () => import('../components/editors/sound-editor.js'));
registerTool('audio', 'sc-audio-browser', () => import('../components/editors/audio-browser.js'));

// ---- compiler / decompiler commands ------------------------------------------------------------
installBuildHooks();
