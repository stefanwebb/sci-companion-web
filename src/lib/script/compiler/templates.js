// Source text for new scripts and rooms (SCICompanion's New Script / New Room dialogs:
// Dialogs/NewScriptDialog.cpp, Dialogs/NewRoomDialog.cpp, Compile/ScriptMakerHelper.cpp).

import { ResourceType } from '../../core/resource-types.js';
import { convertStudioToSci } from '../syntax/convert.js';
import { LANGUAGE_MARKER_COMMENT } from '../syntax/formatter.js';
import {
  getGameScriptSyntax, getAddPolygonsCall, getPolygonFilePath, getPolygonFileName, generatePolygons,
} from '../../resources/polygon.js';
import {
  createMessageHeader, generateMessageHeader, getNouns, messageHeaderPath, messageHeaderFileName, addDefine,
  NOUNS_AND_CASES_SOURCES,
} from '../../resources/message-source.js';

// The scripts a new room uses, when the game has them (the ones the dialog preselects).
const ROOM_USES_SCI0 = ['Controls', 'Cycle', 'Door', 'Feature', 'Game', 'Inv', 'Main', 'Obj'];
const ROOM_USES_SCI11 = ['Cycle', 'Door', 'Feature', 'Actor', 'Game', 'Main', 'System', 'Polygon'];

const pad3 = (n) => String(n).padStart(3, '0');

/** Titles of the game's scripts, in game.ini order. */
function scriptTitles(game) {
  const out = [];
  for (const [key, value] of game.ini.entries('Script')) if (/^n\d+$/i.test(key)) out.push({ number: parseInt(key.slice(1), 10), title: String(value) });
  return out;
}

/**
 * The lowest script number at or above `from` that no script resource or game.ini entry uses
 * (rooms conventionally start at 100 in SCI1.1 games).
 * @param {import('../../core/game.js').Game} game
 * @param {{ kind?: 'script'|'room', from?: number }} [options]
 */
export function suggestScriptNumber(game, options = {}) {
  const used = new Set(scriptTitles(game).map((s) => s.number));
  let n = options.from ?? (options.kind === 'room' && game.version.SeparateHeapResources ? 100 : 0);
  const max = game.maxResourceNumber ?? 999;
  while (n <= max && (used.has(n) || game.get(ResourceType.Script, n))) n++;
  return n;
}

function studioHeader(lines, sci11) {
  return (sci11 ? '(version 2)\n' : '') + lines.join('\n') + '\n';
}

function newScriptText({ sci11, number, includes, uses }) {
  const lines = [];
  for (const name of includes) lines.push(`(include "${name}")`);
  for (const name of uses) lines.push(`(use "${name}")`);
  lines.push(`(script ${number})`);
  return studioHeader(lines, sci11);
}

function newRoomText({ sci11, number, picture, includes, uses, name, messages, polygons }) {
  const roomClass = sci11 ? 'Room' : 'Rm';
  const t = '\t';
  const lines = [];
  for (const file of includes) lines.push(`(include "${file}")`);
  if (sci11) lines.push('(exports', `${t}0 ${name}`, ')');
  for (const use of uses) lines.push(`(use "${use}")`);
  lines.push(`(script ${number})`, '');
  lines.push(`(instance public ${name} of ${roomClass}`);
  lines.push(`${t}(properties`);
  lines.push(`${t}${t}picture ${picture === number ? 'scriptNumber' : picture}`);
  for (const direction of ['north', 'east', 'south', 'west']) lines.push(`${t}${t}${direction} 0`);
  if (messages) lines.push(`${t}${t}noun N_ROOM`);
  lines.push(`${t})`, '');
  lines.push(`${t}(method (init)`);
  if (polygons) lines.push(`${t}${t}${getAddPolygonsCall(picture, 'studio')}`);
  lines.push(`${t}${t}(super:init())`);
  lines.push(`${t}${t}(self:setScript(RoomScript))`);
  lines.push(`${t}${t}(switch (gPreviousRoomNumber)`);
  lines.push(`${t}${t}${t}(default`);
  if (sci11) {
    lines.push(`${t}${t}${t}${t}// Set up ego view and loop (direction)`);
    lines.push(`${t}${t}${t}${t}SetUpEgo(-1 0)`);
    lines.push(`${t}${t}${t}${t}(send gEgo:posn(150 100))`);
  } else {
    lines.push(`${t}${t}${t}${t}(send gEgo:`);
    lines.push(`${t}${t}${t}${t}${t}posn(150 100)`);
    lines.push(`${t}${t}${t}${t}${t}loop(1)`);
    lines.push(`${t}${t}${t}${t})`);
  }
  lines.push(`${t}${t}${t})`);
  lines.push(`${t}${t})`);
  if (!sci11) lines.push(`${t}${t}SetUpEgo()`);
  lines.push(`${t}${t}(send gEgo:init())`);
  lines.push(`${t})`);
  lines.push(')', '');
  lines.push('(instance RoomScript of Script');
  lines.push(`${t}(properties)`, '');
  lines.push(`${t}(method (doit)`);
  lines.push(`${t}${t}(super:doit())`);
  lines.push(`${t}${t}// code executed each game cycle`);
  lines.push(`${t})`, '');
  if (!sci11) {
    lines.push(`${t}(method (handleEvent pEvent)`);
    lines.push(`${t}${t}(super:handleEvent(pEvent))`);
    lines.push(`${t}${t}// handle Said's, etc...`);
    lines.push(`${t})`, '');
  }
  lines.push(`${t}(method (changeState newState)`);
  lines.push(`${t}${t}= state newState`);
  lines.push(`${t}${t}(switch (state)`);
  lines.push(`${t}${t}${t}(case 0`);
  lines.push(`${t}${t}${t}${t}// Handle state changes`);
  lines.push(`${t}${t}${t})`);
  lines.push(`${t}${t})`);
  lines.push(`${t})`);
  lines.push(')');
  return studioHeader(lines, sci11);
}

/**
 * The source text of a new script, in the game's script syntax (game.ini [Game] Language) and for
 * its SCI version. Nothing is written; the caller saves `text` at `path`, adds the script's name to
 * game.ini (compileScript does that too) and saves the `files` the script includes.
 *
 * kind 'script': an empty script: includes, uses and the script number.
 * kind 'room':   a room instance `rmNNN` (exported as number 0) with its init method, and a
 *                RoomScript instance with doit / handleEvent (SCI0) / changeState methods.
 *
 * @param {import('../../core/game.js').Game} game
 * @param {object} options
 * @param {'script'|'room'} [options.kind='script']
 * @param {number} options.number            script number
 * @param {string} [options.name]            file title; default `rmNNN` for rooms (required for scripts)
 * @param {string[]} [options.uses]          scripts to (use ...). Rooms default to the usual set that exists in the game.
 * @param {string[]} [options.includes]      header files; default sci.sh and game.sh (rooms add their message and polygon headers)
 * @param {number} [options.picture]         rooms: pic number (default: the script number)
 * @param {boolean} [options.messages=true]  rooms: include msg/N.shm and give the room the noun N_ROOM (games with message resources)
 * @param {boolean} [options.polygons=true]  rooms: include poly/P.shp and add the pic's polygons (VGA games)
 * @param {'studio'|'sci'} [options.language] override the game's syntax
 * @returns {{ path: string, text: string, name: string, number: number,
 *   files: { path: string, text: string }[] }} `files`: companion files that do not exist yet (the
 *   message header with N_ROOM, an empty polygon file)
 */
export function createNewScript(game, options) {
  const kind = options.kind || 'script';
  if (kind !== 'script' && kind !== 'room') throw new Error(`Unknown kind of script '${kind}': expected 'script' or 'room'.`);
  const number = options.number;
  if (!Number.isInteger(number) || number < 0 || number > (game.maxResourceNumber ?? 0xffff)) {
    throw new Error(`Script number ${number} is out of range (0 - ${game.maxResourceNumber}).`);
  }
  const language = options.language || getGameScriptSyntax(game);
  const sci11 = !!game.version.SeparateHeapResources;
  const files = [];
  let name = options.name;
  let studio;
  if (kind === 'room') {
    name = name || `rm${pad3(number)}`;
    const picture = options.picture ?? number;
    const messages = !!game.version.SupportsMessages && options.messages !== false;
    const polygons = !!game.version.UsesPolygons && options.polygons !== false;
    const includes = options.includes ? options.includes.slice() : ['sci.sh', 'game.sh'];
    if (messages) includes.push(messageHeaderFileName(number));
    if (polygons) includes.push(getPolygonFileName(picture));
    let uses = options.uses;
    if (!uses) {
      const wanted = new Set((sci11 ? ROOM_USES_SCI11 : ROOM_USES_SCI0).map((s) => s.toLowerCase()));
      uses = scriptTitles(game).map((s) => s.title).filter((title) => wanted.has(title.toLowerCase()));
    }
    studio = newRoomText({ sci11, number, picture, includes, uses, name, messages, polygons });
    if (messages && !game.hasFile(messageHeaderPath(number))) {
      const header = createMessageHeader(NOUNS_AND_CASES_SOURCES, { language });
      addDefine(getNouns(header), 'N_ROOM', 1);
      files.push({ path: messageHeaderPath(number), text: generateMessageHeader(header, messageHeaderFileName(number), { language }) });
    }
    if (polygons && !game.hasFile(getPolygonFilePath(picture))) {
      files.push({ path: getPolygonFilePath(picture), text: generatePolygons([], picture, { syntax: language }) });
    }
  } else {
    if (!name) throw new Error('A new script needs a name.');
    studio = newScriptText({ sci11, number, includes: options.includes || ['sci.sh', 'game.sh'], uses: options.uses || [] });
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`'${name}' is not a valid script name: use letters, digits and _ only.`);

  let text = studio;
  if (language === 'sci') {
    // Everything the templates send is a method call except the property setters with arguments.
    const converted = convertStudioToSci(studio, { filename: `${name}.sc`, isMethodSelector: () => true });
    if (converted.errors.length) throw new Error(`Internal error: the ${kind} template does not parse: ${converted.errors[0].message}`);
    text = converted.text;
    if (!text.startsWith(LANGUAGE_MARKER_COMMENT)) text = `${LANGUAGE_MARKER_COMMENT}\n${text}`;
  }
  return { path: `src/${name}.sc`, text, name, number, files };
}
