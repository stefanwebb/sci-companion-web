// Readable script sources for real Sierra games: find the folder of github.com/sluicebox/sci-scripts that
// matches the game, install its sources next to the game, remove them again.
// See cli/registry.js for defineCommand() and src/lib/script/readable-sources.js for the logic.

import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { defineCommand } from '../registry.js';
import { CliError, UsageError } from '../errors.js';
import { scriptLookups, resetScriptLookups } from '../../src/lib/convert/scripts.js';
import {
  SOURCE_REPOSITORY, PROVENANCE_PATH, SourceFetchError, parseFolderName, listSourceFolders, findReadableSources, checkFolder,
  candidateSummary, installSources, removeSources, getReadableSources,
} from '../../src/lib/script/readable-sources.js';

const SCRIPTS = 'Scripts';

const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

const FROM = { type: 'string', placeholder: 'dir', description: `Read the repository from a local copy (a clone of ${SOURCE_REPOSITORY.id}, or a folder holding game folders) instead of github.com` };

/** A fetch() that serves the repository's two kinds of URL from a folder on disk. */
function localRepository(dir) {
  const root = resolve(dir);
  const response = (bytes) => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    json: async () => JSON.parse(Buffer.from(bytes).toString('utf8')),
  });
  return async (url) => {
    if (url.startsWith(SOURCE_REPOSITORY.api)) {
      const names = await readdir(root).catch(() => {
        throw new CliError(`--from: ${root} is not a folder`, { code: 'not-found' });
      });
      const tree = [];
      for (const name of names) {
        // stat, not the directory entry: a game folder may be a symbolic link.
        const isFolder = await stat(join(root, name)).then((s) => s.isDirectory(), () => false);
        if (isFolder) tree.push({ path: name, type: 'tree', sha: null });
      }
      return response(Buffer.from(JSON.stringify({ sha: 'local', tree })));
    }
    const rest = url.startsWith(`${SOURCE_REPOSITORY.raw}/`) ? url.slice(SOURCE_REPOSITORY.raw.length + 1).split('/').slice(1) : null;
    if (!rest) return { ok: false, status: 404 };
    const path = join(root, ...rest.map(decodeURIComponent));
    // Stay inside the folder whatever the names say.
    if (!resolve(path).startsWith(root)) return { ok: false, status: 404 };
    try {
      if (!(await stat(path)).isFile()) return { ok: false, status: 404 };
      return response(await readFile(path));
    } catch {
      return { ok: false, status: 404 };
    }
  };
}

/** The fetch function of a command: Node's own, or a local copy of the repository with --from. */
function fetcherFor(opts) {
  if (opts.from) return localRepository(opts.from);
  if (typeof globalThis.fetch !== 'function') throw new CliError('This Node.js has no fetch(); use Node 18 or later, or --from with a local copy of the repository.', { code: 'no-fetch' });
  return (url, init) => globalThis.fetch(url, init);
}

/** Download problems are expected failures: report them without a stack trace. */
async function online(work) {
  try {
    return await work();
  } catch (e) {
    if (e instanceof SourceFetchError) throw new CliError(e.message, { code: e.code });
    throw e;
  }
}

function progressLogger(log) {
  let last = '';
  return (event) => {
    if (event.stage === 'list') log(`Listing the folders of ${SOURCE_REPOSITORY.id}…`);
    else if (event.folder && event.done === undefined) {
      const line = event.stage === 'full' ? `Comparing every script with ${event.folder}…` : `Sampling ${event.folder}…`;
      if (line !== last) log(line);
      last = line;
    }
  };
}

function candidateLine(c) {
  const verdict = c.checked === 'none' ? 'not checked' : `${c.verdict}${c.checked === 'sample' ? ' (sampled)' : ''}`;
  return `  ${c.folder.padEnd(30)} ${verdict.padEnd(16)} ${c.checked === 'none' ? '' : c.summary}`;
}

function describeSignals(signals) {
  const versions = signals.versions.map((v) => `${v.value} (${v.source})`).join(', ');
  return `Game object "${signals.gameId ?? '?'}", ${plural(signals.scriptNumbers.length, 'script')}${versions ? `, version ${versions}` : ''}${signals.scriptPatches ? `, ${plural(signals.scriptPatches, 'script patch file')}` : ''}.`;
}

// ---- sources find ----------------------------------------------------------------------------------

defineCommand({
  name: 'sources find',
  group: SCRIPTS,
  summary: 'Find the folder of sluicebox/sci-scripts whose readable sources match this game',
  usage: 'sources find [--names] [--max N] [--full N] [--from DIR]',
  description: `For a real Sierra game (no src/ folder): looks up annotated, decompiled sources in ${SOURCE_REPOSITORY.url}.
Folders are ranked by what the game says about itself (the game object in script 0, the VERSION file, version strings),
then VERIFIED against the compiled scripts: a sample of scripts first, then every script of the folders that pass.
Verdicts: exact (the folder has exactly the game's scripts and all agree), close (most agree: another release, or a
patched game; the scripts that differ are listed), none. Downloads from api.github.com (one request) and
raw.githubusercontent.com; nothing is written. Exit code 1 when no folder matches.`,
  options: {
    names: { type: 'boolean', description: 'Rank by name only: no downloads beyond the folder list, no verdicts' },
    max: { type: 'number', description: 'How many folders to sample', default: 6 },
    full: { type: 'number', description: 'How many folders to compare completely', default: 3 },
    from: FROM,
  },
  game: 'read',
  examples: ['sources find -g ~/games/kq4', 'sources find --json', 'sources find --names'],
  async run({ game, opts, log }) {
    const fetchFn = fetcherFor(opts);
    const lookups = scriptLookups(game);
    // --names: rank only (no folder is sampled).
    const result = await online(() => findReadableSources(game, fetchFn, {
      lookups, maxCandidates: opts.names ? 0 : opts.max, maxFull: opts.full, onProgress: progressLogger(log),
    }));
    const candidates = result.candidates.map(candidateSummary);
    const best = result.best ? result.best.folder.name : null;
    const lines = [describeSignals(result.signals)];
    if (!candidates.length) lines.push(`No folder of ${SOURCE_REPOSITORY.id} is named like this game. "sources folders" lists them; "sources install FOLDER" verifies one you pick.`);
    else lines.push(...candidates.map(candidateLine));
    if (best) lines.push(`Best match: ${best} (${result.best.verdict}). Install it with: sources install ${best}`);
    else if (opts.names && candidates.length) lines.push('Ranked by name only. Without --names the candidates are verified against the compiled scripts.');
    else if (candidates.length) lines.push('None of them matches the compiled scripts of this game.');
    return {
      ok: opts.names ? candidates.length > 0 : best !== null,
      data: { repository: SOURCE_REPOSITORY.url, ref: result.ref, game: result.signals, best, candidates },
      text: lines.join('\n'),
    };
  },
});

// ---- sources folders -------------------------------------------------------------------------------

defineCommand({
  name: 'sources folders',
  group: SCRIPTS,
  summary: 'List the game folders of sluicebox/sci-scripts',
  usage: 'sources folders [QUERY...] [--from DIR]',
  description: 'One request to api.github.com (anonymous clients get 60 an hour). QUERY words filter by folder name or game title.',
  args: [{ name: 'QUERY', description: 'Words that must all occur in the folder name or the game title', variadic: true }],
  options: { from: FROM },
  game: 'none',
  examples: ['sources folders', 'sources folders kq4', 'sources folders quest glory dos --json'],
  async run({ args, opts }) {
    const listing = await online(() => listSourceFolders(fetcherFor(opts)));
    const words = args.map((a) => a.toLowerCase());
    const folders = listing.folders.filter((f) => words.every((w) => f.name.includes(w) || (f.title ?? '').toLowerCase().includes(w)));
    const text = folders.length
      ? folders.map((f) => `${f.name.padEnd(34)} ${f.title ?? ''}`).join('\n')
      : `No folder matches "${args.join(' ')}".`;
    return { ok: folders.length > 0, data: { repository: SOURCE_REPOSITORY.url, commit: listing.commit, folders }, text };
  },
});

// ---- sources install -------------------------------------------------------------------------------

defineCommand({
  name: 'sources install',
  group: SCRIPTS,
  summary: 'Download readable sources for a real game and put them in src/',
  usage: 'sources install [FOLDER] [--all] [--sco] [--overwrite] [--from DIR]',
  description: `Downloads a folder of ${SOURCE_REPOSITORY.url} (FOLDER, e.g. kq4-dos-1.006.004; without it the best match
of "sources find"), compares every source with the game's compiled script, and writes the ones that agree to
src/<Name>.sc with their names in game.ini, the way the project keeps sources. Script resources are not touched and
nothing is compiled. A script whose source differs is left without one (its name is still set) unless --all.
Scripts that already have a source are left alone unless --overwrite. What was done is recorded in
${PROVENANCE_PATH}, which "sources remove" undoes. Fails, changing nothing, when the folder does not match
the game or a download fails. --sco also downloads the .sco object files (only needed to recompile).`,
  args: [{ name: 'FOLDER', description: 'Folder of the repository (default: auto-detect)' }],
  options: {
    all: { type: 'boolean', description: 'Also install sources that differ from the game\'s compiled script (they are marked in the record)' },
    sco: { type: 'boolean', description: 'Also download the .sco object files of the scripts that agree' },
    overwrite: { type: 'boolean', description: 'Replace source files the game already has' },
    from: FROM,
  },
  game: 'write',
  examples: ['sources install -g ~/games/kq4', 'sources install kq4-dos-1.006.004', 'sources install --dry-run --json'],
  async run({ game, args, opts, log }) {
    if (args.length > 1) throw new UsageError('Give one folder, e.g. "sources install kq4-dos-1.006.004"');
    const fetchFn = fetcherFor(opts);
    const lookups = scriptLookups(game);
    let candidate;
    if (args.length) {
      if (!parseFolderName(args[0])) log(`warning: "${args[0]}" is not named like a folder of ${SOURCE_REPOSITORY.id} (kq4-dos-1.006.004)`);
      log(`Downloading ${args[0]}…`);
      candidate = await online(() => checkFolder(game, fetchFn, args[0], { lookups, objectFiles: !!opts.sco }));
    } else {
      const cache = new Map();
      const found = await online(() => findReadableSources(game, fetchFn, { lookups, cache, onProgress: progressLogger(log) }));
      candidate = found.best;
      if (!candidate) {
        const tried = found.candidates.filter((c) => c.checked !== 'none').map((c) => c.folder.name);
        throw new CliError(tried.length
          ? `No folder of ${SOURCE_REPOSITORY.id} matches this game's scripts (tried ${tried.join(', ')}). Name one to see how it differs: sources install FOLDER --dry-run`
          : `No folder of ${SOURCE_REPOSITORY.id} is named like this game (game object "${found.signals.gameId ?? '?'}"). Pick one from "sources folders" and name it.`, { code: 'no-match' });
      }
      // The search stops at a sample for folders it did not need; the chosen one must be complete.
      if (candidate.checked !== 'full' || opts.sco) {
        candidate = await online(() => checkFolder(game, fetchFn, candidate.folder, { lookups, cache, ref: found.ref, objectFiles: !!opts.sco }));
      }
    }
    const verification = candidate.verification;
    let result;
    try {
      result = installSources(game, candidate.sources, { verification, lookups, includeMismatched: !!opts.all, overwrite: !!opts.overwrite });
    } catch (e) {
      throw new CliError(e.message, { code: 'no-match', details: { folder: candidate.folder.name, verdict: candidate.verdict, summary: candidate.summary } });
    }
    resetScriptLookups(game);
    const lines = [
      `${candidate.folder.name}: ${candidate.verdict} (${candidate.summary}).`,
      `Installed ${plural(result.installed, 'source')} in src/${result.different && !opts.all ? `; ${plural(result.different, 'script')} that ${result.different === 1 ? 'differs' : 'differ'} got none (--all installs ${result.different === 1 ? 'it' : 'them'} anyway)` : ''}${result.kept ? `; ${plural(result.kept, 'script')} kept the source ${result.kept === 1 ? 'it' : 'they'} had` : ''}${result.missing ? `; the repository has no source for ${plural(result.missing, 'script')}` : ''}.`,
      ...verification.mismatches.slice(0, 20).map((m) => `  script ${m.number} (${m.name}): ${m.differences[0] ?? m.status}`),
    ];
    return {
      data: {
        folder: candidate.folder.name,
        ref: candidate.sources.ref,
        verdict: candidate.verdict,
        score: candidate.score,
        summary: candidate.summary,
        installed: result.installed,
        different: result.different,
        kept: result.kept,
        missing: result.missing,
        mismatches: verification.mismatches,
        written: result.written,
      },
      text: lines.join('\n'),
    };
  },
});

// ---- sources status / remove -----------------------------------------------------------------------

defineCommand({
  name: 'sources status',
  group: SCRIPTS,
  summary: 'Show which readable sources are installed in the game, and how well they matched',
  usage: 'sources status',
  description: `Reads ${PROVENANCE_PATH}, the record "sources install" keeps: the folder, the revision, the verdict,
and per script whether its source was verified, differs, or was left alone.`,
  game: 'read',
  examples: ['sources status', 'sources status --json'],
  async run({ game }) {
    const record = getReadableSources(game);
    if (!record) return { data: { installed: false }, text: 'No readable sources are installed. "sources find" looks for them.' };
    const count = (status) => record.scripts.filter((s) => s.status === status).length;
    const different = record.scripts.filter((s) => s.status === 'different');
    const lines = [
      `${record.folder} from ${record.repository} (${record.ref.slice(0, 12)}), installed ${record.installed.slice(0, 10)}.`,
      `Verdict: ${record.verdict} (${record.summary}).`,
      `${plural(record.scripts.filter((s) => s.file).length, 'source')} installed; ${count('verified')} verified, ${different.length} different, ${count('kept')} kept as they were, ${count('missing')} without a source in the repository.`,
      ...different.slice(0, 20).map((s) => `  script ${s.number} (${s.name})${s.file ? '' : ', not installed'}: ${s.differences?.[0] ?? 'differs'}`),
    ];
    // The record as it is, except that `installed` says whether there is one (its date is `installedAt`).
    return { data: { ...record, installed: true, installedAt: record.installed }, text: lines.join('\n') };
  },
});

defineCommand({
  name: 'sources remove',
  group: SCRIPTS,
  summary: 'Remove the readable sources "sources install" wrote',
  usage: 'sources remove [--force]',
  description: `Deletes the files listed in ${PROVENANCE_PATH} and takes the script names it added out of game.ini.
A source that was edited since is kept (with its name) unless --force.`,
  options: { force: { type: 'boolean', description: 'Also delete sources that were edited after they were installed' } },
  game: 'write',
  examples: ['sources remove', 'sources remove --dry-run'],
  async run({ game, opts }) {
    const result = removeSources(game, { force: !!opts.force });
    resetScriptLookups(game);
    if (!result.folder) return { data: result, text: 'No readable sources are installed; nothing to remove.' };
    const text = `Removed ${plural(result.removed.length - 1, 'file')} of ${result.folder} and ${plural(result.names, 'script name')} from game.ini.${result.kept.length ? ` Kept ${plural(result.kept.length, 'edited file')}: ${result.kept.join(', ')} (--force removes ${result.kept.length === 1 ? 'it' : 'them'} too).` : ''}`;
    return { data: result, text };
  },
});
