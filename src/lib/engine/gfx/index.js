// The graphics container of a 16-bit SCI game: `s.gfx`.
// createGfx() builds the classes in the order of ScummVM's SciEngine::initGraphics (sci.cpp).

import { GfxScreen } from './screen.js';
import { GfxPalette } from './palette16.js';
import { GfxCache } from './cache.js';
import { GfxPorts } from './ports.js';
import { GfxCursor } from './cursor.js';
import { GfxCompare } from './compare.js';
import { GfxTransitions } from './transitions.js';
import { GfxPaint16 } from './paint16.js';
import { GfxAnimate } from './animate.js';
import { GfxText16 } from './text16.js';
import { GfxControls16 } from './controls16.js';
import { GfxMenu } from './menu.js';
import { GfxPicture } from './picture.js';
import { said } from '../parser/said.js';
import { SAID_NO_MATCH } from '../parser/vocabulary.js';

/** The members of the container that have state, in creation order. */
const members = [
  'screen', 'palette', 'cache', 'ports', 'cursor', 'compare', 'transitions', 'paint16', 'animate', 'text16', 'controls16', 'menu',
];

/**
 * Creates the graphics classes for a game and sets up ports, menu and the default palette.
 * The game's resources, version and features must be known (`s.resMan`, `s.sciVersion`, `s.features`).
 * @param {object} s the engine state
 * @returns {object} the container: { s, screen, palette, cache, ports, cursor, compare, transitions, paint16,
 *   animate, text16, controls16, menu, GfxPicture, saveState(), loadState(state) }
 */
export function createGfx(s) {
  const gfx = {
    s,
    /** The class GfxPaint16 draws pictures with. */
    GfxPicture,

    /** The state of every graphics class, structured-cloneable. */
    saveState() {
      const state = {};
      for (const name of members) {
        const member = gfx[name];
        if (member && typeof member.saveState === 'function') state[name] = member.saveState();
      }
      return state;
    },

    /** Restores what saveState() returned; views and fonts are reloaded on demand. */
    loadState(state) {
      for (const name of members) {
        const member = gfx[name];
        if (member && typeof member.loadState === 'function' && state[name] !== undefined) member.loadState(state[name]);
      }
      if (typeof gfx.cache.purgeCache === 'function') gfx.cache.purgeCache();
      gfx.text16._font = null;
    },
  };

  gfx.screen = new GfxScreen(gfx);
  gfx.palette = new GfxPalette(gfx);
  gfx.cache = new GfxCache(gfx);

  // SCI0-SCI1.1 graphic objects creation
  gfx.ports = new GfxPorts(gfx);
  gfx.cursor = new GfxCursor(gfx);
  gfx.compare = new GfxCompare(gfx);
  gfx.transitions = new GfxTransitions(gfx);
  gfx.paint16 = new GfxPaint16(gfx);
  gfx.animate = new GfxAnimate(gfx);
  gfx.text16 = new GfxText16(gfx);
  gfx.controls16 = new GfxControls16(gfx);
  gfx.menu = new GfxMenu(gfx);

  gfx.menu.reset();
  // menu items with a said spec are matched against the parsed sentence by the parser
  gfx.menu.said = (saidVmPtr) => !!s.vocabulary && said(s.vocabulary, s.heap.bytes, false, saidVmPtr) !== SAID_NO_MATCH;

  gfx.ports.init(s.features.usesOldGfxFunctions());
  gfx.paint16.init();

  // Set default (EGA or resource 999) palette
  gfx.palette.setDefault();

  return gfx;
}
