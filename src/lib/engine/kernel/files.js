// Kernel functions for files: FOpen, FPuts, FGets, FClose (SCI0), FileIO (SCI01 and later), GetCWD,
// ValidPath, CheckFreeSpace, DeviceInfo, GetSaveDir.
// Ports the parts of ScummVM's engines/sci/engine/kfile.cpp and file.cpp that are not about saved games.
//
// The game's files are in a flat virtual file system, `s.files` (see ../files.js): a name is a DOS path of
// which only the file name counts. Open files are kept in `s.fileHandles`:
//
//   { handles: Array<null | { name, data: Uint8Array, size, pos, modified }>,   // index = handle; 0 is unused
//     dirSeeker: { files: string[], iter: number, outbuffer: number } }         // FileIO find first / next
//
// A file is read into memory when it is opened and written back when it is closed.
//
// Where this follows Sierra's interpreter (KFileIO in KERNEL.C, SCIFGETS.C, DOS.C) instead of ScummVM:
//  - Open modes. ScummVM can only read a file or create it anew; here mode 0 opens for appending (creating
//    the file if needed), mode 1 opens an existing file and mode 2 creates or empties one, and any open file
//    can be read, written and positioned, as under DOS.
//  - Reading a line (FGets, FileIO read string) is Sierra's sci_fgets: carriage returns are dropped, the
//    line feed ends the line, and an empty line is not the end of the file.
//  - FileIO seek returns the new position (or -1), as lseek does.
//  - DeviceInfo 7 and 8 give the real names of the save catalogue and of a saved game's file (the game
//    deletes a saved game by unlinking that file), and subfunctions 4 and 6 exist.
// ScummVM's virtual file listing for the Quest for Glory character import rooms, its sciAudio extension and
// the SCI32 save catalogues are not ported.

import { SciVersion, toSigned } from '../sci-version.js';
import { getSciLanguageString, K_LANG_ENGLISH } from '../gfx/text16.js';

const SIGNAL_REG = 0xffff;
const TRUE_REG = 1;
const NULL_REG = 0;

// kFileOpenMode
export const kFileOpenModeOpenOrCreate = 0;
export const kFileOpenModeOpenOrFail = 1;
export const kFileOpenModeCreate = 2;

const kVirtualFileHandleStart = 32000;
const kVirtualFileHandleSciAudio = 32300;
const kVirtualFileHandleEnd = 32300;

const K_DEVICE_INFO_GET_DEVICE = 0;
const K_DEVICE_INFO_GET_CURRENT_DEVICE = 1;
const K_DEVICE_INFO_PATHS_EQUAL = 2;
const K_DEVICE_INFO_IS_FLOPPY = 3;
const K_DEVICE_INFO_CLOSE_DEVICE = 4;
const K_DEVICE_INFO_GET_CONFIG_PATH = 5;
const K_DEVICE_INFO_SAVE_DIR_MOUNTED = 6;
const K_DEVICE_INFO_GET_SAVECAT_NAME = 7;
const K_DEVICE_INFO_GET_SAVEFILE_NAME = 8;

const K_FILEIO_OPEN = 0;
const K_FILEIO_CLOSE = 1;
const K_FILEIO_READ_RAW = 2;
const K_FILEIO_WRITE_RAW = 3;
const K_FILEIO_UNLINK = 4;
const K_FILEIO_READ_STRING = 5;
const K_FILEIO_WRITE_STRING = 6;
const K_FILEIO_SEEK = 7;
const K_FILEIO_FIND_FIRST = 8;
const K_FILEIO_FIND_NEXT = 9;
const K_FILEIO_FILE_EXISTS = 10;
const K_FILEIO_RENAME = 11;
const K_FILEIO_COPY = 12;

/** The directory every path of the game is in. */
const CURRENT_DIRECTORY = '/';

function getString(s, addr) {
  return addr ? s.heap.getString(addr) : '';
}

// ---- file names -----------------------------------------------------------------------------------

/**
 * The name a DOS path has in `s.files`: without drive and directories, in lower case (the counterpart of
 * ScummVM's SciEngine::wrapFilename, which puts all of a game's files into one directory by prefixing them).
 */
export function wrapFilename(name) {
  let n = name.trim();
  const slash = Math.max(n.lastIndexOf('\\'), n.lastIndexOf('/'));
  if (slash >= 0) n = n.substring(slash + 1);
  const colon = n.lastIndexOf(':');
  if (colon >= 0) n = n.substring(colon + 1);
  return n.toLowerCase();
}

/** The game name part of a save file name, as kernel/savegame.js makes it. */
function saveFilePrefix(gameName) {
  return `${gameName.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'game'}sg`;
}

/**
 * SCI32 games read and write the catalogue of their saved games themselves, and ScummVM fakes those files.
 * Nothing up to SCI1.1 does that: the hook is here for the day the saved game code needs it.
 */
export function isSaveCatalogue(_name) {
  return false;
}

// ---- the handle table (EngineState::_fileHandles) -------------------------------------------------

/**
 * @typedef {Object} FileHandle
 * @property {string} name      the file's name in `s.files`
 * @property {Uint8Array} data  the file's contents; may be longer than `size`
 * @property {number} size
 * @property {number} pos       the read / write position
 * @property {boolean} modified whether `data` has to be written back
 */

/** `s.fileHandles`, created when first needed. */
export function getFileHandles(s) {
  if (!s.fileHandles) {
    s.fileHandles = {
      handles: [null, null, null, null, null],
      dirSeeker: { files: [], iter: 0, outbuffer: 0 },
    };
  }
  return s.fileHandles;
}

function findFreeFileHandle(s) {
  const { handles } = getFileHandles(s);
  // Find a free file handle
  let handle = 1; // Ignore _fileHandles[0]
  while ((handle < handles.length) && handles[handle] !== null) handle++;

  if (handle === handles.length) {
    // Hit size limit => Allocate more space
    handles.push(null);
  }

  return handle;
}

/*
 * Note on how file I/O is implemented: a game can create and write seemingly 'arbitrary' files. This is
 * mainly used in LSL3 for LARRY3.DRV (which is a game data file, not a driver, used for persisting the
 * results of the "age quiz" across restarts) and in LSL5 for MEMORY.DRV (which is again a game data file
 * and contains the game's password, XOR encrypted). `s.files` keeps what the game writes apart from the
 * game's own folder; a file that was never written is read from the game's folder.
 */

/**
 * Opens a file.
 * @param {object} s
 * @param {string} filename as the game gave it
 * @param {number} mode a kFileOpenMode
 * @param {boolean} [unwrapFilename=true] false when `filename` is already a name in `s.files`
 * @returns {number} the handle, or 0xFFFF
 */
export function file_open(s, filename, mode, unwrapFilename = true) {
  const englishName = getSciLanguageString(filename, K_LANG_ENGLISH).text.toLowerCase();

  const wrappedName = unwrapFilename ? wrapFilename(englishName) : englishName;
  const files = s.files;
  if (!files || !wrappedName) return SIGNAL_REG;

  let data = null;
  let pos = 0;
  let modified = false;

  if (mode === kFileOpenModeOpenOrFail) {
    // Try to open file, abort if not possible
    data = files.read(wrappedName);
  } else if (mode === kFileOpenModeCreate) {
    // Create the file, destroying any content it might have had
    data = new Uint8Array(0);
    files.write(wrappedName, data);
  } else if (mode === kFileOpenModeOpenOrCreate) {
    // Try to open file, create it if it doesn't exist; writing starts at its end
    data = files.read(wrappedName);
    if (!data) {
      data = new Uint8Array(0);
      files.write(wrappedName, data);
    }
    pos = data.length;
  } else {
    throw new Error(`file_open: unsupported mode ${mode} (filename '${englishName}')`);
  }

  if (!data) return SIGNAL_REG; // Failed

  const handle = findFreeFileHandle(s);

  // The handle works on its own copy: the stored file changes when the handle is closed.
  getFileHandles(s).handles[handle] = { name: wrappedName, data: data.slice(), size: data.length, pos, modified };

  return handle;
}

/** @returns {FileHandle|null} */
export function getFileFromHandle(s, handle) {
  if ((handle === 0) || ((handle >= kVirtualFileHandleStart) && (handle <= kVirtualFileHandleEnd))) {
    // ScummVM stops with an error here.
    s.warn(`Attempt to use invalid file handle (${handle})`);
    return null;
  }

  const { handles } = getFileHandles(s);
  if ((handle >= handles.length) || handles[handle] === null) {
    s.warn(`Attempt to use invalid/unused file handle ${handle}`);
    return null;
  }

  return handles[handle];
}

/** Writes an open file back to `s.files` if it changed. */
function flushHandle(s, f) {
  if (!f.modified) return;
  s.files?.write(f.name, f.data.slice(0, f.size));
  f.modified = false;
}

/** FileHandle::close */
function closeHandle(s, handle) {
  const { handles } = getFileHandles(s);
  const f = handles[handle];
  if (!f) return;
  flushHandle(s, f);
  handles[handle] = null;
}

/** Writes every open file that changed back to `s.files`, leaving the files open. */
export function flushFileHandles(s) {
  if (!s.fileHandles) return;
  for (const f of s.fileHandles.handles) if (f) flushHandle(s, f);
}

/** Closes every open file (the game ends or starts over). */
export function closeAllFileHandles(s) {
  if (!s.fileHandles) return;
  const { handles } = s.fileHandles;
  for (let handle = 1; handle < handles.length; handle++) closeHandle(s, handle);
  handles.length = 5;
  s.fileHandles.dirSeeker = { files: [], iter: 0, outbuffer: 0 };
}

function readBytes(f, count) {
  const n = Math.max(0, Math.min(count, f.size - f.pos));
  const out = f.data.subarray(f.pos, f.pos + n);
  f.pos += n;
  return out;
}

function writeBytes(f, bytes) {
  const end = f.pos + bytes.length;
  if (end > f.data.length) {
    const grown = new Uint8Array(Math.max(end, f.data.length * 2, 256));
    grown.set(f.data.subarray(0, f.size));
    f.data = grown;
  }
  // Writing after a seek past the end leaves a gap of zeros.
  if (f.pos > f.size) f.data.fill(0, f.size, f.pos);
  f.data.set(bytes, f.pos);
  f.pos = end;
  if (end > f.size) f.size = end;
  f.modified = true;
  return bytes.length;
}

/**
 * Sierra's sci_fgets: reads a line of at most `maxsize` - 1 characters.
 * @returns {{text: string, count: number}} `count` is the number of bytes taken from the file (0 at its end)
 */
export function fgets_wrapper(s, maxsize, handle) {
  const f = getFileFromHandle(s, handle);
  if (!f) return { text: '', count: 0 };

  let text = '';
  let count = 0;
  const len = maxsize - 1; /* account for trailing 0 */
  while (count < len) {
    if (f.pos >= f.size) break;
    const c = f.data[f.pos++];
    count++;
    if (c === 0x0a) break;
    if (c === 0x0d) continue;
    text += String.fromCharCode(c);
  }

  return { text, count };
}

// ---- DirSeeker --------------------------------------------------------------------------------------

function firstFile(s, mask, buffer) {
  const { dirSeeker } = getFileHandles(s);
  // Verify that we are given a valid buffer
  if (!buffer) {
    s.warn(`DirSeeker::firstFile('${mask}') invoked with invalid buffer`);
    return NULL_REG;
  }
  dirSeeker.outbuffer = buffer;

  // Obtain a list of all files matching the given mask
  dirSeeker.files = s.files ? s.files.list(wrapFilename(mask)).slice() : [];

  // Reset the list iterator and write the first match to the output buffer,
  // if any.
  dirSeeker.iter = 0;
  return nextFile(s);
}

function nextFile(s) {
  const { dirSeeker } = getFileHandles(s);
  if (dirSeeker.iter >= dirSeeker.files.length) {
    return NULL_REG;
  }

  let string = dirSeeker.files[dirSeeker.iter];
  if (string.length > 12) string = string.substring(0, 12);
  s.heap.setString(dirSeeker.outbuffer, string);

  // Return the result and advance the list iterator :)
  ++dirSeeker.iter;
  return dirSeeker.outbuffer;
}

// ---- FileIO operations ------------------------------------------------------------------------------

function kFileIOOpen(s, args) {
  let name = getString(s, args[0]);
  const mode = args[1] ?? 0;

  // SQ4 floppy prepends /\ to the filenames, QFG4 import does too.
  // Do this before the empty test to handle QFG4.
  if (name.startsWith('/\\')) name = name.substring(2);

  if (name === '') {
    // Happens many times during KQ1 (e.g. when typing something)
    return SIGNAL_REG;
  }

  // SQ4 floppy attempts to update the savegame index file sq4sg.dir when
  // deleting saved games. We don't use an index file for saving or loading,
  // so just stop the game from modifying the file here.
  if (name === 'sq4sg.dir') {
    return SIGNAL_REG;
  }

  // ECO2 has a print feature in the Ecorder that writes text to PRN,
  // which is a DOS alias for the printer. Ignore these attempts,
  // otherwise an actual file will be created.
  if (s.gameId === 'ecoquest2' && name === 'prn') {
    return SIGNAL_REG;
  }

  if (name.startsWith('sciAudio\\')) {
    // fan-made sciAudio extension, don't create those files and instead return a virtual handle
    return kVirtualFileHandleSciAudio;
  }

  return file_open(s, name, mode, true);
}

function kFileIOClose(s, args) {
  if (args[0] === SIGNAL_REG) return undefined;

  const handle = args[0];

  if (handle >= kVirtualFileHandleStart) {
    // it's a virtual handle? ignore it
    return TRUE_REG;
  }

  const f = getFileFromHandle(s, handle);
  if (f) {
    closeHandle(s, handle);
    if (s.sciVersion <= SciVersion.V0_LATE) return undefined; // SCI0 semantics: no value returned
    return TRUE_REG;
  }

  if (s.sciVersion <= SciVersion.V0_LATE) return undefined; // SCI0 semantics: no value returned
  return NULL_REG;
}

function kFileIOReadRaw(s, args) {
  const handle = args[0];
  const dest = args[1];
  const size = args[2];
  let bytesRead = 0;

  const f = getFileFromHandle(s, handle);
  if (f) {
    const buf = readBytes(f, size);
    bytesRead = buf.length;
    for (let i = 0; i < bytesRead; i++) s.heap.w8(dest + i, buf[i]);
  }

  return bytesRead;
}

function kFileIOWriteRaw(s, args) {
  const handle = args[0];
  const size = args[2];

  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) buf[i] = s.heap.r8(args[1] + i);

  const f = getFileFromHandle(s, handle);
  if (f) return writeBytes(f, buf);

  return NULL_REG;
}

function kFileIOUnlink(s, args) {
  let name = getString(s, args[0]);

  // SQ4 floppy prepends /\ to the filenames
  if (name.startsWith('/\\')) name = name.substring(2);

  // (SQ4 floppy deletes its saved games itself, as "sq4sg.<number>": those are the files' real names here.)
  const result = s.files ? s.files.remove(wrapFilename(name)) : false;

  return result ? 1 : 0;
}

function kFileIOReadString(s, args) {
  const maxsize = args[1];
  const handle = args[2];

  const { text, count } = fgets_wrapper(s, maxsize, handle);

  // Some scripts don't test for errors and just use the results, even from invalid file handles:
  // the destination always gets a string.
  if (args[0]) s.heap.setString(args[0], text);
  return count ? args[0] : NULL_REG;
}

function kFileIOWriteString(s, args) {
  const handle = args[0];
  const str = getString(s, args[1]);

  // sciAudio is an external library for playing MP3 files in fanmade games, which gets its commands
  // from text files the game writes. Those files are not created (and nothing plays).
  if (handle === kVirtualFileHandleSciAudio) return NULL_REG;

  const f = getFileFromHandle(s, handle);

  if (f) {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i);
    return writeBytes(f, bytes);
  }

  return NULL_REG;
}

function kFileIOSeek(s, args) {
  const handle = args[0];
  const offset = toSigned(args[1]);
  const whence = args[2] & 0xff;

  const f = getFileFromHandle(s, handle);

  if (f) {
    let pos;
    switch (whence) {
      case 0: pos = offset; break;
      case 1: pos = f.pos + offset; break;
      case 2: pos = f.size + offset; break;
      default: return SIGNAL_REG;
    }
    if (pos < 0) return SIGNAL_REG;
    f.pos = pos;
    return pos & 0xffff;
  }

  return SIGNAL_REG;
}

function kFileIOFindFirst(s, args) {
  let mask = getString(s, args[0]);
  const buf = args[1];

  // We remove ".*": every file of the game matches
  if (mask === '*.*') mask = '*';
  return firstFile(s, mask, buf);
}

function kFileIOFindNext(s, args) {
  // The original writes the name into the buffer given here; ScummVM into the one given to find first.
  if (args[0]) getFileHandles(s).dirSeeker.outbuffer = args[0];
  return nextFile(s);
}

function kFileIOExists(s, args) {
  const name = getString(s, args[0]);
  const files = s.files;
  if (!files) return 0;

  const wrappedName = wrapFilename(name);
  let exists = wrappedName !== '' && files.exists(wrappedName);

  // Special case for non-English versions of LSL5: The English version of
  // LSL5 calls kFileIO(), case K_FILEIO_OPEN for reading to check if
  // memory.drv exists (which is where the game's password is stored). If
  // it's not found, it calls kFileIO() again, case K_FILEIO_OPEN for
  // writing and creates a new file. Non-English versions call kFileIO(),
  // case K_FILEIO_FILE_EXISTS instead, and fail if memory.drv can't be
  // found. We create a default memory.drv file with no password, so that
  // the game can continue.
  if (!exists && name === 'memory.drv') {
    // Create a new file, and write the bytes for the empty password
    // string inside
    files.write(wrappedName, Uint8Array.of(0xE9, 0xE9, 0xEB, 0xE1, 0x0D, 0x0A, 0x31, 0x30, 0x30, 0x30));
    exists = true;
  }

  return exists ? 1 : 0;
}

function kFileIORename(s, args) {
  const oldName = wrapFilename(getString(s, args[0]));
  const newName = wrapFilename(getString(s, args[1]));

  // SCI1.1 returns 0 on success and a DOS error code on fail. SCI32
  // returns -1 on fail. We just return -1 for all versions.
  if (s.files && oldName && newName && s.files.rename(oldName, newName)) return NULL_REG;
  return SIGNAL_REG;
}

function kFileIOCopy(s, args) {
  const oldName = wrapFilename(getString(s, args[0]));
  const newName = wrapFilename(getString(s, args[1]));

  // SCI1.1 returns 0 on success and a DOS error code on fail. SCI32
  // returns -1 on fail. We just return -1 for all versions.
  const data = s.files && oldName && newName ? s.files.read(oldName) : null;
  if (!data) return SIGNAL_REG;
  s.files.write(newName, data.slice());
  return NULL_REG;
}

// ---- the kernel functions ---------------------------------------------------------------------------

export const fileKernels = {
  /**
   * Writes the cwd to the supplied address and returns the address in acc.
   */
  GetCWD(s, args) {
    // We do not let the scripts see the file system, instead pretending
    // we are always in the same directory.
    s.heap.setString(args[0], CURRENT_DIRECTORY);

    return args[0];
  },

  DeviceInfo(s, args) {
    if (s.gameId === 'sci-fanmade' && args.length === 1) {
      // WORKAROUND: The fan game script library calls kDeviceInfo with one parameter.
      // According to the scripts, it wants to call CurDevice. However, it fails to
      // provide the subop to the function.
      s.heap.setString(args[0], CURRENT_DIRECTORY);
      return undefined;
    }

    const mode = args[0];

    switch (mode) {
      case K_DEVICE_INFO_GET_DEVICE:
        s.heap.setString(args[2], CURRENT_DIRECTORY);
        break;

      case K_DEVICE_INFO_GET_CURRENT_DEVICE:
        s.heap.setString(args[1], CURRENT_DIRECTORY);
        break;

      case K_DEVICE_INFO_PATHS_EQUAL: {
        const path1_s = getString(s, args[1]);
        const path2_s = getString(s, args[2]);

        return path1_s === path2_s ? 1 : 0;
      }

      case K_DEVICE_INFO_IS_FLOPPY:
        return NULL_REG; /* Never */

      case K_DEVICE_INFO_CLOSE_DEVICE:
        /* A do-nothing on the IBM, but needed on the Mac and Amiga. */
        break;

      case K_DEVICE_INFO_GET_CONFIG_PATH:
        // Early versions return drive letter, later versions a path string
        return NULL_REG;

      case K_DEVICE_INFO_SAVE_DIR_MOUNTED:
        return TRUE_REG; /* assume save disk is mounted by user */

      /* The game uses these to delete a saved game: it asks for the name of the file and unlinks it, then
      ** writes the catalogue of the remaining ones. Saved games are files of `s.files` under the names
      ** Sierra's interpreter gave them, so the names are the real ones.
      */
      case K_DEVICE_INFO_GET_SAVECAT_NAME: {
        const game_prefix = getString(s, args[2]);
        s.heap.setString(args[1], `${saveFilePrefix(game_prefix)}.dir`);
        return args[1];
      }

      case K_DEVICE_INFO_GET_SAVEFILE_NAME: {
        const game_prefix = getString(s, args[2]);
        const savegameId = args[3] ?? 0;
        s.heap.setString(args[1], `${saveFilePrefix(game_prefix)}.${String(savegameId).padStart(3, '0')}`);
        return args[1];
      }

      default:
        throw new Error(`Unknown DeviceInfo() sub-command: ${mode}`);
    }

    return undefined;
  },

  CheckFreeSpace(s, args) {
    // A file path to test is also passed to this function as a separate
    // argument, but we do not actually check anything, so it is unused

    const kSaveGameSize = 0;
    const kFreeDiskSpace = 1;
    const kEnoughSpaceToSave = 2;

    const subop = args.length > 1 ? toSigned(args[1]) : 2;

    switch (subop) {
      case kSaveGameSize:
        return 0;

      case kFreeDiskSpace: // in KiB; up to 32MiB maximum
        return 0x7fff;

      case kEnoughSpaceToSave:
        return 1;

      default:
        throw new Error(`kCheckFreeSpace: called with unknown sub-op ${subop}`);
    }
  },

  ValidPath() {
    // Always return true
    return 1;
  },

  /** GetSaveDir(): the address of the buffer that holds the directory saved games go to. */
  GetSaveDir(s) {
    if (!s.saveDirAddr) s.saveDirAddr = s.heap.alloc(64);
    return s.saveDirAddr;
  },

  /** FOpen(name mode) → handle, or -1 */
  FOpen: kFileIOOpen,
  /** FPuts(handle string) */
  FPuts: kFileIOWriteString,
  /** FGets(dest maxSize handle) → dest, or 0 at the end of the file */
  FGets: kFileIOReadString,
  /** FClose(handle) */
  FClose: kFileIOClose,

  /** FileIO(function ...) */
  FileIO(s, args) {
    const argv = args.slice(1);
    switch (args[0]) {
      case K_FILEIO_OPEN: return kFileIOOpen(s, argv);
      case K_FILEIO_CLOSE: return kFileIOClose(s, argv);
      case K_FILEIO_READ_RAW: return kFileIOReadRaw(s, argv);
      case K_FILEIO_WRITE_RAW: return kFileIOWriteRaw(s, argv);
      case K_FILEIO_UNLINK: return kFileIOUnlink(s, argv);
      case K_FILEIO_READ_STRING: return kFileIOReadString(s, argv);
      case K_FILEIO_WRITE_STRING: return kFileIOWriteString(s, argv);
      case K_FILEIO_SEEK: return kFileIOSeek(s, argv);
      case K_FILEIO_FIND_FIRST: return kFileIOFindFirst(s, argv);
      case K_FILEIO_FIND_NEXT: return kFileIOFindNext(s, argv);
      case K_FILEIO_FILE_EXISTS: return kFileIOExists(s, argv);
      case K_FILEIO_RENAME:
        if (s.sciVersion >= SciVersion.V1_1) return kFileIORename(s, argv);
        break;
      case K_FILEIO_COPY:
        if (s.sciVersion >= SciVersion.V1_1) return kFileIOCopy(s, argv);
        break;
      default:
        break;
    }
    throw new Error(`FileIO: the game called subfunction ${args[0]}, which this interpreter does not have`);
  },
};

// ---- saving state -----------------------------------------------------------------------------------

/** The open files and the directory search of a state, as plain data. */
export function saveState(s) {
  const { handles, dirSeeker } = getFileHandles(s);
  return {
    handles: handles.map((f) => (f ? { name: f.name, data: f.data.slice(0, f.size), size: f.size, pos: f.pos, modified: f.modified } : null)),
    dirSeeker: { files: dirSeeker.files.slice(), iter: dirSeeker.iter, outbuffer: dirSeeker.outbuffer },
  };
}

/** Puts back what saveState() returned. */
export function loadState(s, state) {
  s.fileHandles = {
    handles: state.handles.map((f) => (f ? { name: f.name, data: f.data.slice(), size: f.size, pos: f.pos, modified: f.modified } : null)),
    dirSeeker: { files: state.dirSeeker.files.slice(), iter: state.dirSeeker.iter, outbuffer: state.dirSeeker.outbuffer },
  };
}
