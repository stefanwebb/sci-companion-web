// Shared by test/readable-sources.test.js and test/cli-sources.test.js: a tiny stand-in for the
// sluicebox/sci-scripts repository built from the SCI0 template game's own sources, a "real game" (the template
// without its sources) and a fake fetch that serves the repository.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Game } from '../src/lib/core/game.js';
import { bytesToString, stringToBytes } from '../src/lib/core/stream.js';
import { convertNewGameSyntax } from '../src/lib/project/new-game.js';
import { SOURCE_REPOSITORY } from '../src/lib/script/readable-sources.js';
import { loadTemplateFiles, loadTemplateGame } from './helpers.js';

export const COMMIT = '0123456789abcdef0123456789abcdef01234567';

/** The folders of the fixture repository. */
export const EXACT = 'template-dos-1.000'; // the game's own sources: every script agrees
export const CLOSE = 'template-dos-0.900'; // another "release": script 1 (rm001) says something else
export const OTHER = 'template-amiga-1.000'; // not this game: half the scripts, none like the game's
export const UNRELATED = 'kq4-dos-1.006.004'; // another game altogether

/** rm001.sc of the "other release": one string differs, nothing else. */
export function changeRoomText(text) {
  if (!text.includes('{You are in an empty room}')) throw new Error('fixture: rm001.sc has changed');
  return text.replace('{You are in an empty room}', '{You are in a bare room}');
}

let cached = null;

/**
 * Builds the fixture repository (once): Map of "folder/path" -> bytes, plus the sources of the exact folder.
 * The template's sources are converted to Sierra syntax first, the syntax the real repository uses.
 * @returns {Promise<{files: Map<string, Uint8Array>, scripts: Map<number, string>, sources: Map<number, string>}>}
 */
export async function buildRepository() {
  if (cached) return cached;
  const donor = loadTemplateGame('sci0');
  await convertNewGameSyntax(donor);
  const scripts = new Map();
  for (const [key, value] of donor.ini.entries('Script')) if (/^n\d+$/i.test(key)) scripts.set(parseInt(key.slice(1), 10), value);
  const ini = (numbers) => stringToBytes(`[Game]\r\nLanguage=sci\r\n[Script]\r\n${numbers.map((n) => `n${String(n).padStart(3, '0')}=${scripts.get(n)}`).join('\r\n')}\r\n`);
  const numbers = [...scripts.keys()].sort((a, b) => a - b);
  const files = new Map();
  const sources = new Map();
  files.set(`${EXACT}/game.ini`, ini(numbers));
  files.set(`${CLOSE}/game.ini`, ini(numbers));
  for (const number of numbers) {
    const name = scripts.get(number);
    const text = donor.readTextFile(`src/${name}.sc`);
    sources.set(number, text);
    files.set(`${EXACT}/src/${name}.sc`, stringToBytes(text));
    files.set(`${EXACT}/src/${name}.sco`, donor.readFile(`src/${name}.sco`));
    files.set(`${CLOSE}/src/${name}.sc`, stringToBytes(number === 1 ? changeRoomText(text) : text));
  }
  const half = numbers.filter((_, i) => i % 2 === 0);
  files.set(`${OTHER}/game.ini`, ini(half));
  for (const number of half) {
    files.set(`${OTHER}/src/${scripts.get(number)}.sc`, stringToBytes(`;;; Sierra Script 1.0 - (do not remove this comment)\n(script# ${number})\n(include sci.sh)\n\n(procedure (nothingLikeIt)\n\t(return 1)\n)\n`));
  }
  files.set(`${UNRELATED}/game.ini`, stringToBytes('[Game]\r\nLanguage=sci\r\n[Script]\r\nn000=Main\r\n'));
  files.set(`${UNRELATED}/src/Main.sc`, stringToBytes(';;; Sierra Script 1.0 - (do not remove this comment)\n(script# 0)\n'));
  files.set('README.md', stringToBytes('# fixture\n'));
  cached = { files, scripts, sources };
  return cached;
}

/** The template game as a real game would come: compiled scripts only (no src/, no game.ini). */
export function realGameFiles() {
  const files = loadTemplateFiles('sci0');
  for (const path of [...files.keys()]) {
    if (path.startsWith('src/') || path.toLowerCase() === 'game.ini') files.delete(path);
  }
  return files;
}

export function realGame() {
  return new Game(realGameFiles());
}

function response(bytes) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    json: async () => JSON.parse(bytesToString(bytes)),
  };
}

/**
 * A fetch() that serves the fixture repository at the URLs of the real one and records what was asked.
 * @param {Map<string, Uint8Array>} files from buildRepository()
 * @param {{offline?: boolean, rateLimited?: boolean, delay?: number, failAfter?: number}} [behaviour]
 *   offline: every request throws like a browser without network; rateLimited: the API answers 403;
 *   delay: milliseconds per request; failAfter: go offline after that many requests
 */
export function fakeFetch(files, behaviour = {}) {
  const log = { requests: [], api: 0, raw: 0, active: 0, maxActive: 0 };
  const fetchFn = async (url, init = {}) => {
    log.requests.push(url);
    if (behaviour.offline || (behaviour.failAfter !== undefined && log.requests.length > behaviour.failAfter)) throw new TypeError('Failed to fetch');
    log.active++;
    log.maxActive = Math.max(log.maxActive, log.active);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, behaviour.delay ?? 0);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
        });
      });
    } finally {
      log.active--;
    }
    if (url === `${SOURCE_REPOSITORY.api}/git/trees/${SOURCE_REPOSITORY.branch}`) {
      log.api++;
      if (behaviour.rateLimited) {
        return { ok: false, status: 403, headers: { get: (name) => ({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' })[name] ?? null } };
      }
      const names = new Set([...files.keys()].map((p) => p.split('/')[0]));
      const tree = [...names].sort().map((name) => ({ path: name, type: name.includes('-') ? 'tree' : 'blob', sha: `sha-${name}` }));
      return response(stringToBytes(JSON.stringify({ sha: COMMIT, tree })));
    }
    const prefix = `${SOURCE_REPOSITORY.raw}/`;
    if (url.startsWith(prefix)) {
      log.raw++;
      const [ref, ...rest] = url.slice(prefix.length).split('/').map(decodeURIComponent);
      const bytes = ref === COMMIT || ref === SOURCE_REPOSITORY.branch ? files.get(rest.join('/')) : undefined;
      return bytes ? response(bytes) : { ok: false, status: 404, headers: { get: () => null } };
    }
    return { ok: false, status: 404, headers: { get: () => null } };
  };
  fetchFn.log = log;
  return fetchFn;
}

/** Writes the fixture repository to a folder (for the CLI's --from). */
export function writeRepository(files, dir) {
  for (const [path, bytes] of files) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, bytes);
  }
  return dir;
}
