// The files a running game creates: saved games, their catalogue, logs, exported characters.
//
// They are kept apart from the game's own folder (which is never written to by playing): a name -> bytes
// store that the host persists however it likes (IndexedDB in the browser, a folder for the CLI). Reads fall
// back to the game folder, so a game can still open the data files it shipped with.

function normalize(name) {
  // DOS paths: drop drive and directories, compare case-insensitively.
  return name.replace(/\\/g, '/').split('/').pop().trim().toLowerCase();
}

function wildcardToRegExp(pattern) {
  const p = normalize(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${p}$`);
}

export class GameFiles {
  /**
   * @param {import('../core/game.js').Game|null} game for reading the game's own files
   * @param {Map<string, Uint8Array>} [store] files written earlier
   */
  constructor(game = null, store = new Map()) {
    this.game = game;
    this.store = new Map();
    for (const [name, bytes] of store) this.store.set(normalize(name), bytes);
    /** Called with (name, bytes | null) after a file is written or removed. */
    this.onChange = null;
  }

  read(name) {
    const key = normalize(name);
    const own = this.store.get(key);
    if (own) return own;
    return this.game?.readFile?.(key) ?? null;
  }

  write(name, bytes) {
    const key = normalize(name);
    this.store.set(key, bytes);
    this.onChange?.(key, bytes);
  }

  remove(name) {
    const key = normalize(name);
    if (!this.store.delete(key)) return false;
    this.onChange?.(key, null);
    return true;
  }

  exists(name) {
    const key = normalize(name);
    return this.store.has(key) || !!this.game?.readFile?.(key);
  }

  rename(from, to) {
    const bytes = this.store.get(normalize(from));
    if (!bytes) return false;
    this.remove(from);
    this.write(to, bytes);
    return true;
  }

  /** Names of the written files matching a DOS wildcard pattern ("kq4sg.*"), sorted. */
  list(pattern = '*') {
    const re = wildcardToRegExp(pattern);
    return [...this.store.keys()].filter((name) => re.test(name)).sort();
  }
}
