// Readable script sources for real Sierra games.
//
// A game built from our templates has src/*.sc; a real Sierra game has only compiled scripts. The repository
// https://github.com/sluicebox/sci-scripts holds annotated decompiled sources for 300+ exact game versions, one
// folder each ("kq4-dos-1.006.004": game.ini + src/*.sc + src/*.sco). This module
//
//   1. lists those folders and parses their names                         listSourceFolders, parseFolderName
//   2. ranks them for an open Game by what the game folder says           describeGame, rankFolders
//   3. VERIFIES candidates against the game's compiled scripts            compareScript, verifySources,
//      (names are hints, the compiled scripts decide)                     findReadableSources, checkFolder
//   4. downloads a folder's sources                                       fetchSourceIndex, fetchSources
//   5. installs them into the Game's virtual folder / removes them        installSources, removeSources,
//      and keeps a provenance record (PROVENANCE_PATH)                    getReadableSources, readableSourceStatus
//   6. maps compiled code to source lines and names for a debugger        locateInSource, extractNames,
//                                                                         mapScriptToSource, variableNameAt
//
// Pure logic: no DOM, no node:fs. The network is only reached through the `fetchFn` argument, a function with
// the shape of the standard fetch(url, { signal, headers }) -> { ok, status, headers?, json(), arrayBuffer() }.
// One request goes to api.github.com (the folder list; anonymous clients get 60 of those an hour), everything
// else to raw.githubusercontent.com, which is not rate limited that way. Both send CORS headers.
//
// How a script is verified (compareScript): the source is parsed and compared with what compiled-script.js reads
// from the game's script resource: number of script variables and their initial values, classes and instances
// (kind, name, super class, method names, numeric property values), the export table, the strings and said specs
// stored in the script and, per method / procedure, the number of temp variables and the sequence of calls and
// sends with their argument counts. That catches a changed string, an added call, a moved statement or a changed
// property; it cannot see a changed constant inside an expression. Installing never touches script resources.

import { ResourceType } from '../core/resource-types.js';
import { IniFile } from '../core/ini.js';
import { bytesToString } from '../core/stream.js';
import { GameLookups } from './lookups.js';
import { getCodeEntryPoints, getCodePointers, getObjectForExport, isExportAnObject } from './compiled-script.js';
import { decodeFunction } from './disassembler.js';
import { Opcode } from './opcodes.js';
import { parseScript, tokenize } from './syntax/index.js';
import { walk } from './syntax/visitor.js';
import { findScriptSource } from './project-tasks.js';

// ---- the repository -------------------------------------------------------------------------------

/** Where the sources come from. */
export const SOURCE_REPOSITORY = Object.freeze({
  id: 'sluicebox/sci-scripts',
  branch: 'main',
  url: 'https://github.com/sluicebox/sci-scripts',
  api: 'https://api.github.com/repos/sluicebox/sci-scripts',
  raw: 'https://raw.githubusercontent.com/sluicebox/sci-scripts',
});

/** The sidecar file that records what was installed (see installSources). */
export const PROVENANCE_PATH = 'src/readable-sources.json';

/** A failed download. `code`: 'offline' | 'rate-limit' | 'not-found' | 'http' | 'bad-folder' | 'aborted'. */
export class SourceFetchError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = code === 'aborted' ? 'AbortError' : 'SourceFetchError';
    this.code = code;
    Object.assign(this, details);
  }
}

/** Titles of the games in the repository, by the first part of a folder name (from its README). */
export const GAME_TITLES = Object.freeze({
  brain1: 'The Castle of Dr. Brain',
  brain2: 'The Island of Dr. Brain',
  camelot: 'Conquests of Camelot',
  cb: 'The Colonel\'s Bequest',
  cnick: 'Crazy Nick\'s Software Picks',
  eco1: 'EcoQuest: The Search for Cetus',
  eco2: 'EcoQuest II: Lost Secret of the Rainforest',
  fairytales: 'Mixed-Up Fairy Tales',
  fpfp: 'Freddy Pharkas: Frontier Pharmacist',
  gk1: 'Gabriel Knight: Sins of the Fathers',
  gk2: 'Gabriel Knight 2: The Beast Within',
  goose: 'Mixed-Up Mother Goose (SCI remake)',
  goosevga: 'Mixed-Up Mother Goose (VGA remake)',
  goosedeluxe: 'Mixed-Up Mother Goose Deluxe',
  hoyle1: 'Hoyle\'s Official Book of Games: Volume 1',
  hoyle2: 'Hoyle\'s Official Book of Games: Volume 2',
  hoyle3: 'Hoyle\'s Official Book of Games: Volume 3',
  hoyle4: 'Hoyle Classic Card Games',
  hoyle5: 'Hoyle Classic Games',
  hoyle5solitaire: 'Hoyle Solitaire',
  iceman: 'Codename: ICEMAN',
  jones: 'Jones in the Fast Lane',
  kq1: 'King\'s Quest: Quest for the Crown (SCI remake)',
  kq4: 'King\'s Quest IV: The Perils of Rosella',
  kq5: 'King\'s Quest V: Absence Makes the Heart Go Yonder',
  kq6: 'King\'s Quest VI: Heir Today, Gone Tomorrow',
  kq7: 'King\'s Quest VII: The Princeless Bride',
  lighthouse: 'Lighthouse: The Dark Being',
  longbow: 'Conquests of the Longbow',
  lsl1: 'Leisure Suit Larry in the Land of the Lounge Lizards (SCI remake)',
  lsl2: 'Leisure Suit Larry Goes Looking for Love',
  lsl3: 'Leisure Suit Larry 3: Passionate Patti in Pursuit of the Pulsating Pectorals',
  lsl5: 'Leisure Suit Larry 5: Passionate Patti Does a Little Undercover Work',
  lsl6: 'Leisure Suit Larry 6: Shape Up or Slip Out',
  lsl7: 'Leisure Suit Larry 7: Love for Sail',
  pepper: 'Pepper\'s Adventures in Time',
  phant1: 'Phantasmagoria',
  phant2: 'Phantasmagoria 2: A Puzzle of Flesh',
  pq1: 'Police Quest: In Pursuit of the Death Angel (SCI remake)',
  pq2: 'Police Quest II: The Vengeance',
  pq3: 'Police Quest III: The Kindred',
  pq4: 'Police Quest IV: Open Season',
  pqswat: 'Police Quest: SWAT',
  qfg1: 'Quest for Glory: So You Want to Be a Hero',
  qfg1vga: 'Quest for Glory: So You Want to Be a Hero (VGA remake)',
  qfg2: 'Quest for Glory II: Trial by Fire',
  qfg3: 'Quest for Glory III: Wages of War',
  qfg4: 'Quest for Glory IV: Shadows of Darkness',
  ra: 'The Dagger of Amon Ra',
  rama: 'RAMA',
  shivers: 'Shivers',
  slater: 'Slater & Charlie Go Camping',
  sq1: 'Space Quest I: Roger Wilco in the Sarien Encounter (SCI remake)',
  sq3: 'Space Quest III: The Pirates of Pestulon',
  sq4: 'Space Quest IV: Roger Wilco and the Time Rippers',
  sq5: 'Space Quest V: The Next Mutation',
  sq6: 'Space Quest 6: The Spinal Frontier',
  torin: 'Torin\'s Passage',
});

// Sierra's own name for a game (the game object exported first by script 0) is often not the repository's:
// QFG1 is "HQ" or "Glory", Police Quest II is "PQ". `heap` restricts an entry to games with (true) or without
// (false) separate heap resources, where one name was reused for a remake. Names missing here still match a
// folder of the same name ("kq4", "sq3", "iceman"). These are hints: the compiled scripts decide.
const GAME_IDS = Object.freeze({
  arthur: [{ game: 'camelot' }],
  brain: [{ game: 'brain1', heap: false }, { game: 'brain2', heap: true }],
  cb1: [{ game: 'cb' }],
  eco: [{ game: 'eco1' }],
  rain: [{ game: 'eco2' }],
  tales: [{ game: 'fairytales' }],
  fp: [{ game: 'fpfp' }],
  cardgames: [{ game: 'hoyle1' }],
  solitare: [{ game: 'hoyle2' }],
  lb2: [{ game: 'ra' }],
  rh: [{ game: 'longbow' }],
  ll1: [{ game: 'lsl1' }],
  ll5: [{ game: 'lsl5' }],
  mg: [{ game: 'goose', heap: false }, { game: 'goosevga', heap: true }],
  twisty: [{ game: 'pepper' }],
  pq: [{ game: 'pq2' }],
  hq: [{ game: 'qfg1' }],
  glory: [{ game: 'qfg1', heap: false }, { game: 'qfg1vga', heap: true }, { game: 'qfg3', heap: true }],
  trial: [{ game: 'qfg2' }],
  thegame: [{ game: 'slater' }],
});

const PLATFORMS = new Set(['dos', 'amiga', 'atari', 'mac', 'pc98', 'fmtowns', 'win']);
const LANGUAGES = new Set(['english', 'german', 'french', 'spanish', 'italian', 'japanese', 'portuguese']);
const EDITIONS = new Set(['cd', 'hires', 'laptop', 'school']);

/**
 * @typedef {Object} FolderInfo
 * @property {string} name      the folder, e.g. "kq5-cd-dos-1.000.052"
 * @property {string} game      "kq5" ("cnick-kq" for the Crazy Nick's picks)
 * @property {string|null} title the game's title, when known
 * @property {string} platform  dos | amiga | atari-st | mac | pc98 | fmtowns | win
 * @property {string|null} language null for English
 * @property {string|null} version "1.000.052", "1.0u"… as written (null when the name has none)
 * @property {string[]} edition  words before the platform: cd, hires, laptop, school
 * @property {string[]} tags     everything else: patched, ega, beta, gog, a date…
 * @property {string} [sha]     the folder's git tree id (from listSourceFolders)
 */

/**
 * Splits a repository folder name into its parts.
 * @param {string} name
 * @returns {FolderInfo|null} null when the name has no platform word (not a game folder)
 */
export function parseFolderName(name) {
  const parts = String(name).split('-');
  const at = parts.findIndex((p) => PLATFORMS.has(p));
  if (at < 1) return null;
  const head = parts.slice(0, at);
  const edition = [];
  while (head.length > 1 && EDITIONS.has(head[head.length - 1])) edition.unshift(head.pop());
  const rest = parts.slice(at + 1);
  let platform = parts[at];
  if (platform === 'atari' && rest[0] === 'st') {
    platform = 'atari-st';
    rest.shift();
  }
  let language = null;
  let version = null;
  const tags = [];
  for (const part of rest) {
    if (!language && !version && LANGUAGES.has(part)) language = part;
    else if (!version && /^\d+[.,]\d/.test(part)) version = part;
    else tags.push(part);
  }
  const game = head.join('-');
  return {
    name: String(name), game, title: GAME_TITLES[game] ?? GAME_TITLES[head[0]] ?? null, platform, language, version, edition, tags,
  };
}

function abortError() {
  return new SourceFetchError('The download was cancelled.', 'aborted');
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function header(response, name) {
  try {
    return response.headers?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

/** One GET; turns every way it can fail into a SourceFetchError a user can act on. */
async function request(fetchFn, url, { signal, headers, what }) {
  if (typeof fetchFn !== 'function') throw new Error('readable-sources needs a fetch function');
  throwIfAborted(signal);
  const host = /^https?:\/\/([^/]+)/.exec(url)?.[1] ?? url;
  let response;
  try {
    response = await fetchFn(url, { signal, headers });
  } catch (e) {
    if (signal?.aborted || e?.name === 'AbortError') throw abortError();
    throw new SourceFetchError(`Could not reach ${host} to download ${what} (${e?.message ?? e}). Check the internet connection and try again; nothing was changed.`, 'offline');
  }
  if (response.ok) return response;
  if (response.status === 404) throw new SourceFetchError(`${what} does not exist in ${SOURCE_REPOSITORY.id} (${url}).`, 'not-found', { status: 404 });
  const limited = response.status === 429 || (response.status === 403 && (header(response, 'x-ratelimit-remaining') === '0' || host.startsWith('api.')));
  if (limited) {
    const reset = Number(header(response, 'x-ratelimit-reset'));
    const when = Number.isFinite(reset) && reset > 0 ? ` (it resets at ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC)` : '';
    throw new SourceFetchError(`GitHub's hourly allowance for anonymous requests is used up${when}. Try again later, or name the folder yourself (for example kq4-dos-1.006.004): that needs no listing.`, 'rate-limit', { status: response.status, resetAt: reset ? reset * 1000 : null });
  }
  throw new SourceFetchError(`${host} answered ${response.status} for ${what}. Try again later; nothing was changed.`, 'http', { status: response.status });
}

/**
 * Lists the game folders of the repository with one request (GitHub's git-trees API, which allows CORS).
 * Callers should cache the result: anonymous clients may make 60 such requests an hour.
 * @param {Function} fetchFn
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{commit: string, folders: FolderInfo[]}>} `commit`: the commit listed, usable as `ref`
 *   for the other functions so everything comes from one revision
 * @throws {SourceFetchError}
 */
export async function listSourceFolders(fetchFn, options = {}) {
  const url = `${SOURCE_REPOSITORY.api}/git/trees/${SOURCE_REPOSITORY.branch}`;
  const response = await request(fetchFn, url, {
    signal: options.signal, headers: { Accept: 'application/vnd.github+json' }, what: 'the list of games',
  });
  let json;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  if (!json || !Array.isArray(json.tree)) throw new SourceFetchError('GitHub sent a folder list that could not be understood. Try again later.', 'http');
  const folders = [];
  for (const entry of json.tree) {
    if (entry?.type !== 'tree') continue;
    const info = parseFolderName(entry.path);
    if (info) folders.push({ ...info, sha: entry.sha });
  }
  return { commit: typeof json.sha === 'string' ? json.sha : SOURCE_REPOSITORY.branch, folders };
}

/** URL of a file of a folder at a revision (raw.githubusercontent.com). */
export function sourceFileUrl(folder, path, ref = SOURCE_REPOSITORY.branch) {
  const encoded = [folder, ...String(path).split('/')].map(encodeURIComponent).join('/');
  return `${SOURCE_REPOSITORY.raw}/${encodeURIComponent(ref)}/${encoded}`;
}

async function fetchBytes(fetchFn, url, { signal, what, cache }) {
  if (cache?.has(url)) return cache.get(url);
  const response = await request(fetchFn, url, { signal, what });
  const bytes = new Uint8Array(await response.arrayBuffer());
  cache?.set(url, bytes);
  return bytes;
}

/**
 * @typedef {Object} SourceIndex
 * @property {string} folder
 * @property {string} ref                   the revision the files come from
 * @property {string} iniText               the folder's game.ini
 * @property {Map<number, string>} scripts  script number -> name (the source is src/<name>.sc)
 * @property {string|null} language         [Game] Language of the ini ("sci" = Sierra syntax)
 */

/**
 * Downloads a folder's game.ini: the script number -> name map, which also tells where every source file is
 * (so no directory listing, and no API request, is needed).
 * @param {Function} fetchFn
 * @param {string} folder
 * @param {{ref?: string, signal?: AbortSignal, cache?: Map<string, Uint8Array>}} [options]
 * @returns {Promise<SourceIndex>}
 * @throws {SourceFetchError} code 'not-found' when there is no such folder
 */
export async function fetchSourceIndex(fetchFn, folder, options = {}) {
  const ref = options.ref ?? SOURCE_REPOSITORY.branch;
  if (!/^[\w.,-]+$/.test(String(folder))) throw new SourceFetchError(`"${folder}" is not a folder name of ${SOURCE_REPOSITORY.id} (they look like kq4-dos-1.006.004).`, 'not-found');
  let bytes;
  try {
    bytes = await fetchBytes(fetchFn, sourceFileUrl(folder, 'game.ini', ref), { signal: options.signal, what: `${folder}/game.ini`, cache: options.cache });
  } catch (e) {
    if (e.code === 'not-found') throw new SourceFetchError(`${SOURCE_REPOSITORY.id} has no folder "${folder}" (they look like kq4-dos-1.006.004).`, 'not-found', { status: 404 });
    throw e;
  }
  const iniText = bytesToString(bytes);
  const ini = new IniFile(iniText);
  const scripts = new Map();
  for (const [key, value] of ini.entries('Script')) {
    if (/^n\d+$/i.test(key) && value) scripts.set(parseInt(key.slice(1), 10), value);
  }
  if (!scripts.size) throw new SourceFetchError(`${folder}/game.ini names no scripts, so its sources cannot be found.`, 'bad-folder');
  return { folder, ref, iniText, scripts, language: ini.get('Game', 'Language', null) ?? null };
}

async function runPool(items, limit, signal, worker) {
  let next = 0;
  let failure = null;
  const run = async () => {
    while (next < items.length && !failure) {
      const index = next++;
      try {
        throwIfAborted(signal);
        await worker(items[index], index);
      } catch (e) {
        failure ??= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
  if (failure) throw failure;
}

/**
 * @typedef {Object} SourceSet
 * @property {string} folder
 * @property {string} ref
 * @property {string} iniText
 * @property {Map<number, string>} scripts   script number -> name, for every script the folder's game.ini lists
 * @property {string|null} language
 * @property {Map<string, Uint8Array>} files "src/Main.sc" (and "src/Main.sco" with objectFiles) -> contents
 * @property {number[]} fetched              the script numbers that were asked for
 * @property {number[]} missing              asked for, but the repository has no source file for them
 */

/**
 * Downloads a folder's sources into memory. Nothing is installed: pass the result to verifySources() and
 * installSources(). A failed or cancelled download rejects and leaves nothing behind.
 * @param {Function} fetchFn
 * @param {string} folder
 * @param {Object} [options]
 * @param {string} [options.ref]            revision (default: the main branch)
 * @param {AbortSignal} [options.signal]    cancels the download (rejects with code 'aborted')
 * @param {number} [options.concurrency=6]  simultaneous requests
 * @param {boolean} [options.objectFiles=false] also download src/<name>.sco (only needed to compile)
 * @param {Iterable<number>} [options.scripts] only these scripts (default: all)
 * @param {SourceIndex} [options.index]     a game.ini already downloaded with fetchSourceIndex
 * @param {Map<string, Uint8Array>} [options.cache] url -> bytes, shared between calls so nothing is fetched twice
 * @param {(progress: {done: number, total: number, path: string, folder: string}) => void} [options.onProgress]
 * @returns {Promise<SourceSet>}
 * @throws {SourceFetchError}
 */
export async function fetchSources(fetchFn, folder, options = {}) {
  const { signal, cache, onProgress } = options;
  const index = options.index ?? await fetchSourceIndex(fetchFn, folder, options);
  const ref = index.ref;
  const wanted = options.scripts ? [...new Set(options.scripts)].filter((n) => index.scripts.has(n)) : [...index.scripts.keys()];
  wanted.sort((a, b) => a - b);
  const jobs = [];
  const seen = new Set();
  for (const number of wanted) {
    const name = index.scripts.get(number);
    for (const ext of options.objectFiles ? ['sc', 'sco'] : ['sc']) {
      const path = `src/${name}.${ext}`;
      // Two numbers may share a name on a case-insensitive disk; the file is fetched once.
      if (seen.has(path)) continue;
      seen.add(path);
      jobs.push({ number, path, optional: ext === 'sco' });
    }
  }
  const files = new Map();
  const missing = new Set();
  let done = 0;
  onProgress?.({ done, total: jobs.length, path: '', folder });
  await runPool(jobs, options.concurrency ?? 6, signal, async (job) => {
    try {
      files.set(job.path, await fetchBytes(fetchFn, sourceFileUrl(folder, job.path, ref), { signal, what: `${folder}/${job.path}`, cache }));
    } catch (e) {
      // A script the ini names but the repository lacks is reported, not fatal.
      if (e.code !== 'not-found') throw e;
      if (!job.optional) missing.add(job.number);
    }
    done++;
    onProgress?.({ done, total: jobs.length, path: job.path, folder });
  });
  throwIfAborted(signal);
  const ordered = new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return {
    folder, ref, iniText: index.iniText, scripts: index.scripts, language: index.language, files: ordered,
    fetched: wanted, missing: [...missing].sort((a, b) => a - b),
  };
}

// ---- reading a source file ---------------------------------------------------------------------------
//
// The repository's files use the Sierra syntax of SCI Companion, which syntax/parser.js parses (531 of the
// 533 files of the three folders it was tried on). A file with syntax errors is read with a token scanner
// instead, which finds the same outline but no code.

/**
 * @typedef {Object} SourceVariable
 * @property {string} name
 * @property {number} index   first slot
 * @property {number} size    slots (1 unless declared `[name size]`)
 *
 * @typedef {Object} SourceFunction
 * @property {string} name
 * @property {number} line     1-based line of the opening parenthesis
 * @property {number} endLine  line of the closing parenthesis
 * @property {string[]} params
 * @property {SourceVariable[]} temps
 * @property {string|null} [object]       procedures: the class or instance whose body declares it, else null
 * @property {number|null} [exportIndex]  procedures: the public index, or null for a local procedure
 *
 * @typedef {Object} SourceObject
 * @property {string} name
 * @property {boolean} isInstance
 * @property {string} superClass
 * @property {number} line
 * @property {number} endLine
 * @property {SourceFunction[]} methods
 *
 * @typedef {Object} SourceNames
 * @property {boolean} parsed            false when the file had syntax errors and the fallback scanner was used
 * @property {number|null} scriptNumber
 * @property {SourceVariable[]} locals   the script's variables
 * @property {SourceVariable[]} globals  for script 0: the same list (script 0's variables are the globals); else []
 * @property {{name: string, index: number|null}[]} exports the (public ...) list (index: null in SCI Studio
 *   syntax, which marks exports on the definitions without numbering them)
 * @property {SourceFunction[]} procedures in source order, including those declared inside a class body
 * @property {SourceObject[]} objects    classes and instances in source order
 */

const sizeOf = (variable) => (typeof variable.size === 'number' && variable.size > 0 ? variable.size : 1);

function layoutVariables(decls) {
  const out = [];
  let index = 0;
  for (const decl of decls) {
    const size = sizeOf(decl);
    out.push({ name: decl.name, index, size });
    index += size;
  }
  return out;
}

function nameProperty(classNode) {
  const value = classNode.properties?.find((p) => p.name === 'name')?.value;
  return value?.type === 'PropertyValue' && (value.kind === 'string' || value.kind === 'resourceString') ? String(value.value) : null;
}

function outlineFromAst(ast) {
  const outline = { parsed: true, scriptNumber: null, locals: [], exports: [], procedures: [], objects: [] };
  const localDecls = [];
  const fn = (node, extra) => ({
    name: node.name,
    line: node.pos?.line ?? 1,
    endLine: node.end?.line ?? node.pos?.line ?? 1,
    params: (node.params ?? []).map((p) => p.name),
    temps: layoutVariables(node.temps ?? []),
    ...extra,
    node,
  });
  const visit = (items) => {
    for (const item of items) {
      switch (item.type) {
        case 'ScriptNumber':
          if (item.value?.kind === 'number') outline.scriptNumber = Number(item.value.value);
          break;
        case 'Exports':
          for (const e of item.entries) outline.exports.push({ name: e.name, index: e.slot });
          break;
        case 'Locals':
          localDecls.push(...item.variables);
          break;
        case 'ProcedureDefinition':
          outline.procedures.push(fn(item, { object: item.class || null }));
          break;
        case 'ClassDefinition':
          outline.objects.push({
            name: item.name,
            // A hand-written source may give the object another name than its identifier: (properties name "x").
            nameProperty: nameProperty(item),
            isInstance: !!item.isInstance,
            superClass: item.superClass ?? '',
            line: item.pos?.line ?? 1,
            endLine: item.end?.line ?? item.pos?.line ?? 1,
            methods: item.methods.map((m) => fn(m)),
            node: item,
          });
          for (const proc of item.procedures ?? []) outline.procedures.push(fn(proc, { object: item.name }));
          break;
        case 'IfDef':
          visit(item.items);
          break;
        default:
          break;
      }
    }
  };
  visit(ast.items);
  if (!outline.exports.length) {
    // SCI Studio syntax marks exports on the definitions (`(instance public Foo of Bar`), without an index.
    for (const item of [...outline.procedures, ...outline.objects]) {
      if (item.node.public) outline.exports.push({ name: item.name, index: null });
    }
  }
  outline.locals = layoutVariables(localDecls);
  outline.localDecls = localDecls;
  return outline;
}

/** The fallback: an outline from the token stream alone (comments and strings are the lexer's business). */
function outlineFromTokens(text) {
  const outline = { parsed: false, scriptNumber: null, locals: [], exports: [], procedures: [], objects: [] };
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineOf = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const tokens = tokenize(text, { language: 'sci' }).filter((t) => t.type !== 'comment')
    .map((t) => ({ type: t.type, text: text.slice(t.start, t.end), start: t.start }));
  const isOpen = (t) => t?.type === 'punct' && t.text === '(';
  const isClose = (t) => t?.type === 'punct' && t.text === ')';
  const word = (t) => (t && t.type !== 'punct' && t.type !== 'string' && t.type !== 'said' ? t.text : null);
  /** Index of the token closing the parenthesis at `open` (the last token when it is never closed). */
  const closing = (open) => {
    let depth = 0;
    for (let i = open; i < tokens.length; i++) {
      if (isOpen(tokens[i])) depth++;
      else if (isClose(tokens[i]) && --depth === 0) return i;
    }
    return tokens.length - 1;
  };
  /** `name` and `[name size]` declarations between two token indices, each maybe followed by `= value`. */
  const variables = (from, to) => {
    const decls = [];
    for (let i = from; i < to; i++) {
      const t = tokens[i];
      if (t.type === 'operator' && t.text === '=') {
        // Skip the initializer: one value, or a bracketed list.
        if (tokens[i + 1]?.text === '[') while (i < to && tokens[i].text !== ']') i++;
        else i++;
      } else if (t.type === 'punct' && t.text === '[') {
        const name = word(tokens[i + 1]);
        const size = Number(tokens[i + 2]?.text);
        if (name) decls.push({ name, size: Number.isInteger(size) && size > 0 ? size : 1 });
        while (i < to && tokens[i].text !== ']') i++;
      } else if (t.type === 'identifier') {
        decls.push({ name: t.text, size: 1 });
      }
    }
    return layoutVariables(decls);
  };
  /** A `(method (name params &tmp temps) ...)` or `(procedure (name ...) ...)` form starting at token `open`. */
  const functionAt = (open, extra) => {
    if (!isOpen(tokens[open + 2])) return null;
    const name = word(tokens[open + 3]);
    if (!name) return null;
    const signatureEnd = closing(open + 2);
    let tmp = signatureEnd;
    for (let i = open + 4; i < signatureEnd; i++) if (tokens[i].text === '&tmp') { tmp = i; break; }
    const params = [];
    for (let i = open + 4; i < tmp; i++) if (tokens[i].type === 'identifier') params.push(tokens[i].text);
    return {
      name, line: lineOf(tokens[open].start), endLine: lineOf(tokens[closing(open)].start), params, temps: variables(tmp + 1, signatureEnd), ...extra,
    };
  };
  const localDecls = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!isOpen(tokens[i])) continue;
    const end = closing(i);
    const keyword = tokens[i + 1]?.text;
    if (keyword === 'script#') {
      const n = Number(tokens[i + 2]?.text);
      if (Number.isInteger(n)) outline.scriptNumber = n;
    } else if (keyword === 'public') {
      for (let k = i + 2; k + 1 < end; k += 2) {
        const index = Number(tokens[k + 1].text);
        if (word(tokens[k]) && Number.isInteger(index)) outline.exports.push({ name: tokens[k].text, index });
      }
    } else if (keyword === 'local') {
      localDecls.push(...variables(i + 2, end));
    } else if (keyword === 'procedure') {
      const proc = functionAt(i, { object: null });
      if (proc) outline.procedures.push(proc);
    } else if (keyword === 'instance' || keyword === 'class') {
      const object = {
        name: word(tokens[i + 2]) ?? '',
        isInstance: keyword === 'instance',
        superClass: tokens[i + 3]?.text === 'of' ? (word(tokens[i + 4]) ?? '') : '',
        line: lineOf(tokens[i].start),
        endLine: lineOf(tokens[end].start),
        methods: [],
      };
      outline.objects.push(object);
      for (let k = i + 2; k < end; k++) {
        if (!isOpen(tokens[k])) continue;
        const inner = tokens[k + 1]?.text;
        if (inner === 'method') {
          const method = functionAt(k);
          if (method) object.methods.push(method);
        } else if (inner === 'procedure') {
          const proc = functionAt(k, { object: object.name });
          if (proc) outline.procedures.push(proc);
        }
        k = closing(k);
      }
    }
    i = end;
  }
  let index = 0;
  outline.locals = localDecls.map((v) => {
    const out = { name: v.name, index, size: v.size };
    index += v.size;
    return out;
  });
  return outline;
}

const sourceCache = new Map();
const SOURCE_CACHE_SIZE = 12;

/** Parses a source (parser first, token scanner when it has syntax errors). Results are cached per text. */
function readSource(text, filename, forceScanner = false) {
  const cached = forceScanner ? null : sourceCache.get(text);
  if (cached) return cached;
  let ast = null;
  let outline = null;
  if (!forceScanner) try {
    const result = parseScript(text, { filename, language: 'auto', isHeader: false });
    if (!result.errors.length) {
      ast = result.script;
      outline = outlineFromAst(ast);
    }
  } catch {
    ast = null;
  }
  if (!outline) {
    try {
      outline = outlineFromTokens(text);
    } catch {
      outline = { parsed: false, scriptNumber: null, locals: [], exports: [], procedures: [], objects: [] };
    }
  }
  const byName = new Map(outline.exports.map((e) => [e.name, e.index]));
  for (const proc of outline.procedures) proc.exportIndex = byName.get(proc.name) ?? null;
  const source = { ast, outline };
  if (forceScanner) return source;
  sourceCache.set(text, source);
  if (sourceCache.size > SOURCE_CACHE_SIZE) sourceCache.delete(sourceCache.keys().next().value);
  return source;
}

/** A function or object of the outline without its syntax tree. */
function withoutNode(item) {
  const copy = { ...item };
  delete copy.node;
  delete copy.nameProperty;
  return copy;
}

/**
 * The names a source file declares, for showing compiled code with them: script variables by slot,
 * procedures (public ones with their export index), classes and instances with their methods.
 * @param {string} sourceText a .sc file (one JS code unit per byte)
 * @param {{scriptNumber?: number, scanner?: boolean}} [options] `scriptNumber`: the script the file is for, used
 *   when the file names it with a define (`(script# MAIN_SCRIPT)`); `scanner: true` skips the parser and uses
 *   the fallback scanner
 * @returns {SourceNames}
 */
export function extractNames(sourceText, options = {}) {
  const { outline } = readSource(String(sourceText ?? ''), undefined, !!options.scanner);
  const locals = outline.locals.map((v) => ({ ...v }));
  const scriptNumber = outline.scriptNumber ?? options.scriptNumber ?? null;
  return {
    parsed: outline.parsed,
    scriptNumber,
    locals,
    globals: scriptNumber === 0 ? locals.map((v) => ({ ...v })) : [],
    exports: outline.exports.map((e) => ({ ...e })),
    procedures: outline.procedures.map(withoutNode),
    objects: outline.objects.map((o) => ({ ...withoutNode(o), methods: o.methods.map(withoutNode) })),
  };
}

/**
 * The name for a variable slot: "gEgo", or "[gInv 2]"-style "name[2]" for a slot inside an array.
 * @param {SourceVariable[]} variables locals, globals or temps from extractNames()
 * @param {number} index slot
 * @returns {string|null} null when no variable covers the slot
 */
export function variableNameAt(variables, index) {
  for (const v of variables ?? []) {
    if (index === v.index) return v.name;
    if (index > v.index && index < v.index + v.size) return `${v.name}[${index - v.index}]`;
  }
  return null;
}

/** Names as the repository writes them: anything that is not a letter, digit or underscore becomes "_". */
const sanitizeName = (name) => String(name).replace(/[^A-Za-z0-9_]/g, '_');

/** Does a source name stand for this compiled name? (Sanitized, and duplicates get a suffix: waveActions_a.) */
function namesAgree(compiledName, sourceName) {
  if (compiledName === sourceName) return true;
  const clean = sanitizeName(compiledName);
  return clean === sourceName || sourceName.startsWith(`${clean}_`) || /^\d/.test(compiledName);
}

/** For each compiled object the index of its source object, or -1: same position first, then any of that name. */
function matchObjects(compiled, sourceObjects) {
  const taken = new Array(sourceObjects.length).fill(false);
  const match = new Array(compiled.length).fill(-1);
  const pass = (test) => {
    compiled.forEach((object, i) => {
      if (match[i] >= 0) return;
      for (const k of [i, ...sourceObjects.keys()]) {
        const src = sourceObjects[k];
        if (!src || taken[k] || src.isInstance !== object.isInstance || !test(object, src)) continue;
        match[i] = k;
        taken[k] = true;
        return;
      }
    });
  };
  pass((object, src) => object.hasName && (object.name === src.name || object.name === src.nameProperty));
  pass((object, src) => object.hasName && namesAgree(object.name, src.name));
  // Classes without a name property: whatever of that kind is left, in order.
  pass((object) => !object.hasName);
  return match;
}

function findSourceObject(outline, target) {
  if (Number.isInteger(target.objectIndex)) return outline.objects[target.objectIndex] ?? null;
  const name = String(target.object);
  return outline.objects.find((o) => o.name === name)
    ?? outline.objects.find((o) => o.name === sanitizeName(name))
    ?? outline.objects.find((o) => namesAgree(name, o.name))
    ?? null;
}

/**
 * Finds a method, procedure, class or instance in a source file.
 *   { object: 'Room4', method: 'doit' }   a method (object: the name in the compiled script or in the source;
 *                                         or objectIndex: its position among the script's objects, which
 *                                         also tells apart two instances of the same name)
 *   { object: 'Room4' }                   the whole instance / class
 *   { procedure: 'HandsOff' }             a procedure by its name in the source
 *   { exportIndex: 8 }                    what the (public ...) list exports at that index
 * @param {string} sourceText
 * @param {{object?: string, objectIndex?: number, method?: string, procedure?: string, exportIndex?: number}} target
 * @returns {{line: number, endLine: number, name: string, kind: 'method'|'procedure'|'class'|'instance'}|null}
 *   1-based, inclusive lines of the whole form; null when the file has no such thing
 */
export function locateInSource(sourceText, target = {}) {
  const { outline } = readSource(String(sourceText ?? ''));
  const range = (item, kind) => (item ? { line: item.line, endLine: item.endLine, name: item.name, kind } : null);
  const objectRange = (o) => range(o, o?.isInstance ? 'instance' : 'class');
  if (target.object !== undefined || target.objectIndex !== undefined) {
    const object = findSourceObject(outline, target);
    if (!object) return null;
    if (target.method === undefined) return objectRange(object);
    const method = object.methods.find((m) => m.name === target.method) ?? object.methods.find((m) => m.name === sanitizeName(target.method));
    return range(method, 'method');
  }
  if (target.procedure !== undefined) {
    return range(outline.procedures.find((p) => p.name === target.procedure), 'procedure');
  }
  if (target.exportIndex !== undefined) {
    const entry = outline.exports.find((e) => e.index === target.exportIndex);
    if (!entry) return null;
    const proc = outline.procedures.find((p) => p.name === entry.name);
    return proc ? range(proc, 'procedure') : objectRange(outline.objects.find((o) => o.name === entry.name));
  }
  return null;
}

// ---- comparing a source with a compiled script -------------------------------------------------------

/** Temp count and call / send sequence of a compiled function: "c2" = a call with 2 arguments, "s3" = a send
 *  whose selectors and arguments take 3 words. */
function compiledFingerprint(script, offset, codePointers) {
  const decoded = decodeFunction(script, offset, { codePointers });
  const events = [];
  let temps = 0;
  for (const inst of decoded.instructions) {
    if (inst.offset >= decoded.codeEnd) break;
    const o = inst.operands;
    switch (inst.opcode) {
      case Opcode.LINK: temps = o[0]; break;
      case Opcode.CALL:
      case Opcode.CALLK:
      case Opcode.CALLB: events.push(`c${o[1] >> 1}`); break;
      case Opcode.CALLE: events.push(`c${o[2] >> 1}`); break;
      // `(anObject)` compiles to a send of nothing; in the source it reads as a call without arguments.
      case Opcode.SEND:
      case Opcode.SELF: events.push(o[0] ? `s${o[0] >> 1}` : 'c0'); break;
      case Opcode.SUPER: events.push(o[1] ? `s${o[1] >> 1}` : 'c0'); break;
      default: break;
    }
  }
  return { temps, events: events.join(' '), end: decoded.codeEnd };
}

/** The same for a parsed function, visiting the tree in the order the compiler emits code. */
function sourceFingerprint(node) {
  const events = [];
  let opaque = false;
  const each = (list) => { for (const n of list ?? []) visit(n); };
  // `&rest` passes on the caller's arguments and takes no slot of its own. `&rest name` only means "from
  // parameter name on" when name is a parameter: otherwise the name is simply the next argument.
  const params = new Set((node.params ?? []).map((p) => p.name));
  const count = (args) => args.reduce((n, a) => n + (a.type !== 'Rest' ? 1 : a.name && !params.has(a.name) ? 1 : 0), 0);
  function visit(n) {
    if (!n || typeof n !== 'object') return;
    switch (n.type) {
      case 'PropertyValue':
      case 'LValue': visit(n.indexer); break;
      case 'Assignment': visit(n.target); visit(n.value); break;
      case 'BinaryOp': visit(n.left); visit(n.right); break;
      case 'NaryOp': each(n.operands); break;
      case 'UnaryOp': visit(n.operand); break;
      case 'SendCall': {
        let words = 0;
        for (const p of n.params) {
          each(p.args);
          words += 2 + count(p.args);
        }
        visit(n.target);
        events.push(words ? `s${words}` : 'c0');
        break;
      }
      case 'ProcedureCall': each(n.args); events.push(`c${count(n.args)}`); break;
      case 'Return': visit(n.value); break;
      case 'If': visit(n.condition); each(n.thenBody); each(n.elseBody); break;
      case 'Cond': for (const c of n.clauses) { visit(c.value); each(c.body); } break;
      case 'Switch': visit(n.value); for (const c of n.cases) { visit(c.value); each(c.body); } break;
      case 'While': visit(n.condition); each(n.body); break;
      case 'Repeat': each(n.body); break;
      case 'DoLoop': each(n.body); visit(n.condition); break;
      // The step of a for loop is compiled after the body.
      case 'For': each(n.init); visit(n.condition); each(n.body); each(n.step); break;
      case 'BreakIf':
      case 'ContinueIf': visit(n.condition); break;
      case 'CodeBlock': each(n.statements); break;
      case 'AsmBlock': opaque = true; break;
      default: break;
    }
  }
  each(node.body);
  let temps = 0;
  for (const t of node.temps ?? []) temps += sizeOf(t);
  return { temps, events: events.join(' '), opaque };
}

const sameFingerprint = (compiled, source) => source.opaque || (compiled.temps === source.temps && compiled.events === source.events);

function describeFunctionDifference(label, compiled, source) {
  if (compiled.temps !== source.temps) return `${label}: ${compiled.temps} temporary variable${compiled.temps === 1 ? '' : 's'} in the game, ${source.temps} in the source`;
  const a = compiled.events ? compiled.events.split(' ') : [];
  const b = source.events ? source.events.split(' ') : [];
  if (a.length !== b.length) return `${label}: ${a.length} calls and sends in the game, ${b.length} in the source`;
  const at = a.findIndex((e, i) => e !== b[i]);
  return `${label}: call or send ${at + 1} of ${a.length} differs`;
}

/**
 * @typedef {Object} MappedFunction
 * @property {'method'|'procedure'} kind
 * @property {number} offset            code offset in the script resource
 * @property {number} end               exclusive end of its code
 * @property {string} name              the method or procedure name in the source ('' when it has none there)
 * @property {string} [object]          methods: the object's name in the source
 * @property {number} [objectIndex]     methods: index into the compiled script's objects
 * @property {number} [selector]        methods: selector number
 * @property {number|null} [exportIndex] procedures: public index, null for a local procedure
 * @property {number|null} line         first line of the function in the source (null: not found there)
 * @property {number|null} endLine
 * @property {boolean} matches          its temp count and call / send sequence agree with the source
 */

function analyzeScript(lookups, number, sourceText, filename) {
  const differences = [];
  const functions = [];
  const diff = (message) => { differences.push(message); };
  const script = lookups.getScript(number);
  if (!script) {
    const reason = lookups.scriptErrors.get(number)?.message ?? 'it does not exist';
    return { script: null, source: null, depth: 'none', differences: [`script ${number} of the game cannot be read: ${reason}`], functions };
  }
  const source = readSource(sourceText, filename);
  const { outline, ast } = source;
  const depth = ast ? 'code' : 'structure';

  if (outline.scriptNumber !== null && outline.scriptNumber !== number) diff(`the source is script ${outline.scriptNumber}`);

  // Script variables.
  const localSlots = outline.locals.reduce((n, v) => n + v.size, 0);
  if (localSlots !== script.localVars.length) diff(`${script.localVars.length} script variables in the game, ${localSlots} in the source`);
  else if (ast) {
    let index = 0;
    for (const decl of outline.localDecls) {
      decl.initializers.forEach((init, k) => {
        if (init?.type !== 'PropertyValue' || init.kind !== 'number') return;
        const value = script.localVars[index + k]?.value;
        if (value !== (Number(init.value) & 0xffff)) diff(`variable ${decl.name}${k ? `[${k}]` : ''} starts as ${value} in the game, ${init.value} in the source`);
      });
      index += sizeOf(decl);
    }
  }

  // Classes and instances: by kind and name. (A decompiled source lists them in the script's order, with
  // names made unique; a hand-written one may not.)
  if (script.objects.length !== outline.objects.length) diff(`${script.objects.length} classes and instances in the game, ${outline.objects.length} in the source`);
  const pairing = matchObjects(script.objects, outline.objects);
  const codePointers = getCodePointers(script);
  const fingerprints = new Map();
  const compiledOf = (offset) => {
    let fp = fingerprints.get(offset);
    if (!fp) fingerprints.set(offset, (fp = compiledFingerprint(script, offset, codePointers)));
    return fp;
  };
  script.objects.forEach((object, objectIndex) => {
    const src = pairing[objectIndex] >= 0 ? outline.objects[pairing[objectIndex]] : null;
    const kind = object.isInstance ? 'instance' : 'class';
    if (!src) {
      diff(`${kind} "${object.name}" of the game is not in the source`);
      object.methodSelectors.forEach((selector, i) => {
        functions.push({
          kind: 'method', offset: object.methodOffsets[i], end: compiledOf(object.methodOffsets[i]).end, name: lookups.selectorName(selector), object: object.name, objectIndex, selector,
          line: null, endLine: null, matches: false,
        });
      });
      return;
    }
    const selectorNames = object.methodSelectors.map((s) => lookups.selectorName(s));
    const sourceNames = src.methods.map((m) => m.name);
    const sorted = (list) => [...list].sort().join(' ');
    if (sorted(selectorNames) !== sorted(sourceNames) && sorted(selectorNames.map(sanitizeName)) !== sorted(sourceNames)) {
      diff(`${kind} ${src.name}: methods ${selectorNames.join(', ') || '(none)'} in the game, ${sourceNames.join(', ') || '(none)'} in the source`);
    }
    object.methodSelectors.forEach((selector, i) => {
      const name = selectorNames[i];
      const method = src.methods.find((m) => m.name === name) ?? src.methods.find((m) => m.name === sanitizeName(name));
      const compiled = compiledOf(object.methodOffsets[i]);
      let matches = !!method;
      if (method?.node) {
        const fp = sourceFingerprint(method.node);
        matches = sameFingerprint(compiled, fp);
        if (!matches) diff(describeFunctionDifference(`method ${src.name}::${name}`, compiled, fp));
      }
      functions.push({
        kind: 'method', offset: object.methodOffsets[i], end: compiled.end, name: method?.name ?? name, object: src.name, objectIndex, selector,
        line: method?.line ?? null, endLine: method?.endLine ?? null, matches,
      });
    });
    // Property values written as numbers.
    if (src.node) {
      const selectors = object.isInstance
        ? (lookups.getSpeciesPropertySelectors(object.superClass) ?? object.propertySelectors)
        : object.propertySelectors;
      const names = selectors.map((s) => lookups.selectorName(s));
      for (const property of src.node.properties) {
        if (property.value?.type !== 'PropertyValue' || property.value.kind !== 'number') continue;
        const slot = names.indexOf(property.name);
        const value = slot >= 0 ? object.propertyValues[slot]?.value : undefined;
        if (value === undefined) diff(`${kind} ${src.name}: no property "${property.name}" in the game`);
        else if (value !== (Number(property.value.value) & 0xffff)) diff(`${kind} ${src.name}: ${property.name} is ${value} in the game, ${property.value.value} in the source`);
      }
    }
  });

  // Procedures: public ones and the targets of local calls, in code order = source order. The source may have
  // more: a procedure nothing calls leaves no trace in the compiled script.
  const entries = [];
  const seen = new Set();
  for (const entry of getCodeEntryPoints(script)) {
    if (entry.kind === 'method' || !entry.valid || seen.has(entry.offset)) continue;
    seen.add(entry.offset);
    entries.push(entry);
  }
  const procedures = outline.procedures;
  const sourcePrints = procedures.map((p) => (p.node ? sourceFingerprint(p.node) : null));
  const pairs = new Array(entries.length).fill(-1);
  if (entries.length > procedures.length) {
    diff(`${entries.length} procedures in the game, ${procedures.length} in the source`);
  } else if (entries.length === procedures.length || !ast) {
    entries.forEach((_, i) => { pairs[i] = i < procedures.length ? i : -1; });
  } else {
    let from = 0;
    entries.forEach((entry, i) => {
      for (let k = from; k < procedures.length; k++) {
        if (sameFingerprint(compiledOf(entry.offset), sourcePrints[k])) {
          pairs[i] = k;
          from = k + 1;
          return;
        }
      }
    });
    const unpaired = pairs.filter((p) => p < 0).length;
    if (unpaired) diff(`${unpaired} of the game's ${entries.length} procedures ${unpaired === 1 ? 'has' : 'have'} no counterpart among the ${procedures.length} of the source`);
  }
  entries.forEach((entry, i) => {
    const proc = pairs[i] >= 0 ? procedures[pairs[i]] : null;
    const compiled = compiledOf(entry.offset);
    let matches = !!proc;
    if (proc && sourcePrints[pairs[i]]) {
      matches = sameFingerprint(compiled, sourcePrints[pairs[i]]);
      if (!matches) diff(describeFunctionDifference(`procedure ${proc.name}`, compiled, sourcePrints[pairs[i]]));
    }
    functions.push({
      kind: 'procedure', offset: entry.offset, end: compiled.end, name: proc?.name ?? '', exportIndex: entry.kind === 'export' ? entry.exportIndex : null,
      line: proc?.line ?? null, endLine: proc?.endLine ?? null, matches,
    });
  });

  // The export table: as many distinct things exported as the (public ...) list names. (Sierra scripts keep
  // junk in unused slots, and a few have two export tables, so slots are not compared one by one.)
  const exported = new Set();
  for (const value of script.exports) {
    if (isExportAnObject(script, value) || seen.has(value)) exported.add(value);
  }
  const published = new Set(outline.exports.map((e) => e.name));
  if (exported.size !== published.size) diff(`${exported.size} exports in the game, ${published.size} in the source`);

  // Strings and said specs kept in the script: every string of the source must be in the game. (Not the other
  // way round: the game may keep strings nothing refers to, which a decompiler never shows. A string may also
  // be the tail of a stored one.) Sierra's compiler stored equal said specs once.
  if (ast) {
    const literals = new Map();
    const saids = new Set();
    walk(ast, (node) => {
      if (node.type !== 'PropertyValue') return;
      if (node.kind === 'string' || node.kind === 'resourceString') {
        // "\\" does not survive SCI Companion's string reader intact, so such a literal cannot be compared.
        const raw = node.pos && node.end ? sourceText.slice(node.pos.offset, node.end.offset) : '';
        if (!raw.includes('\\\\')) literals.set(String(node.value), true);
      } else if (node.kind === 'said') saids.add(String(node.value));
    });
    const strings = script.strings.map((s) => s.text);
    const stored = new Set(strings);
    const quote = (s) => JSON.stringify(s.length > 48 ? `${s.slice(0, 45)}...` : s);
    for (const s of literals.keys()) {
      if (s !== '' && !stored.has(s) && !strings.some((t) => t.endsWith(s))) diff(`the string ${quote(s)} of the source is not in the game`);
    }
    if (saids.size > script.saids.length) diff(`${script.saids.length} said specs in the game, ${saids.size} in the source`);
  }

  functions.sort((a, b) => a.offset - b.offset);
  return { script, source, depth, differences, functions };
}

/**
 * @typedef {Object} ScriptComparison
 * @property {number} number
 * @property {'match'|'mismatch'} status
 * @property {'code'|'structure'|'none'} depth  'code': everything was compared; 'structure': the source has syntax
 *   our parser rejects, so only names and counts were; 'none': the game's script could not be read
 * @property {string[]} differences  what disagrees, in words (at most `maxDifferences`); empty for a match
 * @property {number} differenceCount
 * @property {number} functions      methods and procedures of the compiled script
 * @property {number} functionsAgree
 */

/**
 * Compares one source file with the game's compiled script of that number (see the header for what is compared).
 * @param {GameLookups} lookups  lookups over the game (new GameLookups(game))
 * @param {number} number        script number
 * @param {string} sourceText
 * @param {{filename?: string, maxDifferences?: number}} [options]
 * @returns {ScriptComparison}
 */
export function compareScript(lookups, number, sourceText, options = {}) {
  const result = analyzeScript(lookups, number, String(sourceText ?? ''), options.filename);
  const max = options.maxDifferences ?? 6;
  return {
    number,
    status: result.differences.length ? 'mismatch' : 'match',
    depth: result.depth,
    differences: result.differences.slice(0, max),
    differenceCount: result.differences.length,
    functions: result.functions.length,
    functionsAgree: result.functions.filter((f) => f.matches).length,
  };
}

/**
 * For a debugger: every method and procedure of a compiled script with its place in a source file, plus the
 * names the source declares. Works for any source of the script (a readable source, or our own decompilation).
 * @param {GameLookups} lookups
 * @param {number} number
 * @param {string} sourceText
 * @param {{filename?: string}} [options]
 * @returns {{status: 'match'|'mismatch', differences: string[], functions: MappedFunction[], names: SourceNames}}
 *   `functions` is sorted by code offset: the one containing a program counter `pc` has offset <= pc < end
 */
export function mapScriptToSource(lookups, number, sourceText, options = {}) {
  const text = String(sourceText ?? '');
  const result = analyzeScript(lookups, number, text, options.filename);
  return {
    status: result.differences.length ? 'mismatch' : 'match',
    differences: result.differences,
    functions: result.functions,
    names: extractNames(text, { scriptNumber: number }),
  };
}

// ---- which folder is this game? -------------------------------------------------------------------------

/** "1.0 U", "v1.002.011", "1,000.139" -> "1.0u", "1.002.011", "1.000.139" */
function normalizeVersion(text) {
  return String(text).trim().toLowerCase().replace(/^v(?=\d)/, '').replace(/,/g, '.').replace(/\s+/g, '');
}

function versionIn(text) {
  const m = /(?:^|[\s:])v?(\d{1,3}[.,]\d{1,3}(?:\.\d{1,3})*)(?:\s?([A-Za-z])(?![A-Za-z]))?/.exec(` ${text}`);
  return m ? normalizeVersion(m[1] + (m[2] ?? '')) : null;
}

/** 2: the same; 1: the same numbers written differently (1.0 / 1.000); 0: different. */
function versionAgreement(a, b) {
  if (a === b) return 2;
  const split = (v) => /^([\d.]*)(.*)$/.exec(v);
  const [, an, as] = split(a);
  const [, bn, bs] = split(b);
  if (as !== bs) return 0;
  const pa = an.split('.').filter(Boolean).map(Number);
  const pb = bn.split('.').filter(Boolean).map(Number);
  while (pa.length < pb.length) pa.push(0);
  while (pb.length < pa.length) pb.push(0);
  return pa.every((n, i) => n === pb[i]) ? 1 : 0;
}

/**
 * @typedef {Object} GameSignals
 * @property {string|null} gameId     name of the game object (script 0's first export): "KQ4", "Glory", "PQ"
 * @property {{value: string, source: string}[]} versions  version strings found, normalized ("1.006.004", "1.0u")
 * @property {boolean} separateHeap   SCI1.1 (script + heap resources)
 * @property {'dos'|null} platform    'dos' when the folder has DOS programs or drivers
 * @property {number[]} scriptNumbers
 * @property {number} scriptPatches   scripts that come from loose patch files (signs of a patched game)
 * @property {string} hint            free text from the caller (the folder or project name)
 */

/**
 * Collects what a game folder says about which game and release it is.
 * @param {import('../core/game.js').Game} game
 * @param {{lookups?: GameLookups, hint?: string}} [options] `hint`: e.g. the name of the folder the game came from
 * @returns {GameSignals}
 */
export function describeGame(game, options = {}) {
  const lookups = options.lookups ?? new GameLookups(game);
  const versions = [];
  const addVersion = (text, source) => {
    const value = versionIn(text);
    if (value && !versions.some((v) => v.value === value)) versions.push({ value, source });
  };
  let gameId = null;
  const script0 = lookups.getScript(0);
  if (script0) {
    const object = script0.exports.length ? getObjectForExport(script0, script0.exports[0]) : null;
    if (object?.hasName) gameId = object.name;
    // SCI0 games keep their version in a string of script 0 ("1.006.004", "1.0U - 4/13/89").
    for (const s of script0.strings) if (s.text.length <= 24 && /^\s*v?\d/.test(s.text)) addVersion(s.text, 'script 0');
  }
  let platform = null;
  for (const path of game.files.keys()) {
    if (path.includes('/')) continue;
    if (/\.(exe|com|drv)$/i.test(path)) platform = 'dos';
    if (/^version\.?$/i.test(path)) addVersion(game.readTextFile(path).split(/\r?\n/)[0], 'the VERSION file');
    else if (/^(qafile|.*\.qa)$/i.test(path)) {
      const m = /version(?:\s+number)?\s*:?\s*([^\r\n]+)/i.exec(game.readTextFile(path).slice(0, 2000));
      if (m) addVersion(m[1], path);
    }
  }
  return {
    gameId,
    versions,
    separateHeap: !!game.version.SeparateHeapResources,
    platform,
    scriptNumbers: lookups.getScriptNumbers(),
    scriptPatches: game.list(ResourceType.Script).filter((b) => b.isPatch).length,
    hint: String(options.hint ?? ''),
  };
}

function gameAgreement(folder, signals) {
  const id = (signals.gameId ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const known = GAME_IDS[id];
  if (known) {
    const entry = known.find((e) => e.game === folder.game && (e.heap === undefined || e.heap === signals.separateHeap));
    if (entry) return { score: 60, reason: `the game object is called "${signals.gameId}"` };
  } else if (id && id === folder.game.replace(/[^a-z0-9]/g, '')) {
    return { score: 60, reason: `the game object is called "${signals.gameId}"` };
  }
  const words = signals.hint.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.includes(folder.game)) return { score: 30, reason: `"${signals.hint}" names it` };
  if (!known && id.length >= 3 && (folder.game.startsWith(id) || id.startsWith(folder.game))) {
    return { score: 25, reason: `the game object "${signals.gameId}" resembles it` };
  }
  return { score: 0, reason: '' };
}

/**
 * Ranks repository folders for a game by name alone: the game (from the game object's name), the version
 * (VERSION file, script 0's version string), then DOS, English and unpatched releases first. Folders of
 * other games are left out. This only orders the candidates; verifySources decides.
 * @param {FolderInfo[]} folders
 * @param {GameSignals} signals from describeGame()
 * @returns {{folder: FolderInfo, score: number, reasons: string[]}[]} best first
 */
export function rankFolders(folders, signals) {
  const ranked = [];
  for (const folder of folders) {
    const game = gameAgreement(folder, signals);
    if (!game.score) continue;
    let score = game.score;
    const reasons = [game.reason];
    if (folder.version) {
      const version = normalizeVersion(folder.version);
      let best = 0;
      let from = null;
      for (const v of signals.versions) {
        const agreement = versionAgreement(v.value, version);
        if (agreement > best) { best = agreement; from = v; }
      }
      if (best) {
        score += best === 2 ? 30 : 20;
        reasons.push(`${from.source} says ${from.value}`);
      }
    }
    if (folder.platform === 'dos') {
      score += 8;
      if (signals.platform === 'dos') reasons.push('a DOS game');
    }
    if (!folder.language) score += 4;
    const patched = folder.tags.some((t) => /patched/.test(t));
    if (patched) score += signals.scriptPatches ? 2 : -2;
    else if (!folder.tags.length) score += 1;
    if (folder.edition.length) score -= 1;
    ranked.push({ folder, score, reasons });
  }
  return ranked.sort((a, b) => b.score - a.score || (a.folder.name < b.folder.name ? -1 : 1));
}

/**
 * @typedef {Object} ScriptVerdict
 * @property {number} number
 * @property {string} name                 the script's name in the folder
 * @property {'match'|'mismatch'|'missing'} status  'missing': the folder names the script but has no source for it
 * @property {'code'|'structure'|'none'} depth
 * @property {string[]} differences
 * @property {boolean} [patched]           the game takes this script from a loose patch file (SCRIPT.701, 31.SCR)
 *
 * @typedef {Object} Verification
 * @property {string} folder
 * @property {boolean} sampled             only some scripts were compared (then the verdict is never 'exact')
 * @property {'exact'|'close'|'none'} verdict
 *   exact: the folder has exactly the game's scripts and every one agrees;
 *   close: at least half agree (another release, or a patched game): the scripts that differ are listed;
 *   none: not this game.
 * @property {number} score                0..1: share of compared scripts that agree x overlap of the script numbers
 * @property {string} summary              "158 of 159 scripts agree; script 701 (copyProtect) differs"
 * @property {number} scriptsInGame
 * @property {number} scriptsInFolder
 * @property {number[]} onlyInGame         script numbers the folder lacks
 * @property {number[]} onlyInFolder       script numbers the game lacks
 * @property {number} compared
 * @property {number} agree
 * @property {number} structureOnly        of those that agree: compared by structure only (see ScriptComparison)
 * @property {ScriptVerdict[]} scripts     one per compared script, by number
 * @property {ScriptVerdict[]} mismatches  the ones that do not agree
 * @property {boolean} onlyPatchesDiffer   the folder has exactly the game's scripts and the only ones that differ
 *   are scripts the game takes from patch files: this is the game's release, with patches applied on top
 */

const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function summarize(v) {
  const what = v.sampled ? 'sampled scripts' : 'scripts';
  const parts = [`${v.agree} of ${v.compared} ${what} agree`];
  if (v.mismatches.length) {
    const one = v.mismatches.length === 1;
    const shown = v.mismatches.slice(0, 4).map((m) => `${m.number} (${m.name})`).join(', ');
    const more = v.mismatches.length > 4 ? ` and ${v.mismatches.length - 4} more` : '';
    const why = v.onlyPatchesDiffer ? ` (the game has ${one ? 'a patch file for it' : 'patch files for them'})` : '';
    parts.push(`${one ? 'script' : 'scripts'} ${shown}${more} ${one ? 'differs' : 'differ'}${why}`);
  }
  if (v.onlyInGame.length) parts.push(`${plural(v.onlyInGame.length, 'script')} of the game ${v.onlyInGame.length === 1 ? 'is' : 'are'} not in the folder`);
  if (v.onlyInFolder.length) parts.push(`the folder has ${plural(v.onlyInFolder.length, 'script')} the game lacks`);
  return parts.join('; ');
}

/**
 * Compares downloaded sources with the game's compiled scripts, script by script.
 * @param {import('../core/game.js').Game} game
 * @param {SourceSet} sources
 * @param {{lookups?: GameLookups, scripts?: Iterable<number>, sampled?: boolean}} [options]
 *   `scripts`: compare only these (default: every script the game and the set share);
 *   `sampled`: the result describes a sample (default: true when `scripts` is given)
 * @returns {Verification}
 */
export function verifySources(game, sources, options = {}) {
  const lookups = options.lookups ?? new GameLookups(game);
  const inGame = lookups.getScriptNumbers();
  const gameSet = new Set(inGame);
  const onlyInGame = inGame.filter((n) => !sources.scripts.has(n));
  const onlyInFolder = [...sources.scripts.keys()].filter((n) => !gameSet.has(n)).sort((a, b) => a - b);
  const subset = options.scripts ? new Set(options.scripts) : null;
  const sampled = options.sampled ?? !!subset;
  const patched = new Set();
  for (const type of [ResourceType.Script, ResourceType.Heap]) {
    for (const blob of game.list(type)) if (blob.isPatch) patched.add(blob.number);
  }
  const scripts = [];
  for (const number of inGame) {
    if (!sources.scripts.has(number) || (subset && !subset.has(number))) continue;
    const name = sources.scripts.get(number);
    const bytes = sources.files.get(`src/${name}.sc`);
    if (!bytes) {
      // Not downloaded (a partial set) is no verdict; not in the repository is one.
      if (sources.missing.includes(number)) scripts.push({ number, name, status: 'missing', depth: 'none', differences: [`${sources.folder} has no src/${name}.sc`] });
      continue;
    }
    const comparison = compareScript(lookups, number, bytesToString(bytes), { filename: `src/${name}.sc` });
    scripts.push({
      number, name, status: comparison.status, depth: comparison.depth, differences: comparison.differences, ...(patched.has(number) ? { patched: true } : {}),
    });
  }
  const compared = scripts.length;
  const agree = scripts.filter((s) => s.status === 'match').length;
  const union = gameSet.size + onlyInFolder.length;
  const overlap = union ? (gameSet.size - onlyInGame.length) / union : 0;
  const score = compared ? (agree / compared) * overlap : 0;
  let verdict = 'none';
  if (!sampled && compared > 0 && agree === compared && compared === inGame.length && !onlyInFolder.length) verdict = 'exact';
  else if (score >= 0.5) verdict = 'close';
  const verification = {
    folder: sources.folder,
    sampled,
    verdict,
    score: Math.round(score * 1000) / 1000,
    summary: '',
    scriptsInGame: inGame.length,
    scriptsInFolder: sources.scripts.size,
    onlyInGame,
    onlyInFolder,
    compared,
    agree,
    structureOnly: scripts.filter((s) => s.status === 'match' && s.depth !== 'code').length,
    scripts,
    mismatches: scripts.filter((s) => s.status !== 'match'),
    onlyPatchesDiffer: false,
  };
  verification.onlyPatchesDiffer = !sampled && verification.mismatches.length > 0 && compared === inGame.length && !onlyInFolder.length
    && verification.mismatches.every((m) => m.patched);
  verification.summary = summarize(verification);
  return verification;
}

/** The scripts worth comparing first: script 0 (it holds the version string) and the largest ones. */
function pickSample(game, numbers, size) {
  const blobs = new Map(game.list(ResourceType.Script).map((b) => [b.number, b.decompressedSize]));
  const rest = numbers.filter((n) => n !== 0).sort((a, b) => (blobs.get(b) ?? 0) - (blobs.get(a) ?? 0) || a - b);
  const sample = numbers.includes(0) ? [0] : [];
  return [...sample, ...rest.slice(0, Math.max(0, size - sample.length))];
}

/**
 * @typedef {Object} Candidate
 * @property {FolderInfo} folder
 * @property {number} nameScore           from rankFolders (0 for a folder the caller named)
 * @property {string[]} reasons           why the name ranked it
 * @property {'none'|'sample'|'full'} checked  how far it was verified against the compiled scripts
 * @property {'exact'|'close'|'none'|'unknown'} verdict  'unknown' until checked
 * @property {number} score               0..1 (see Verification)
 * @property {string} summary             the evidence in a sentence
 * @property {Verification|null} verification
 * @property {SourceSet|null} sources     the downloaded sources when fully checked: ready for installSources()
 * @property {string|null} error          why it could not be checked (e.g. the folder vanished)
 */

/**
 * Verifies one folder against the game.
 * @param {import('../core/game.js').Game} game
 * @param {Function} fetchFn
 * @param {string|FolderInfo} folder
 * @param {Object} [options]
 * @param {boolean} [options.full=true]    download and compare every script; false: a sample of `sampleSize`
 * @param {number} [options.sampleSize=8]
 * @param {string} [options.ref]
 * @param {AbortSignal} [options.signal]
 * @param {GameLookups} [options.lookups]
 * @param {boolean} [options.objectFiles]  with `full`: also download the .sco files
 * @param {Map<string, Uint8Array>} [options.cache]
 * @param {Function} [options.onProgress]  as fetchSources
 * @returns {Promise<Candidate>}
 * @throws {SourceFetchError}
 */
export async function checkFolder(game, fetchFn, folder, options = {}) {
  const info = typeof folder === 'string' ? (parseFolderName(folder) ?? { name: folder, game: folder, title: null, platform: '', language: null, version: null, edition: [], tags: [] }) : folder;
  const lookups = options.lookups ?? new GameLookups(game);
  const full = options.full ?? true;
  const cache = options.cache ?? new Map();
  const index = await fetchSourceIndex(fetchFn, info.name, { ref: options.ref, signal: options.signal, cache });
  const common = lookups.getScriptNumbers().filter((n) => index.scripts.has(n));
  const scripts = full ? undefined : pickSample(game, common, options.sampleSize ?? 8);
  const sources = await fetchSources(fetchFn, info.name, {
    index, scripts, signal: options.signal, cache, onProgress: options.onProgress, concurrency: options.concurrency, objectFiles: full && options.objectFiles,
  });
  const verification = verifySources(game, sources, { lookups, scripts, sampled: !full });
  return {
    folder: info,
    nameScore: options.nameScore ?? 0,
    reasons: options.reasons ?? [],
    checked: full ? 'full' : 'sample',
    verdict: verification.verdict,
    score: verification.score,
    summary: verification.summary,
    verification,
    sources: full ? sources : null,
    error: null,
  };
}

const VERDICT_ORDER = { exact: 0, close: 1, unknown: 2, none: 3 };
const CHECK_ORDER = { full: 0, sample: 1, none: 2 };

/**
 * Finds the repository folder for an open game: lists the folders (one API request, unless `folders` is
 * given), ranks them by name, then verifies the likeliest against the compiled scripts: a quick sample
 * first, then every script of those that pass, until one is exact.
 * @param {import('../core/game.js').Game} game
 * @param {Function} fetchFn
 * @param {Object} [options]
 * @param {FolderInfo[]} [options.folders]   a cached folder list (skips the API request)
 * @param {string} [options.ref]             revision to read (default: the listed commit, else the main branch)
 * @param {string} [options.hint]            see describeGame
 * @param {number} [options.maxCandidates=6] how many folders to sample
 * @param {number} [options.maxFull=3]       how many to compare completely
 * @param {number} [options.sampleSize=8]
 * @param {AbortSignal} [options.signal]
 * @param {GameLookups} [options.lookups]
 * @param {Map<string, Uint8Array>} [options.cache] url -> bytes, to share downloads with later calls
 * @param {(event: {stage: 'list'|'sample'|'full', folder?: string, done?: number, total?: number}) => void} [options.onProgress]
 * @returns {Promise<{signals: GameSignals, ref: string, folders: FolderInfo[], candidates: Candidate[], best: Candidate|null}>}
 *   `candidates`: every folder of this game, best first (those beyond maxCandidates are unchecked);
 *   `best`: the first one whose verdict is exact or close, or null
 * @throws {SourceFetchError}
 */
export async function findReadableSources(game, fetchFn, options = {}) {
  const { signal, onProgress } = options;
  const lookups = options.lookups ?? new GameLookups(game);
  let folders = options.folders;
  let ref = options.ref;
  if (!folders) {
    onProgress?.({ stage: 'list' });
    const listing = await listSourceFolders(fetchFn, { signal });
    folders = listing.folders;
    ref ??= listing.commit;
  }
  ref ??= SOURCE_REPOSITORY.branch;
  const signals = describeGame(game, { lookups, hint: options.hint });
  const cache = options.cache ?? new Map();
  const candidates = rankFolders(folders, signals).map((r) => ({
    folder: r.folder, nameScore: r.score, reasons: r.reasons, checked: 'none', verdict: 'unknown', score: 0, summary: 'not checked', verification: null, sources: null, error: null,
  }));
  const check = async (candidate, full) => {
    onProgress?.({ stage: full ? 'full' : 'sample', folder: candidate.folder.name });
    try {
      const result = await checkFolder(game, fetchFn, candidate.folder, {
        full, ref, signal, lookups, cache, sampleSize: options.sampleSize, nameScore: candidate.nameScore, reasons: candidate.reasons,
        onProgress: (p) => onProgress?.({ stage: full ? 'full' : 'sample', folder: candidate.folder.name, done: p.done, total: p.total }),
      });
      Object.assign(candidate, result);
    } catch (e) {
      // A folder that is gone or broken is one bad candidate; anything else (offline, cancelled) ends the search.
      if (e.code !== 'not-found' && e.code !== 'bad-folder') throw e;
      Object.assign(candidate, { checked: 'sample', verdict: 'none', score: 0, summary: e.message, error: e.message });
    }
  };
  let fullChecks = options.maxFull ?? 3;
  // No other folder can do better than exact, or than "only the game's own patch files differ".
  const settles = (candidate) => candidate.verdict === 'exact' || candidate.verification?.onlyPatchesDiffer;
  let settled = null;
  for (const candidate of candidates.slice(0, options.maxCandidates ?? 6)) {
    await check(candidate, false);
    // Every sampled script agrees: worth downloading the rest right away.
    if (candidate.verification && candidate.verification.agree === candidate.verification.compared && candidate.verdict === 'close' && fullChecks > 0) {
      fullChecks--;
      await check(candidate, true);
      if (settles(candidate)) { settled = candidate; break; }
    }
  }
  if (!settled) {
    const plausible = candidates.filter((c) => c.checked === 'sample' && c.verdict === 'close').sort((a, b) => b.score - a.score || b.nameScore - a.nameScore);
    for (const candidate of plausible) {
      if (fullChecks-- <= 0) break;
      await check(candidate, true);
      if (settles(candidate)) break;
    }
  }
  candidates.sort((a, b) => VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict]
    || (a.verdict === 'unknown' ? 0 : CHECK_ORDER[a.checked] - CHECK_ORDER[b.checked])
    || b.score - a.score || b.nameScore - a.nameScore);
  const best = candidates.find((c) => c.verdict === 'exact' || c.verdict === 'close') ?? null;
  return { signals, ref, folders, candidates, best };
}

/** A candidate without its downloaded files, for JSON output and logs. */
export function candidateSummary(candidate) {
  const v = candidate.verification;
  return {
    folder: candidate.folder.name,
    title: candidate.folder.title,
    platform: candidate.folder.platform,
    language: candidate.folder.language,
    version: candidate.folder.version,
    nameScore: candidate.nameScore,
    reasons: candidate.reasons,
    checked: candidate.checked,
    verdict: candidate.verdict,
    score: candidate.score,
    summary: candidate.summary,
    ...(v ? {
      scriptsInGame: v.scriptsInGame, scriptsInFolder: v.scriptsInFolder, compared: v.compared, agree: v.agree, structureOnly: v.structureOnly,
      onlyInGame: v.onlyInGame, onlyInFolder: v.onlyInFolder, onlyPatchesDiffer: v.onlyPatchesDiffer, mismatches: v.mismatches,
    } : {}),
    ...(candidate.error ? { error: candidate.error } : {}),
  };
}

// ---- installing ----------------------------------------------------------------------------------------

function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const scriptKey = (number) => `n${String(number).padStart(3, '0')}`;

/** Whether some script of the game has no source file (so readable sources would add something). */
export function hasScriptsWithoutSource(game) {
  return game.list(ResourceType.Script).some((s) => !findScriptSource(game, s.number));
}

/**
 * @typedef {Object} Provenance   the contents of PROVENANCE_PATH
 * @property {number} format      1
 * @property {string} repository  SOURCE_REPOSITORY.url
 * @property {string} folder      e.g. "kq4-dos-1.006.004"
 * @property {string} ref         the commit (or branch) the files came from
 * @property {string} installed   ISO date
 * @property {'exact'|'close'|'none'} verdict
 * @property {number} score
 * @property {string} summary
 * @property {{number: number, name: string, status: 'verified'|'different'|'kept'|'missing', file: string|null,
 *   differences?: string[]}[]} scripts  per script of the game the folder knows: 'verified' = installed and it
 *   agrees with the compiled script; 'different' = it does not (file: null unless installed anyway);
 *   'kept' = the game already had a source for it; 'missing' = the repository has no source for it
 * @property {{path: string, size: number, hash: string}[]} files  what was written (hash: FNV-1a of the contents)
 * @property {{created: boolean, language: {previous: string|null}|null,
 *   names: {key: string, value: string, previous: string|null}[]}} ini  what was changed in game.ini
 */

/**
 * The record of the readable sources installed in a game, or null when there are none.
 * @param {import('../core/game.js').Game} game
 * @returns {Provenance|null}
 */
export function getReadableSources(game) {
  const text = game.readTextFile(PROVENANCE_PATH);
  if (!text) return null;
  try {
    const record = JSON.parse(text);
    return record && typeof record === 'object' && Array.isArray(record.scripts) && Array.isArray(record.files) ? record : null;
  } catch {
    return null;
  }
}

/**
 * What the provenance record says about one script.
 * @param {import('../core/game.js').Game} game
 * @param {number|string} script a script number, or the path of a source file
 * @returns {{folder: string, verdict: string, number: number, name: string, status: string, file: string|null,
 *   differences: string[]}|null} null when no readable sources are installed or they do not cover the script
 */
export function readableSourceStatus(game, script) {
  const record = getReadableSources(game);
  if (!record) return null;
  const entry = typeof script === 'number'
    ? record.scripts.find((s) => s.number === script)
    : record.scripts.find((s) => s.file && s.file.toLowerCase() === String(script).toLowerCase());
  if (!entry) return null;
  return {
    folder: record.folder, verdict: record.verdict, number: entry.number, name: entry.name, status: entry.status, file: entry.file ?? null,
    differences: entry.differences ?? [],
  };
}

/**
 * Puts downloaded sources into the game's folder the way the project keeps sources: src/<Name>.sc, the name
 * in game.ini ([Script] nNNN=Name) and [Game] Language=sci, so the script editor opens them. Script resources
 * are not touched and nothing is compiled. By default only sources that agree with the compiled script are
 * written; a script that differs keeps showing the disassembly / our decompilation. Scripts that already
 * have a source are left alone. Sources installed earlier by this function are removed first. Everything is
 * recorded in PROVENANCE_PATH so removeSources() can undo it.
 *
 * @param {import('../core/game.js').Game} game
 * @param {SourceSet} sources   a complete set from fetchSources() (or a Candidate's `sources`)
 * @param {Object} [options]
 * @param {Verification} [options.verification]  from verifySources() (computed when omitted)
 * @param {boolean} [options.includeMismatched=false]  also write sources that differ from the compiled script
 * @param {boolean} [options.overwrite=false]   replace source files the game already has
 * @param {GameLookups} [options.lookups]
 * @param {Date} [options.now]
 * @returns {{provenance: Provenance, written: string[], installed: number, different: number, kept: number,
 *   missing: number}} counts are scripts: installed (their source was written), different (not written unless
 *   includeMismatched), kept (already had a source), missing (no source in the repository)
 * @throws {Error} when the set matches none of the game's scripts
 */
export function installSources(game, sources, options = {}) {
  const lookups = options.lookups ?? new GameLookups(game);
  const verification = options.verification ?? verifySources(game, sources, { lookups });
  if (verification.sampled) throw new Error('Only a sample of the scripts was verified; verify the whole folder before installing.');
  if (!verification.compared) throw new Error(`${sources.folder} has no script in common with this game; nothing was installed.`);
  if (verification.verdict === 'none' && !options.includeMismatched) {
    throw new Error(`${sources.folder} does not match this game (${verification.summary}); nothing was installed.`);
  }
  if (getReadableSources(game)) removeSources(game);

  const verdicts = new Map(verification.scripts.map((s) => [s.number, s]));
  const iniExisted = game.hasFile('game.ini');
  const hadOtherSources = game.listFiles('src/', '.sc').length > 0;
  const scripts = [];
  const files = [];
  const names = [];
  const written = [];
  const write = (path, bytes) => {
    const key = game.writeFile(path, bytes, { silent: true });
    files.push({ path: key, size: bytes.length, hash: fnv1a(bytes) });
    written.push(key);
  };
  for (const number of lookups.getScriptNumbers()) {
    const name = sources.scripts.get(number);
    const verdict = verdicts.get(number);
    if (!name || !verdict) continue;
    const entry = { number, name, status: 'verified', file: null };
    const existing = findScriptSource(game, number);
    const path = `src/${name}.sc`;
    if (verdict.status === 'missing') entry.status = 'missing';
    else if ((existing || game.hasFile(path)) && !options.overwrite) entry.status = 'kept';
    else if (verdict.status !== 'match') entry.status = 'different';
    if (verdict.differences.length && entry.status !== 'kept') entry.differences = verdict.differences;
    const install = entry.status === 'verified' || (entry.status === 'different' && options.includeMismatched);
    if (install) {
      write(path, sources.files.get(path));
      entry.file = game.findFile(path);
      const sco = sources.files.get(`src/${name}.sco`);
      // An object file describes the script it was made from: only next to a source that agrees.
      if (sco && entry.status === 'verified') write(`src/${name}.sco`, sco);
    }
    // The name is worth having even without the source (the explorer shows it), unless the script has one.
    if (entry.status !== 'kept') {
      const key = scriptKey(number);
      const previous = game.ini.get('Script', key) ?? game.ini.get('Script', `n${number}`) ?? null;
      if (previous !== name) {
        if (previous !== null) game.ini.delete('Script', `n${number}`);
        game.ini.set('Script', key, name);
        names.push({ key, value: name, previous });
      }
    }
    scripts.push(entry);
  }
  let language = null;
  const currentLanguage = game.ini.get('Game', 'Language') ?? null;
  if (written.length && currentLanguage !== 'sci' && (currentLanguage === null || !hadOtherSources)) {
    game.ini.set('Game', 'Language', 'sci');
    language = { previous: currentLanguage };
  }
  const provenance = {
    format: 1,
    repository: SOURCE_REPOSITORY.url,
    folder: sources.folder,
    ref: sources.ref,
    installed: (options.now ?? new Date()).toISOString(),
    verdict: verification.verdict,
    score: verification.score,
    summary: verification.summary,
    scripts,
    files,
    ini: { created: !iniExisted, language, names },
  };
  written.push(game.writeTextFile(game.findFile('game.ini') ?? 'game.ini', game.ini.toString(), { silent: true }));
  // The last write is the one that tells listeners the folder changed.
  written.push(game.writeTextFile(PROVENANCE_PATH, `${JSON.stringify(provenance, null, 1)}\n`));
  const countOf = (status) => scripts.filter((s) => s.status === status).length;
  return {
    provenance,
    written,
    installed: scripts.filter((s) => s.file).length,
    different: countOf('different'),
    kept: countOf('kept'),
    missing: countOf('missing'),
  };
}

/**
 * Removes the readable sources installSources() wrote and restores game.ini. A file that was edited since is
 * kept (unless `force`), and so is the name of a script whose name was changed since.
 * @param {import('../core/game.js').Game} game
 * @param {{force?: boolean}} [options]
 * @returns {{folder: string|null, removed: string[], kept: string[], names: number}} `kept`: edited files left
 *   in place; `names`: script names taken out of (or restored in) game.ini. folder: null = nothing was installed
 */
export function removeSources(game, options = {}) {
  const record = getReadableSources(game);
  if (!record) {
    // A record that cannot be read is still ours to delete.
    const stray = game.deleteFile(PROVENANCE_PATH);
    return { folder: null, removed: stray ? [PROVENANCE_PATH] : [], kept: [], names: 0 };
  }
  const removed = [];
  const kept = [];
  for (const file of record.files) {
    const bytes = game.readFile(file.path);
    if (!bytes) continue;
    if (!options.force && (bytes.length !== file.size || fnv1a(bytes) !== file.hash)) {
      kept.push(file.path);
      continue;
    }
    game.deleteFile(file.path, { silent: true });
    removed.push(file.path);
  }
  const keptLower = new Set(kept.map((p) => p.toLowerCase()));
  let names = 0;
  for (const entry of record.ini?.names ?? []) {
    if (game.ini.get('Script', entry.key) !== entry.value) continue;
    // An edited source that stays needs its name to be found.
    if (keptLower.has(`src/${entry.value}.sc`.toLowerCase())) continue;
    if (entry.previous === null || entry.previous === undefined) game.ini.delete('Script', entry.key);
    else game.ini.set('Script', entry.key, entry.previous);
    names++;
  }
  if (record.ini?.language && game.ini.get('Game', 'Language') === 'sci' && !kept.length) {
    if (record.ini.language.previous === null) game.ini.delete('Game', 'Language');
    else game.ini.set('Game', 'Language', record.ini.language.previous);
  }
  const iniPath = game.findFile('game.ini') ?? 'game.ini';
  const iniIsEmpty = !game.ini.sections.some((s) => s.lines.some((l) => l.key !== undefined));
  if (record.ini?.created && iniIsEmpty) game.deleteFile(iniPath, { silent: true });
  else game.writeTextFile(iniPath, game.ini.toString(), { silent: true });
  game.deleteFile(PROVENANCE_PATH);
  removed.push(PROVENANCE_PATH);
  return { folder: record.folder, removed, kept, names };
}
