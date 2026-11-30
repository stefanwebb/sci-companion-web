// Saving and restoring from inside a game (the game's own Save and Restore dialogs).
//
// A saved game is a file "<game>sg.<slot>" among the game's written files, holding a description, the game's
// version string and a full save state. There is no separate catalogue file: the list the game shows is made
// from the files themselves.

import { encodeSnapshot, decodeSnapshot } from '../snapshot-codec.js';

export const MAX_SAVE_NAME = 36;
export const MAX_SAVES = 20;

function saveFileName(gameName, slot) {
  return `${gameName.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'game'}sg.${String(slot).padStart(3, '0')}`;
}

/** The saved games of a game: [{slot, name, version, time, file}], newest first. */
export function listSaves(s, gameName) {
  const prefix = saveFileName(gameName, 0).slice(0, -3);
  const saves = [];
  for (const file of s.files?.list(`${prefix}*`) ?? []) {
    const slot = Number(file.slice(prefix.length));
    if (!Number.isInteger(slot)) continue;
    try {
      const data = decodeSnapshot(s.files.read(file));
      saves.push({ slot, name: data.name ?? '', version: data.version ?? '', time: data.time ?? 0, file });
    } catch {
      // not one of ours: leave it out of the list
    }
  }
  return saves.sort((a, b) => b.time - a.time || a.slot - b.slot);
}

export const saveKernels = {
  /** SaveGame(game name, slot, description, version) */
  SaveGame(s, args) {
    if (!s.files) return 0;
    if (!args[0] || args.length <= 2 || !args[2]) return 0;
    const gameName = s.heap.getString(args[0]);
    const slot = args[1];
    const state = s.takeSnapshot({ frames: false });
    state.name = s.heap.getString(args[2]).slice(0, MAX_SAVE_NAME - 1);
    state.version = args.length > 3 && args[3] ? s.heap.getString(args[3]) : '';
    state.time = s.saveCounter = Math.max(s.saveCounter ?? 0, ...listSaves(s, gameName).map((e) => e.time)) + 1;
    s.files.write(saveFileName(gameName, slot), encodeSnapshot(state));
    return 1;
  },

  /** RestoreGame(game name, slot, version): on success the game continues from the saved state. */
  RestoreGame(s, args) {
    if (!s.files || !args[0]) return undefined;
    const bytes = s.files.read(saveFileName(s.heap.getString(args[0]), args[1]));
    if (!bytes) return 1;
    try {
      s.pendingRestore = decodeSnapshot(bytes);
    } catch (e) {
      s.warn(`Saved game ${args[1]} cannot be restored: ${e.message}`);
      return 1;
    }
    s.vm.abort = 'restore';
    return undefined;
  },

  /** CheckSaveGame(game name, slot, version) → whether that saved game exists and can be restored. */
  CheckSaveGame(s, args) {
    if (!s.files || !args[0]) return 0;
    const bytes = s.files.read(saveFileName(s.heap.getString(args[0]), args[1]));
    if (!bytes) return 0;
    try {
      decodeSnapshot(bytes);
      return 1;
    } catch {
      return 0;
    }
  },

  /** GetSaveFiles(game name, buffer for the descriptions, array for the slot numbers) → how many */
  GetSaveFiles(s, args) {
    if (!s.files || !args[0]) return 0;
    const saves = listSaves(s, s.heap.getString(args[0])).slice(0, MAX_SAVES);
    const [, names, slots] = args;
    saves.forEach((save, i) => {
      s.heap.w16(slots + i * 2, save.slot);
      s.heap.setString(names + i * MAX_SAVE_NAME, save.name, MAX_SAVE_NAME - 1);
    });
    s.heap.w8(names + saves.length * MAX_SAVE_NAME, 0);
    return saves.length;
  },
};
