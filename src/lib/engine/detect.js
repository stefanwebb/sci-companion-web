// Which interpreter a game needs, and which game it is (ScummVM's detectSciVersion and game ids).

import { ResourceType } from '../core/resource-types.js';
import { ResourceMapFormat, ViewFormat, SoundFormat } from '../core/version.js';
import { ResourceSource } from '../core/game.js';
import { SciVersion } from './sci-version.js';

function hasOldScriptHeader(resMan) {
  const res = resMan.find(ResourceType.Script, 0);
  if (!res) return false;
  let offset = 2;
  while (offset + 1 < res.length) {
    const type = res[offset] | (res[offset + 1] << 8);
    if (!type) return offset + 2 === res.length;
    if (type >= 17) return false;
    const skip = res[offset + 2] | (res[offset + 3] << 8);
    if (skip < 2) return false;
    offset += skip;
  }
  return false;
}

function hasSci0Voc999(resMan) {
  const res = resMan.find(ResourceType.Vocab, 999);
  if (!res || res.length < 2) return false;
  const count = res[0] | (res[1] << 8);
  if (res.length < count * 2) return false;
  for (let i = 0; i < count; i++) {
    let offset = res[2 + count * 2] | (res[3 + count * 2] << 8);
    do {
      if (offset >= res.length) return false;
    } while (res[offset++]);
  }
  return true;
}

function hasSci1Voc900(resMan) {
  const res = resMan.find(ResourceType.Vocab, 900);
  if (!res || res.length < 0x1fe) return false;
  let offset = 0x1fe;
  while (offset < res.length) {
    offset++;
    do {
      if (offset >= res.length) return false;
    } while (res[offset++]);
    offset += 3;
  }
  return offset === res.length;
}

/** The compression method number of the first compressed view in the game's volumes (0 when none is). */
function firstViewCompression(game) {
  let tested = 0;
  for (const blob of game.list(ResourceType.View)) {
    if (blob.source !== ResourceSource.Map) continue;
    if (blob.method) return blob.method;
    if (++tested === 10) break;
  }
  return 0;
}

/**
 * @param {import('../core/game.js').Game} game
 * @param {object} resMan an EngineResources
 * @returns {number} a SciVersion
 */
export function detectSciVersion(game, resMan) {
  const version = game.version;
  // Views packed with method 1 mean the old (SCI0) decompressors. A game whose views are all stored unpacked
  // (a repacked copy) gives no such hint: there the sound format tells SCI01 from SCI1.
  const viewCompression = firstViewCompression(game);
  const oldDecompressors = version.MapFormat === ResourceMapFormat.SCI0
    && (viewCompression === 1 || (viewCompression === 0 && version.SoundFormat === SoundFormat.SCI0));
  const isVGA = version.ViewFormat !== ViewFormat.EGA;

  // A game with heap resources uses the SCI1.1 kernel, whatever its map looks like (PQ1 VGA).
  if (resMan.has(ResourceType.Heap, 0)) return SciVersion.V1_1;

  switch (version.MapFormat) {
    case ResourceMapFormat.SCI0:
      if (isVGA) return SciVersion.V1_EARLY;
      if (hasOldScriptHeader(resMan)) return SciVersion.V0_EARLY;
      if (hasSci0Voc999(resMan)) return SciVersion.V0_LATE;
      if (oldDecompressors) {
        if (resMan.has(ResourceType.Vocab, 999)) return SciVersion.V01;
        if (resMan.has(ResourceType.Vocab, 900)) return hasSci1Voc900(resMan) ? SciVersion.V01 : SciVersion.V0_LATE;
        throw new Error('Cannot tell which SCI version this game is (no kernel or parser vocabulary)');
      }
      // New decompressors: SCI1 EGA with a parser, or early SCI1 (those lack the parser vocabulary).
      return hasSci1Voc900(resMan) ? SciVersion.V1_EGA_ONLY : SciVersion.V1_EARLY;
    case ResourceMapFormat.SCI0_LayoutSCI1:
      return SciVersion.V1_MIDDLE;
    case ResourceMapFormat.SCI1:
      return SciVersion.V1_LATE;
    case ResourceMapFormat.SCI11:
      return SciVersion.V1_1;
    default:
      throw new Error('This game is newer than SCI1.1 and cannot be run');
  }
}

// ScummVM game id by the name of the game object: [id, name, SciVersion or NONE for any].
const gameIds = [
  ['camelot', 'arthur'], ['castlebrain', 'brain', SciVersion.V1_LATE], ['christmas1988', 'demo', SciVersion.V0_EARLY],
  ['christmas1990', 'card', SciVersion.V1_EARLY], ['christmas1992', 'card', SciVersion.V1_1], ['ecoquest', 'eco'],
  ['ecoquest2', 'rain'], ['fairytales', 'tales'], ['freddypharkas', 'fp'], ['funseeker', 'emc'],
  ['hoyle1', 'cardgames'], ['hoyle2', 'solitaire'], ['hoyle3', 'hoyle3'], ['hoyle4', 'hoyle4', SciVersion.V1_1],
  ['iceman', 'iceman'], ['islandbrain', 'brain', SciVersion.V1_1], ['jones', 'jones', SciVersion.V1_1],
  ['kq1sci', 'kq1'], ['kq4sci', 'kq4'], ['kq5', 'kq5'], ['kq6', 'kq6'], ['laurabow', 'cb1'], ['laurabow2', 'lb2'],
  ['longbow', 'longbow'], ['lsl1sci', 'lsl1'], ['lsl2', 'lsl2'], ['lsl3', 'lsl3'], ['lsl5', 'lsl5'], ['lsl6', 'lsl6'],
  ['mothergoose', 'mg'], ['pepper', 'twisty'], ['pq1sci', 'pq1'], ['pq2', 'pq'], ['pq3', 'pq3'], ['qfg1', 'gfg1'],
  ['qfg2', 'trial'], ['slater', 'thegame'], ['sq1sci', 'sq1'], ['sq3', 'sq3'], ['sq4', 'sq4'], ['sq5', 'sq5'],
  // demo ids
  ['iceman', 'icedemo'], ['ecoquest2', 'eco2'], ['hoyle1', 'hoyledemo'], ['kq1sci', 'demo000'], ['laurabow', 'mm1'],
  ['longbow', 'rh'], ['lsl1sci', 'll1'], ['lsl5', 'll5'], ['qfg1', 'hq'], ['qfg2', 'hq2demo'], ['sq1sci', 'sq1demo'],
];

/**
 * ScummVM's id for a game, from the name of its game object.
 * @param {string} gameObjectName e.g. "KQ4", "sq3", "Glory"
 * @returns {string} e.g. 'kq4sci', 'qfg1vga', or 'sci-fanmade' when the name is not a Sierra game's
 */
export function detectGameId(gameObjectName, sciVersion, resMan) {
  const name = gameObjectName.toLowerCase();
  // Games made with SCI Companion's SCI1.1 template keep the game object name of the game it came from
  // (SQ5), but have a fraction of its scripts: do not give them that game's special cases.
  if (name === 'sq5' && resMan.list(ResourceType.Script).length < 100) return 'sci-fanmade';
  for (const [id, sierra, version] of gameIds) {
    if (sierra === name && (!version || version === sciVersion)) return id;
  }
  if (name === 'brain') return sciVersion < SciVersion.V1_1 ? 'castlebrain' : 'islandbrain';
  if (name === 'glory') {
    if (sciVersion === SciVersion.V0_LATE) return 'qfg1';
    if (!resMan.has(ResourceType.View, 1)) return 'qfg1vga';
    return resMan.list(ResourceType.Script).length < 50 ? 'qfg4demo' : 'qfg3';
  }
  return 'sci-fanmade';
}
