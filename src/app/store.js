// IndexedDB persistence for game projects. Each game is a set of files keyed by [gameId, path];
// the `games` store holds the list shown on the welcome screen (and, when the game was opened from
// a real folder with the File System Access API, the directory handle to write back to).

const DB_NAME = 'sci-companion';
const DB_VERSION = 1;

let dbPromise;

function openDb() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('games')) db.createObjectStore('games', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
      if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('The project database is open in another tab with an older version.'));
  });
  return dbPromise;
}

const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
});

const request = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const fileRange = (gameId) => IDBKeyRange.bound([gameId, ''], [gameId, '￿']);

/** @returns {Promise<Array<{id:string, name:string, versionLabel:string, created:number, modified:number, fileCount:number, size:number, handle?:FileSystemDirectoryHandle}>>} */
export async function listGames() {
  const db = await openDb();
  const games = await request(db.transaction('games').objectStore('games').getAll());
  return games.sort((a, b) => b.modified - a.modified);
}

export async function getGameRecord(id) {
  const db = await openDb();
  return request(db.transaction('games').objectStore('games').get(id));
}

export async function putGameRecord(record) {
  const db = await openDb();
  const tx = db.transaction('games', 'readwrite');
  tx.objectStore('games').put(record);
  await done(tx);
}

/** @returns {Promise<Map<string, Uint8Array>>} */
export async function loadGameFiles(gameId) {
  const db = await openDb();
  const store = db.transaction('files').objectStore('files');
  const [keys, values] = await Promise.all([request(store.getAllKeys(fileRange(gameId))), request(store.getAll(fileRange(gameId)))]);
  const files = new Map();
  keys.forEach((key, i) => files.set(key[1], values[i]));
  return files;
}

/**
 * Creates a game record and stores all of its files.
 * @param {{name:string, versionLabel:string, handle?:FileSystemDirectoryHandle}} meta
 * @param {Map<string, Uint8Array>} files
 */
export async function createGame(meta, files) {
  const db = await openDb();
  const id = crypto.randomUUID();
  let size = 0;
  for (const data of files.values()) size += data.length;
  const now = Date.now();
  const record = { id, created: now, modified: now, fileCount: files.size, size, ...meta };
  const tx = db.transaction(['games', 'files'], 'readwrite');
  tx.objectStore('games').put(record);
  const store = tx.objectStore('files');
  for (const [path, data] of files) store.put(data, [id, path]);
  await done(tx);
  return record;
}

/** Applies a batch of file writes/deletes for a game and bumps its modified time. */
export async function saveGameChanges(gameId, files, changedPaths, deletedPaths, metaPatch = {}) {
  const db = await openDb();
  const tx = db.transaction(['games', 'files'], 'readwrite');
  const store = tx.objectStore('files');
  for (const path of changedPaths) {
    const data = files.get(path);
    if (data) store.put(data, [gameId, path]);
  }
  for (const path of deletedPaths) store.delete([gameId, path]);
  const games = tx.objectStore('games');
  const getReq = games.get(gameId);
  getReq.onsuccess = () => {
    const record = getReq.result;
    if (!record) return;
    let size = 0;
    for (const data of files.values()) size += data.length;
    games.put({ ...record, ...metaPatch, modified: Date.now(), fileCount: files.size, size });
  };
  await done(tx);
}

export async function deleteGame(gameId) {
  const db = await openDb();
  const tx = db.transaction(['games', 'files', 'settings'], 'readwrite');
  tx.objectStore('games').delete(gameId);
  tx.objectStore('files').delete(fileRange(gameId));
  tx.objectStore('settings').delete(playRange(gameId));
  await done(tx);
}

// ---- what playing a game leaves behind -----------------------------------------------------------
// Files the running game wrote (its saved games), save states and debugger breakpoints are keyed records in
// the `settings` store: "play:<gameId>:<kind>:<name>". They are not part of the game folder, so they are
// never exported or written to a linked folder, and they go when the game is removed from the browser.

const playKey = (gameId, kind, name) => `play:${gameId}:${kind}:${name}`;
const playRange = (gameId, kind) => {
  const prefix = kind === undefined ? `play:${gameId}:` : `play:${gameId}:${kind}:`;
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
};

/**
 * Every record of one kind kept for a game.
 * @param {string} gameId
 * @param {string} kind 'file' (written by the game), 'state' / 'statedata' (save states), 'meta'
 * @returns {Promise<Map<string, any>>} name -> value
 */
export async function listPlayRecords(gameId, kind) {
  const db = await openDb();
  const store = db.transaction('settings').objectStore('settings');
  const range = playRange(gameId, kind);
  const [keys, values] = await Promise.all([request(store.getAllKeys(range)), request(store.getAll(range))]);
  const prefix = playKey(gameId, kind, '');
  const records = new Map();
  keys.forEach((key, i) => records.set(key.slice(prefix.length), values[i]));
  return records;
}

export function getPlayRecord(gameId, kind, name, fallback) {
  return getSetting(playKey(gameId, kind, name), fallback);
}

/** Stores a record; `value` null or undefined removes it. */
export async function putPlayRecord(gameId, kind, name, value) {
  const db = await openDb();
  const tx = db.transaction('settings', 'readwrite');
  if (value === null || value === undefined) tx.objectStore('settings').delete(playKey(gameId, kind, name));
  else tx.objectStore('settings').put(value, playKey(gameId, kind, name));
  await done(tx);
}

export async function getSetting(key, fallback) {
  try {
    const db = await openDb();
    const value = await request(db.transaction('settings').objectStore('settings').get(key));
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

export async function setSetting(key, value) {
  const db = await openDb();
  const tx = db.transaction('settings', 'readwrite');
  tx.objectStore('settings').put(value, key);
  await done(tx);
}
