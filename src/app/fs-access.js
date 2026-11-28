// Getting game folders in and out of the browser: the File System Access API where available
// (Chromium: read *and* write back to the real folder), with <input webkitdirectory>, drag & drop
// and zip files as universal fallbacks.

import { unzip, zip, stripCommonRoot } from '../lib/core/zip.js';
import { pickFiles, downloadFile } from './dom.js';

export const supportsDirectoryPicker = typeof window !== 'undefined' && 'showDirectoryPicker' in window;

// Things that are never part of a game project.
const IGNORED = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|\.git\/.*)$/i;
const MAX_FILE_SIZE = 256 * 1024 * 1024;

async function readDirectoryHandle(dirHandle, prefix = '', files = new Map()) {
  for await (const [name, handle] of dirHandle.entries()) {
    const path = prefix + name;
    if (IGNORED.test(path)) continue;
    if (handle.kind === 'directory') await readDirectoryHandle(handle, `${path}/`, files);
    else {
      const file = await handle.getFile();
      if (file.size <= MAX_FILE_SIZE) files.set(path, new Uint8Array(await file.arrayBuffer()));
    }
  }
  return files;
}

/**
 * Lets the user choose a game folder.
 * @returns {Promise<{name:string, files:Map<string,Uint8Array>, handle?:FileSystemDirectoryHandle}|null>}
 */
export async function pickGameFolder() {
  if (supportsDirectoryPicker) {
    let handle;
    try {
      handle = await window.showDirectoryPicker({ id: 'sci-game', mode: 'readwrite' });
    } catch (e) {
      if (e.name === 'AbortError') return null;
      throw e;
    }
    return { name: handle.name, files: await readDirectoryHandle(handle), handle };
  }
  const picked = await pickFiles({ directory: true, multiple: true });
  if (!picked.length) return null;
  return filesFromFileList(picked);
}

/** Converts File objects carrying webkitRelativePath (folder input) into a game file map. */
export async function filesFromFileList(fileList) {
  const files = new Map();
  let root = '';
  for (const file of fileList) {
    const rel = file.webkitRelativePath || file.name;
    const slash = rel.indexOf('/');
    if (slash > 0 && !root) root = rel.slice(0, slash);
    const path = slash > 0 ? rel.slice(slash + 1) : rel;
    if (IGNORED.test(path) || file.size > MAX_FILE_SIZE) continue;
    files.set(path, new Uint8Array(await file.arrayBuffer()));
  }
  return { name: root || 'Game', files };
}

/** Reads a zip File into a game file map (stripping a single wrapping folder). */
export async function filesFromZip(file) {
  const all = await unzip(new Uint8Array(await file.arrayBuffer()));
  for (const path of [...all.keys()]) if (IGNORED.test(path) || path.startsWith('__MACOSX/')) all.delete(path);
  return { name: file.name.replace(/\.zip$/i, ''), files: stripCommonRoot(all) };
}

async function readEntry(entry, prefix, files) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    const path = prefix + entry.name;
    if (!IGNORED.test(path) && file.size <= MAX_FILE_SIZE) files.set(path, new Uint8Array(await file.arrayBuffer()));
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await readEntry(child, `${prefix}${entry.name}/`, files);
    }
  }
}

/**
 * Handles a drop of a folder, a zip, or loose game files.
 * @param {DataTransfer} dataTransfer
 * @returns {Promise<{name:string, files:Map<string,Uint8Array>}|null>}
 */
export async function filesFromDrop(dataTransfer) {
  const items = [...dataTransfer.items].filter((i) => i.kind === 'file');
  // Entries must be grabbed synchronously, before any await.
  const entries = items.map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
  const loose = [...dataTransfer.files];
  if (entries.length === 1 && entries[0]?.isDirectory) {
    const files = new Map();
    const reader = entries[0].createReader();
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await readEntry(child, '', files);
    }
    return { name: entries[0].name, files };
  }
  if (loose.length === 1 && /\.zip$/i.test(loose[0].name)) return filesFromZip(loose[0]);
  if (loose.length) {
    const files = new Map();
    for (const file of loose) files.set(file.name, new Uint8Array(await file.arrayBuffer()));
    return { name: 'Dropped game', files };
  }
  return null;
}

async function ensurePermission(handle) {
  const options = { mode: 'readwrite' };
  if ((await handle.queryPermission(options)) === 'granted') return true;
  return (await handle.requestPermission(options)) === 'granted';
}

async function getFileHandle(dirHandle, path, create) {
  const parts = path.split('/');
  const fileName = parts.pop();
  let dir = dirHandle;
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
  return { dir, fileName };
}

/**
 * Writes files back into a real folder (must be called from a user gesture the first time, for the permission prompt).
 * @param {FileSystemDirectoryHandle} handle
 * @param {Map<string, Uint8Array>} files
 * @param {Iterable<string>} [onlyPaths] restrict to these paths (default: everything)
 * @param {Iterable<string>} [deletedPaths]
 * @returns {Promise<number>} number of files written
 */
export async function writeToDirectory(handle, files, onlyPaths, deletedPaths = []) {
  if (!(await ensurePermission(handle))) throw new Error('Permission to write to the folder was not granted.');
  let count = 0;
  for (const path of onlyPaths ?? files.keys()) {
    const data = files.get(path);
    if (!data) continue;
    const { dir, fileName } = await getFileHandle(handle, path, true);
    const fileHandle = await dir.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(data);
    await writable.close();
    count++;
  }
  for (const path of deletedPaths) {
    try {
      const { dir, fileName } = await getFileHandle(handle, path, false);
      await dir.removeEntry(fileName);
    } catch {
      // Already gone: nothing to do.
    }
  }
  return count;
}

export async function pickSaveDirectory() {
  if (!supportsDirectoryPicker) return null;
  try {
    return await window.showDirectoryPicker({ id: 'sci-game', mode: 'readwrite' });
  } catch (e) {
    if (e.name === 'AbortError') return null;
    throw e;
  }
}

export async function downloadGameZip(name, files) {
  const bytes = await zip(files);
  downloadFile(`${name.replace(/[^\w.\- ]+/g, '_') || 'game'}.zip`, bytes, 'application/zip');
}
