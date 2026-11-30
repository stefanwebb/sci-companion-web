// Where the engine's parts are put together: the module instances a game needs and the table of kernel
// functions they provide.

import { createGfx } from './gfx/index.js';
import { createSound } from './sound/index.js';
import { Vocabulary, hasParser } from './parser/vocabulary.js';
import { MessageState } from './message.js';
import { miscKernels } from './kernel/misc.js';
import { listKernels } from './kernel/lists.js';
import { saveKernels } from './kernel/savegame.js';
import { stringKernels } from './kernel/strings.js';
import { mathKernels } from './kernel/math.js';
import { movementKernels } from './kernel/movement.js';
import { fileKernels, saveState as saveFileState, loadState as loadFileState, closeAllFileHandles } from './kernel/files.js';
import { parserKernels } from './kernel/parser.js';
import { pathingKernels } from './kernel/pathing.js';
import { soundKernels } from './kernel/sound.js';
import { uiKernels } from './kernel/graphics-ui.js';
import { animKernels } from './kernel/graphics-anim.js';

/**
 * Creates the graphics, parser, message and sound modules of a new engine state.
 * @param {object} s the engine state (script 0 is loaded, the game is identified)
 * @param {{audio?: {driver?: string, output?: object}, previous?: object}} options `previous` is the state
 *   being replaced on a restart: the audio output carries over
 */
export function createModules(s, { audio, previous } = {}) {
  s.gfx = createGfx(s);
  if (hasParser(s)) s.vocabulary = new Vocabulary(s);
  s.msgState = new MessageState(s);
  s.sound = createSound(s, { driver: audio?.driver ?? 'adlib', output: audio?.output ?? null });
  s.saveModuleStates = () => ({ messages: s.msgState.saveState(), files: saveFileState(s) });
  s.loadModuleStates = (state) => {
    if (state.messages) s.msgState.loadState(state.messages);
    if (state.files) loadFileState(s, state.files);
  };
  s.closeFiles = () => closeAllFileHandles(s);
  // Files a game left open are written out before its state is thrown away.
  previous?.closeFiles?.();
}

/** Every kernel function, by ScummVM's kernel name. */
export function kernelFunctions() {
  return {
    ...miscKernels, ...listKernels, ...saveKernels, ...stringKernels, ...mathKernels, ...movementKernels,
    ...fileKernels, ...parserKernels, ...pathingKernels, ...soundKernels, ...uiKernels, ...animKernels,
  };
}
